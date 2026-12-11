import { webviewDebugLog } from "./debug"
import type { ScrollGeometry } from "./scroll-geometry"

/** Where a scroll decision came from, so a movement can be traced to one path. */
export type ScrollOrigin =
  | "conversation-measurement"
  | "operation-anchor"
  | "jump-to-latest"
  | "scroll-lock"
  | "user-scroll"
  | "viewport-resize"
  | "reasoning-panel"

export interface ScrollDecision {
  path: "conversation" | "reasoning-panel"
  origin: ScrollOrigin
  following: boolean
  geometry: ScrollGeometry
  positionBefore: number
  target: number
  applied: boolean
  /** How much the measured content grew to cause this decision. */
  growth?: number
  /** The frame the decision was made on, as the harness counts frames. */
  frame?: number
}

const LIMIT = 2000

/**
 * The rendered geometry behind each decision the scrolling authority makes.
 * Off unless something asks for it, so the streaming path never pays for it;
 * the real-rendered checks read the recorded decisions to see how the view
 * moved over time.
 */
export const scrollInstrumentation = {
  enabled: false,
  frame: 0,
  decisions: [] as ScrollDecision[],

  record(decision: ScrollDecision): void 
{
    if (!this.enabled) return
    if (this.decisions.length >= LIMIT) this.decisions.shift()
    this.decisions.push(decision)
    webviewDebugLog(
      `[scroll-decision] ${decision.path} ${decision.origin}` +
        ` following=${decision.following}` +
        ` before=${decision.positionBefore}` +
        ` target=${decision.target}` +
        ` applied=${decision.applied}`
    )
  }
}
