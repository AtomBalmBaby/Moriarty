import { createElement, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type Components, type VirtuosoHandle } from "react-virtuoso"

import {
  anchorResponse,
  anchorSpacer,
  followingViewport,
  followLatest,
  scrollAway,
  shouldFollow,
  type ViewportAnchor,
  viewportIsAtBottom
} from "../viewport-anchor"

const ITEM_LIST = "[data-testid=\"virtuoso-item-list\"]"
const BOTTOM_THRESHOLD = 20

const isNearBottom = (scroller: HTMLElement) =>
  viewportIsAtBottom(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, BOTTOM_THRESHOLD)

const liveStatusRowIndex = (scroller: HTMLElement): number | undefined => {
  const status = scroller.querySelector<HTMLElement>("[data-live-operation-id]")
  const row = status?.closest<HTMLElement>("[data-index]")
  const index = row?.dataset.index
  return index !== undefined && /^\d+$/.test(index) ? Number(index) : undefined
}

const SCROLL_UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"])
const SCROLL_KEYS = new Set([...SCROLL_UP_KEYS, "ArrowDown", "PageDown", "End", " "])

/**
 * Keeps the live status attached to the bottom of the transcript while
 * following. Manual scrolling suspends this behavior until the user returns
 * to the bottom or presses Jump to latest.
 */
export function useViewportAnchor<Item>(virtuosoRef: RefObject<VirtuosoHandle>) {
  const stateRef = useRef<ViewportAnchor>(followingViewport)
  const [following, setFollowing] = useState(true)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const scrollerRef = useRef<HTMLElement | null>(null)
  const spacerRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const contentHeightRef = useRef(0)
  const frameRef = useRef<number | null>(null)
  const programmaticRef = useRef(false)
  const programmaticFrameRef = useRef<number | null>(null)
  const userScrollRef = useRef(false)
  const lastScrollKeyRef = useRef("")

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

  const updateLiveDock = useCallback(() => {
    const spacer = spacerRef.current
    const scrollerElement = scrollerRef.current
    if (!spacer || !scrollerElement) return
    if (!stateRef.current.following) {
      spacer.style.height = "0px"
      return
    }
    const status = scrollerElement.querySelector<HTMLElement>("[data-live-operation-id]")
    const liveRow = status?.closest<HTMLElement>("[data-index]")
    const list = scrollerElement.querySelector<HTMLElement>(ITEM_LIST)
    if (!liveRow || !list) {
      spacer.style.height = "0px"
      return
    }
    const listRect = list.getBoundingClientRect()
    const liveRect = liveRow.getBoundingClientRect()
    const statusBottomInList = Math.max(0, liveRect.bottom - listRect.top)
    spacer.style.height = `${anchorSpacer(scrollerElement.clientHeight, statusBottomInList)}px`
  }, [])

  const commit = useCallback((next: ViewportAnchor) => {
    stateRef.current = next
    setFollowing(next.following)
    if (next.following) requestAnimationFrame(updateLiveDock)
    else if (spacerRef.current) spacerRef.current.style.height = "0px"
  }, [updateLiveDock])

  const scrollToLiveStatus = useCallback(() => {
    if (!stateRef.current.following) return
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      if (!stateRef.current.following) return
      const scrollerElement = scrollerRef.current
      if (!scrollerElement) return
      const liveStatus = scrollerElement.querySelector<HTMLElement>("[data-live-operation-id]")
      const liveRow = liveStatus?.closest<HTMLElement>("[data-index]")
      const measurementKey = [
        scrollerElement.scrollHeight,
        scrollerElement.clientHeight,
        liveStatus?.getAttribute("data-live-operation-id") ?? "none",
        liveRow?.dataset.index ?? "none"
      ].join("|")
      if (liveRow) {
        const scrollerRect = scrollerElement.getBoundingClientRect()
        const liveRect = liveRow.getBoundingClientRect()
        if (
          liveRect.bottom <= scrollerRect.bottom + 1 &&
          liveRect.top >= scrollerRect.top - 1
        ) {
          lastScrollKeyRef.current = measurementKey
          return
        }
      } else if (lastScrollKeyRef.current === measurementKey) {
        return
      }
      lastScrollKeyRef.current = measurementKey
      markProgrammatic()
      const index = scrollerElement ? liveStatusRowIndex(scrollerElement) : undefined
      if (index !== undefined) {
        virtuosoRef.current?.scrollToIndex({
          index,
          align: "end",
          behavior: "auto"
        })
      } else {
        virtuosoRef.current?.scrollTo({
          top: Infinity,
          behavior: "auto"
        })
      }
    })
  }, [markProgrammatic, virtuosoRef])

  useEffect(() => {
    if (!scroller) return

    const onKey = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key)) return
      userScrollRef.current = true
      if (SCROLL_UP_KEYS.has(event.key)) {
        commit(scrollAway(stateRef.current))
      } else if (isNearBottom(scroller)) {
        commit(followLatest(stateRef.current))
      }
      requestAnimationFrame(() => { userScrollRef.current = false })
    }

    const onScroll = () => {
      if (!programmaticRef.current) {
        if (isNearBottom(scroller)) {
          commit(followLatest(stateRef.current))
        } else if (userScrollRef.current) {
          commit(scrollAway(stateRef.current))
        }
      }
    }

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      userScrollRef.current = true
      if (event.deltaY < 0) {
        commit(scrollAway(stateRef.current))
      } else if (isNearBottom(scroller)) {
        commit(followLatest(stateRef.current))
      }
      requestAnimationFrame(() => { userScrollRef.current = false })
    }

    const onDrag = () => {
      userScrollRef.current = true
      requestAnimationFrame(() => { userScrollRef.current = false })
    }

    const observer = new ResizeObserver(() => {
      updateLiveDock()
      const spacerHeight = spacerRef.current?.offsetHeight ?? 0
      const height = scroller.scrollHeight - spacerHeight
      if (stateRef.current.following) scrollToLiveStatus()
      if (
        shouldFollow(stateRef.current, contentHeightRef.current, height, scroller.clientHeight)
      ) {
        scrollToLiveStatus()
      } else if (
        stateRef.current.following &&
        height < contentHeightRef.current &&
        isNearBottom(scroller)
      ) {
        scrollToLiveStatus()
      }
      contentHeightRef.current = height
    })
    observerRef.current = observer
    observer.observe(scroller)

    const list = scroller.querySelector<HTMLElement>(ITEM_LIST)
    if (list) observer.observe(list)
    const status = scroller.querySelector<HTMLElement>("[data-live-operation-id]")
    const liveRow = status?.closest<HTMLElement>("[data-index]")
    if (liveRow) observer.observe(liveRow)

    scroller.addEventListener("wheel", onWheel, { passive: true })
    scroller.addEventListener("touchmove", onDrag, { passive: true })
    scroller.addEventListener("pointerdown", onDrag)
    scroller.addEventListener("keydown", onKey)
    scroller.addEventListener("scroll", onScroll, { passive: true })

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
  }, [scroller, commit, scrollToLiveStatus, updateLiveDock])

  const observeLiveLayout = useCallback(() => {
    const scrollerElement = scrollerRef.current
    if (!scrollerElement || !observerRef.current) return
    const list = scrollerElement.querySelector<HTMLElement>(ITEM_LIST)
    if (list) observerRef.current.observe(list)
    const status = scrollerElement.querySelector<HTMLElement>("[data-live-operation-id]")
    const liveRow = status?.closest<HTMLElement>("[data-index]")
    if (liveRow) observerRef.current.observe(liveRow)
  }, [])

  const attachScroller = useCallback((element: HTMLElement | Window | null) => {
    const next = element instanceof HTMLElement ? element : null
    scrollerRef.current = next
    setScroller(next)
  }, [])

  const attachSpacer = useCallback((element: HTMLDivElement | null) => {
    spacerRef.current = element
    if (element) element.style.height = "0px"
  }, [])

  const components = useMemo<Components<Item>>(
    () => ({
      Footer: () => createElement("div", { ref: attachSpacer, "aria-hidden": "true" })
    }),
    [attachSpacer]
  )

  const setLayout = useCallback(
    (rowCount: number, anchorRow: number) => {
      void rowCount
      void anchorRow
      observeLiveLayout()
      updateLiveDock()
      requestAnimationFrame(() => scrollToLiveStatus())
    },
    [observeLiveLayout, scrollToLiveStatus, updateLiveDock]
  )

  const anchorOperation = useCallback(
    (key: string) => {
      const next = anchorResponse(stateRef.current, key)
      if (next === stateRef.current) return
      commit(next)
      markProgrammatic()
      requestAnimationFrame(() => {
        observeLiveLayout()
        scrollToLiveStatus()
        requestAnimationFrame(() => scrollToLiveStatus())
      })
    },
    [commit, markProgrammatic, observeLiveLayout, scrollToLiveStatus]
  )

  const scrolledAway = useCallback(() => commit(scrollAway(stateRef.current)), [commit])

  const resume = useCallback(() => commit(followLatest(stateRef.current)), [commit])

  const jumpToLatest = useCallback(() => {
    resume()
    lastScrollKeyRef.current = ""
    markProgrammatic()
    requestAnimationFrame(() => {
      scrollToLiveStatus()
      requestAnimationFrame(() => scrollToLiveStatus())
    })
  }, [markProgrammatic, resume, scrollToLiveStatus])

  const reset = useCallback(() => {
    commit(followingViewport)
  }, [commit])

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
