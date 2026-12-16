import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { sessionJournalDatabaseName, WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage5-"))

test("session journal opens when process.report is missing or returns undefined", () =>
{
  const root = scratch()
  try
{
    for (const missingMode of ["undefined-get-report", "absent-report"])
{
      const script = missingMode === "undefined-get-report"
        ? `
          process.report.getReport = () => undefined
          const { UiFrameworkPipeline } = require(process.argv[1])
          const { WidgetZeroSessionJournal } = require(process.argv[2])
          const pipeline = new UiFrameworkPipeline("stage5-missing-report")
          for (let activation = 0; activation < 2; activation++) {
            const journal = new WidgetZeroSessionJournal(pipeline, {
              databaseDirectory: process.argv[3],
              workSessionId: "stage5-missing-report-" + activation
            })
            journal.close()
          }
        `
        : `
          Object.defineProperty(process, "report", { configurable: true, writable: true, value: undefined })
          const { UiFrameworkPipeline } = require(process.argv[1])
          const { WidgetZeroSessionJournal } = require(process.argv[2])
          const pipeline = new UiFrameworkPipeline("stage5-missing-report")
          for (let activation = 0; activation < 2; activation++) {
            const journal = new WidgetZeroSessionJournal(pipeline, {
              databaseDirectory: process.argv[3],
              workSessionId: "stage5-missing-report-" + activation
            })
            journal.close()
          }
        `
      const result = spawnSync(process.execPath, [
        "-e",
        script,
        path.join(__dirname, "../../extension/ui-framework/pipeline.js"),
        path.join(__dirname, "../../extension/ui-framework/session-journal.js"),
        root
      ], { stdio: "pipe" })
      assert.equal(result.status, 0, `${missingMode}: ${result.stderr.toString()}`)
    }
    assert.ok(fs.existsSync(path.join(root, "session-stage5-missing-report-0.sqlite")))
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("session journal restores an absent process.report after binding throws", () =>
{
  const root = scratch()
  try
{
    const script = `
      Object.defineProperty(process, "report", { configurable: true, writable: true, value: undefined })
      const { openBetterSqlite } = require(process.argv[1])
      const before = process.report
      try {
        openBetterSqlite(process.argv[2], { nativeBinding: "/definitely/missing/better-sqlite.node" })
      } catch (error) {
        if (!(error instanceof Error)) throw error
      }
      if (process.report !== before) throw new Error("process.report was not restored")
    `
    const result = spawnSync(process.execPath, [
      "-e",
      script,
      path.join(__dirname, "../../common/better-sqlite.js"),
      path.join(root, "throw.sqlite")
    ], { stdio: "pipe" })
    assert.equal(result.status, 0, result.stderr.toString())
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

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
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(journal.metrics().eventCount, 4)
  assert.equal(journal.blobs().length, 4)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})
test("Stage 5 retains 2 MB and malformed payloads", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage5-payloads")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-payloads", flushIntervalMs: 1 })
  const benchmark = journal.benchmark(1, 2 * 1024 * 1024)
  pipeline.publish({ source: "live", category: "malformed.fixture", role: "notification", payload: { value: BigInt(42) } })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(benchmark.eventCount, 1)
  assert.equal(journal.events(10).length, 2)
  assert.ok(journal.metrics().databaseBytes > 2 * 1024 * 1024)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 committed history survives abrupt host termination", () => {
  const root = scratch()
  const script = `
    const fs = require('node:fs')
    const { UiFrameworkPipeline } = require(process.cwd() + '/out-test/extension/ui-framework/pipeline.js')
    const { WidgetZeroSessionJournal } = require(process.cwd() + '/out-test/extension/ui-framework/session-journal.js')
    const pipeline = new UiFrameworkPipeline('stage5-abrupt')
    const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: process.argv[1], workSessionId: 'stage5-abrupt', flushIntervalMs: 1 })
    pipeline.publish({ source: 'live', category: 'abrupt.fixture', role: 'fragment', lifecycle: 'created', operationId: 'op-abrupt', payload: { committed: true } })
    setTimeout(() => process.exit(0), 50)
  `
  const child = spawnSync(process.execPath, ["-e", script, root], { cwd: process.cwd(), encoding: "utf8" })
  assert.equal(child.status, 0, child.stderr)
  const pipeline = new UiFrameworkPipeline("stage5-abrupt")
  const reopened = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-abrupt", flushIntervalMs: 1 })
  assert.equal(reopened.events(10).length, 1)
  assert.equal(reopened.events(10)[0]?.category, "abrupt.fixture")
  assert.equal(reopened.blobs()[0]?.state, "interrupted")
  reopened.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 cleanup leaves permanent and unrelated storage untouched", () => {
  const root = scratch()
  const permanent = path.join(root, "project.sqlite")
  const unrelated = path.join(root, "unrelated.sqlite")
  fs.writeFileSync(permanent, "permanent")
  fs.writeFileSync(unrelated, "unrelated")
  const pipeline = new UiFrameworkPipeline("stage5-cleanup")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage5-cleanup", flushIntervalMs: 1 })
  pipeline.publish({ source: "synthetic", category: "cleanup.fixture", role: "notification", payload: { retained: true } })
  journal.close()
  assert.equal(fs.readFileSync(permanent, "utf8"), "permanent")
  assert.equal(fs.readFileSync(unrelated, "utf8"), "unrelated")
  assert.ok(fs.existsSync(path.join(root, sessionJournalDatabaseName("stage5-cleanup"))))
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 5 recovery performs no inference or live mutation", async () => {
  const root = scratch()
  const firstPipeline = new UiFrameworkPipeline("stage5-no-mutation")
  const first = new WidgetZeroSessionJournal(firstPipeline, { databaseDirectory: root, workSessionId: "stage5-no-mutation", flushIntervalMs: 1 })
  firstPipeline.publish({ source: "live", category: "tool.execution", role: "lifecycle", lifecycle: "created", operationId: "op-recovery", payload: {} })
  await new Promise((resolve) => setTimeout(resolve, 20))
  first.close()
  const reopenedPipeline = new UiFrameworkPipeline("stage5-no-mutation")
  const reopened = new WidgetZeroSessionJournal(reopenedPipeline, { databaseDirectory: root, workSessionId: "stage5-no-mutation", flushIntervalMs: 1 })
  assert.equal(reopenedPipeline.metrics().publishedCount, 0)
  assert.equal(reopenedPipeline.metrics().pendingRequestCount, 0)
  assert.equal(reopened.metrics().recoveryInterruptedBlobCount, 1)
  reopened.close()
  fs.rmSync(root, { recursive: true, force: true })
})
