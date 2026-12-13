import { useEffect, useRef, useState } from "react"

import { EVENT_NAME } from "../../common/constants"
import { bridge, useServerEvent } from "../messaging"

/**
 * The editor's current selection.
 *
 * Read once on mount, then kept live by the selection-change events the
 * extension pushes. `onSelect` fires on every push, which is what the chat
 * composer uses to pull focus when the user highlights code.
 */
export const useSelection = (onSelect?: () => void) => 
{
  const [selection, setSelection] = useState("")
  const lastSelection = useRef<string | undefined>(undefined)

  useEffect(() => 
{
    let cancelled = false
    bridge.request(EVENT_NAME.moriartyTextSelection).then((text) => 
{
      if (!cancelled) 
{
        const next = text?.trim() || ""
        lastSelection.current = next
        setSelection(next)
      }
    })
    return () => 
{
      cancelled = true
    }
  }, [])

  useServerEvent(EVENT_NAME.moriartyTextSelection, (text) => 
{
    const next = text?.trim() || ""
    if (lastSelection.current === next) return
    lastSelection.current = next
    setSelection(next)
    onSelect?.()
  })

  return selection
}
