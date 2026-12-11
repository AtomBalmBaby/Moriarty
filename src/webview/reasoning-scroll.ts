export const reasoningScrollTarget = (
  scrollTop: number,
  scrollHeight: number,
  previousScrollHeight: number,
  clientHeight: number,
  following: boolean
): number => 
{
  if (!following) return scrollTop
  const heightGrowth = scrollHeight - previousScrollHeight
  if (heightGrowth <= 0) return scrollTop
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight)
  return Math.min(maxScrollTop, Math.max(0, scrollTop + heightGrowth))
}
