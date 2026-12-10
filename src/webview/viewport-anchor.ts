import type { ScrollGeometry } from "./scroll-geometry"

/**
 * What the conversation view is doing, as policy only. The policy says whether
 * the view follows the live tail; it never moves anything itself. One authority -
 * the scrolling hook - reads the rendered geometry and makes the single decision
 * per frame that this policy allows.
 */
export interface ViewportAnchor {
  following: boolean
  /** A temporary reader request that forces the transcript to remain at its bottom. */
  locked?: boolean
  /** The response the view was anchored to at the start of an operation, once. */
  anchoredKey?: string
}

export const followingViewport: ViewportAnchor = { following: true }
export const lockedViewport: ViewportAnchor = { following: true, locked: true }

/** Room left below the live status when the view advances, so content still arriving has somewhere to go. */
export const GROWTH_ROOM = 32

/** The status is advanced before it reaches the bottom edge, not after it has gone out of view. */
export const BOTTOM_GUARD = 8

/** A reader this far from the end is back with the live conversation. */
export const TAIL_THRESHOLD = 40

export function anchorResponse(state: ViewportAnchor, key: string): ViewportAnchor 
{
  if (!state.following || state.anchoredKey === key) return state
  const next: ViewportAnchor = { following: true, anchoredKey: key }
  if (state.locked) next.locked = true
  return next
}

export function scrollAway(state: ViewportAnchor): ViewportAnchor 
{
  if (!state.following) return state
  const next: ViewportAnchor = { following: false }
  if (state.anchoredKey !== undefined) next.anchoredKey = state.anchoredKey
  return next
}

export function followLatest(state: ViewportAnchor): ViewportAnchor 
{
  if (state.following && !state.locked) return state
  const next: ViewportAnchor = { following: true }
  if (state.anchoredKey !== undefined) next.anchoredKey = state.anchoredKey
  return next
}

export function lockLatest(state: ViewportAnchor): ViewportAnchor 
{
  const next: ViewportAnchor = { following: true, locked: true }
  if (state.anchoredKey !== undefined) next.anchoredKey = state.anchoredKey
  return next
}

export function unlockLatest(state: ViewportAnchor): ViewportAnchor 
{
  return followLatest(state)
}

/**
 * The one conversation scroll decision. While the live status is inside the
 * viewport nothing moves, so existing content stays where it is; when it would
 * leave, the view advances by the overflow plus room for what has yet to
 * arrive, and it never reaches back upward - that is what makes a following
 * view settle instead of hunting. When the status is outside the window that
 * was rendered at all, the view has to reach the tail it sits on.
 */
export function conversationScrollTarget(geometry: ScrollGeometry): number 
{
  const { scrollPosition, maxScrollPosition, viewportBottom, subjectBottom } = geometry
  if (subjectBottom === undefined) return Math.max(scrollPosition, maxScrollPosition)
  const overflow = subjectBottom - (viewportBottom - BOTTOM_GUARD)
  if (overflow <= 0) return scrollPosition
  return Math.max(scrollPosition, Math.min(maxScrollPosition, scrollPosition + overflow + GROWTH_ROOM))
}

/**
 * Where the view goes when a response is anchored to its top edge, once per
 * operation. A row already at or above the top edge is left where it is.
 */
export function anchorRowTarget(geometry: ScrollGeometry, rowTop: number): number 
{
  const offset = rowTop - geometry.viewportTop
  if (offset <= 0) return geometry.scrollPosition
  return Math.min(geometry.maxScrollPosition, geometry.scrollPosition + offset)
}

export function isAtTail(scrollPosition: number, maxScrollPosition: number): boolean 
{
  return maxScrollPosition - scrollPosition <= TAIL_THRESHOLD
}

export function lockedScrollTarget(geometry: ScrollGeometry): number 
{
  return geometry.maxScrollPosition
}
