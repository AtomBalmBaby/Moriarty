import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetManager } from "../../extension/ui-framework/widget-manager"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"
import { widgetRendererFor } from "../../webview/widget-renderers"
import { ClockWidget, formatClockTime } from "../../webview/widgets/clock"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-clock-"))
const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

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

/** jsdom host with tracked interval timers, following the existing webview render pattern. */
const startDom = async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  })
  const { window } = dom
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!(name in globalThis)) {
      Object.defineProperty(globalThis, name, { value: Reflect.get(window, name), configurable: true, writable: true })
    }
  }
  const timers = { intervals: 0, cleared: 0 }
  const nativeSetInterval = window.setInterval.bind(window)
  const nativeClearInterval = window.clearInterval.bind(window)
  window.setInterval = ((handler: () => void, ms?: number) => {
    timers.intervals += 1
    return nativeSetInterval(handler, ms)
  }) as unknown as typeof window.setInterval
  window.clearInterval = ((id: number) => {
    timers.cleared += 1
    nativeClearInterval(id)
  }) as unknown as typeof window.clearInterval
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, timers, createElement, createRoot }
}

test("the clock format is 24-hour zero-padded HH:mm:ss", () => {
  assert.equal(formatClockTime(new Date(2026, 0, 2, 0, 0, 0)), "00:00:00")
  assert.equal(formatClockTime(new Date(2026, 0, 2, 9, 5, 3)), "09:05:03")
  assert.equal(formatClockTime(new Date(2026, 0, 2, 13, 42, 7)), "13:42:07")
  assert.equal(formatClockTime(new Date(2026, 0, 2, 23, 59, 59)), "23:59:59")
})

test("the clock widget type is registered through the existing widget registry", () => {
  const clock = new UiFrameworkWidgetRegistry().type("clock")
  assert.ok(clock, "the clock widget type should be registered")
  assert.equal(clock.title, "Clock")
  assert.equal(clock.kind, "custom")
  assert.equal(clock.readOnly, true)
})

test("widget discovery exposes id/title/category metadata the canvas menu can render", () => {
  const { root, journal, registry, runtime } = fixture("clock-discovery")
  const manager = new UiFrameworkWidgetManager(runtime, registry, {}, { read: () => [], write: () => undefined })
  const types = manager.discovery().types
  const clock = types.find((type) => type.id === "clock")
  assert.ok(clock, "the discovered types should include the clock id")
  assert.equal(clock.title, "Clock", "discovered types should carry their title for the menu")
  assert.equal(clock.category, "Utilities", "discovered types should carry their registry category")
  assert.ok(types.every((type) => typeof type.id === "string" && type.id.length > 0 && typeof type.title === "string" && type.title.length > 0 && typeof type.category === "string" && type.category.length > 0),
    "no discovered type may expose an empty id, title or category")
  cleanup(root, journal)
})

test("widget renderers dispatch the clock type id and leave other types to the placeholder", () => {
  assert.ok(widgetRendererFor("clock"), "the clock type should have a canvas renderer")
  assert.equal(widgetRendererFor("widget-one"), undefined)
  assert.equal(widgetRendererFor("unregistered"), undefined)
})

test("clock instances are independent across all four canvases; removal releases only the removed instance", () => {
  const { root, journal, registry, runtime } = fixture("clock-canvas")
  let persisted: unknown = []
  const manager = new UiFrameworkWidgetManager(runtime, registry, {}, {
    read: () => persisted,
    write: (layout) => {
      persisted = layout
    }
  })
  manager.create("clock-a", "clock", "primary-sidebar")
  manager.create("clock-b", "clock", "secondary-sidebar")
  manager.create("clock-c", "clock", "editor-area")
  manager.create("clock-d", "clock", "lower-panel")
  assert.equal(manager.typeId("clock-a"), "clock")
  for (const id of ["clock-a", "clock-b", "clock-c", "clock-d"]) {
    const state = runtime.state(id)
    assert.equal(state.lifecycle, "mounted")
    assert.equal(state.typeId, "clock")
  }
  assert.equal(manager.remove("clock-a"), true)
  assert.throws(() => runtime.state("clock-a"), /not mounted/)
  assert.equal(registry.instance("clock-a"), undefined)
  assert.equal(runtime.state("clock-b").lifecycle, "mounted")
  assert.equal(runtime.state("clock-c").lifecycle, "mounted")
  assert.equal(runtime.state("clock-d").lifecycle, "mounted")
  manager.create("clock-a", "clock", "primary-sidebar")
  assert.equal(runtime.state("clock-a").lifecycle, "mounted")
  const stored = persisted as Array<{ instanceId: string; canvas: string }>
  assert.ok(stored.some((entry) => entry.instanceId === "clock-b" && entry.canvas === "secondary-sidebar"))
  const restored = new UiFrameworkWidgetManager(runtime, registry, {}, {
    read: () => persisted,
    write: () => undefined
  })
  assert.equal(restored.layout("clock-a").canvas, "primary-sidebar")
  assert.equal(restored.layout("clock-b").canvas, "secondary-sidebar")
  assert.equal(restored.typeId("clock-b"), "clock")
  cleanup(root, journal)
})

test("clock widgets render live local time, support multiple instances and release timers on removal", async () => {
  const { window, timers, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)
  const readTimes = () =>
    Array.from(container.querySelectorAll(".moriarty-clock-time")).map((node) => node.textContent ?? "")

  root.render(createElement(ClockWidget, { instanceId: "clock-1" }))
  await settle()
  const [initial] = readTimes()
  assert.match(initial ?? "", /^\d{2}:\d{2}:\d{2}$/, "the clock should render 24-hour HH:mm:ss")
  assert.equal(timers.intervals, 1, "one clock instance owns one timer")
  await settle(1_200)
  const [updated] = readTimes()
  assert.match(updated ?? "", /^\d{2}:\d{2}:\d{2}$/)
  assert.notEqual(updated, initial, "the clock should advance once per second")

  root.render(
    createElement(
      "div",
      null,
      createElement(ClockWidget, { key: "clock-1", instanceId: "clock-1" }),
      createElement(ClockWidget, { key: "clock-2", instanceId: "clock-2" })
    )
  )
  await settle()
  assert.equal(container.querySelectorAll(".moriarty-clock").length, 2, "two independent clock instances should render")
  assert.equal(timers.intervals, 3, "each instance owns its own timer")
  assert.equal(timers.cleared, 1, "replacing the single clock releases its timer")

  root.render(
    createElement("div", null, createElement(ClockWidget, { key: "clock-1", instanceId: "clock-1" }))
  )
  await settle()
  assert.equal(container.querySelectorAll(".moriarty-clock").length, 1, "one clock instance should remain")
  assert.equal(timers.cleared, 2, "removing one clock releases its timer")
  assert.equal(timers.intervals, 3)
  const [remaining] = readTimes()
  await settle(1_200)
  const [stillRunning] = readTimes()
  assert.notEqual(stillRunning, remaining, "the remaining clock keeps updating after another instance is removed")

  root.unmount()
  await settle()
  assert.equal(timers.cleared, timers.intervals, "disposal clears every remaining timer")
  window.close()
})