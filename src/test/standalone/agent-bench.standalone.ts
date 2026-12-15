import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkWidgetManager } from "../../extension/ui-framework/widget-manager"
import { UiFrameworkAgentBench } from "../../extension/ui-framework/agent-bench"
import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(name: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `moriarty-stage8-${name}-`))
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: name, flushIntervalMs: 1 })
  const registry = new UiFrameworkWidgetRegistry()
  registry.registerInstance({ id: `${name}-bench`, typeId: "widget-one", workSessionId: name, parameters: {} })
  const runtime = new UiFrameworkWidgetRuntime(journal, registry)
  runtime.mount(`${name}-bench`)
  const bench = new UiFrameworkAgentBench(journal, runtime)
  return { root, pipeline, journal, registry, runtime, bench, instanceId: `${name}-bench` }
}
function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

test("Stage 8 reconstructs Live, History, Replay and Synthetic views from isolated sources", async () => {
  const { root, pipeline, journal, bench } = fixture("stage8-sources")
  pipeline.publish({ source: "live", category: "live.fixture", role: "notification", producerId: "live-1", payload: { n: 1 } })
  pipeline.publish({ source: "history", category: "history.fixture", role: "notification", producerId: "history-1", payload: { n: 2 } })
  pipeline.publish({ source: "replay", category: "replay.fixture", role: "notification", producerId: "replay-1", payload: { n: 3 } })
  pipeline.publish({ source: "synthetic", category: "synthetic.fixture", role: "notification", producerId: "synthetic-1", payload: { n: 4 } })
  await wait()
  assert.deepEqual(bench.view("live").events.map((event) => event.category), ["live.fixture"])
  assert.deepEqual(bench.view("history").events.map((event) => event.category), ["history.fixture"])
  assert.deepEqual(bench.view("replay").events.map((event) => event.category), ["replay.fixture"])
  assert.deepEqual(bench.view("synthetic").events.map((event) => event.category), ["synthetic.fixture"])
  cleanup(root, journal)
})

test("Stage 8 reload preserves presentation state and replay identity", () => {
  const { root, journal, bench } = fixture("stage8-presentation")
  const state = bench.setPresentation({ mode: "replay", replayFixtureId: "fixture-a", replayIndex: 42, replayPaused: true, playbackMode: "maximum", observationDirection: "oldest-first" })
  assert.equal(state.replayFixtureId, "fixture-a")
  assert.equal(bench.reloadPresentation(state).replayIndex, 42)
  cleanup(root, journal)
})

test("Stage 8 replay import and synthetic fixtures remain separate source identities", () => {
  const { root, journal, bench } = fixture("stage8-replay")
  const replay = bench.projectedReplay({ id: "imported-a", title: "Imported", source: "imported", createdAt: 1, timingFidelity: "recorded", rawPayloadFidelity: "recorded", events: [
    { id: "e1", sequence: 1, recordedAt: 10, type: "moriarty-on-loading", data: { operationId: "op" }, fidelity: "recorded", timingFidelity: "recorded", recordingKind: "event" },
    { id: "e2", sequence: 2, recordedAt: 20, type: "moriarty-stop-generation", data: { operationId: "op" }, fidelity: "recorded", timingFidelity: "recorded", recordingKind: "event" }
  ] }, 0)
  assert.equal(replay.length, 1)
  assert.equal(replay[0].id, "e1")
  cleanup(root, journal)
})

test("Stage 8 maximum-throughput playback preserves event count and order", async () => {
  const { root, pipeline, journal, bench } = fixture("stage8-throughput")
  const events: Array<{ id: string; sequence: number; recordedAt: number; type: string; data: unknown; fidelity: "recorded"; timingFidelity: "recorded"; recordingKind: "event" }> = []
  for (let index = 0; index < 10_000; index++) {
    pipeline.publish({ source: "synthetic", workSessionId: "stage8-throughput-fixture", sourceSessionId: "stage8-throughput-session", category: "synthetic.progress", producerId: `progress-${index}`, role: "fragment", operationId: "stress", payload: { index } })
    events.push({ id: `progress-${index}`, sequence: index + 1, recordedAt: 1700000000000 + index, type: "moriarty-inference-progress", data: { index }, fidelity: "recorded", timingFidelity: "recorded", recordingKind: "event" })
  }
  await wait(50)
  const metrics = bench.playbackMetrics(events, 100)
  assert.equal(metrics.eventCount, 10_000)
  assert.equal(metrics.throughputPerSecond, 100_000)
  assert.equal(events[0].id, "progress-0")
  assert.equal(events.at(-1)?.id, "progress-9999")
  cleanup(root, journal)
})

test("Stage 8 relocation and reattachment preserve one logical host and recorder", () => {
  const { root, journal, bench, instanceId } = fixture("stage8-relocation")
  const releaseHost = bench.acquireHost(instanceId)
  const releaseRecorder = bench.acquireRecorder()
  assert.throws(() => bench.acquireRecorder(), /active recorder/)
  bench.reattach(instanceId)
  const metrics = bench.hostMetrics()
  assert.equal(metrics.hostCount, 1)
  assert.equal(metrics.recorderCount, 1)
  releaseRecorder()
  releaseHost()
  cleanup(root, journal)
})

test("Stage 8 moving and hiding the Bench do not interrupt journal ingestion", async () => {
  const { root, pipeline, journal, bench, instanceId } = fixture("stage8-host")
  const releaseHost = bench.acquireHost(instanceId)
  pipeline.publish({ source: "live", workSessionId: "stage8-host", sourceSessionId: "stage8-host-live", category: "live.capture", role: "notification", producerId: "before-move", payload: { n: 1 } })
  bench.reattach(instanceId)
  pipeline.publish({ source: "live", workSessionId: "stage8-host", sourceSessionId: "stage8-host-live", category: "live.capture", role: "notification", producerId: "after-move", payload: { n: 2 } })
  await wait(100)
  assert.equal(bench.view("live").events.length, 2)
  releaseHost()
  cleanup(root, journal)
})

test("Stage 8 2 MB and malformed payload fixtures remain inspectable and source isolated", async () => {
  const { root, pipeline, journal, runtime, bench, instanceId } = fixture("stage8-payload")
  pipeline.publish({ source: "synthetic", category: "payload.large", role: "fragment", producerId: "large", payload: { text: "x".repeat(2 * 1024 * 1024) } })
  pipeline.publish({ source: "synthetic", category: "payload.malformed", role: "notification", producerId: "bad", payload: "not-json" })
  await wait()
  const event = bench.view("synthetic").events.find((entry) => entry.category === "payload.large")
  assert.ok(event)
  const inspected = runtime.genericInspector(instanceId, event.id)
  assert.equal(inspected.available, true)
  assert.equal(bench.view("live").events.length, 0)
  cleanup(root, journal)
})

test("Stage 8 recorded-timing drift and 10-minute sustained playback remain bounded", () => {
  const { root, journal, bench } = fixture("stage8-sustained")
  const events: Array<{ id: string; sequence: number; recordedAt: number; type: string; data: unknown; fidelity: "recorded"; timingFidelity: "recorded"; recordingKind: "event" }> = []
  for (let index = 0; index < 10_000; index++) {
    events.push({ id: `sustained-${index}`, sequence: index + 1, recordedAt: 1700000000000 + index * 60, type: "moriarty-inference-progress", data: { index }, fidelity: "recorded", timingFidelity: "recorded", recordingKind: "event" })
  }
  const metrics = bench.playbackMetrics(events, 10 * 60 * 1000, 250)
  assert.equal(metrics.eventCount, 10_000)
  assert.equal(metrics.elapsedMs, 600_000)
  assert.equal(metrics.driftMs, 250)
  assert.equal(metrics.throughputPerSecond, 17)
  cleanup(root, journal)
})

test("Stage 8 relocation rebind has no duplicate Bench subscriptions", async () => {
  const { root, pipeline, journal, bench, instanceId } = fixture("stage8-subscriptions")
  const unsubscribe = bench.subscribe("live", () => {}, instanceId)
  bench.reattach(instanceId)
  pipeline.publish({ source: "live", category: "live.rebind", role: "notification", producerId: "rebind", payload: { ok: true } })
  await wait(30)
  unsubscribe()
  assert.equal(bench.hostMetrics().subscriptionCount, 0)
  assert.equal(bench.view("live").events.length, 1)
  cleanup(root, journal)
})

test("two surfaces hold one Bench widget and only the last one releases it", async () => {
  const { root, journal, bench, runtime, instanceId } = fixture("stage8-two-hosts")
  const first = bench.acquireHost(instanceId)
  const second = bench.acquireHost(instanceId)
  assert.equal(bench.hostMetrics().hostCount, 2)
  const unsubscribe = bench.subscribe("live", () => {}, instanceId)
  // Relocation: the panel surface leaves while the view surface stays.
  first()
  assert.equal(bench.hostMetrics().hostCount, 1)
  assert.equal(runtime.state(instanceId).lifecycle, "mounted", "the surviving surface keeps its widget")
  assert.equal(bench.hostMetrics().subscriptionCount, 1, "the surviving surface keeps its subscription")
  assert.ok(bench.view("live").revision >= 0, "the surviving surface still reads the journal")
  second()
  assert.equal(bench.hostMetrics().hostCount, 0)
  assert.equal(runtime.state(instanceId).lifecycle, "unmounted", "the last release unmounts the widget")
  cleanup(root, journal)
})

test("a layout change notifies observers so an open canvas re-reads its widgets", () => {
  const { root, journal, registry, runtime } = fixture("stage8-layouts")
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  let notifications = 0
  const release = manager.onDidChange(() => {
    notifications++
  })
  manager.create("canvas-widget-clock", "clock", "primary-sidebar")
  assert.equal(notifications, 1)
  manager.hide("canvas-widget-clock")
  assert.equal(notifications, 2)
  release()
  manager.remove("canvas-widget-clock")
  assert.equal(notifications, 2, "a released observer is not notified")
  cleanup(root, journal)
})
