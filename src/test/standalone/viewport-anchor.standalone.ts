import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { JSDOM } from "jsdom"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { collapseAnchorAdjustment, useCollapseHeaderAnchor } from "../../webview/collapse-anchor"
import { useViewportAnchor } from "../../webview/hooks/useViewportAnchor"
import { reasoningScrollTarget } from "../../webview/reasoning-scroll"
import {
  advanceToLive,
  anchorResponse,
  anchorSpacer,
  collapsedToolHeightSinceClear,
  followAfterScroll,
  followingViewport,
  followLatest,
  liveCanvasAdvanceAllowed,
  scrollAway,
  scrollBehavior,
  shouldFollow,
  viewportIsAtBottom
} from "../../webview/viewport-anchor"

test("a new response anchors once while following", () => {
  const first = anchorResponse(followingViewport, "op-1")
  assert.deepEqual(first, { following: true, anchoredKey: "op-1" })
  assert.equal(anchorResponse(first, "op-1"), first, "a repeated key changes nothing")
  assert.deepEqual(anchorResponse(first, "op-2"), { following: true, anchoredKey: "op-2" })
})

test("a scrolled-away viewport does not anchor a new response", () => {
  const away = scrollAway(followingViewport)
  assert.equal(anchorResponse(away, "op-1"), away)
})

test("manual scroll suspends following and only a return to the end resumes it", () => {
  const away = scrollAway({ following: true, anchoredKey: "op-1" })
  assert.deepEqual(away, { following: false, anchoredKey: "op-1" })
  assert.equal(scrollAway(away), away, "a repeated scroll-away is idempotent")
  assert.deepEqual(followLatest(away), { following: true, anchoredKey: "op-1" })
  assert.equal(followLatest(followingViewport), followingViewport)
})

test("anchor spacer fills the space below a short response and vanishes once it overflows", () => {
  assert.equal(anchorSpacer(600, 150), 450)
  assert.equal(anchorSpacer(600, 600), 0)
  assert.equal(anchorSpacer(600, 900), 0)
  assert.equal(anchorSpacer(600.7, 150), 450)
})

test("panel collapse compensation preserves the header geometry without a downward scroll", () => {
  assert.equal(collapseAnchorAdjustment(500, 480), -20)
  assert.equal(collapseAnchorAdjustment(500, 520), 20)
  assert.equal(collapseAnchorAdjustment(500, 500), 0)
})

test("reasoning internal scroll follows only measured append growth", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true })
  const { window } = dom
  const previous = {
    window: globalThis.window,
    document: globalThis.document
  }
  Object.assign(globalThis, {
    window,
    document: window.document
  })
  try {
    const panel = window.document.createElement("div")
    Object.defineProperty(panel, "clientHeight", { configurable: true, value: 300 })
    Object.defineProperty(panel, "scrollHeight", { configurable: true, value: 400 })
    Object.defineProperty(panel, "scrollTop", { configurable: true, writable: true, value: 100 })

    const incremental = reasoningScrollTarget(panel.scrollTop, 420, 400, panel.clientHeight, true)
    Object.defineProperty(panel, "scrollHeight", { configurable: true, value: 420 })
    panel.scrollTop = incremental
    assert.equal(incremental, 120, "a 20px content append advances the internal position by 20px")

    const unchanged = reasoningScrollTarget(panel.scrollTop, 420, 420, panel.clientHeight, true)
    assert.equal(unchanged, 120, "token appends without height growth leave text stationary")

    const shrink = reasoningScrollTarget(panel.scrollTop, 410, 420, panel.clientHeight, true)
    assert.equal(shrink, 120, "content shrink does not create an upward/downward follow jump")

    const manual = reasoningScrollTarget(panel.scrollTop, 500, 410, panel.clientHeight, false)
    assert.equal(manual, 120, "manual internal scrolling remains suspended")
  } finally {
    dom.window.close()
    Object.assign(globalThis, {
      window: previous.window,
      document: previous.document
    })
  }
})

test("automatic panel collapse restores the header position before the browser paint", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    pretendToBeVisual: true
  })
  const { window } = dom
  class Observer {
    observe(): void {}
    disconnect(): void {}
  }
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    ResizeObserver: Observer,
    MutationObserver: Observer,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true
  })

  try {
    const Harness = () => {
      const [open, setOpen] = React.useState(true)
      const headerRef = React.useRef<HTMLDivElement | null>(null)
      useCollapseHeaderAnchor(headerRef, open)
      return React.createElement(
        "div",
        { "data-testid": "virtuoso-scroller", "data-scroll-top": "0" },
        React.createElement("button", {
          "data-testid": "collapse-toggle",
          onClick: () => setOpen(false)
        }, "Collapse"),
        React.createElement(
          "div",
          {
            ref: (element: HTMLDivElement | null) => {
              headerRef.current = element
              if (element) {
                element.getBoundingClientRect = () => {
                  const scroller = window.document.querySelector<HTMLElement>("[data-testid=\"virtuoso-scroller\"]")
                  const scrollTop = scroller?.scrollTop ?? 0
                  return {
                    top: 500 - scrollTop,
                    bottom: 512 - scrollTop,
                    left: 0, right: 800, width: 800, height: 12, x: 0, y: 500 - scrollTop,
                    toJSON: () => ({})
                  }
                }
              }
            },
            "data-testid": "collapse-header"
          },
          "Thought"
        ),
        open ? React.createElement("div", { "data-testid": "collapse-body" }, "Reasoning body") : null
      )
    }
    const root = createRoot(window.document.getElementById("root")!)
    await act(async () => root.render(React.createElement(Harness)))
    const scroller = window.document.querySelector<HTMLElement>("[data-testid=\"virtuoso-scroller\"]")!
    const header = window.document.querySelector<HTMLElement>("[data-testid=\"collapse-header\"]")!
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0,
      toJSON: () => ({})
    })
    await act(async () => {
      const toggle = window.document.querySelector<HTMLButtonElement>("[data-testid=\"collapse-toggle\"]")!
      toggle.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
      scroller.scrollTop = 20
      await new Promise((resolve) => window.setTimeout(resolve, 40))
    })
    const headerTopAfter = header.getBoundingClientRect().top
    assert.equal(headerTopAfter, 500, `header top; scroll=${scroller.scrollTop}`)
    assert.equal(scroller.scrollTop, 0, `scroll position; header=${headerTopAfter}`)
    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    Object.assign(globalThis, {
      window: previous.window,
      document: previous.document,
      HTMLElement: previous.HTMLElement,
      ResizeObserver: previous.ResizeObserver,
      MutationObserver: previous.MutationObserver,
      requestAnimationFrame: previous.requestAnimationFrame,
      cancelAnimationFrame: previous.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: previous.IS_REACT_ACT_ENVIRONMENT
    })
  }
})

test("following chases only overflowing growth", () => {
  const following = { following: true }
  assert.equal(shouldFollow(following, 400, 700, 600), true)
  assert.equal(shouldFollow(following, 400, 500, 600), false, "under the viewport: the anchor holds")
  assert.equal(shouldFollow(following, 700, 650, 600), false, "shrinking content never moves the view")
  assert.equal(shouldFollow(following, 700, 700, 600), false, "unchanged content never moves the view")
  assert.equal(shouldFollow({ following: false }, 400, 700, 600), false, "a scrolled-away viewport is not followed")
})

test("the live viewport advances only after measured content fills the viewport", () => {
  assert.equal(collapsedToolHeightSinceClear(600, [220, 220, 220], 0), true)
  assert.equal(collapsedToolHeightSinceClear(600, [180, 180], 0), false)
  assert.equal(collapsedToolHeightSinceClear(600, [220, 220, 220], 660), false)
  assert.equal(liveCanvasAdvanceAllowed("thinking", false), false)
  assert.equal(liveCanvasAdvanceAllowed("response-generation", true), false)
  assert.equal(liveCanvasAdvanceAllowed("processing", false), true)

  const following = { following: true, anchoredKey: "op-1" }
  assert.deepEqual(advanceToLive(following), {
    following: true,
    anchoredKey: "op-1",
    advanced: true
  })
  assert.equal(advanceToLive({ following: false, anchoredKey: "op-1" }).advanced, undefined)
})

test("bottom detection and manual scroll restore independent following state", () => {
  assert.equal(viewportIsAtBottom(980, 1600, 600), true)
  assert.equal(viewportIsAtBottom(900, 1600, 600), false)
  assert.deepEqual(
    followAfterScroll({ following: false, anchoredKey: "op-1" }, true),
    { following: true, anchoredKey: "op-1" }
  )
  assert.deepEqual(
    followAfterScroll({ following: true, anchoredKey: "op-1" }, false),
    { following: false, anchoredKey: "op-1" }
  )
})

test("scroll behavior respects reduced motion", () => {
  assert.equal(scrollBehavior(true), "auto")
  assert.equal(scrollBehavior(false), "smooth")
})

test("chat and viewport hook use measured live-following instead of stale one-shot scrolling", () => {
  const source = (file: string) =>
    fs.readFileSync(path.resolve(__dirname, "../../../", file), "utf8")
  const chat = source("src/webview/chat.tsx")
  const hook = source("src/webview/hooks/useViewportAnchor.ts")
  const reasoning = source("src/webview/reasoning-block.tsx")
  const reasoningStyles = source("src/webview/styles/message.module.css")
  const css = source("src/webview/styles/chat.module.css")
  const base = source("src/extension/webview/base.ts")
  const sidebar = source("src/extension/webview/sidebar.ts")
  const conversationHistory = source("src/webview/hooks/useConversationHistory.ts")

  assert.match(chat, /initialTopMostItemIndex=\{Math\.max\(0, rows\.length - 1\)\}/)
  assert.match(chat, /chatOptionsEmpty/)
  assert.match(hook, /if \(!programmaticRef\.current\)/)
  assert.match(hook, /align: "start"/)
  assert.match(hook, /align: "end"/)
  assert.match(hook, /data-live-operation-id/)
  assert.match(hook, /collapseAnchoring/)
  assert.match(reasoning, /reasoningScrollTarget/)
  assert.doesNotMatch(reasoning, /scrollTop\s*=\s*[^\\n]*scrollHeight/)
  assert.match(reasoningStyles, /scrollbar-gutter:\s*stable/)
  assert.match(hook, /behavior: "auto"/)
  assert.match(hook, /top: Infinity/)
  assert.match(hook, /liveRect\.bottom/)
  assert.match(hook, /lastScrollKeyRef/)
  assert.match(hook, /containmentFrameRef/)
  assert.match(hook, /requestAnimationFrame\(run\)/)
  assert.match(css, /\.chatOptionsEmpty/)
  assert.match(base, /if \(this\.webView === webView\) return/)
  assert.match(sidebar, /if \(this\.webView === webView\) return/)
  assert.match(conversationHistory, /setConversation\(active\)/)
  assert.doesNotMatch(hook, /scrollBehavior\(prefersReducedMotion\(\)\)/)
})

test("the live viewport hook resumes at bottom and a jump reveals the status row", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    pretendToBeVisual: true
  })
  const { window } = dom
  class InertResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  class InertMutationObserver {
    observe(): void {}
    disconnect(): void {}
  }
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    ResizeObserver: InertResizeObserver,
    MutationObserver: InertMutationObserver,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true
  })

  try {
    let exposed: {
      following: boolean
      scrolledAway: () => void
      jumpToLatest: () => void
      scrollerRef: (element: HTMLElement | Window | null) => void
    } | undefined
    const virtuosoRef = {
      current: {
        scrollTo: (options: { top: number }) =>
          (() => {
            const scroller = window.document.querySelector<HTMLElement>("[data-testid=\"virtuoso-scroller\"]")
            if (scroller) scroller.scrollTop = options.top === Infinity
              ? scroller.scrollHeight - scroller.clientHeight
              : options.top
          })(),
        scrollToIndex: () => {
          const scroller = window.document.querySelector<HTMLElement>("[data-testid=\"virtuoso-scroller\"]")
          if (scroller) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight
        }
      }
    }
    const Harness = () =>
      React.createElement(() => {
        const viewport = useViewportAnchor<unknown>(virtuosoRef as never)
        exposed = viewport
        return React.createElement(
          "div",
          { ref: (element: HTMLElement | null) => viewport.scrollerRef(element), "data-testid": "virtuoso-scroller" },
          React.createElement("div", { "data-index": "0" }, "Historical"),
          React.createElement("div", { "data-index": "1" },
            React.createElement("div", { "data-live-operation-id": "operation-1", "data-live-operation-kind": "thinking" }, "Thinking")
          )
        )
      })

    const root = createRoot(window.document.getElementById("root")!)
    await act(async () => {
      root.render(React.createElement(Harness))
    })
    const scroller = window.document.querySelector<HTMLElement>("[data-testid=\"virtuoso-scroller\"]")!
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 })
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 })
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 })
    scroller.getBoundingClientRect = () => ({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    const liveStatus = scroller.querySelector<HTMLElement>("[data-live-operation-id]")!
    liveStatus.getBoundingClientRect = () => ({
      top: 500,
      bottom: 520,
      left: 0,
      right: 800,
      width: 800,
      height: 20,
      x: 0,
      y: 500,
      toJSON: () => ({})
    })

    await act(async () => {
      liveStatus.getBoundingClientRect = () => ({
        top: 620,
        bottom: 650,
        left: 0,
        right: 800,
        width: 800,
        height: 30,
        x: 0,
        y: 620,
        toJSON: () => ({})
      })
      await new Promise((resolve) => window.setTimeout(resolve, 40))
    })
    assert.ok(
      scroller.scrollTop >= 82,
      "automatic following advances on the same rendered growth frame, before the status becomes occluded"
    )
    liveStatus.getBoundingClientRect = () => ({
      top: 500,
      bottom: 520,
      left: 0,
      right: 800,
      width: 800,
      height: 20,
      x: 0,
      y: 500,
      toJSON: () => ({})
    })

    await act(async () => {
      const wheel = new window.Event("wheel") as WheelEvent
      Object.defineProperty(wheel, "deltaY", { value: -10 })
      scroller.dispatchEvent(wheel)
      await new Promise((resolve) => window.setTimeout(resolve, 20))
    })
    assert.equal(exposed?.following, false)

    await act(async () => {
      scroller.scrollTop = 400
      scroller.dispatchEvent(new window.Event("scroll"))
    })
    assert.equal(exposed?.following, true)

    await act(async () => {
      exposed?.scrolledAway()
      exposed?.jumpToLatest()
      await new Promise((resolve) => window.setTimeout(resolve, 20))
    })
    assert.equal(exposed?.following, true)
    assert.equal(scroller.scrollTop, 400)

    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    Object.assign(globalThis, {
      window: previous.window,
      document: previous.document,
      HTMLElement: previous.HTMLElement,
      ResizeObserver: previous.ResizeObserver,
      MutationObserver: previous.MutationObserver,
      requestAnimationFrame: previous.requestAnimationFrame,
      cancelAnimationFrame: previous.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: previous.IS_REACT_ACT_ENVIRONMENT
    })
  }
})
