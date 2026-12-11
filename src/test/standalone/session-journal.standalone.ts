import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage5-"))

test("Stage 5 captures pipeline activity with zero presentation subscribers", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage5-zero-widget")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-zero-widget", flushIntervalMs: 1 })
  pipeline.publish({ source: "live", category: "inference.reasoning", role: "fragment", lifecycle: "created", operationId: "op-zero", producerId: "reason:op-zero", payload: { text: "thinking" } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const metrics = journal.metrics()
  assert.equal(metrics.eventCount, 1)
  assert.equal(metrics.blobCount, 1)
  assert.equal(journal.blobs()[0]?.foreground, true)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 interleaves background output and records terminal lifecycle truth", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage5-interleaved")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-interleaved", flushIntervalMs: 1 })
  pipeline.publish({ source: "live", category: "managed-command.output", role: "fragment", lifecycle: "updated", executionId: "exec-bg", payload: { stdout: "one" } })
  pipeline.publish({ source: "live", category: "inference.reasoning", role: "fragment", lifecycle: "updated", operationId: "op-fg", payload: { text: "foreground" } })
  pipeline.publish({ source: "live", category: "managed-command.output", role: "fragment", lifecycle: "cancelled", executionId: "exec-bg", payload: { stdout: "cancelled" } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const blobs = journal.blobs()
  assert.equal(blobs.find((blob) => blob.executionId === "exec-bg")?.state, "cancelled")
  assert.ok(blobs.find((blob) => blob.operationId === "op-fg")?.foreground)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 recovery marks active blobs interrupted and never replays mutations", async () => {
  const root = scratch()
  const workSessionId = "stage5-recovery"
  const pipeline = new UiFrameworkPipeline(workSessionId)
  const first = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId, flushIntervalMs: 1 })
  pipeline.publish({ source: "live", category: "tool.execution", role: "lifecycle", lifecycle: "created", operationId: "op-tool", invocationId: "invoke-tool", payload: { args: { path: "a.ts" } } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  first.close()

  const reopened = new WidgetZeroSessionJournal(new UiFrameworkPipeline(workSessionId), { databaseDirectory: root, workSessionId, flushIntervalMs: 1 })
  const tool = reopened.blobs().find((blob) => blob.operationId === "op-tool")
  assert.equal(tool?.state, "interrupted")
  assert.equal(reopened.metrics().recoveryInterruptedBlobCount, 1)
  reopened.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 sustained 10,000-event benchmark reports throughput and resource growth", () => {
  const root = scratch()
  const journal = new WidgetZeroSessionJournal(new UiFrameworkPipeline("stage5-benchmark"), { databaseDirectory: root, workSessionId: "stage5-benchmark", maxPendingEvents: 4096 })
  const result = journal.benchmark(10_000, 128)
  assert.equal(result.eventCount, 10_000)
  assert.ok(result.elapsedMs >= 0)
  assert.ok(result.throughputPerSecond > 0)
  assert.ok(result.databaseBytes > 0)
  assert.ok(result.processHeapUsedBytes > 0)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 source isolation and unknown categories remain retainable", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage5-sources")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-sources", flushIntervalMs: 1 })
  for (const source of ["live", "history", "replay", "synthetic"] as const) {
    pipeline.publish({ source, category: `future.category.${source}`, role: "notification", payload: { source } })
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(journal.metrics().eventCount, 4)
  assert.equal(journal.blobs().length, 4)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})
