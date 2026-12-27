import { useEffect, useState } from "react"

export interface ClockWidgetProps {
  instanceId: string
}

const pad = (value: number): string => value.toString().padStart(2, "0")

/** Local 24-hour time as zero-padded HH:mm:ss. */
export const formatClockTime = (date: Date): string =>
  `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`

/**
 * The first functional canvas widget: a digital clock showing local 24-hour
 * time, updated once per second. Each instance owns its own timer and clears
 * it when the widget is removed or disposed. Styling comes from the canvas
 * theme variables, so the widget follows the active VS Code theme and adapts
 * to its container dimensions through container-query sizing.
 */
export const ClockWidget = ({ instanceId }: ClockWidgetProps) => {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <div className="moriarty-clock" data-instance-id={instanceId}>
      <span className="moriarty-clock-time" role="timer" aria-label={`Clock ${instanceId}`}>
        {formatClockTime(now)}
      </span>
    </div>
  )
}