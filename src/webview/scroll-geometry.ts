/** Geometry measured from what is actually rendered, for one scroll decision. */
export interface ScrollGeometry {
  /** The window the content is read through. */
  viewportTop: number
  viewportBottom: number
  /** What the decision is about: the live status widget, or a panel body. */
  subjectTop?: number
  subjectBottom?: number
  scrollPosition: number
  maxScrollPosition: number
}

export const geometryOf = (
  scroller: HTMLElement,
  subject: Element | null = scroller.querySelector("[data-live-operation-id]")
): ScrollGeometry => 
{
  const viewport = scroller.getBoundingClientRect()
  const measured = subject?.getBoundingClientRect()
  return {
    viewportTop: viewport.top,
    viewportBottom: viewport.bottom,
    ...(measured ? { subjectTop: measured.top, subjectBottom: measured.bottom } : {}),
    scrollPosition: scroller.scrollTop,
    maxScrollPosition: Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  }
}
