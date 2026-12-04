import assert from "node:assert/strict"
import { test } from "node:test"

import { LiveObservationHub, redactLiveObservationPayload } from "../../extension/live-observation"
import { redactEvidence } from "../../extension/todos/evidence"
import { registerProviderCredential } from "../../common/secret-shield"
import { shouldShield, type SecretShieldMode } from "../../extension/inference/shield"
import type { TwinnyProvider } from "../../common/types"
import type { ExtensionBridge } from "../../extension/messaging/bridge"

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
