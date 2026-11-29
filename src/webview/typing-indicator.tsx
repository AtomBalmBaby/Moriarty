import React, { useEffect, useState } from "react"

import { TWINNY } from "../common/constants"
import { effectivePrefillProgress, formatInferenceProgressStatus } from "../common/inference-progress"
import { WorkspaceSearchReport } from "../common/messaging/protocol"
import type { InferenceProgressView, PrefillProgressConfig } from "../common/types"
import { ToolStepView } from "../common/types"

import type { ReasoningView } from "./reasoning-rounds"
import WorkspaceContext from "./workspace-context"

import styles from "./styles/typing-indicator.module.css"

/** What the chat knows about the turn in progress; nothing here is inferred from text. */
export interface TypingActivity {
  /** Reasoning the provider streamed for this turn; no rounds when it exposes none. */
  reasoning: ReasoningView
  /** Automatic turns after the first in this request. */
  continuation: number
  /** The TODO item marked in progress, when there is one. */
  activeTask?: string
  /** Feedback is planning the TODO list. */
  feedbackPlanning: boolean
  /** The agent's state glyph and label, the same ones the agent picker shows. */
  status?: { glyph: string; label: string }
  /** TODO items verified complete, out of all items in the list. */
  verified?: { done: number; total: number }
  /** Live provider progress for this operation; absent until the provider or fallback reports it. */
  inference?: InferenceProgressView
}

interface TypingIndicatorProps {
  /** The workspace search running for the reply that is on its way. */
  context?: WorkspaceSearchReport
  /** Tools the model is using before it has written anything. */
  steps?: ToolStepView[]
  activity?: TypingActivity
  prefillProgressConfig?: PrefillProgressConfig
}

const DEFAULT_PREFILL_PROGRESS_CONFIG: PrefillProgressConfig = {
  fillColor: "var(--vscode-progressBar-background)",
  fillOpacity: 0.32
}

const phaseOf = (steps: ToolStepView[] | undefined, activity: TypingActivity | undefined): string => {
  const inference = activity?.inference
  if (inference) return formatInferenceProgressStatus(inference)
  const waiting = steps?.find((step) => step.status === "waiting")
  if (waiting) return "Waiting for your approval"
  const running = steps?.find((step) => step.status === "running")
  if (running) return `Running ${running.name}`
  if (activity?.feedbackPlanning) return "Feedback is reviewing the plan"
  return activity?.reasoning.activeId ? "Thinking" : "Generating"
}

const TypingIndicator = ({ context, steps, activity, prefillProgressConfig }: TypingIndicatorProps) => {
  const [seconds, setSeconds] = useState(0)

  useEffect(() => {
    const started = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <div className={styles.pending}>
      <div className={styles.label}>
        <span>{TWINNY}</span>
        <span className={styles.cursor} aria-hidden="true" />
      </div>
      <div className={styles.activity}>
        {activity?.status && <span title={activity.status.label} aria-label={activity.status.label}>{activity.status.glyph}</span>}
        {activity?.inference?.phase === "prefilling" ? (
          (() => {
            const prefill = effectivePrefillProgress(activity.inference)
            const config = prefillProgressConfig ?? DEFAULT_PREFILL_PROGRESS_CONFIG
            const statusParts = [
              phaseOf(steps, activity),
              `${seconds}s`,
              activity.continuation ? `continuation ${activity.continuation}` : "",
              activity.activeTask ? `task: ${activity.activeTask}` : "",
              activity.verified?.total ? `verified ${activity.verified.done}/${activity.verified.total}` : ""
            ].filter(Boolean)
            return (
              <div
                className={styles.prefillBar}
                role="progressbar"
                aria-label={statusParts.join(" · ")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(prefill.percentage)}
              >
                <div
                  className={styles.prefillFill}
                  style={{
                    width: `${prefill.percentage}%`,
                    backgroundColor: config.fillColor,
                    opacity: config.fillOpacity
                  }}
                />
                <div className={styles.prefillText}>{statusParts.join(" · ")}</div>
              </div>
            )
          })()
        ) : (
          <>
            <span>{phaseOf(steps, activity)}</span>
            <span>{seconds}s</span>
            {!!activity?.continuation && <span>continuation {activity.continuation}</span>}
            {activity?.activeTask && <span>task: {activity.activeTask}</span>}
            {!!activity?.verified?.total && <span>verified {activity.verified.done}/{activity.verified.total}</span>}
          </>
        )}
      </div>
      {context && (
        <div className={styles.context}>
          <WorkspaceContext report={context} />
        </div>
      )}
    </div>
  )
}

export default TypingIndicator
