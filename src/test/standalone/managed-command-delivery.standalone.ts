/**
 * Stage 6's delivery gates: host events stay host events, acknowledgement follows a delivery that actually
 * reached the model, pause keeps events queued, stop records superseded waits without restarting anything,
 * and a storage failure is reported as a storage failure rather than answered with an invented event.
 */
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import type { EvidenceExecutionRecord, ExecutionId, ExecutionLifecycleEvent, InvocationId, ManagedCommandScope, ObservationId, SessionId } from "../../common/managed-command-contract"
import { CompletedDelivery, memoryHostEventStore, sqliteHostEventStore } from "../../extension/command/completion-delivery"
import { SqliteFile } from "../../extension/todos/sqlite"

const scope: ManagedCommandScope = { projectId: "p1", conversationId: "c1", ownerId: "o1", workspaceRoots: ["/workspace/project"], securityContextId: "sc1" }
const EXECUTION = "exec-1" as ExecutionId
const INVOCATION = "inv-1" as InvocationId
const SESSION = "ses-1" as SessionId

let clock = 0
const at = (): string => new Date(Date.UTC(2026, 10, 30, 0, 0, 0, clock += 1)).toISOString()

const event = (type: ExecutionLifecycleEvent["type"], sequence: number): ExecutionLifecycleEvent => ({
  executionId: EXECUTION, sessionId: SESSION, scope, type, sequence, at: at()
})

const ready = (finalized: boolean): EvidenceExecutionRecord => ({
  executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION,
  observationId: finalized ? ("obs-1" as ObservationId) : ("" as ObservationId), scope,
  capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
  capturedComplete: "not_captured", storageComplete: "inaccessible",
  evidenceRefs: finalized ? [{ kind: "observation", id: "obs-1" }] : [], ownershipObservationIds: [],
  retentionState: finalized ? "recorded" : "storage_error"
})

const harness = (steering: { steeringId: string; text: string }[] = []) => 
{
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({
    store,
    steering: { pending: () => steering },
    evidenceFinalized: async () => ({ finalized: true }),
    now: at
  })
  return { store, delivery }
}

test("a completion event has a stable ID and is published once", async () => 
{
  const { store, delivery } = harness()
  const first = await delivery.notify(event("exited", 5), ready(true))
  const again = await delivery.notify(event("exited", 6), ready(true))
  assert.equal(first.eventId, again.eventId, "the same completion cannot create a second event")
  assert.equal((await store.pending(scope)).length, 1)
  assert.equal(first.state, "queued", "retained, not yet handed to the model")
})

test("events are persisted before they are announced", async () => 
{
  const { store, delivery } = harness()
  const envelope = await delivery.notify(event("timed_out", 4), ready(true))
  const stored = await store.get(scope, envelope.eventId)
  assert.equal(stored?.deliveryId, envelope.deliveryId)
  assert.equal(stored?.queuedAt, envelope.queuedAt)
})

test("evidence that was not finalized is reported as a failure, not answered with an event", async () => 
{
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: false, reason: "the disk write failed" }), now: at })
  await assert.rejects(() => delivery.notify(event("exited", 3), ready(false)))
  assert.equal((await store.pending(scope)).length, 0, "no envelope exists for an event that was never recorded")
  assert.match(delivery.reportedFailures()[0]?.reason ?? "", /the disk write failed/)
})

test("user steering and host events stay separate at the step boundary", async () => 
{
  const { delivery } = harness([{ steeringId: "s1", text: "check the flaky test instead" }])
  await delivery.lifecycle(scope, "active")
  await delivery.notify(event("running", 1), ready(true))
  const inputs = await delivery.takeInterStepInputs(scope, "op-1")
  assert.equal(inputs.user.length, 1)
  assert.equal(inputs.host.length, 1)
  assert.equal(inputs.user[0].kind, "user_steering")
  assert.equal(inputs.host[0].kind, "host_event")
})

test("nothing is delivered into an in-flight step; delivery happens at the boundary", async () => 
{
  const { store, delivery } = harness()
  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event("exited", 7), ready(true))
  assert.equal((await store.get(scope, envelope.eventId))?.state, "queued", "the event is retained before any boundary is reached")
  const offered = await delivery.offerAtStepBoundary(scope, "op-2")
  assert.equal(offered.length, 1)
  assert.equal((await store.get(scope, envelope.eventId))?.state, "offered")
})

test("a paused conversation keeps events queued and is not resumed by a completion", async () => 
{
  const { delivery } = harness()
  await delivery.lifecycle(scope, "paused")
  await delivery.notify(event("exited", 8), ready(true))
  assert.equal((await delivery.offerAtStepBoundary(scope, "op-3")).length, 0, "a paused turn is not entered by a host event")
  assert.equal(delivery.mayContinueFromEvent("paused"), false)
  await delivery.lifecycle(scope, "active")
  const resumed = await delivery.offerAtStepBoundary(scope, "op-4", { step: 0, resumedTurn: true })
  assert.equal(resumed.length, 1, "pending events are offered before step zero of the resumed turn")
})

test("stop records superseded waits but keeps the evidence and does not restart the agent", async () => 
{
  const { delivery } = harness()
  await delivery.lifecycle(scope, "active")
  await delivery.notify(event("running", 9), ready(true))
  await delivery.lifecycle(scope, "stopped")
  assert.equal(delivery.supersededWaitContinuations().length, 1)
  assert.equal(delivery.mayContinueFromEvent("stopped"), false)
  assert.equal(delivery.reportedFailures().length, 0, "nothing here invented a storage problem")
})

test("acknowledgement follows a delivery that reached the model, not a webview receipt", async () => 
{
  const { store, delivery } = harness()
  const envelope = await delivery.notify(event("exited", 10), ready(true))
  await delivery.offerAtStepBoundary(scope, "op-5")
  await delivery.acknowledge(scope, [envelope.eventId])
  assert.equal((await store.get(scope, envelope.eventId))?.state, "offered", "an undelivered event is not acknowledged")
  await delivery.markDelivered(scope, [envelope.eventId], "op-5")
  await delivery.acknowledge(scope, [envelope.eventId])
  const settled = await store.get(scope, envelope.eventId)
  assert.equal(settled?.state, "acknowledged")
  assert.ok(settled?.deliveredAt && settled?.acknowledgedAt)
})

test("replay uses the original event and delivery IDs and does not enqueue a second envelope", async () => 
{
  const { store, delivery } = harness()
  const envelope = await delivery.notify(event("exited", 11), ready(true))
  await delivery.markDelivered(scope, [envelope.eventId], "op-6")
  const replayed = await delivery.replay(scope)
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].eventId, envelope.eventId)
  assert.equal(replayed[0].deliveryId, envelope.deliveryId)
  assert.equal((await store.pending(scope)).length, 1)
})

test("closing a conversation expires what was never delivered", async () => 
{
  const { store, delivery } = harness()
  await delivery.notify(event("exited", 12), ready(true))
  await delivery.lifecycle(scope, "closed")
  assert.equal((await store.pending(scope))[0]?.state, "expired")
})

test("a host event renders as a host event, with its IDs, never as something the user said", async () => 
{
  const { delivery } = harness()
  const envelope = await delivery.notify(event("exited", 13), ready(true))
  const text = delivery.formatHostEvent(envelope)
  assert.match(text, /^\[host_event\] source=host eventId=evt:completion:exec-1/)
  assert.ok(text.includes(`deliveryId=${envelope.deliveryId}`))
  assert.ok(text.includes(`execution ${EXECUTION} ended as exited`))
})

test("a stopped conversation is not delivered into, and an explicit continuation delivers what was retained", async () => 
{
  const { store, delivery } = harness()
  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event("exited", 14), ready(true))
  await delivery.lifecycle(scope, "stopped")
  assert.equal((await delivery.offerAtStepBoundary(scope, "op-7")).length, 0, "a stopped conversation has no step boundary to deliver into")
  assert.equal((await store.get(scope, envelope.eventId))?.state, "queued", "the stop records superseded waits without consuming the event")
  await delivery.lifecycle(scope, "active")
  const resumed = await delivery.offerAtStepBoundary(scope, "op-8", { step: 0, resumedTurn: true })
  assert.equal(resumed.length, 1)
  const delivered = resumed[0]
  assert.ok(delivered.kind === "host_event", "a host event is not presented as user steering")
  assert.equal(delivered.eventId, envelope.eventId, "the original event and delivery IDs, not a second envelope")
})

test("a dispatch that did not reach the model leaves the event unacknowledged and replayable, never offered twice", async () => 
{
  const { store, delivery } = harness()
  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event("exited", 15), ready(true))
  await delivery.offerAtStepBoundary(scope, "op-9")
  await delivery.acknowledge(scope, [envelope.eventId])
  assert.equal((await store.get(scope, envelope.eventId))?.state, "offered", "a request that never reached the model cannot acknowledge an event")
  assert.equal((await delivery.offerAtStepBoundary(scope, "op-10")).length, 0, "an event already offered is not offered again at the next boundary")
  const replayed = await delivery.replay(scope)
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].deliveryId, envelope.deliveryId, "replay uses the original delivery ID")
  assert.equal((await store.pending(scope)).length, 1, "replay does not enqueue a second envelope")
})

test("SQLite host event store appends once and persists state transitions", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-host-events-"))
  const sqlite = new SqliteFile(path.join(directory, "state.sqlite"))
  try 
{
    const store = sqliteHostEventStore(sqlite)
    const delivery = new CompletedDelivery({ store })
    await delivery.lifecycle(scope, "active")
    const envelope = await delivery.notify(event("exited", 16), ready(true))
    const duplicate = await store.append(envelope)
    assert.equal(duplicate.deliveryId, envelope.deliveryId)
    assert.equal((await store.pending(scope)).length, 1)
    await store.update(scope, [envelope.eventId], { state: "delivered", operationId: "op-sqlite", at: at() })
    await store.update(scope, [envelope.eventId], { state: "acknowledged", at: at() })
    assert.equal((await store.get(scope, envelope.eventId))?.state, "acknowledged")
  }
 finally 
{
    sqlite.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("closed conversation replay does not resurrect expired events", async () => 
{
  const { store, delivery } = harness()
  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event("exited", 15), ready(true))
  await delivery.lifecycle(scope, "closed")
  assert.equal((await store.get(scope, envelope.eventId))?.state, "expired")
  assert.deepEqual(await delivery.replay(scope), [])
})

test("acknowledgement is recorded per event, not for a whole provider request", async () => 
{
  const { store, delivery } = harness()
  await delivery.lifecycle(scope, "active")
  const first = await delivery.notify(event("exited", 16), ready(true))
  const second = await delivery.notify({ ...event("running", 17), executionId: "exec-2" as ExecutionId }, ready(true))
  const inputs = await delivery.offerAtStepBoundary(scope, "op-11")
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].kind, "host_event", "a host event is not presented as something the user said")
  await delivery.markDelivered(scope, [first.eventId], "op-11")
  await delivery.acknowledge(scope, [first.eventId, second.eventId])
  assert.equal((await store.get(scope, first.eventId))?.state, "acknowledged")
  assert.equal((await store.get(scope, second.eventId))?.state, "offered", "the event that did not reach the model is not acknowledged by its neighbour's receipt")
})
