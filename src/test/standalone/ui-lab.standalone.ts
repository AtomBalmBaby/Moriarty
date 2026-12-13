import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { registerProviderCredential } from "../../common/secret-shield"
import type { MoriartyProvider } from "../../common/types"
import { type SecretShieldMode,shouldShield } from "../../extension/inference/shield"
import { LiveObservationHub, redactLiveObservationPayload } from "../../extension/live-observation"
import type { ExtensionBridge } from "../../extension/messaging/bridge"
import { redactEvidence } from "../../extension/todos/evidence"
import { UI_LAB_REPLAY_LEGACY_KEY,UiLabReplayStore } from "../../extension/ui-lab-replay-store"

test("UI Lab live observation replays a bounded journal and reconnects read-only", () => 
{
  const hub = new LiveObservationHub(3)
  const deliveries: Array<{ type: string; data: unknown }> = []
  const observer = {
    emitObserved(type: string, data: unknown) 
{
      deliveries.push({ type, data })
    }
  } as unknown as ExtensionBridge

  hub.publish("moriarty-on-loading", { operationId: "op-1" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r-1", text: "thinking" } as never)
  hub.publish("moriarty-tool-steps", [{ id: "tool-1" }] as never)

  const unsubscribe = hub.subscribe(observer)
  assert.deepEqual(deliveries.map((entry) => entry.type), [
    "moriarty-on-loading",
    "moriarty-on-reasoning",
    "moriarty-tool-steps"
  ])
  assert.equal(hub.snapshot().length, 3)

  hub.publish("moriarty-stop-generation", { operationId: "op-1", cancelled: true } as never)
  assert.equal(hub.snapshot().length, 3)
  assert.equal(deliveries.at(-1)?.type, "moriarty-stop-generation")

  unsubscribe()
  const count = deliveries.length
  hub.publish("moriarty-on-loading", { operationId: "op-2" } as never)
  assert.equal(deliveries.length, count)
})

test("UI Lab observation journal can be cleared", () => 
{
  const hub = new LiveObservationHub()
  hub.publish("moriarty-add-message", { role: "assistant", content: "hello" } as never)
  assert.equal(hub.snapshot().length, 1)
  hub.clear()
  assert.equal(hub.snapshot().length, 0)
})

test("UI Lab live observation redacts credentials before journal and delivery", () => 
{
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
  hub.publish("moriarty-add-message", value as never)
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), new RegExp(githubToken))
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), new RegExp(anthropicKey))
})

test("provider credential payloads never enter the UI Lab journal", () => 
{
  const hub = new LiveObservationHub()
  const value = {
    providerId: "provider-1",
    apiKey: "sk-proj-AbCdEfGh1234567890AbCdEfGh",
    token: "github-token-value",
    authorization: "Bearer very-secret-value",
    nested: { password: "another-secret-value" }
  }

  hub.publish("moriarty-get-models", value as never)
  assert.equal(hub.snapshot().length, 0)

  const redacted = redactLiveObservationPayload(value) as Record<string, unknown>
  assert.equal(redacted.apiKey, "[credential withheld]")
  assert.equal(redacted.token, "[credential withheld]")
  assert.equal(redacted.authorization, "[credential withheld]")
  assert.equal((redacted.nested as Record<string, unknown>).password, "[credential withheld]")
  assert.doesNotMatch(JSON.stringify(redacted), /sk-proj-|github-token-value|very-secret-value|another-secret-value/)
})

test("provider credentials are excluded from Lab and evidence for both SecretShield modes", () => 
{
  const provider: MoriartyProvider = {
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

  for (const mode of ["off", "always"] satisfies SecretShieldMode[]) 
{
    const protectedPayload = {
      role: "assistant",
      content: `provider credential ${credential}`,
      meta: { provider: provider.label, withheld: mode === "off" ? undefined : [] }
    }
    const hub = new LiveObservationHub()
    hub.publish("moriarty-on-completion", protectedPayload as never)

    const snapshot = JSON.stringify(hub.snapshot())
    assert.doesNotMatch(snapshot, new RegExp(credential))

    const evidence = redactEvidence(`provider credential ${credential}`)
    assert.doesNotMatch(evidence, new RegExp(credential))
    assert.equal(mode === "off" ? shouldShield(provider, "off") : shouldShield(provider, "always"), mode === "always")
  }
})

test("replay recording deduplicates cumulative reasoning and keeps a periodic full checkpoint", () => 
{
  const hub = new LiveObservationHub(2000)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: "A" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: "AB" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: "ABC" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: "ABC" } as never)

  const events = hub.replayFixture().events
  assert.equal(events.length, 3)
  assert.equal(events[0].recordingKind, "event")
  assert.equal(events[1].recordingKind, "delta")
  assert.equal((events[1].data as { text: string }).text, "B")
  assert.equal(events[2].recordingKind, "delta")
  assert.equal((events[2].data as { text: string }).text, "C")

  for (let index = 0; index < 22; index++) 
{
    hub.publish("moriarty-on-loading", { operationId: `op-${index}` } as never)
  }
  assert.ok(hub.replayFixture().events.some((event) => event.recordingKind === "checkpoint"))
})

test("supplied Agent Bench native-edit recording imports with 147 ordered events", () => 
{
  const events = Array.from({ length: 147 }, (_, index) => ({
    id: `replay-${index + 2}`,
    sequence: index + 2,
    recordedAt: 1796499123901 + index * 10,
    type: "moriarty-on-loading",
    data: { operationId: `op-manual-${index}` },
    fidelity: "recorded",
    timingFidelity: "recorded",
    recordingKind: "event",
    streamId: `moriarty-on-loading:op-manual-${index}`,
    lifecycle: "update"
  }))
  const packageValue = {
    format: "moriarty-agent-bench-recording",
    formatVersion: 1,
    metadata: {
      id: "native-edit-three-files-v1",
      title: "Live capture",
      source: "live",
      createdAt: 1796499123901,
      exportedAt: 1796499670436,
      timingFidelity: "recorded",
      rawPayloadFidelity: "recorded"
    },
    retention: {
      limit: 2000,
      capturedEventCount: 149,
      retainedEventCount: 147,
      truncated: false,
      droppedEventCount: 0
    },
    counts: {
      events: 147,
      deltas: 0,
      checkpoints: 0,
      byType: { "moriarty-on-loading": 147 }
    },
    events
  }
  const hub = new LiveObservationHub(2000)
  const result = hub.importRecordingPackage(packageValue)
  assert.equal(result.imported, true)
  const fixture = hub.replayFixtureById(result.fixtureId!)
  assert.equal(fixture?.source, "imported")
  assert.equal(fixture?.events.length, 147)
  assert.equal(fixture?.events.at(0)?.sequence, 2)
  assert.equal(fixture?.events.at(-1)?.sequence, 148)
  assert.equal(new Set(fixture?.events.map((event) => event.sequence)).size, 147)
  assert.equal(result.fixture?.id, result.fixtureId)
  assert.equal(result.fixture?.events.length, 147)
})

test("Agent Bench recording export and import preserves sanitized replay data separately", () => 
{
  const live = new LiveObservationHub(2000)
  live.publish("moriarty-on-loading", { operationId: "op-1", apiKey: "secret-live-key" } as never)
  live.publish("moriarty-on-reasoning", { round: "r1", operationId: "op-1", text: "A" } as never)
  live.publish("moriarty-on-reasoning", { round: "r1", operationId: "op-1", text: "AB" } as never)

  const packageValue = live.exportRecording()
  assert.equal(packageValue.format, "moriarty-agent-bench-recording")
  assert.equal(packageValue.formatVersion, 1)
  assert.equal(packageValue.events.length, 3)
  assert.equal(packageValue.counts.events, 3)
  assert.ok(packageValue.events.every((event) => event.streamId))
  assert.ok(packageValue.retention.retainedEventCount === packageValue.events.length)
  assert.doesNotMatch(JSON.stringify(packageValue), /secret-live-key/)

  const other = new LiveObservationHub(2000)
  const imported = other.importRecordingPackage(packageValue)
  assert.equal(imported.imported, true)
  const fixtureId = imported.fixtureId!
  const fixture = other.replayFixtureById(fixtureId)!
  assert.equal(fixture.source, "imported")
  assert.equal(fixture.events.length, 3)
  assert.equal(fixture.events[2].recordingKind, "delta")
  assert.equal(other.replayFixture().events.length, 0)
})

test("Agent Bench recording import rejects malformed, unsupported and oversized inputs", () => 
{
  const hub = new LiveObservationHub()
  for (const malformed of [
    null,
    {},
    { format: "moriarty-agent-bench-recording", formatVersion: 99, metadata: {}, retention: {}, counts: {}, events: [] },
    { format: "other", formatVersion: 1 }
  ]) 
{
    const result = hub.importRecordingPackage(malformed)
    assert.equal(result.imported, false)
    assert.ok(result.error)
  }

  const tooMany = Array.from({ length: 2001 }, (_, index) => ({
    id: `e-${index}`,
    sequence: index + 1,
    recordedAt: index,
    type: "moriarty-on-loading",
    data: { operationId: `op-${index}` },
    fidelity: "recorded",
    timingFidelity: "recorded",
    recordingKind: "event"
  }))
  const result = hub.importRecordingPackage({
    format: "moriarty-agent-bench-recording",
    formatVersion: 1,
    metadata: { id: "x", title: "Large", source: "live", createdAt: 1, timingFidelity: "recorded", rawPayloadFidelity: "recorded" },
    retention: { limit: 2000, capturedEventCount: 2001, retainedEventCount: 2000, truncated: true, droppedEventCount: 1 },
    counts: { events: 2001, deltas: 0, checkpoints: 0, byType: { "moriarty-on-loading": 2001 } },
    events: tooMany
  })
  assert.equal(result.imported, false)
  assert.match(result.error ?? "", /too many/i)
})

test("replay fixture is recorded-only and discloses unavailable timing and reconstruction", () => 
{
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

test("Moriarty playground autoload setting is declared and startup uses it", () => 
{
  const packageJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
    contributes: { configuration: { properties: Record<string, unknown> } }
  }
  assert.equal(
    typeof packageJson.contributes.configuration.properties["moriarty.playground.autoload"],
    "object"
  )
  assert.equal(
    typeof packageJson.contributes.configuration.properties["moriarty.debug.playground.import"],
    "object"
  )
  const lab = fs.readFileSync(path.join(process.cwd(), "src/extension/webview/lab.ts"), "utf8")
  const activation = fs.readFileSync(path.join(process.cwd(), "src/index.ts"), "utf8")
  assert.match(lab, /moriarty\.playground\.autoload|playground\.autoload/)
  assert.match(lab, /moriarty\.debug\.playground\.import|debug\.playground\.import/)
  assert.match(activation, /shouldAutoloadMoriartyUiLab/)
  assert.match(activation, /uiLabProvider\.createOrShow/)
})

test("Replay visual and read-only identity is present in the Lab UI", () => 
{
  const css = fs.readFileSync(path.join(process.cwd(), "src/webview/styles/lab.module.css"), "utf8")
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(css, /repeating-linear-gradient/)
  assert.match(css, /#f2c94c/)
  assert.match(ui, /REPLAY - READ ONLY/)
  assert.match(ui, /Replay is read-only/)
  assert.match(ui, /Export Recording/)
  assert.match(ui, /Copy Recording/)
  assert.match(ui, /Import Recording/)
  assert.match(ui, /IMPORTED - READ ONLY/)
  assert.doesNotMatch(ui, /moriartyChatMessage|moriartyToolApproval|moriartyRunInTerminal/)
})

test("observation filtering coalesces exact duplicates and cumulative updates from complete payloads", () => 
{
  const hub = new LiveObservationHub(20, {
    cumulativeWindowMs: 250,
    exactDuplicateWindowMs: 1000,
    unfilteredLimit: 2000
  })
  const reasoningPrefix = "x".repeat(600)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: reasoningPrefix + "A" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: reasoningPrefix + "A" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r1", text: reasoningPrefix + "AB" } as never)

  const filtered = hub.snapshot()
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].count, 3)
  assert.equal(filtered[0].coalescedKind, "cumulative")
  assert.equal((filtered[0].data as { text: string }).text, reasoningPrefix + "AB")
  assert.equal(hub.unfilteredSnapshot().length, 3)

  const distinctTail = "y".repeat(600)
  hub.publish("moriarty-on-reasoning", { round: "r2", text: distinctTail + "A" } as never)
  hub.publish("moriarty-on-reasoning", { round: "r2", text: distinctTail + "B" } as never)
  assert.equal(hub.snapshot().length, 2)
  assert.doesNotThrow(() => JSON.stringify(hub.snapshot()))
})

test("spam filtering reserves journal space for lifecycle, tool and warning observations", () => 
{
  const hub = new LiveObservationHub(8, {
    cumulativeWindowMs: 250,
    exactDuplicateWindowMs: 1000
  })
  for (let index = 0; index < 100; index++) 
{
    hub.publish("moriarty-inference-progress", {
      operationId: "busy",
      progress: { label: `progress-${index}` }
    } as never)
  }
  hub.publish("moriarty-on-loading", { operationId: "operation-1", continuation: 0 } as never)
  hub.publish("moriarty-tool-steps", [{ id: "tool-1", state: "running" }] as never)
  hub.publish("moriarty-notification", "warning retained" as never)
  hub.publish("moriarty-stop-generation", { operationId: "operation-1", cancelled: false } as never)

  const filtered = hub.snapshot()
  assert.ok(filtered.some((entry) => entry.type === "moriarty-on-loading"))
  assert.ok(filtered.some((entry) => entry.type === "moriarty-tool-steps"))
  assert.ok(filtered.some((entry) => entry.type === "moriarty-notification"))
  assert.ok(filtered.some((entry) => entry.type === "moriarty-stop-generation"))
  assert.equal(hub.unfilteredSnapshot().length, 104)
})

test("observation storm unfiltered mode retains every sanitized event and source throttles completion output", () => 
{
  const hub = new LiveObservationHub(20)
  for (let index = 0; index < 500; index++) 
{
    hub.publish("moriarty-on-completion", {
      role: "assistant",
      content: "x".repeat(index + 1)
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

test("progressive streams merge by operation and retain bounded update metadata", () => 
{
  const hub = new LiveObservationHub(50)
  hub.publish("moriarty-on-loading", { operationId: "op-A", continuation: 0 } as never)
  hub.publish("moriarty-on-completion", { operationId: "op-A", role: "assistant", content: "a" } as never)
  hub.publish("moriarty-on-completion", { operationId: "op-A", role: "assistant", content: "ab" } as never)
  hub.publish("moriarty-on-completion", { operationId: "op-A", role: "assistant", content: "a-correction" } as never)
  hub.publish("moriarty-inference-progress", { operationId: "op-A", requestId: "r-A", progress: { phase: "active" } } as never)
  hub.publish("moriarty-inference-progress", { operationId: "op-A", requestId: "r-A", progress: { phase: "completed" } } as never)

  const entries = hub.snapshot()
  const completion = entries.find((entry) => entry.type === "moriarty-on-completion")
  assert.ok(completion)
  assert.equal(completion.count, 3)
  assert.ok(completion.updates.length <= 64)
  assert.ok(completion.retainedPayloadBytes < 200)
  assert.ok(completion.updates.some((update) => update.kind === "replacement"))

  const progress = entries.find((entry) => entry.type === "moriarty-inference-progress")
  assert.ok(progress)
  assert.equal(progress.operationId, "op-A")
})

test("stream storm memory and retained payload measurements stay bounded", () => 
{
  const hub = new LiveObservationHub(100, { unfilteredLimit: 500 })
  const before = process.memoryUsage().heapUsed
  let longText = ""
  for (let index = 0; index < 5000; index++) 
{
    longText += index % 100 === 0 ? "\ncheckpoint" : "x"
    hub.publish("moriarty-on-completion", {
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

test("persistent newest/jump controls and manual-follow behavior are present", () => 
{
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /Jump to Oldest/)
  assert.match(ui, /Jump to Newest/)
  assert.match(ui, /followingNewestRef/)
  assert.match(ui, /onScroll/)
  assert.match(ui, /Retained payload/)
})

test("Lab shared observation direction defaults newest-first and persists across reload", () => 
{
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /OBSERVATION_DIRECTION_KEY/)
  assert.match(ui, /moriarty\.uiLab\.observationDirection/)
  assert.match(ui, /readObservationDirection/)
  assert.match(ui, /Newest first|newest-first/)
  assert.match(ui, /Oldest first|oldest-first/)
  assert.match(ui, /localStorage\.setItem/)
})

test("Live, History and Replay share one newest/oldest presentation order", () => 
{
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /orderedObservations\(/)
  assert.equal((ui.match(/orderedObservations\(/g) ?? []).length >= 4, true)
  assert.doesNotMatch(ui, /slice\(\)\.reverse\(\).*replayProjection|replayProjectionValue\.projected\.map/)
})

test("direction switching does not alter replay chronological event processing", () => 
{
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /setReplayIndex\(\(index\) => Math\.min\(index \+ 1/)
  assert.match(ui, /replayFixture\.events\.length/)
  assert.match(ui, /for \(const event of events\.slice\(0, endIndex \+ 1\)\)/)
  assert.match(ui, /Toggle observation direction/)
})

test("progressive observations keep item keys and viewport follow is directional", () => 
{
  const ui = fs.readFileSync(path.join(process.cwd(), "src/webview/lab.tsx"), "utf8")
  assert.match(ui, /key=\{observation\.id\}/)
  assert.match(ui, /followingNewestRef/)
  assert.match(ui, /observationDirection === "newest-first" \? 0 : element\.scrollHeight/)
  assert.match(ui, /onScroll/)
})

test("UI Lab replay migrates recordings larger than 128 MiB off globalState and retains bounded disk tail", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-ui-lab-replay-"))
  const values = new Map<string, unknown>()
  const events = Array.from({ length: 130 }, (_, index) => ({
    id: `legacy-${index}`,
    sequence: index + 1,
    recordedAt: index,
    type: "moriarty-on-loading",
    data: { operationId: `op-${index}`, payload: "x".repeat(1024 * 1024) },
    fidelity: "recorded",
    timingFidelity: "recorded",
    recordingKind: "event"
  }))
  values.set(UI_LAB_REPLAY_LEGACY_KEY, { events })
  const context = {
    globalStorageUri: { fsPath: root },
    globalState: {
      get: (key: string) => values.get(key),
      update: async (key: string, value: unknown) => 
{
        if (value === undefined) values.delete(key)
        else values.set(key, value)
      }
    }
  } as unknown as import("vscode").ExtensionContext

  const store = new UiLabReplayStore(context)
  const migrated = store.load()
  assert.ok(migrated.length < events.length)
  assert.equal(values.has(UI_LAB_REPLAY_LEGACY_KEY), false)

  const diskFile = path.join(root, "ui-lab", "replay.jsonl")
  assert.ok(fs.existsSync(diskFile))
  assert.ok(fs.statSync(diskFile).size <= 25 * 1024 * 1024)
  fs.rmSync(root, { recursive: true, force: true })
})

test("UI Lab persistence audit keeps replay data disk-backed and conversation persistence independent", () => 
{
  const live = fs.readFileSync(path.join(process.cwd(), "src/extension/live-observation.ts"), "utf8")
  const store = fs.readFileSync(path.join(process.cwd(), "src/extension/ui-lab-replay-store.ts"), "utf8")
  const lab = fs.readFileSync(path.join(process.cwd(), "src/extension/webview/lab.ts"), "utf8")
  const conversation = fs.readFileSync(path.join(process.cwd(), "src/extension/chat/conversation-history.ts"), "utf8")

  assert.doesNotMatch(live, /globalState\.update\("moriarty\.uiLabReplayV1"/)
  assert.doesNotMatch(live, /globalState\.get<.*uiLabReplay|globalState\.get\([^\n]*uiLabReplay/i)
  assert.match(store, /globalStorageUri/)
  assert.match(store, /replay\.jsonl/)
  assert.match(conversation, /conversations\.json/)
  assert.doesNotMatch(lab, /CONVERSATION_STORAGE_KEY.*uiLab|uiLab.*CONVERSATION_STORAGE_KEY/i)
})
