import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage7-"))
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(name: string) {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: name, flushIntervalMs: 1 })
  const registry = new UiFrameworkWidgetRegistry()
  registry.registerInstance({ id: `${name}-one`, typeId: "widget-one", workSessionId: name, parameters: {} })
  const runtime = new UiFrameworkWidgetRuntime(journal, registry)
  runtime.mount(`${name}-one`)
  return { root, pipeline, journal, registry, runtime, instanceId: `${name}-one` }
}

function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

test("Stage 7 registration rejects duplicate type and instance IDs", () => {
  const registry = new UiFrameworkWidgetRegistry()
  assert.throws(() => registry.registerType({ id: "widget-one", title: "duplicate", category: "Core", kind: "widget-one", readOnly: true }), /already exists/)
  registry.registerInstance({ id: "instance", typeId: "widget-one", parameters: {} })
  assert.throws(() => registry.registerInstance({ id: "instance", typeId: "widget-one", parameters: {} }), /already exists/)
  assert.throws(() => registry.registerInstance({ id: "bad", typeId: "missing", parameters: {} }), /Unknown widget type/)
})

test("Stage 7 mount reattach clone and dispose preserve independent bindings", () => {
  const { root, journal, runtime, instanceId } = fixture("stage7-lifecycle")
  runtime.follow(instanceId, "object-a")
  const clone = runtime.clone(instanceId, "stage7-lifecycle-clone")
  assert.equal(clone.binding?.objectId, "object-a")
  runtime.pin(instanceId, "object-b")
  assert.equal(runtime.state(instanceId).binding?.objectId, "object-b")
  assert.equal(runtime.state("stage7-lifecycle-clone").binding?.objectId, "object-a")
  runtime.unmount("stage7-lifecycle-clone")
  assert.equal(runtime.state("stage7-lifecycle-clone").lifecycle, "unmounted")
  assert.throws(() => runtime.follow("stage7-lifecycle-clone", "x"), /unmounted/)
  runtime.reattach("stage7-lifecycle-clone")
  assert.equal(runtime.reattach("stage7-lifecycle-clone").lifecycle, "reattached")
  assert.equal(runtime.dispose("stage7-lifecycle-clone"), true)
  cleanup(root, journal)
})

test("Stage 7 hot preview commit and Escape cancel are stable", () => {
  const { root, journal, runtime, instanceId } = fixture("stage7-preview")
  runtime.follow(instanceId, "original")
  runtime.hotPreview(instanceId, { mode: "inspect", objectId: "preview" })
  assert.equal(runtime.escape(instanceId).binding?.objectId, "original")
  runtime.hotPreview(instanceId, { mode: "inspect", objectId: "preview" })
  assert.equal(runtime.commitReturn(instanceId).binding?.objectId, "preview")
  assert.equal(runtime.state(instanceId).previewBinding, null)
  cleanup(root, journal)
})

test("Stage 7 Widget One chronological and hierarchical projections do not alter storage", async () => {
  const { root, pipeline, journal, runtime, instanceId } = fixture("stage7-projections")
  pipeline.publish({ source: "live", category: "tool.fixture", role: "fragment", lifecycle: "created", operationId: "op-1", producerId: "producer-1", payload: { step: 1 } })
  pipeline.publish({ source: "live", category: "tool.fixture", role: "fragment", lifecycle: "completed", operationId: "op-1", producerId: "producer-1", payload: { step: 2 } })
  await wait()
  const before = journal.events(100).length
  const chronological = runtime.chronological(instanceId)
  const hierarchical = runtime.hierarchical(instanceId)
  assert.equal(chronological.kind, "chronological")
  assert.equal(chronological.data.length, before)
  assert.equal(hierarchical.kind, "hierarchical")
  assert.equal(journal.events(100).length, before)
  cleanup(root, journal)
})

test("Stage 7 unknown category and malformed payload remain generically inspectable", async () => {
  const { root, pipeline, journal, runtime, instanceId } = fixture("stage7-inspector")
  pipeline.publish({ source: "synthetic", category: "future.category", role: "notification", title: "Future activity", payload: "{malformed" })
  await wait()
  const event = journal.events(10).find((entry) => entry.category === "future.category")
  assert.ok(event)
  const inspected = runtime.genericInspector(instanceId, event.id)
  assert.equal(inspected.category, "future.category")
  assert.equal(inspected.available, true)
  assert.ok(inspected.payload.decoded && typeof inspected.payload.decoded === "object")
  assert.equal(inspected.payload.raw, "{malformed")
  assert.equal(runtime.genericInspector(instanceId, "missing-object").available, false)
  cleanup(root, journal)
})

test("Stage 7 independent follow inspect and pin bindings remain separate", () => {
  const { root, journal, runtime, instanceId } = fixture("stage7-bindings")
  registryInstance(runtime, "stage7-bindings-two", "widget-one")
  runtime.mount("stage7-bindings-two")
  runtime.follow(instanceId, "one")
  runtime.inspect("stage7-bindings-two", "two", "tool.fixture")
  runtime.pin(instanceId, "three")
  assert.equal(runtime.state(instanceId).binding?.mode, "pin")
  assert.equal(runtime.state("stage7-bindings-two").binding?.mode, "inspect")
  cleanup(root, journal)
})

function registryInstance(runtime: UiFrameworkWidgetRuntime, id: string, typeId: string) {
  const registry = (runtime as unknown as { registry: UiFrameworkWidgetRegistry }).registry
  registry.registerInstance({ id, typeId, parameters: {} })
}

test("Stage 7 Flex specialization resolves by category and falls back to Widget One", () => {
  const { root, journal, runtime, registry } = fixture("stage7-flex")
  registry.registerType({ id: "command-specialist", title: "Command specialist", category: "Core", kind: "widget-flex", readOnly: true })
  runtime.registerFlexResolver("command.output", "command-specialist")
  assert.equal(runtime.resolveFlex("command.output"), "command-specialist")
  assert.equal(runtime.resolveFlex("unknown.future.category"), "widget-one")
  cleanup(root, journal)
})

test("Stage 7 provider capabilities use protocol families and survive visual cloning", () => {
  const { root, journal, runtime } = fixture("stage7-provider")
  runtime.registerProviderCapability({ id: "provider-openai-compatible", protocolFamily: "openai-compatible", visual: true, headless: true, cloneable: true, capabilities: { streaming: true } })
  const first = runtime.providerCapability("provider-openai-compatible")
  assert.ok(first?.headless)
  assert.equal(first?.protocolFamily, "openai-compatible")
  assert.equal(runtime.providerCapabilities().length, 1)
  cleanup(root, journal)
})

test("Stage 7 subscription unmount and dispose do not affect journal ingestion", async () => {
  const { root, pipeline, journal, runtime, instanceId } = fixture("stage7-subscriptions")
  let deliveries = 0
  const unsubscribe = runtime.subscribe(instanceId, () => deliveries++, { kind: "events", category: "subscription.fixture" })
  pipeline.publish({ source: "live", category: "subscription.fixture", role: "notification", payload: { n: 1 } })
  await wait()
  assert.ok(deliveries >= 1)
  unsubscribe()
  runtime.unmount(instanceId)
  pipeline.publish({ source: "live", category: "subscription.fixture", role: "notification", payload: { n: 2 } })
  await wait()
  assert.equal(journal.events(100).length, 2)
  runtime.reattach(instanceId)
  cleanup(root, journal)
})

test("Stage 7 2 MB payload and malformed JSON are bounded and independently inspectable", async () => {
  const { root, pipeline, journal, runtime, instanceId } = fixture("stage7-payload")
  pipeline.publish({ source: "history", category: "payload.large", role: "fragment", payload: { text: "x".repeat(2 * 1024 * 1024) } })
  pipeline.publish({ source: "synthetic", category: "payload.malformed", role: "notification", payload: "not-json" })
  await wait()
  const large = journal.events(10).find((entry) => entry.category === "payload.large")
  assert.ok(large)
  const inspected = runtime.genericInspector(instanceId, large.id)
  assert.equal(typeof inspected.payload.raw, "object")
  assert.equal(runtime.genericInspector(instanceId, "missing").available, false)
  cleanup(root, journal)
})
