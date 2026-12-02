import { type RefObject, useLayoutEffect, useRef } from "react"

export const collapseAnchorAdjustment = (headerBeforeTop: number, headerAfterTop: number): number =>
  headerAfterTop - headerBeforeTop

/**
 * Keep a collapsing panel's header at the same viewport-relative position.
 * The first layout snapshot is the expanded header position; subsequent frames
 * compensate any browser/virtualization anchoring as the body height shrinks.
 */
export const useCollapseHeaderAnchor = (
  headerRef: RefObject<HTMLElement>,
  open: boolean
): void => {
  const previousOpenRef = useRef(open)
  const headerBeforeTopRef = useRef<number | undefined>(undefined)
  const frameRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    const header = headerRef.current
    if (open) {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      if (header) headerBeforeTopRef.current = header.getBoundingClientRect().top
      previousOpenRef.current = true
      return
    }

    if (!previousOpenRef.current) {
      previousOpenRef.current = false
      return
    }
    previousOpenRef.current = false

    const scroller = header?.closest<HTMLElement>("[data-testid='virtuoso-scroller']")
    if (!header || !scroller || headerBeforeTopRef.current === undefined) return
    const beforeTop = headerBeforeTopRef.current
    scroller.dataset.collapseAnchoring = "true"

    const correct = () => {
      if (!header.isConnected) {
        frameRef.current = null
        delete scroller.dataset.collapseAnchoring
        return
      }
      const afterTop = header.getBoundingClientRect().top
      const adjustment = collapseAnchorAdjustment(beforeTop, afterTop)
      if (Math.abs(adjustment) > 0.25) {
        scroller.scrollTop += adjustment
      }
    }

    correct()
    let frames = 0
    let previousAdjustment = 0
    const settle = () => {
      correct()
      const afterTop = header.getBoundingClientRect().top
      const adjustment = collapseAnchorAdjustment(beforeTop, afterTop)
      frames++
      if (frames < 12 && (Math.abs(adjustment) > 0.25 || adjustment !== previousAdjustment)) {
        previousAdjustment = adjustment
        frameRef.current = requestAnimationFrame(settle)
      } else {
        frameRef.current = null
        delete scroller.dataset.collapseAnchoring
      }
    }
    frameRef.current = requestAnimationFrame(settle)

    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      delete scroller.dataset.collapseAnchoring
    }
  }, [headerRef, open])
}
