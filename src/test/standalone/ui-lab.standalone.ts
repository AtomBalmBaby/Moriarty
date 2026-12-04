import assert from "node:assert/strict"
import { test } from "node:test"

import { LiveObservationHub } from "../../extension/live-observation"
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
