import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { EVENT_NAME } from "../../common/constants"
import { bridge, useServerEvent } from "../messaging"
import { reasoningScrollTarget } from "../reasoning-scroll"
import { geometryOf } from "../scroll-geometry"
import { scrollInstrumentation } from "../scroll-instrumentation"

const DEFAULT_REASONING_MAX_HEIGHT = 300
const REASONING_MAX_HEIGHT_KEY = "reasoningMaxHeight"

/**
 * The panel's own scrolling, kept apart from the conversation view: what moves
 * inside a bounded panel moves nowhere else.
 *
 * One path measures - at the layout commit, when text has arrived - and one
 * reads the reader's place back. While the panel is under its height nothing
 * moves: content grows downward into the room it has. Once it is full, only
 * what overflowed is followed, by the amount it overflowed, so a line appended
 * leaves the lines above where they were. A reader who scrolled inside the panel
 * stays where they put themselves until they come back to its end.
 */
export const useReasoningScroll = (text: string, open: boolean) => 
{
  const [maxHeight, setMaxHeight] = useState(DEFAULT_REASONING_MAX_HEIGHT)
  const ref = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)
  const previousScrollHeight = useRef<number | undefined>(undefined)
  /** The place this panel wrote itself to, so its own movement is not read as the reader's. */
  const writtenToRef = useRef<number | null>(null)

  useEffect(() => 
{
    bridge
      .request(EVENT_NAME.moriartyGetConfigValue, { key: REASONING_MAX_HEIGHT_KEY })
      .then(({ value }) => 
{
        if (typeof value === "number" && Number.isFinite(value) && value >= 100) 
{
          setMaxHeight(Math.min(2000, Math.round(value)))
        }
      })
      .catch(() => undefined)
  }, [])

  useServerEvent(EVENT_NAME.moriartyConfigValueChanged, ({ key, value }) => 
{
    if (key === REASONING_MAX_HEIGHT_KEY && typeof value === "number" && Number.isFinite(value) && value >= 100) 
{
      setMaxHeight(Math.min(2000, Math.round(value)))
    }
  })

  const followMeasuredGrowth = (element: HTMLDivElement) => 
{
    const previousHeight = previousScrollHeight.current
    if (previousHeight === undefined) 
{
      previousScrollHeight.current = element.scrollHeight
      return
    }

    const growth = element.scrollHeight - previousHeight
    const target = reasoningScrollTarget(
      element.scrollTop,
      element.scrollHeight,
      previousHeight,
      element.clientHeight,
      followBottom.current
    )

    scrollInstrumentation.record({
      path: "reasoning-panel",
      origin: "reasoning-panel",
      following: followBottom.current,
      geometry: geometryOf(element, element),
      positionBefore: element.scrollTop,
      target,
      applied: target !== element.scrollTop,
      growth
    })

    if (target === element.scrollTop) return

    writtenToRef.current = target
    element.scrollTop = target
    previousScrollHeight.current = element.scrollHeight
  }

  useLayoutEffect(() => 
{
    const element = ref.current
    if (!element) return
    if (!open) 
{
      // A folded panel has nothing of its own to measure; it starts again when it opens.
      previousScrollHeight.current = undefined
      writtenToRef.current = null
      return
    }
    followMeasuredGrowth(element)
  }, [text, open, maxHeight])

  const onScroll = () => 
{
    const element = ref.current
    if (!element) return
    if (writtenToRef.current === element.scrollTop) return
    writtenToRef.current = null
    followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2
  }

  return { ref, maxHeight, onScroll }
}
