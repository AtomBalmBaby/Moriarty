import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkClassicComposition } from "../../extension/ui-framework/classic-composition"
import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetManager } from "../../extension/ui-framework/widget-manager"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"
import {
  classicBoundHistory,
  classicManualScrollAway,
  classicReturnToLatest,
  classicScrollTarget,
  followingClassicViewport
} from "../../webview/classic-viewport"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage11-"))

function fixture(name: string) {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: name, flushIntervalMs: 1, batchSize: 128 })
  const registry = new UiFrameworkWidgetRegistry()
  const runtime = new UiFrameworkWidgetRuntime(journal, registry)
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  const composition = new UiFrameworkClassicComposition(journal, runtime, registry, manager, { workSessionId: name, historyLimit: 500 })
  return { root, pipeline, journal, registry, runtime, manager, composition }
}

function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

test("Stage 11 Classic registers all framework widget types", () => {
  const fixtureData = fixture("stage11-types")
  const snapshot = fixtureData.composition.compose()
  assert.ok(fixtureData.registry.type("classic-conversation"))
  assert.ok(fixtureData.registry.type("classic-composer"))
  assert.ok(fixtureData.registry.type("classic-live-status"))
  assert.ok(fixtureData.registry.type("classic-todo"))
  assert.equal(snapshot.events.length, 0)
  fixtureData.composition.dispose()
  cleanup(fixtureData.root, fixtureData.journal)
})

test("Stage 11 Classic uses one following viewport authority and manual suspension", () => {
  const geometry = { scrollTop: 100, scrollHeight: 1000, clientHeight: 300, subjectBottom: 390 }
  assert.equal(classicScrollTarget(geometry, followingClassicViewport), 100)
  assert.deepEqual(classicManualScrollAway(), { following: false, locked: false })
  const suspended = classicManualScrollAway()
  assert.equal(classicScrollTarget(geometry, suspended), 100)
  assert.deepEqual(classicReturnToLatest(), { following: true, locked: true })
})

test("Stage 11 Classic reserves growth room only in following state", () => {
  const geometry = { scrollTop: 100, scrollHeight: 1000, clientHeight: 300, subjectBottom: 700 }
  const target = classicScrollTarget(geometry, followingClassicViewport)
  assert.ok(target >= 432)
  assert.equal(classicScrollTarget(geometry, classicReturnToLatest()), 700)
})

test("Stage 11 Classic keeps bounded incremental history", () => {
  const history = Array.from({ length: 1200 }, (_, index) => index)
  const bounded = classicBoundHistory(history, 500)
  assert.equal(bounded.length, 500)
  assert.equal(bounded[0], 700)
  assert.equal(bounded[499], 1199)
})

test("Stage 11 Classic composes and reattaches without duplicate mounts", () => {
  const fixtureData = fixture("stage11-reattach")
  fixtureData.composition.compose()
  const snapshot = fixtureData.composition.compose()
  assert.equal(snapshot.conversation.lifecycle, "mounted")
  assert.equal(snapshot.composer.lifecycle, "mounted")
  assert.equal(snapshot.status.lifecycle, "mounted")
  assert.equal(snapshot.todo.lifecycle, "mounted")
  fixtureData.composition.dispose()
  cleanup(fixtureData.root, fixtureData.journal)
})

test("Stage 11 real recording remains available to resource and incremental workloads", () => {
  const recordingPath = path.resolve(process.cwd(), "moriarty-agent-bench-recording.json")
  assert.ok(fs.existsSync(recordingPath))
  const recording = JSON.parse(fs.readFileSync(recordingPath, "utf8")) as { retainedEvents?: unknown[] }
  assert.ok(Array.isArray(recording.retainedEvents) || fs.statSync(recordingPath).size > 30_000_000)
})
