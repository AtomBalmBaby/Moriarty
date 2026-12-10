import { useCallback, useEffect, useRef, useState } from "react"

import { geometryOf } from "../scroll-geometry"
import { scrollInstrumentation, type ScrollOrigin } from "../scroll-instrumentation"
import {
  anchorResponse,
  anchorRowTarget,
  conversationScrollTarget,
  followingViewport,
  followLatest,
  isAtTail,
  lockedScrollTarget,
  lockLatest,
  scrollAway,
  unlockLatest,
  type ViewportAnchor
} from "../viewport-anchor"

const LIVE_STATUS_SELECTOR = "[data-live-operation-id]"
const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"])
const MANUAL_SCROLL_KEYS = new Set([
  "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "
])

/**
 * The one path that moves the conversation view.
 *
 * Virtuoso is the authority for what is rendered and measured; this hook is the
 * authority for where the view sits. It reads the geometry once per frame from
 * what is actually laid out, decides with a single rule, and writes the scroll
 * position itself - no second observer, no timer loop, no request that another
 * part of the transcript should move instead.
 *
 * Following is the reader's state, not a consequence of scrolling: only the
 * reader's own input suspends it, and it resumes when they come back to the
 * live tail or ask for it. A movement this hook made is never read back as the
 * reader's doing.
 */
export function useViewportAnchor() 
{
  const stateRef = useRef<ViewportAnchor>(followingViewport)
  const [following, setFollowing] = useState(true)
  const [locked, setLocked] = useState(false)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)

  const scrollerRef = useRef<HTMLElement | null>(null)
  const anchorRowRef = useRef(0)
  const pendingOriginRef = useRef<ScrollOrigin | null>(null)
  const frameRef = useRef<number | null>(null)
  /** The position this authority last wrote, so its own movement is not mistaken for the reader's. */
  const writtenToRef = useRef<number | null>(null)

  const commit = useCallback((next: ViewportAnchor) => 
{
    stateRef.current = next
    setFollowing(next.following)
    setLocked(next.locked === true)
  }, [])

  /**
   * What the decision is about, resolved when the frame runs rather than when
   * it was asked for, so it measures what is actually on screen.
   */
  const subjectFor = (origin: ScrollOrigin, scrollerElement: HTMLElement): Element | null =>
    origin === "operation-anchor"
      ? scrollerElement.querySelector(`[data-index="${anchorRowRef.current}"]`)
      : scrollerElement.querySelector(LIVE_STATUS_SELECTOR)

  const apply = useCallback((origin: ScrollOrigin) => 
{
    const scrollerElement = scrollerRef.current
    if (!scrollerElement) return

    // A reader who has gone up to read history keeps their place; nothing here moves them.
    if (!stateRef.current.following) return

    const subject = subjectFor(origin, scrollerElement)
    const geometry = geometryOf(scrollerElement, subject)
    const target = stateRef.current.locked
      ? lockedScrollTarget(geometry)
      : origin === "operation-anchor" && subject
        ? anchorRowTarget(geometry, subject.getBoundingClientRect().top)
        : conversationScrollTarget(geometry)

    const applied = target !== geometry.scrollPosition
    if (!applied) return
    scrollInstrumentation.record({
      path: "conversation",
      origin,
      following: true,
      geometry,
      positionBefore: geometry.scrollPosition,
      target,
      applied
    })

    writtenToRef.current = target
    scrollerElement.scrollTop = target
    let stableFrames = 0
    const settle = () => 
{
      if (!stateRef.current.following) 
{
        writtenToRef.current = null
        return
      }
      const freshGeometry = geometryOf(scrollerElement, subjectFor(origin, scrollerElement))
      const freshSubject = subjectFor(origin, scrollerElement)
      const freshTarget = stateRef.current.locked
        ? lockedScrollTarget(freshGeometry)
        : origin === "operation-anchor" && freshSubject
          ? anchorRowTarget(freshGeometry, freshSubject.getBoundingClientRect().top)
          : conversationScrollTarget(freshGeometry)
      if (scrollerElement.scrollTop !== freshTarget) 
{
        stableFrames = 0
        writtenToRef.current = freshTarget
        scrollerElement.scrollTop = freshTarget
      }
 else 
{
        stableFrames++
      }
      if (stableFrames >= 2) 
{
        writtenToRef.current = null
        return
      }
      requestAnimationFrame(settle)
    }
    requestAnimationFrame(settle)
  }, [subjectFor])

  /** One decision per frame, however many measurements asked for it. */
  const requestApply = useCallback((origin: ScrollOrigin) => 
{
    pendingOriginRef.current = origin
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => 
{
      frameRef.current = null
      apply(pendingOriginRef.current ?? origin)
      pendingOriginRef.current = null
    })
  }, [apply])

  useEffect(() => 
{
    if (!scroller) return

    // Browser scroll anchoring is a second hand on the same position; the view has one.
    scroller.style.overflowAnchor = "none"
    scroller.style.paddingBottom = "8px"

    const onScroll = () => 
{
      const position = scroller.scrollTop
      if (writtenToRef.current !== null) 
{
        if (writtenToRef.current === position) writtenToRef.current = null
        return
      }
      if (stateRef.current.locked) 
{
        commit(scrollAway(stateRef.current))
        return
      }
      const geometry = geometryOf(scroller, subjectFor("user-scroll", scroller))
      commit(isAtTail(geometry.scrollPosition, geometry.maxScrollPosition)
        ? followLatest(stateRef.current)
        : scrollAway(stateRef.current))
    }

    const onWheel = (event: WheelEvent) => 
{
      if (event.deltaY === 0) return
      writtenToRef.current = null
      if (stateRef.current.locked) 
{
        commit(scrollAway(stateRef.current))
        return
      }
      commit(event.deltaY < 0 ? scrollAway(stateRef.current) : followLatest(stateRef.current))
    }

    // Manual keys unlock a temporary bottom lock; outside that state only upward
    // keys suspend following, while downward movement is read by the scroll event.
    const onKeyDown = (event: KeyboardEvent) => 
{
      if (MANUAL_SCROLL_KEYS.has(event.key)) writtenToRef.current = null
      if (stateRef.current.locked && MANUAL_SCROLL_KEYS.has(event.key)) 
{
        commit(scrollAway(stateRef.current))
        return
      }
      if (!UP_KEYS.has(event.key)) return
      commit(scrollAway(stateRef.current))
    }

    const onResize = () => requestApply("viewport-resize")

    scroller.addEventListener("scroll", onScroll)
    scroller.addEventListener("wheel", onWheel)
    scroller.addEventListener("keydown", onKeyDown)
    window.addEventListener("resize", onResize)

    return () => 
{
      scroller.removeEventListener("scroll", onScroll)
      scroller.removeEventListener("wheel", onWheel)
      scroller.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", onResize)
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
      pendingOriginRef.current = null
    }
  }, [commit, requestApply, scroller, subjectFor])

  /**
   * The surface the view is written on. Virtuoso reports either an element or the
   * window, and only one of them can actually move; the authority writes to the
   * surface that responds, not to whichever node it was handed.
   */
  const attachScroller = useCallback((element: HTMLElement | Window | null) => 
{
    const next = element instanceof HTMLElement ? element : (document.scrollingElement as HTMLElement | null)
    scrollerRef.current = next
    setScroller(next)
  }, [])

  const setLayout = useCallback((_rowCount: number, anchorRow: number) => 
{
    anchorRowRef.current = anchorRow
  }, [])

  /** A new response is anchored to its top edge once; after that the view follows only when content would leave. */
  const anchorOperation = useCallback((key: string) => 
{
    const next = anchorResponse(stateRef.current, key)
    if (next === stateRef.current) return
    commit(next)
    requestApply("operation-anchor")
  }, [commit, requestApply])

  const jumpToLatest = useCallback(() => 
{
    commit(followLatest(stateRef.current))
    requestApply("jump-to-latest")
  }, [commit, requestApply])

  const lockScroll = useCallback(() => 
{
    commit(lockLatest(stateRef.current))
    requestApply("scroll-lock")
  }, [commit, requestApply])
  const unlockScroll = useCallback(() => 
{
    commit(unlockLatest(stateRef.current))
  }, [commit])
  const resume = useCallback(() => commit(followLatest(stateRef.current)), [commit])
  const scrolledAway = useCallback(() => commit(scrollAway(stateRef.current)), [commit])
  const reset = useCallback(() => commit(followingViewport), [commit])

  /** Measurements come from Virtuoso itself; they are not a second observer. */
  const onTotalListHeightChanged = useCallback(() => 
{
    if (!stateRef.current.following) return
    requestApply("conversation-measurement")
  }, [requestApply])

  const onRangeChanged = useCallback(() => 
{
    if (!stateRef.current.following) return
    requestApply("conversation-measurement")
  }, [requestApply])

  return {
    following,
    scrollerRef: attachScroller,
    setLayout,
    anchorOperation,
    scrolledAway,
    resume,
    jumpToLatest,
    reset,
    locked,
    lockScroll,
    unlockScroll,
    onTotalListHeightChanged,
    onRangeChanged
  }
}
