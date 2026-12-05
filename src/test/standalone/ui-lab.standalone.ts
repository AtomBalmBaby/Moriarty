import assert from "node:assert/strict"
import { test } from "node:test"

import { LiveObservationHub, redactLiveObservationPayload } from "../../extension/live-observation"
import { redactEvidence } from "../../extension/todos/evidence"
import { registerProviderCredential } from "../../common/secret-shield"
import { shouldShield, type SecretShieldMode } from "../../extension/inference/shield"
import type { TwinnyProvider } from "../../common/types"
import type { ExtensionBridge } from "../../extension/messaging/bridge"
import fs from "node:fs"
import path from "node:path"

test("UI Lab live observation replays a bounded journal and reconnects read-only", () => {
  const hub = new LiveObservationHub(3)
  const deliveries: Array<{ type: string; data: unknown }> = []
  const observer = {
    emitObserved(type: string, data: unknown) {
      deliveries.push({ type, data })
    }
  } as unknown as ExtensionBridge

  hub.publish("twinny-on-loading", { operationId: "op-1" } as never)
  hub.publish("twinny-on-reasoning", { round: "r-1", text: "thinking" } as never)
  hub.publish("twinny-tool-steps", [{ id: "tool-1" }] as never)

  const unsubscribe = hub.subscribe(observer)
  assert.deepEqual(deliveries.map((entry) => entry.type), [
    "twinny-on-loading",
    "twinny-on-reasoning",
    "twinny-tool-steps"
  ])
  assert.equal(hub.snapshot().length, 3)

  hub.publish("twinny-stop-generation", { operationId: "op-1", cancelled: true } as never)
  assert.equal(hub.snapshot().length, 3)
  assert.equal(deliveries.at(-1)?.type, "twinny-stop-generation")

  unsubscribe()
  const count = deliveries.length
  hub.publish("twinny-on-loading", { operationId: "op-2" } as never)
  assert.equal(deliveries.length, count)
})

test("UI Lab observation journal can be cleared", () => {
  const hub = new LiveObservationHub()
  hub.publish("twinny-add-message", { role: "assistant", content: "hello" } as never)
  assert.equal(hub.snapshot().length, 1)
  hub.clear()
  assert.equal(hub.snapshot().length, 0)
})

test("UI Lab live observation redacts credentials before journal and delivery", () => {
  const githubToken = "ghp_" + "A".repeat(36)
  const anthropicKey = "sk-ant-" + "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"
  const value = {
    role: "assistant",
    content: `Bearer ${githubToken}\nAuthorization: Bearer ${anthropicKey}\nAPI_KEY="AbCdEfGh1234Zyxw"`
  }

  const redacted = redactLiveObservationPayload(value) as typeof value
  const serialized = JSON.stringify(redacted)

  assert.doesNotMatch(serialized, new RegExp(githubToken))
  assert.doesNotMatch(serialized, new RegExp(anthropicKey))
  assert.doesNotMatch(serialized, /AbCdEfGh1234Zyxw/)
  assert.match(serialized, /REDACTED|Bearer \*\*\*|API_KEY/)

  const hub = new LiveObservationHub()
  hub.publish("twinny-add-message", value as never)
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), new RegExp(githubToken))
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), new RegExp(anthropicKey))
})

test("provider credential payloads never enter the UI Lab journal", () => {
  const hub = new LiveObservationHub()
  const value = {
    providerId: "provider-1",
    apiKey: "sk-proj-AbCdEfGh1234567890AbCdEfGh",
    token: "github-token-value",
    authorization: "Bearer very-secret-value",
    nested: { password: "another-secret-value" }
  }

  hub.publish("twinny-get-models", value as never)
  assert.equal(hub.snapshot().length, 0)

  const redacted = redactLiveObservationPayload(value) as Record<string, unknown>
  assert.equal(redacted.apiKey, "[credential withheld]")
  assert.equal(redacted.token, "[credential withheld]")
  assert.equal(redacted.authorization, "[credential withheld]")
  assert.equal((redacted.nested as Record<string, unknown>).password, "[credential withheld]")
  assert.doesNotMatch(JSON.stringify(redacted), /sk-proj-|github-token-value|very-secret-value|another-secret-value/)
})

test("provider credentials are excluded from Lab and evidence for both SecretShield modes", () => {
  const provider: TwinnyProvider = {
    id: "credential-regression",
    label: "Credential regression",
    modelName: "test-model",
    provider: "openai",
    type: "chat",
    apiHostname: "api.openai.com",
    apiKey: "provider-live-token-" + "AbCdEfGh123456789"
  }
  registerProviderCredential(provider.apiKey)
  const credential = provider.apiKey ?? ""

  for (const mode of ["off", "always"] satisfies SecretShieldMode[]) {
    const protectedPayload = {
      role: "assistant",
      content: `provider credential ${credential}`,
      meta: { provider: provider.label, withheld: mode === "off" ? undefined : [] }
    }
    const hub = new LiveObservationHub()
    hub.publish("twinny-on-completion", protectedPayload as never)

    const snapshot = JSON.stringify(hub.snapshot())
    assert.doesNotMatch(snapshot, new RegExp(credential))

    const evidence = redactEvidence(`provider credential ${credential}`)
    assert.doesNotMatch(evidence, new RegExp(credential))
    assert.equal(mode === "off" ? shouldShield(provider, "off") : shouldShield(provider, "always"), mode === "always")
  }
})

test("replay recording deduplicates cumulative reasoning and keeps a periodic full checkpoint", () => {
  const hub = new LiveObservationHub(2000)
  hub.publish("twinny-on-reasoning", { round: "r1", text: "A" } as never)
  hub.publish("twinny-on-reasoning", { round: "r1", text: "AB" } as never)
  hub.publish("twinny-on-reasoning", { round: "r1", text: "ABC" } as never)
  hub.publish("twinny-on-reasoning", { round: "r1", text: "ABC" } as never)

  const events = hub.replayFixture().events
  assert.equal(events.length, 3)
  assert.equal(events[0].recordingKind, "event")
  assert.equal(events[1].recordingKind, "delta")
  assert.equal((events[1].data as { text: string }).text, "B")
  assert.equal(events[2].recordingKind, "delta")
  assert.equal((events[2].data as { text: string }).text, "C")

  for (let index = 0; index < 22; index++) {
    hub.publish("twinny-on-loading", { operationId: `op-${index}` } as never)
  }
  assert.ok(hub.replayFixture().events.some((event) => event.recordingKind === "checkpoint"))
})

test("replay fixture is recorded-only and discloses unavailable timing and reconstruction", () => {
  const fixturePath = path.join(process.cwd(), "src/test/fixtures/ui-lab-replay.json")
  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as {
    source: string
    timingFidelity: string
    rawPayloadFidelity: string
    events: Array<{ fidelity: string; timingFidelity: string; data: unknown }>
  }
  assert.equal(fixture.source, "history")
  assert.equal(fixture.timingFidelity, "recorded")
  assert.equal(fixture.rawPayloadFidelity, "recorded")
  assert.ok(fixture.events.every((event) => event.fidelity === "recorded"))
  assert.ok(fixture.events.every((event) => event.timingFidelity === "recorded"))
  assert.equal(JSON.stringify(fixture).includes("apiKey"), false)
  assert.equal(JSON.stringify(fixture).includes("token"), false)
})

test("Replay visual and read-only identity is present in the Lab UI", () => {
  const css = fs.readFileSync(path.join(process.cwd(), "src/webview/styles/lab.module.css"), "utf8")
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(css, /repeating-linear-gradient/)
  assert.match(css, /#f2c94c/)
  assert.match(ui, /REPLAY - READ ONLY/)
  assert.match(ui, /Replay is read-only/)
  assert.doesNotMatch(ui, /twinnyChatMessage|twinnyToolApproval|twinnyRunInTerminal/)
})

test("observation filtering coalesces exact duplicates and cumulative updates from complete payloads", () => {
  const hub = new LiveObservationHub(20, {
    cumulativeWindowMs: 250,
    exactDuplicateWindowMs: 1000,
    unfilteredLimit: 2000
  })
  const reasoningPrefix = "x".repeat(600)
  hub.publish("twinny-on-reasoning", { round: "r1", text: reasoningPrefix + "A" } as never)
  hub.publish("twinny-on-reasoning", { round: "r1", text: reasoningPrefix + "A" } as never)
  hub.publish("twinny-on-reasoning", { round: "r1", text: reasoningPrefix + "AB" } as never)

  const filtered = hub.snapshot()
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].count, 3)
  assert.equal(filtered[0].coalescedKind, "cumulative")
  assert.equal((filtered[0].data as { text: string }).text, reasoningPrefix + "AB")
  assert.equal(hub.unfilteredSnapshot().length, 3)

  const distinctTail = "y".repeat(600)
  hub.publish("twinny-on-reasoning", { round: "r2", text: distinctTail + "A" } as never)
  hub.publish("twinny-on-reasoning", { round: "r2", text: distinctTail + "B" } as never)
  assert.equal(hub.snapshot().length, 2)
  assert.doesNotThrow(() => JSON.stringify(hub.snapshot()))
})

test("spam filtering reserves journal space for lifecycle, tool and warning observations", () => {
  const hub = new LiveObservationHub(8, {
    cumulativeWindowMs: 250,
    exactDuplicateWindowMs: 1000
  })
  for (let index = 0; index < 100; index++) {
    hub.publish("twinny-inference-progress", {
      operationId: "busy",
      progress: { label: `progress-${index}` }
    } as never)
  }
  hub.publish("twinny-on-loading", { operationId: "operation-1", continuation: 0 } as never)
  hub.publish("twinny-tool-steps", [{ id: "tool-1", state: "running" }] as never)
  hub.publish("twinny-notification", "warning retained" as never)
  hub.publish("twinny-stop-generation", { operationId: "operation-1", cancelled: false } as never)

  const filtered = hub.snapshot()
  assert.ok(filtered.some((entry) => entry.type === "twinny-on-loading"))
  assert.ok(filtered.some((entry) => entry.type === "twinny-tool-steps"))
  assert.ok(filtered.some((entry) => entry.type === "twinny-notification"))
  assert.ok(filtered.some((entry) => entry.type === "twinny-stop-generation"))
  assert.equal(hub.unfilteredSnapshot().length, 104)
})

test("observation storm unfiltered mode retains every sanitized event and source throttles completion output", () => {
  const hub = new LiveObservationHub(20)
  for (let index = 0; index < 500; index++) {
    hub.publish("twinny-on-completion", {
      role: "assistant",
      content: `x`.repeat(index + 1)
    } as never)
  }
  assert.ok(hub.unfilteredSnapshot().length >= 500)
  assert.ok(hub.snapshot().length <= 20)

  const generation = fs.readFileSync(
    path.join(process.cwd(), "src/extension/chat/generation.ts"),
    "utf8"
  )
  assert.match(generation, /now - lastReasoningEmitAt < 50/)
  assert.match(generation, /now - lastCompletionEmitAt < 50/)
})

test("progressive streams merge by operation and retain bounded update metadata", () => {
  const hub = new LiveObservationHub(50)
  hub.publish("twinny-on-loading", { operationId: "op-A", continuation: 0 } as never)
  hub.publish("twinny-on-completion", { operationId: "op-A", role: "assistant", content: "a" } as never)
  hub.publish("twinny-on-completion", { operationId: "op-A", role: "assistant", content: "ab" } as never)
  hub.publish("twinny-on-completion", { operationId: "op-A", role: "assistant", content: "a-correction" } as never)
  hub.publish("twinny-inference-progress", { operationId: "op-A", requestId: "r-A", progress: { phase: "active" } } as never)
  hub.publish("twinny-inference-progress", { operationId: "op-A", requestId: "r-A", progress: { phase: "completed" } } as never)

  const entries = hub.snapshot()
  const completion = entries.find((entry) => entry.type === "twinny-on-completion")
  assert.ok(completion)
  assert.equal(completion.count, 3)
  assert.ok(completion.updates.length <= 64)
  assert.ok(completion.retainedPayloadBytes < 200)
  assert.ok(completion.updates.some((update) => update.kind === "replacement"))

  const progress = entries.find((entry) => entry.type === "twinny-inference-progress")
  assert.ok(progress)
  assert.equal(progress.operationId, "op-A")
})

test("stream storm memory and retained payload measurements stay bounded", () => {
  const hub = new LiveObservationHub(100, { unfilteredLimit: 500 })
  const before = process.memoryUsage().heapUsed
  let longText = ""
  for (let index = 0; index < 5000; index++) {
    longText += index % 100 === 0 ? "\ncheckpoint" : "x"
    hub.publish("twinny-on-completion", {
      operationId: "long-op",
      role: "assistant",
      content: longText.slice(-50_000)
    } as never)
  }
  const metrics = hub.metrics()
  const after = process.memoryUsage().heapUsed
  assert.ok(metrics.filteredEntries <= 100)
  assert.ok(metrics.unfilteredEntries <= 500)
  assert.ok(metrics.replayEvents <= 2000)
  assert.ok(metrics.filteredPayloadBytes < 5_000_000)
  assert.ok(metrics.unfilteredPayloadBytes < 5_000_000)
  assert.ok(after - before < 100_000_000)
})

test("persistent newest/jump controls and manual-follow behavior are present", () => {
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /Jump to Oldest/)
  assert.match(ui, /Jump to Newest/)
  assert.match(ui, /followingNewestRef/)
  assert.match(ui, /onScroll/)
  assert.match(ui, /Retained payload/)
})

test("Lab shared observation direction defaults newest-first and persists across reload", () => {
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /OBSERVATION_DIRECTION_KEY/)
  assert.match(ui, /moriarty\.uiLab\.observationDirection/)
  assert.match(ui, /readObservationDirection/)
  assert.match(ui, /Newest first|newest-first/)
  assert.match(ui, /Oldest first|oldest-first/)
  assert.match(ui, /localStorage\.setItem/)
})

test("Live, History and Replay share one newest/oldest presentation order", () => {
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /orderedObservations\(/)
  assert.equal((ui.match(/orderedObservations\(/g) ?? []).length >= 4, true)
  assert.doesNotMatch(ui, /slice\(\)\.reverse\(\).*replayProjection|replayProjectionValue\.projected\.map/)
})

test("direction switching does not alter replay chronological event processing", () => {
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /setReplayIndex\(\(index\) => Math\.min\(index \+ 1/)
  assert.match(ui, /replayFixture\.events\.length/)
  assert.match(ui, /for \(const event of events\.slice\(0, endIndex \+ 1\)\)/)
  assert.match(ui, /Toggle observation direction/)
})

test("progressive observations keep item keys and viewport follow is directional", () => {
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /key=\{observation\.id\}/)
  assert.match(ui, /followingNewestRef/)
  assert.match(ui, /observationDirection === "newest-first" \? 0 : element\.scrollHeight/)
  assert.match(ui, /onScroll/)
})
