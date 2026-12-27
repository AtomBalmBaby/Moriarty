import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetManager } from "../../extension/ui-framework/widget-manager"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage9-"))
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(name: string) {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: name, flushIntervalMs: 1 })
  const registry = new UiFrameworkWidgetRegistry()
  const runtime = new UiFrameworkWidgetRuntime(journal, registry)
  return { root, pipeline, journal, registry, runtime }
}

function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

test("Stage 9 move preserves the logical instance, binding and subscription count", async () => {
  const { root, pipeline, journal, registry, runtime } = fixture("stage9-move")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage9-move", parameters: {} })
  runtime.mount("bench")
  runtime.pin("bench", "object-a", "tool.fixture")
  let deliveries = 0
  const unsubscribe = runtime.subscribe("bench", () => deliveries++, { kind: "events", source: "live" })
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  manager.layoutsSnapshot()
  const before = runtime.state("bench")
  const moved = manager.move("bench", "editor-area")
  pipeline.publish({ source: "live", category: "tool.fixture", role: "notification", payload: { n: 1 } })
  await wait()
  const after = runtime.state("bench")
  assert.equal(moved.canvas, "editor-area")
  assert.equal(after.binding?.objectId, before.binding?.objectId)
  assert.equal(after.subscriptionCount, before.subscriptionCount)
  assert.ok(deliveries >= 1)
  unsubscribe()
  cleanup(root, journal)
})

test("Stage 9 clone has independent presentation and shared read-only runtime backend", () => {
  const { root, journal, registry, runtime } = fixture("stage9-clone")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage9-clone", parameters: {} })
  runtime.mount("bench")
  runtime.follow("bench", "object-a")
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  manager.create("unused", "widget-one", "lower-panel")
  const layout = manager.setPresentation("unused", { zoom: 1 })
  assert.equal(layout.presentation.zoom, 1)
  const clone = manager.clone("unused", "unused-clone")
  assert.equal(clone.presentation.zoom, 1)
  manager.setPresentation("unused", { zoom: 2 })
  assert.equal(manager.layout("unused-clone").presentation.zoom, 1)
  assert.equal(runtime.state("unused-clone").binding?.objectId ?? null, null)
  cleanup(root, journal)
})

test("Stage 9 failed move and reload leave the original layout and runtime binding intact", () => {
  const { root, journal, registry, runtime } = fixture("stage9-failure")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage9-failure", parameters: {} })
  runtime.mount("bench")
  runtime.inspect("bench", "object-a", "tool.fixture")
  let persisted: unknown = [{ instanceId: "bench", canvas: "lower-panel", visible: true, presentation: { zoom: 1 } }]
  const manager = new UiFrameworkWidgetManager(runtime, registry, {
    move: () => false
  }, {
    read: () => persisted,
    write: (layout) => { persisted = layout }
  })
  const before = runtime.state("bench")
  const moved = manager.move("bench", "editor-area")
  assert.equal(moved.canvas, "lower-panel")
  assert.equal(runtime.state("bench").binding?.objectId, before.binding?.objectId)
  manager.restoreLayout()
  assert.equal(manager.layout("bench").canvas, "lower-panel")
  assert.equal(runtime.state("bench").binding?.objectId, "object-a")
  cleanup(root, journal)
})
test("Stage 9 layout restoration does not dispatch live requests", () => {
  const { root, pipeline, journal, registry, runtime } = fixture("stage9-restoration")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage9-restoration", parameters: {} })
  runtime.mount("bench")
  const before = journal.events(100).length
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  manager.reset("bench")
  manager.hide("bench")
  manager.restoreLayout()
  assert.equal(journal.events(100).length, before)
  assert.equal(pipeline.metrics().publishedCount, 0)
  cleanup(root, journal)
})
test("Stage 9 native resize/reopen remains independent and no live source changes", () => {
  const { root, journal, registry, runtime } = fixture("stage9-resize")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage9-resize", parameters: {} })
  runtime.mount("bench")
  runtime.pin("bench", "object-a")
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  manager.hide("bench")
  assert.equal(manager.layout("bench").visible, false)
  manager.reopen("bench")
  assert.equal(manager.layout("bench").visible, true)
  assert.equal(runtime.state("bench").binding?.objectId, "object-a")
  cleanup(root, journal)
})

test("Stage 11 secondary sidebar is supported and floating remains unavailable", () => {
  const { root, journal, registry, runtime } = fixture("stage11-secondary")
  registry.registerInstance({ id: "bench", typeId: "widget-one", workSessionId: "stage11-secondary", parameters: {} })
  runtime.mount("bench")
  const manager = new UiFrameworkWidgetManager(runtime, registry)
  const capabilities = manager.capabilities()
  assert.equal(capabilities.lowerPanel, true)
  assert.equal(capabilities.editorArea, true)
  assert.equal(capabilities.secondarySidebar, true)
  assert.equal(capabilities.floating, false)
  assert.throws(() => manager.move("bench", "floating"), /unavailable|unsupported/)
  assert.equal(manager.move("bench", "secondary-sidebar").canvas, "secondary-sidebar")
  cleanup(root, journal)
})
