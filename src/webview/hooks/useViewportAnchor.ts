import { createElement, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type Components, type VirtuosoHandle } from "react-virtuoso"

import {
  advanceToLive,
  anchorResponse,
  collapsedToolHeightSinceClear,
  followingViewport,
  followLatest,
  liveCanvasAdvanceAllowed,
  scrollAway,
  shouldFollow,
  type ViewportAnchor,
  viewportIsAtBottom} from "../viewport-anchor"

/** Distance from the end that still counts as following the latest content. */
const BOTTOM_THRESHOLD = 20

const isNearBottom = (scroller: HTMLElement) =>
  viewportIsAtBottom(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, BOTTOM_THRESHOLD)

const SCROLL_UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"])
const SCROLL_KEYS = new Set([...SCROLL_UP_KEYS, "ArrowDown", "PageDown", "End", " "])

/**
 * Copilot-style anchoring for the transcript. A new response's prompt is
 * placed at the top, and blank space below it lets the response grow
 * downward. Once it overflows, the transcript follows its end. Manual
 * scrolling away suspends following; `jumpToLatest` or returning to the
 * bottom resumes it.
 */
export function useViewportAnchor<Item>(virtuosoRef: RefObject<VirtuosoHandle>) {
  const stateRef = useRef<ViewportAnchor>(followingViewport)
  const [following, setFollowing] = useState(true)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const scrollerRef = useRef<HTMLElement | null>(null)
  const spacerRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const anchorRowRef = useRef(0)
  const contentHeightRef = useRef(0)
  const frameRef = useRef<number | null>(null)
  const programmaticRef = useRef(false)
  const programmaticFrameRef = useRef<number | null>(null)
  const userScrollRef = useRef(false)
  const advancedRef = useRef(false)
  const scrollTopRef = useRef(0)
  const spacerModeRef = useRef<"normal" | "advanced" | "manual">("normal")
  const clearedToolIdsRef = useRef(new Set<string>())

  const commit = useCallback((next: ViewportAnchor) => {
    stateRef.current = next
    setFollowing(next.following)
  }, [])

  const fitSpacer = useCallback(() => {
    const scrollerElement = scrollerRef.current
    const spacer = spacerRef.current
    if (!scrollerElement || !spacer) return
    if (spacerModeRef.current !== "manual") return
    const contentHeight = scrollerElement.scrollHeight - spacer.offsetHeight
    const reserve = stateRef.current.following
      ? 0
      : Math.max(0, scrollTopRef.current + scrollerElement.clientHeight - contentHeight)
    spacer.style.height = `${reserve}px`
  }, [])

  const markProgrammatic = useCallback(() => {
    programmaticRef.current = true
    if (programmaticFrameRef.current !== null) cancelAnimationFrame(programmaticFrameRef.current)
    programmaticFrameRef.current = requestAnimationFrame(() => {
      programmaticFrameRef.current = requestAnimationFrame(() => {
        programmaticFrameRef.current = null
        programmaticRef.current = false
      })
    })
  }, [])

  const scrollToEnd = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      markProgrammatic()
      virtuosoRef.current?.scrollTo({
        top: Infinity,
        behavior: "auto"
      })
    })
  }, [markProgrammatic, virtuosoRef])

  const checkCollapsedToolClear = useCallback((): boolean => {
    const scrollerElement = scrollerRef.current
    if (!scrollerElement || !stateRef.current.following) return false
    const liveStatus = scrollerElement.querySelector<HTMLElement>("[data-live-operation-id]")
    if (!liveStatus) {
      advancedRef.current = false
      return false
    }
    const activeReasoning = !!scrollerElement.querySelector<HTMLElement>("[data-reasoning-state=\"active\"]")
    if (!liveCanvasAdvanceAllowed(liveStatus.dataset.liveOperationKind, activeReasoning)) return false

    const collapsedStatuses = new Set(["done", "failed", "skipped", "stopped"])
    const scrollerRect = scrollerElement.getBoundingClientRect()
    const rows = [...scrollerElement.querySelectorAll<HTMLElement>(
      "[data-action-row=\"tool\"][data-tool-status]"
    )].filter((row) => {
      const status = row.dataset.toolStatus
      if (!status || !collapsedStatuses.has(status)) return false
      if (row.querySelector("[data-action-row=\"tool-detail\"]")) return false
      const rowRect = row.getBoundingClientRect()
      return rowRect.bottom > scrollerRect.top && rowRect.top < scrollerRect.bottom
    })
    const currentIds = new Set(rows.map((row) => row.dataset.toolId).filter((id): id is string => !!id))
    const newRows = rows.filter((row) => {
      const id = row.dataset.toolId
      return id !== undefined && !clearedToolIdsRef.current.has(id)
    })
    if (!newRows.length) return false
    const heights = newRows.map((row) => row.getBoundingClientRect().height)
    if (!collapsedToolHeightSinceClear(scrollerElement.clientHeight, heights, 0)) return false

    clearedToolIdsRef.current = currentIds
    const liveRect = liveStatus.getBoundingClientRect()
    commit(advanceToLive(stateRef.current))
    advancedRef.current = true
    spacerModeRef.current = "advanced"
    if (spacerRef.current) {
      spacerRef.current.style.height = `${Math.max(
        0,
        scrollerElement.clientHeight - liveRect.height
      )}px`
    }
    const top = liveRect.top - scrollerRect.top + scrollerElement.scrollTop
    markProgrammatic()
    requestAnimationFrame(() => {
      scrollerElement.scrollTop = Math.max(
        0,
        Math.min(top, scrollerElement.scrollHeight - scrollerElement.clientHeight)
      )
      scrollTopRef.current = scrollerElement.scrollTop
      fitSpacer()
    })
    return true
  }, [commit, fitSpacer, markProgrammatic])

  useEffect(() => {
    if (!scroller) return
    const onKey = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key)) return
      userScrollRef.current = true
      if (SCROLL_UP_KEYS.has(event.key)) {
        advancedRef.current = false
        spacerModeRef.current = "manual"
        commit(scrollAway(stateRef.current))
      } else if (isNearBottom(scroller)) {
        advancedRef.current = false
        if (spacerModeRef.current === "manual") spacerModeRef.current = "normal"
        commit(followLatest(stateRef.current))
      }
      requestAnimationFrame(() => { userScrollRef.current = false })
    }
    const onScroll = () => {
      const top = scroller.scrollTop
      scrollTopRef.current = top
      if (!programmaticRef.current) {
        if (isNearBottom(scroller)) {
          advancedRef.current = false
          if (spacerModeRef.current === "manual") spacerModeRef.current = "normal"
          commit(followLatest(stateRef.current))
        } else if (userScrollRef.current) {
          advancedRef.current = false
          commit(scrollAway(stateRef.current))
        }
      }
      fitSpacer()
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      userScrollRef.current = true
      if (event.deltaY < 0) {
        advancedRef.current = false
        spacerModeRef.current = "manual"
        commit(scrollAway(stateRef.current))
      } else if (isNearBottom(scroller)) {
        advancedRef.current = false
        if (spacerModeRef.current === "manual") spacerModeRef.current = "normal"
        commit(followLatest(stateRef.current))
      }
      requestAnimationFrame(() => { userScrollRef.current = false })
    }
    const onDrag = () => {
      userScrollRef.current = true
      spacerModeRef.current = "manual"
      requestAnimationFrame(() => { userScrollRef.current = false })
    }

    const observer = new ResizeObserver(() => {
      const spacerHeight = spacerRef.current?.offsetHeight ?? 0
      const height = scroller.scrollHeight - spacerHeight
      if (checkCollapsedToolClear()) {
        contentHeightRef.current = height
        return
      }
      if (spacerModeRef.current === "normal" && spacerRef.current && height >= scroller.clientHeight) {
        spacerRef.current.style.height = "0px"
        scrollToEnd()
      }
      if (
        shouldFollow(stateRef.current, contentHeightRef.current, height, scroller.clientHeight) &&
        !advancedRef.current
      ) {
        scrollToEnd()
      } else if (
        stateRef.current.following &&
        height < contentHeightRef.current &&
        isNearBottom(scroller)
      ) {
        scrollToEnd()
      }
      contentHeightRef.current = height
    })
    observerRef.current = observer
    observer.observe(scroller)
    fitSpacer()

    scroller.addEventListener("wheel", onWheel, { passive: true })
    scroller.addEventListener("touchmove", onDrag, { passive: true })
    scroller.addEventListener("pointerdown", onDrag)
    scroller.addEventListener("keydown", onKey)
    scroller.addEventListener("scroll", onScroll, { passive: true })
    scrollTopRef.current = scroller.scrollTop
    return () => {
      observer.disconnect()
      observerRef.current = null
      scroller.removeEventListener("wheel", onWheel)
      scroller.removeEventListener("touchmove", onDrag)
      scroller.removeEventListener("pointerdown", onDrag)
      scroller.removeEventListener("keydown", onKey)
      scroller.removeEventListener("scroll", onScroll)
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
      if (programmaticFrameRef.current !== null) cancelAnimationFrame(programmaticFrameRef.current)
      programmaticFrameRef.current = null
      programmaticRef.current = false
    }
  }, [checkCollapsedToolClear, scroller, commit, fitSpacer, scrollToEnd])

  const attachScroller = useCallback((element: HTMLElement | Window | null) => {
    const next = element instanceof HTMLElement ? element : null
    scrollerRef.current = next
    setScroller(next)
  }, [])

  const attachSpacer = useCallback((element: HTMLDivElement | null) => {
    spacerRef.current = element
    fitSpacer()
  }, [fitSpacer])

  const components = useMemo<Components<Item>>(
    () => ({
      Footer: () => createElement("div", { ref: attachSpacer, "aria-hidden": "true" })
    }),
    [attachSpacer]
  )

  /** Records how many rows the list shows and which row the newest response starts at. */
  const setLayout = useCallback(
    (_rowCount: number, anchorRow: number) => {
      anchorRowRef.current = anchorRow
      fitSpacer()
    },
    [fitSpacer]
  )

  /** Anchors the response `key` at the top; a key already anchored, or a scrolled-away viewport, changes nothing. */
  const anchorOperation = useCallback(
    (key: string) => {
      const next = anchorResponse(stateRef.current, key)
      if (next === stateRef.current) return
      advancedRef.current = false
      spacerModeRef.current = "normal"
      clearedToolIdsRef.current = new Set()
      commit(next)
      markProgrammatic()
      requestAnimationFrame(() => {
        fitSpacer()
        if (spacerRef.current && scrollerRef.current) {
          const liveStatus = scrollerRef.current.querySelector<HTMLElement>("[data-live-operation-id]")
          spacerRef.current.style.height = `${Math.max(
            0,
            scrollerRef.current.clientHeight - (liveStatus?.getBoundingClientRect().height ?? 18)
          )}px`
        }
        virtuosoRef.current?.scrollToIndex({
          index: anchorRowRef.current,
          align: "start",
          behavior: "auto"
        })
      })
    },
    [commit, fitSpacer, markProgrammatic, virtuosoRef]
  )

  const scrolledAway = useCallback(() => {
    spacerModeRef.current = "manual"
    commit(scrollAway(stateRef.current))
  }, [commit])

  const resume = useCallback(() => {
    advancedRef.current = false
    spacerModeRef.current = "normal"
    commit(followLatest(stateRef.current))
  }, [commit])

  const jumpToLatest = useCallback(() => {
    resume()
    const scrollerElement = scrollerRef.current
    if (spacerRef.current) spacerRef.current.style.height = "0px"
    markProgrammatic()
    requestAnimationFrame(() => {
      virtuosoRef.current?.scrollTo({ top: Infinity, behavior: "auto" })
      scrollTopRef.current = scrollerElement?.scrollTop ?? 0
      fitSpacer()
      requestAnimationFrame(() => {
        if (!scrollerElement) return
        virtuosoRef.current?.scrollTo({ top: Infinity, behavior: "auto" })
        fitSpacer()
      })
    })
  }, [commit, fitSpacer, markProgrammatic, resume, virtuosoRef])

  const reset = useCallback(() => {
    advancedRef.current = false
    spacerModeRef.current = "normal"
    clearedToolIdsRef.current = new Set()
    commit(followingViewport)
    fitSpacer()
  }, [commit, fitSpacer])

  return {
    following,
    components,
    scrollerRef: attachScroller,
    setLayout,
    anchorOperation,
    scrolledAway,
    resume,
    jumpToLatest,
    reset
  }
}
