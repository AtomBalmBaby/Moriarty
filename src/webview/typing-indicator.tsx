import React, { useEffect, useState } from "react"

import { TWINNY } from "../common/constants"
import { WorkspaceSearchReport } from "../common/messaging/protocol"
import type { InferenceProgressView } from "../common/types"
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
}

const count = (value: number | undefined): string | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0
    ? value.toLocaleString()
    : undefined

const rateLabel = (value: number | undefined): string | undefined =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? `${value.toFixed(1)} tok/s`
    : undefined

const etaLabel = (remaining: number, rate: number): string | undefined => {
  if (!Number.isFinite(remaining) || !Number.isFinite(rate) || remaining <= 0 || rate <= 0) return undefined
  const seconds = Math.ceil(remaining / rate)
  if (seconds < 60) return `ETA ${seconds}s`
  const minutes = Math.ceil(seconds / 60)
  return `ETA ~${minutes}m`
}

const phaseOf = (steps: ToolStepView[] | undefined, activity: TypingActivity | undefined): string => {
  const inference = activity?.inference
  if (inference) {
    if (inference.phase === "prefilling") {
      const processed = inference.processedPromptTokens
      const total = inference.totalPromptTokens
      const cached = inference.cachedPromptTokens
      const effectiveProcessed =
        processed !== undefined && cached !== undefined ? Math.max(0, processed - cached) : processed
      const effectiveTotal =
        total !== undefined && cached !== undefined ? Math.max(0, total - cached) : total
      const percentage =
        effectiveProcessed !== undefined &&
        effectiveTotal !== undefined &&
        effectiveProcessed >= 0 &&
        effectiveTotal > 0
          ? Math.min(100, Math.max(0, (effectiveProcessed / effectiveTotal) * 100))
          : undefined
      const parts: string[] = []
      if (percentage !== undefined) parts.push(`Prefill ${percentage.toFixed(1)}%`)
      else parts.push("Prefill")
      if (
        effectiveProcessed !== undefined &&
        effectiveTotal !== undefined &&
        count(effectiveProcessed) &&
        count(effectiveTotal)
      ) {
        parts.push(`${count(effectiveProcessed)} / ${count(effectiveTotal)} tokens`)
      }
      const rate = rateLabel(inference.processingRate)
      if (rate) parts.push(rate)
      if (effectiveProcessed !== undefined && effectiveTotal !== undefined && inference.processingRate) {
        const eta = etaLabel(effectiveTotal - effectiveProcessed, inference.processingRate)
        if (eta) parts.push(eta)
      }
      const noConfirmedMs = Date.now() - inference.lastConfirmedProgressMs
      if (noConfirmedMs >= 30_000 && inference.telemetryAvailable) {
        return `Prefill · No confirmed progress for ${Math.floor(noConfirmedMs / 1000)}s`
      }
      return parts.join(" · ")
    }
    if (inference.phase === "thinking") {
      const parts = ["Thinking"]
      const tokens = count(inference.reasoningTokens)
      if (tokens) parts.push(`${tokens} tokens`)
      const rate = rateLabel(inference.processingRate)
      if (rate) parts.push(rate)
      return parts.join(" · ")
    }
    if (inference.phase === "generating-response") {
      const parts = ["Generating"]
      const tokens = count(inference.generatedOutputTokens)
      if (tokens) parts.push(`${tokens} tokens`)
      const rate = rateLabel(inference.processingRate)
      if (rate) parts.push(rate)
      return parts.join(" · ")
    }
    if (inference.phase === "generating-tool-call") {
      const parts = [`Tool call${inference.toolCallName ? `: ${inference.toolCallName}` : ""}`]
      const tokens = count(inference.toolCallTokens)
      if (tokens) parts.push(`${tokens} tokens`)
      const rate = rateLabel(inference.processingRate)
      if (rate) parts.push(rate)
      return parts.join(" · ")
    }
    if (inference.phase === "waiting-for-telemetry" || !inference.telemetryAvailable) {
      return "Waiting for model output · Provider progress unavailable"
    }
  }
  const waiting = steps?.find((step) => step.status === "waiting")
  if (waiting) return "Waiting for your approval"
  const running = steps?.find((step) => step.status === "running")
  if (running) return `Running ${running.name}`
  if (activity?.feedbackPlanning) return "Feedback is reviewing the plan"
  return activity?.reasoning.activeId ? "Thinking" : "Generating"
}

const TypingIndicator = ({ context, steps, activity }: TypingIndicatorProps) => {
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
        <span>{phaseOf(steps, activity)}</span>
        <span>{seconds}s</span>
        {!!activity?.continuation && <span>continuation {activity.continuation}</span>}
        {activity?.activeTask && <span>task: {activity.activeTask}</span>}
        {!!activity?.verified?.total && <span>verified {activity.verified.done}/{activity.verified.total}</span>}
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
