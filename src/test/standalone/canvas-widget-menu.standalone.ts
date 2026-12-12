import assert from "node:assert/strict"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import { MORIARTY_CANVAS_STYLES } from "../../extension/webview/canvas-styles"
import { CanvasWidgetMenu } from "../../webview/canvas-menu"

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const TYPES = [
  { id: "widget-one", title: "Widget One", category: "Core" },
  { id: "resource-monitor", title: "Resource Monitor", category: "Diagnostics" },
  { id: "clock", title: "Clock", category: "Utilities" }
]

const startDom = async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  })
  const { window } = dom
  const addedGlobals: string[] = []
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!(name in globalThis)) {
      addedGlobals.push(name)
      Object.defineProperty(globalThis, name, {
        value: Reflect.get(window, name),
        configurable: true,
        writable: true
      })
    }
  }
  const restoreGlobals = () => {
    for (const name of addedGlobals) {
      if (Object.prototype.hasOwnProperty.call(globalThis, name)) {
        delete (globalThis as unknown as Record<string, unknown>)[name]
      }
    }
  }
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, createElement, createRoot, restoreGlobals }
}

const withRenderedMenu = async (
  run: (fixture: {
    window: JSDOM["window"]
    container: HTMLElement
  }) => void | Promise<void>,
  onAddWidget: (typeId: string) => void = () => undefined
) => {
  const { window, createElement, createRoot, restoreGlobals } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)
  root.render(createElement(CanvasWidgetMenu, { types: TYPES, onAddWidget }))
  await settle()
  try {
    await run({ window, container })
  } finally {
    root.unmount()
    await settle(0)
    window.close()
    restoreGlobals()
  }
}

const menuRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".moriarty-canvas-menu-row"))

test("the gear trigger uses the VS Code settings cogwheel and toggles the popup", async () => {
  await withRenderedMenu(async ({ window, container }) => {
    const gear = container.querySelector(".moriarty-canvas-menu-gear")
    assert.ok(gear, "the canvas header should expose a settings trigger")
    assert.ok(gear?.querySelector(".codicon-settings-gear"), "the trigger should use the VS Code settings-gear cogwheel codicon, not the adjustment-sliders glyph")
    assert.equal(gear?.getAttribute("aria-haspopup"), "menu")
    assert.equal(gear?.getAttribute("aria-expanded"), "false")
    assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "the menu starts closed")

    gear?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    assert.equal(gear.getAttribute("aria-expanded"), "true")
    assert.ok(container.querySelector("ul.moriarty-canvas-menu[role='menu']"), "clicking the gear opens a real menu list")

    window.document.body.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "clicking outside dismisses the menu")
  })
})

test("Escape dismisses the open menu and returns focus to the gear", async () => {
  await withRenderedMenu(async ({ window, container }) => {
    container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    assert.ok(container.querySelector(".moriarty-canvas-menu"), "the menu is open")

    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await settle()
    assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "Escape dismisses the menu")
    const gear = container.querySelector(".moriarty-canvas-menu-gear")
    assert.equal(window.document.activeElement === gear, true, "focus returns to the trigger")
  })
})

test("the menu is hierarchical: chevron branches, registry category groups, consistent indentation", async () => {
  const added: string[] = []
  await withRenderedMenu(async ({ window, container }) => {
    container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()

    const topLevel = menuRows(container)
    assert.deepEqual(topLevel.map((row) => row.textContent), ["Add widget", "Layout"],
      "the menu carries two full-width branch rows")
    assert.ok(topLevel[0].querySelector(".codicon-chevron-right"), "a collapsed branch shows the right chevron")
    assert.equal(topLevel[0].getAttribute("aria-haspopup"), "true")

    topLevel[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    const expandedRows = menuRows(container)
    assert.equal(expandedRows[0].getAttribute("aria-expanded"), "true", "the Add widget branch expands")
    assert.ok(expandedRows[0].querySelector(".codicon-chevron-down"), "an expanded branch shows the down chevron")

    const categories = Array.from(container.querySelectorAll(".moriarty-canvas-menu-category"))
    assert.deepEqual(categories.map((header) => header.textContent), ["Core", "Diagnostics", "Utilities"],
      "widget categories come from registry metadata, in registration order")

    const leaves = expandedRows.slice(1, 4)
    assert.deepEqual(leaves.map((row) => row.textContent), ["Widget One", "Resource Monitor", "Clock"],
      "expanding Add widget shows every registered widget leaf")
    assert.ok(leaves.every((row) => row.classList.contains("moriarty-canvas-menu-depth-2")),
      "child rows share one consistent indentation step")

    leaves[2].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    assert.deepEqual(added, ["clock"], "selecting a widget leaf reports its type id upward")
    assert.equal(container.querySelector(".moriarty-canvas-menu"), null, "selecting a widget dismisses the menu")
  }, (typeId) => added.push(typeId))
})

test("arrow keys move through rows and expand or collapse a branch", async () => {
  await withRenderedMenu(async ({ window, container }) => {
    container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    const menu = container.querySelector(".moriarty-canvas-menu")
    assert.ok(menu)
    assert.equal(window.document.activeElement?.textContent, "Add widget", "opening focuses the first row")

    menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    await settle()
    assert.equal(menuRows(container)[0].getAttribute("aria-expanded"), "true", "ArrowRight expands the focused branch")

    menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    await settle()
    assert.equal(window.document.activeElement?.textContent, "Widget One", "ArrowDown moves to the next row")

    menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
    await settle()
    assert.equal(window.document.activeElement?.textContent, "Add widget", "ArrowUp returns to the previous row")
  })
})

test("Layout carries separator-divided placeholder Import and Export entries", async () => {
  await withRenderedMenu(async ({ window, container }) => {
    container.querySelector(".moriarty-canvas-menu-gear")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()
    menuRows(container)[1].dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    await settle()

    const rows = menuRows(container)
    assert.equal(rows[1].getAttribute("aria-expanded"), "true", "the Layout branch expands")
    const placeholders = rows.slice(2, 4)
    assert.deepEqual(placeholders.map((row) => row.textContent), ["Import…", "Export…"],
      "Layout carries Import and Export placeholder options")
    assert.ok(placeholders.every((row) => row.hasAttribute("disabled")),
      "layout import/export are placeholders until implemented")
    assert.ok(container.querySelector("[role='separator']"), "an unrelated group is divided by a separator")
  })
})

test("the canvas stylesheet keeps the popup out of flow, clamped, unwrapped and themed", () => {
  const popup = MORIARTY_CANVAS_STYLES.match(/\.moriarty-canvas-menu \{[\s\S]*?\}/)
  assert.ok(popup, "the canvas stylesheet styles the settings popup")
  assert.match(popup[0], /position:\s*absolute/, "the popup is out of flow, so opening it never alters the canvas layout")
  assert.match(popup[0], /max-width:\s*min\(280px,\s*calc\(100vw - 24px\)\)/, "the popup stays within the webview boundaries")
  assert.match(popup[0], /max-height:\s*min\(60vh,\s*calc\(100vh - 56px\)\)/, "a tall popup scrolls inside its own bounds")
  assert.match(popup[0], /overflow-x:\s*hidden/, "entries never wrap horizontally")

  const row = MORIARTY_CANVAS_STYLES.match(/\.moriarty-canvas-menu-row \{[\s\S]*?\}/)
  assert.ok(row, "the canvas stylesheet styles menu rows")
  assert.match(row[0], /width:\s*100%/, "every entry is one full-width row")
  assert.match(row[0], /white-space:\s*nowrap/, "row labels never wrap horizontally")

  assert.match(MORIARTY_CANVAS_STYLES, /--moriarty-menu-indent: 12px/, "child indentation is one shared step")
  assert.match(MORIARTY_CANVAS_STYLES, /\.moriarty-canvas-menu-depth-2 \{ padding-inline-start: calc\(8px \+ var\(--moriarty-menu-indent\) \* 2\); \}/,
    "the second indentation step derives from the shared step")

  assert.match(MORIARTY_CANVAS_STYLES, /var\(--vscode-editorWidget-background\)/, "the popup uses the widget background")
  assert.match(MORIARTY_CANVAS_STYLES, /var\(--vscode-list-hoverBackground\)/, "rows use the list hover colour")
  assert.match(MORIARTY_CANVAS_STYLES, /var\(--vscode-panel-border\)/, "borders use the panel border")
  assert.match(MORIARTY_CANVAS_STYLES, /var\(--vscode-focusBorder\)/, "focus rings use the focus border")
  assert.match(MORIARTY_CANVAS_STYLES, /var\(--vscode-descriptionForeground\)/, "category labels use the muted foreground")
})