/**
 * Viewport state for following the newest live conversation content. While
 * following, the live status grows down with that content. Once it would leave
 * the viewport, the active response is advanced towards the leading edge so
 * the status can grow downwards again. A manual scroll suspends following until
 * the user returns to the live conversation or chooses Jump to latest.
 */

export interface ViewportAnchor {
  following: boolean
  /** The response most recently anchored; anchoring happens once per key. */
  anchoredKey?: string
  /** The live status has been advanced to the top after the transcript filled the viewport. */
  advanced?: boolean
}

export const followingViewport: ViewportAnchor = { following: true }

export function anchorResponse(state: ViewportAnchor, key: string): ViewportAnchor {
  if (!state.following || state.anchoredKey === key) return state
  return { following: true, anchoredKey: key }
}

export function scrollAway(state: ViewportAnchor): ViewportAnchor {
  if (!state.following) return state
  const next: ViewportAnchor = { following: false }
  if (state.anchoredKey !== undefined) next.anchoredKey = state.anchoredKey
  return next
}

export function followLatest(state: ViewportAnchor): ViewportAnchor {
  if (state.following) return state
  const next: ViewportAnchor = { following: true }
  if (state.anchoredKey !== undefined) next.anchoredKey = state.anchoredKey
  return next
}

export function advanceToLive(state: ViewportAnchor): ViewportAnchor {
  if (!state.following || state.advanced) return state
  return { ...state, advanced: true }
}

export function viewportIsAtBottom(scrollTop: number, scrollHeight: number, viewportHeight: number, threshold = 20): boolean {
  return scrollHeight - scrollTop - viewportHeight <= threshold
}

export function followAfterScroll(state: ViewportAnchor, atBottom: boolean): ViewportAnchor {
  return atBottom ? followLatest(state) : scrollAway(state)
}

export function collapsedToolHeightSinceClear(
  viewportHeight: number,
  collapsedToolHeights: readonly number[],
  clearBaselineHeight: number
): boolean {
  if (viewportHeight <= 0) return false
  const newHeight = collapsedToolHeights.reduce((total, height) => total + Math.max(0, height), 0)
  return Math.max(0, newHeight - Math.max(0, clearBaselineHeight)) >= viewportHeight
}

export function liveCanvasAdvanceAllowed(liveOperationKind: string | undefined, activeReasoning: boolean): boolean {
  return liveOperationKind !== "thinking" && !activeReasoning
}

/** Blank space below an anchored response, so it can sit at the top; zero once it fills the viewport. */
export function anchorSpacer(viewportHeight: number, responseHeight: number): number {
  return Math.max(0, Math.floor(viewportHeight - responseHeight))
}

/** Follow only growth that has overflowed the viewport, so collapsing or shrinking content never moves it. */
export function shouldFollow(
  state: ViewportAnchor,
  previousHeight: number,
  height: number,
  viewportHeight: number
): boolean {
  return state.following && height > previousHeight && height >= viewportHeight
}

export function scrollBehavior(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? "auto" : "smooth"
}
