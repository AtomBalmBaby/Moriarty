import React from "react"

import { liveOperationStatusFromInference } from "../common/inference-progress"
import { WorkspaceSearchReport } from "../common/messaging/protocol"
import type {
  InferenceProgressView,
  LiveOperationStatusData,
  PrefillProgressConfig
} from "../common/types"
import { ToolStepView } from "../common/types"

import LiveOperationStatus from "./live-operation-status"
import type { ReasoningView } from "./reasoning-rounds"
import WorkspaceContext from "./workspace-context"

import styles from "./styles/typing-indicator.module.css"

/** What the chat knows about the turn in progress; nothing here is inferred from text. */
export interface TypingActivity {
  /** Logical reply operation, shared across inference and reasoning representations. */
  operationId?: string
  startedAtMs?: number
  endedAtMs?: number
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

const operationOf = (
  steps: ToolStepView[] | undefined,
  activity: TypingActivity | undefined
): LiveOperationStatusData => {
  const additionalStatus: string[] = []
  if (activity?.continuation) additionalStatus.push(`continuation ${activity.continuation}`)
  if (activity?.activeTask) additionalStatus.push(`task: ${activity.activeTask}`)
  if (activity?.verified?.total) {
    additionalStatus.push(`verified ${activity.verified.done}/${activity.verified.total}`)
  }

  const waiting = steps?.find((step) => step.status === "waiting")
  if (waiting) {
    return {
      operationId: activity?.operationId ?? waiting.id,
      kind: "waiting",
      icon: "codicon-terminal",
      name: "Waiting for approval",
      description: waiting.summary,
      ...(waiting.startedAtMs !== undefined ? { startedAtMs: waiting.startedAtMs } : {}),
      ...(waiting.endedAtMs !== undefined ? { endedAtMs: waiting.endedAtMs } : {}),
      ...(additionalStatus.length ? { additionalStatus } : {})
    }
  }
  const running = steps?.find((step) => step.status === "running")
  if (running) {
    return {
      operationId: activity?.operationId ?? running.id,
      kind: "tool-execution",
      icon: "codicon-loading",
      name: "Running tool",
      description: running.summary,
      ...(running.startedAtMs !== undefined ? { startedAtMs: running.startedAtMs } : {}),
      ...(running.endedAtMs !== undefined ? { endedAtMs: running.endedAtMs } : {}),
      ...(additionalStatus.length ? { additionalStatus } : {})
    }
  }

  if (activity?.inference) {
    return liveOperationStatusFromInference(
      activity.inference,
      undefined,
      additionalStatus,
      activity.operationId
    )
  }
  if (activity?.feedbackPlanning) {
    return {
      operationId: activity.operationId ?? "feedback-plan",
      kind: "processing",
      icon: "codicon-search",
      name: "Feedback",
      description: "Reviewing the plan",
      ...(activity.startedAtMs !== undefined ? { startedAtMs: activity.startedAtMs } : {}),
      ...(activity.endedAtMs !== undefined ? { endedAtMs: activity.endedAtMs } : {}),
      ...(additionalStatus.length ? { additionalStatus } : {})
    }
  }
  if (activity?.reasoning.activeId) {
    return {
      operationId: activity.operationId ?? activity.reasoning.activeId,
      kind: "thinking",
      icon: "codicon-brain",
      name: "Thinking",
      ...(activity.startedAtMs !== undefined ? { startedAtMs: activity.startedAtMs } : {}),
      ...(activity.endedAtMs !== undefined ? { endedAtMs: activity.endedAtMs } : {}),
      ...(additionalStatus.length ? { additionalStatus } : {})
    }
  }
  return {
    operationId: activity?.operationId ?? activity?.inference?.requestId ?? "chat-generation",
    kind: "response-generation",
    icon: "codicon-comment-discussion",
    name: "Generating",
    ...(activity?.startedAtMs !== undefined ? { startedAtMs: activity.startedAtMs } : {}),
    ...(activity?.endedAtMs !== undefined ? { endedAtMs: activity.endedAtMs } : {}),
    ...(additionalStatus.length ? { additionalStatus } : {})
  }
}

const TypingIndicator = ({ context, steps, activity, prefillProgressConfig }: TypingIndicatorProps) => {
  if (activity?.inference && activity.inference.completion !== "active") return null

  return (
    <div className={styles.pending}>
      <LiveOperationStatus
        operation={operationOf(steps, activity)}
        progressConfig={prefillProgressConfig}
      />
      {context && (
        <div className={styles.context}>
          <WorkspaceContext report={context} />
        </div>
      )}
    </div>
  )
}

export default TypingIndicator
