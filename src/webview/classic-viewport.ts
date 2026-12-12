export interface ClassicViewportState {
  following: boolean
  locked: boolean
}

export const followingClassicViewport: ClassicViewportState = { following: true, locked: false }

export const CLASSIC_TAIL_THRESHOLD = 40
export const CLASSIC_BOTTOM_GUARD = 8
export const CLASSIC_GROWTH_ROOM = 32

export interface ClassicScrollGeometry {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  subjectBottom?: number
}

export const classicMaxScroll = (geometry: ClassicScrollGeometry): number =>
  Math.max(0, geometry.scrollHeight - geometry.clientHeight)

export const classicIsAtTail = (geometry: ClassicScrollGeometry): boolean =>
  classicMaxScroll(geometry) - geometry.scrollTop <= CLASSIC_TAIL_THRESHOLD

export const classicManualScrollAway = (): ClassicViewportState => ({ following: false, locked: false })

export const classicReturnToLatest = (): ClassicViewportState => ({ following: true, locked: true })

export const classicFollowLatest = (): ClassicViewportState => ({ following: true, locked: false })

export const classicScrollTarget = (geometry: ClassicScrollGeometry, state: ClassicViewportState): number => {
  if (!state.following) return geometry.scrollTop
  const max = classicMaxScroll(geometry)
  if (state.locked) return max
  if (geometry.subjectBottom === undefined) return max
  const viewportBottom = geometry.scrollTop + geometry.clientHeight
  const overflow = geometry.subjectBottom - (viewportBottom - CLASSIC_BOTTOM_GUARD)
  if (overflow <= 0) return geometry.scrollTop
  return Math.max(geometry.scrollTop, Math.min(max, geometry.scrollTop + overflow + CLASSIC_GROWTH_ROOM))
}

export const classicBoundHistory = <T>(items: readonly T[], limit: number): T[] =>
  items.length <= limit ? [...items] : [...items.slice(items.length - limit)]
