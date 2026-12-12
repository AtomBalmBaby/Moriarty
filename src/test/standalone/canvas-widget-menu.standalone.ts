import assert from "node:assert/strict"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import { CanvasWidgetMenu } from "../../webview/canvas-menu"

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const TYPES = [
  { id: "widget-one", title: "Widget One" },
  { id: "resource-monitor", title: "Resource Monitor" },
  { id: "clock", title: "Clock" }
]

/** jsdom host for the canvas menu, following the existing webview render pattern. */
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
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, createElement, createRoot }
}

const menuItems = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".moriarty-canvas-menu-item"))

test("the gear button opens and closes the canvas menu, and an outside click closes it", async () => {
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)
  root.render(createElement(CanvasWidgetMenu, { types: TYPES, onAddWidget: () => undefined }))
  await settle()

  const gear = container.querySelector(".moriarty-canvas-menu-gear")
  assert.ok(gear, "the canvas header should expose a gear button")
  assert.equal(gear.getAttribute("aria-expanded"), "false")
  assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "the menu starts closed")

  gear.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  assert.equal(gear.getAttribute("aria-expanded"), "true")
  const menu = container.querySelector(".moriarty-canvas-menu")
  assert.ok(menu, "clicking the gear opens the menu")

  window.document.body.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "clicking outside closes the menu")
  root.unmount()
  window.close()
})

test("the menu is a tree: Add widget expands to the widget list and selecting one adds it and closes the menu", async () => {
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)
  const added: string[] = []
  root.render(createElement(CanvasWidgetMenu, { types: TYPES, onAddWidget: (typeId) => added.push(typeId) }))
  await settle()

  container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  const topLevel = menuItems(container)
  assert.deepEqual(topLevel.map((item) => item.textContent), ["Add widget", "Layout"],
    "the top-level menu carries Add widget and Layout")

  topLevel[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  const expanded = menuItems(container)
  assert.equal(expanded[0].getAttribute("aria-expanded"), "true")
  assert.deepEqual(expanded.slice(1, 4).map((item) => item.textContent), ["Widget One", "Resource Monitor", "Clock"],
    "expanding Add widget shows every registered widget type under it")

  expanded[3].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  assert.deepEqual(added, ["clock"], "selecting a widget reports its type id upward")
  assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "selecting a widget closes the menu")
  root.unmount()
  window.close()
})

test("Layout expands to placeholder Import and Export entries that do nothing", async () => {
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)
  root.render(createElement(CanvasWidgetMenu, { types: TYPES, onAddWidget: () => undefined }))
  await settle()

  container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()
  const items = menuItems(container)
  items[1].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  await settle()

  const layoutItems = menuItems(container)
  assert.equal(layoutItems[1].getAttribute("aria-expanded"), "true", "the Layout branch expands")
  const placeholders = layoutItems.slice(2)
  assert.deepEqual(placeholders.map((item) => item.textContent), ["Import…", "Export…"],
    "Layout carries Import and Export placeholder options")
  assert.ok(placeholders.every((item) => item.hasAttribute("disabled")),
    "layout import/export are placeholders until implemented")
  root.unmount()
  window.close()
})