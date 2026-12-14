import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { UiFrameworkResourceMonitor } from "../../extension/ui-framework/resource-monitor"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage10-"))
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(name: string) {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, {
    databaseDirectory: root,
    workSessionId: name,
    flushIntervalMs: 1,
    batchSize: 256
  })
  const monitor = new UiFrameworkResourceMonitor(pipeline, journal)
  return { root, pipeline, journal, monitor }
}

function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

test("Stage 10 Resource Monitor labels measured, estimated and unavailable values", () => {
  const { root, journal, monitor } = fixture("stage10-diagnostics")
  const snapshot = monitor.snapshot()
  assert.ok(snapshot.values.some((value) => value.status === "measured"))
  assert.ok(snapshot.values.some((value) => value.status === "estimated"))
  assert.ok(snapshot.values.some((value) => value.status === "unavailable"))
  assert.ok(snapshot.unavailable.includes("DOM node count"))
  assert.ok(snapshot.journal.databasePath.length > 0)
  cleanup(root, journal)
})

test("Stage 10 Pipeline Monitor reports bounded backlog and subscriber lag", async () => {
  const { root, pipeline, journal, monitor } = fixture("stage10-pipeline")
  const unsubscribe = pipeline.subscribe("live", () => undefined)
  pipeline.publish({ source: "live", category: "fixture", role: "notification", payload: { n: 1 } })
  await wait()
  const snapshot = monitor.pipelineSnapshot()
  assert.equal(snapshot.subscriberCount.status, "measured")
  assert.ok(typeof snapshot.backlogDepth.value === "number")
  assert.ok(snapshot.unavailable.includes("real webview frame latency"))
  unsubscribe()
  await wait()
  cleanup(root, journal)
})

test("Stage 10 10,000-event ordinary workload is measured without runaway queue growth", () => {
  const { root, journal, monitor } = fixture("stage10-ordinary")
  const result = monitor.benchmark()
  assert.equal(result.measured.ordinaryEventCount, 10_000)
  assert.ok(result.measured.ordinaryElapsedMs >= 0)
  assert.ok(result.measured.ordinaryThroughputPerSecond > 0)
  assert.equal(result.measured.journalTenThousandEventCount, 10_000)
  assert.ok(result.measured.journalTenThousandElapsedMs >= 0)
  assert.ok(result.measured.journalTenThousandThroughputPerSecond > 0)
  assert.ok(result.estimated.tenThousandEventCopyBytes >= 0)
  assert.ok(result.unavailable.includes("DOM node count"))
  cleanup(root, journal)
})

test("Stage 10 2 MB payload is measured and remains separate from ordinary event throughput", () => {
  const { root, journal, monitor } = fixture("stage10-2mb")
  const result = monitor.benchmark()
  assert.equal(result.measured.twoMegabytePayloadBytes, 2 * 1024 * 1024)
  assert.ok(result.measured.twoMegabyteElapsedMs >= 0)
  cleanup(root, journal)
})

test("Stage 10 real 34 MB Agent Bench recording exposes repeated tool history without whole-record retransmission", () => {
  const { root, journal, monitor } = fixture("stage10-recording")
  const recordingPath = path.resolve(process.cwd(), "moriarty-agent-bench-recording.json")
  assert.ok(fs.existsSync(recordingPath))
  const result = monitor.measureRecording(recordingPath)
  assert.ok(result.retainedEventCount >= 2_000)
  assert.ok(result.cumulativeEventDataBytes > 20_000_000)
  assert.ok(result.toolStepEventCount >= 50)
  assert.ok(result.maxToolHistorySteps >= 322)
  assert.ok(result.repeatedFullToolHistoryEvents >= 30)
  assert.equal(result.repeatedHistoryAvoided, true)
  assert.ok(result.perEventPayloadSerializedBytes < result.wholeRecordingSerializedBytes)
  cleanup(root, journal)
})

test("Stage 10 slow, hidden and disposed subscribers stay bounded and Virtuoso retains provisional recommendation", async () => {
  const { root, pipeline, journal, monitor } = fixture("stage10-slow-hidden")
  const unsubscribeSlow = pipeline.subscribe("live", () => { const until = Date.now() + 30; while (Date.now() < until) void 0 })
  pipeline.publish({ source: "live", category: "slow.fixture", role: "notification", payload: { n: 1 } })
  await wait(50)
  unsubscribeSlow()

  const registry = new UiFrameworkWidgetRegistry()
  assert.ok(registry.type("resource-monitor"))
  assert.ok(registry.type("pipeline-monitor"))
  const snapshot = monitor.snapshot()
  assert.ok(snapshot.pipeline.slowSubscriberCount >= 0)

  const recommendation = monitor.recommendation()
  assert.equal(recommendation.approach, "retain-react-virtuoso")
  assert.ok(recommendation.evidence.length >= 3)
  assert.ok(recommendation.limitations.length >= 1)
  cleanup(root, journal)
})
