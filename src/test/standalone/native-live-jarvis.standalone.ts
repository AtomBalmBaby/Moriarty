import assert from "node:assert/strict"
import { test } from "node:test"

import { NativeInferenceService } from "../../extension/native-engine/inference-service"
import { NativeProtocolClient } from "../../native-protocol"

const settleUntil = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

test("Mission 11 live Jarvis native inference", { skip: process.env.MORIARTY_LIVE !== "1" }, async () => {
  const client = new NativeProtocolClient({
    host: "127.0.0.1",
    port: 1709,
    participant: "mission11-live-jarvis"
  })
  const service = new NativeInferenceService()

  client.connect()
  service.attach(client)

  assert.equal(await settleUntil(() => client.isConnected(), 5000), true)

  const submission = service.submit({
    prompt: "In one short sentence, confirm that the Moriarty native C++ engine reached Jarvis.",
    provider: "451dc8a7-dcb5-45c3-be69-5ce827ba7ba2",
    model: "qwen4-35b-a3b-gsq-rco-iq2_s",
    includeTools: false,
    maxTokens: 64
  })

  assert.equal(submission.accepted, true)
  assert.equal(await settleUntil(() => service.view().active?.phase === "settled", 120000), true)

  const active = service.view().active
  assert.ok(active !== null)
  assert.equal(active.succeeded, true)
  assert.match(active.provider, /451dc8a7-dcb5-45c3-be69-5ce827ba7ba2|jarvis/i)
  assert.ok(active.response.trim().length > 0)

  service.detach()
  client.dispose()
})
