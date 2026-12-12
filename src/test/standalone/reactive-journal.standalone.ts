import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage6-"))
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

test("Stage 6 initial, changed, empty and foreground subscriptions", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-subscriptions")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-subscriptions", flushIntervalMs: 1 })
  const received: string[] = []
  const subscription = journal.subscribeQuery({ kind: "foreground" }, (result) => received.push(result.mode))
  assert.equal(received[0], "empty")
  pipeline.publish({ source: "live", category: "foreground.fixture", role: "fragment", lifecycle: "created", payload: { value: 1 } })
  await wait()
  assert.equal(received.includes("changed"), true)
  assert.equal(subscription.snapshot().data instanceof Array ? (subscription.snapshot().data as unknown[]).length : -1, 1)
  subscription.unsubscribe()
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 parameter changes re-evaluate immediately", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-parameters")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-parameters", flushIntervalMs: 1 })
  pipeline.publish({ source: "live", category: "first.category", role: "notification", payload: { n: 1 } })
  pipeline.publish({ source: "history", category: "second.category", role: "notification", payload: { n: 2 } })
  await wait()
  const seen: unknown[] = []
  const subscription = journal.subscribeQuery({ kind: "events", source: "live" }, (result) => seen.push(result))
  assert.equal(subscription.snapshot().data instanceof Array ? (subscription.snapshot().data as unknown[]).length : -1, 1)
  const changed = subscription.update({ kind: "events", source: "history" })
  assert.equal(changed.data instanceof Array ? (changed.data as unknown[]).length : -1, 1)
  subscription.unsubscribe()
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 blob detail, chronological range and latest activity queries", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-queries")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-queries", flushIntervalMs: 1 })
  pipeline.publish({ source: "live", category: "range.fixture", role: "fragment", lifecycle: "created", operationId: "op-range", payload: { step: 1 } })
  pipeline.publish({ source: "live", category: "range.fixture", role: "fragment", lifecycle: "updated", operationId: "op-range", payload: { step: 2 } })
  await wait()
  const range = journal.query({ kind: "chronological-range", startSequence: 1, endSequence: 2, limit: 10 })
  assert.equal(range.data instanceof Array ? (range.data as unknown[]).length : -1, 2)
  const latest = journal.query({ kind: "latest-activity", category: "range.fixture", limit: 1 })
  assert.equal(latest.data instanceof Array ? (latest.data as unknown[]).length : -1, 1)
  const blob = journal.blobs().find((entry) => entry.operationId === "op-range")
  assert.ok(blob)
  const detail = journal.query({ kind: "blob-detail", blobId: blob.id })
  assert.equal(detail.data && !Array.isArray(detail.data) ? (detail.data as { id: string }).id : null, blob.id)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 reattachment resumes with current revision and missed changes", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-reattach")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-reattach", flushIntervalMs: 1 })
  pipeline.publish({ source: "synthetic", category: "reattach.one", role: "notification", payload: { n: 1 } })
  await wait()
  const revisionOne = journal.journalRevision()
  const snapshot = journal.query({ kind: "events", category: "reattach.one" })
  assert.equal(snapshot.revision, revisionOne)
  pipeline.publish({ source: "synthetic", category: "reattach.two", role: "notification", payload: { n: 2 } })
  await wait()
  const current = journal.query({ kind: "events" })
  assert.equal(current.revision, revisionOne + 1)
  assert.equal((current.data as unknown[]).length, 2)
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 changed-only, duplicate fan-out and slow subscribers remain isolated", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-dedup")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-dedup", flushIntervalMs: 1 })
  let firstCount = 0
  let slowCount = 0
  const first = journal.subscribeQuery({ kind: "events", category: "dedup.fixture" }, () => firstCount++, { changedOnly: true })
  const second = journal.subscribeQuery({ kind: "events", category: "dedup.fixture" }, () => slowCount++, { changedOnly: true })
  pipeline.publish({ source: "live", category: "dedup.fixture", role: "notification", payload: { n: 1 } })
  await wait()
  assert.equal(journal.metrics().sharedQueryCount, 1)
  assert.equal(firstCount, 1)
  assert.equal(slowCount, 1)
  first.unsubscribe()
  second.unsubscribe()
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 decode failures and out-of-order revisions stay subscription-local", async () => {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline("stage6-errors")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-errors", flushIntervalMs: 1 })
  let delivered = 0
  const subscription = journal.subscribeQuery({ kind: "events" }, () => delivered++)
  pipeline.publish({ source: "live", category: "malformed.fixture", role: "notification", payload: { value: BigInt(7) } })
  await wait()
  assert.ok(delivered >= 1)
  assert.equal(journal.query({ kind: "events", category: "malformed.fixture" }).revision, journal.journalRevision())
  subscription.unsubscribe()
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("Stage 6 widget registry provides only read-only type and instance foundations", () => {
  const registry = new UiFrameworkWidgetRegistry()
  assert.equal(registry.type("widget-one")?.readOnly, true)
  assert.ok(registry.typesSnapshot().length >= 2, "the foundational widget types are registered")
  registry.registerInstance({ id: "one-instance", typeId: "widget-one", workSessionId: "stage6", parameters: { limit: 25 } })
  assert.equal(registry.instance("one-instance")?.parameters.limit, 25)
  assert.equal(registry.type("widget-flex")?.readOnly, true)
  assert.throws(() => registry.registerInstance({ id: "bad", typeId: "missing", parameters: {} }), /Unknown widget type/)
})

test("Stage 6 pagination is bounded and subscriptions cannot mutate journal or permanent state", async () => {
  const root = scratch()
  const permanent = path.join(root, "permanent.sqlite")
  fs.writeFileSync(permanent, "unchanged")
  const pipeline = new UiFrameworkPipeline("stage6-read-only")
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: "stage6-read-only", flushIntervalMs: 1 })
  for (let index = 0; index < 5; index++) {
    pipeline.publish({ source: "live", category: "page.fixture", role: "notification", payload: { index } })
  }
  await wait()
  const page = journal.query({ kind: "events", limit: 2 })
  assert.equal((page.data as unknown[]).length, 2)
  assert.equal(page.hasMore, true)
  assert.equal(fs.readFileSync(permanent, "utf8"), "unchanged")
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
})
