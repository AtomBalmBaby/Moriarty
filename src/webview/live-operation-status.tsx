import React, { useEffect, useState } from "react"

import { formatLiveElapsed, formatLiveEta, liveOperationTimer } from "../common/inference-progress"
import type { LiveOperationStatusData, PrefillProgressConfig } from "../common/types"

import styles from "./styles/live-operation-status.module.css"

export interface LiveOperationStatusProps {
  operation: LiveOperationStatusData
  progressConfig?: PrefillProgressConfig
}

const DEFAULT_PROGRESS_CONFIG: PrefillProgressConfig = {
  fillColor: "var(--vscode-progressBar-background)",
  fillOpacity: 0.32
}

const countLabel = (value: number): string =>
  value.toLocaleString("en-US")

const LiveOperationStatus = ({ operation, progressConfig }: LiveOperationStatusProps) => 
{
  const [clockTick, setClockTick] = useState(Date.now())
  const [detailsOpen, setDetailsOpen] = useState(false)

  useEffect(() => 
{
    const now = Date.now()
    liveOperationTimer.start(operation.operationId, operation.startedAtMs, operation.elapsedMs, now)
    if (operation.endedAtMs !== undefined) 
{
      liveOperationTimer.stop(operation.operationId, operation.endedAtMs)
      setClockTick(now)
      return
    }
    const timer = window.setInterval(() => setClockTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [operation.operationId, operation.startedAtMs, operation.endedAtMs])

  const mountedElapsedMs = liveOperationTimer.elapsed(
    operation.operationId,
    clockTick,
    operation.startedAtMs,
    operation.endedAtMs,
    operation.elapsedMs
  )

  const parts: string[] = [operation.name]
  if (operation.description) parts.push(operation.description)

  if (
    typeof operation.currentTokens === "number" &&
    Number.isFinite(operation.currentTokens)
  ) 
{
    if (
      typeof operation.totalTokens === "number" &&
      Number.isFinite(operation.totalTokens) &&
      operation.totalTokens > 0
    ) 
{
      if (operation.kind === "prefill") 
{
        parts.push(`${countLabel(operation.currentTokens)} / ${countLabel(operation.totalTokens)}`)
      }
 else 
{
        parts.push(`${countLabel(operation.currentTokens)} / ${countLabel(operation.totalTokens)} tokens`)
      }
    }
 else 
{
      parts.push(operation.kind === "prefill"
        ? countLabel(operation.currentTokens)
        : `${countLabel(operation.currentTokens)} tokens`)
    }
  }

  if (
    typeof operation.processingRate === "number" &&
    Number.isFinite(operation.processingRate) &&
    operation.processingRate > 0
  ) 
{
    parts.push(operation.kind === "prefill"
      ? `${operation.processingRate.toFixed(1)} t/s`
      : `${operation.processingRate.toFixed(1)} tok/s`)
  }

  if (
    typeof operation.estimatedTimeRemainingMs === "number" &&
    Number.isFinite(operation.estimatedTimeRemainingMs)
  ) 
{
    const eta = formatLiveEta(operation.estimatedTimeRemainingMs)
    if (eta) parts.push(eta)
  }

  if (mountedElapsedMs >= 0) 
{
    parts.push(formatLiveElapsed(mountedElapsedMs))
  }
  if (operation.additionalStatus?.length) parts.push(...operation.additionalStatus)

  const text = parts.filter(Boolean).join(" · ")
  const percentage =
    typeof operation.progressPercentage === "number" &&
    Number.isFinite(operation.progressPercentage)
      ? Math.min(100, Math.max(0, operation.progressPercentage))
      : undefined
  const config = progressConfig ?? DEFAULT_PROGRESS_CONFIG
  const iconClass = operation.icon.startsWith("codicon-")
    ? `codicon ${operation.icon}`
    : `codicon codicon-${operation.icon}`
  const fallbackThinkingIcon = operation.kind === "thinking"

  return (
    <div
      className={styles.statusWrap}
      role="status"
      aria-live="polite"
      data-live-operation-id={operation.operationId}
      data-live-operation-kind={operation.kind}
    >
      <div className={styles.status}>
        <span className={styles.icon} aria-hidden="true">
          {fallbackThinkingIcon ? (
            <span className={[styles.brainFallback, styles.thinkingIcon].join(" ")} aria-hidden="true">🧠</span>
          ) : (
            <span
              className={[
                iconClass,
                operation.icon.includes("loading") ? "codicon-modifier-spin" : "",
                operation.kind === "prefill" ? styles.prefillIcon : ""
              ].filter(Boolean).join(" ")}
            />
          )}
        </span>
        {percentage !== undefined ? (
        <div
          className={styles.progressBar}
          role="progressbar"
          aria-label={text}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percentage)}
        >
          <div
            className={styles.progressFill}
            style={{
              width: `${percentage}%`,
              backgroundColor: config.fillColor,
              opacity: config.fillOpacity
            }}
          />
          <div className={styles.progressText}>{text}</div>
        </div>
        ) : (
          <div className={styles.text}>{text}</div>
        )}
        {operation.details !== undefined && (
          <button
            type="button"
            className={styles.detailsToggle}
            aria-expanded={detailsOpen}
            aria-label={detailsOpen ? "Hide generated tool arguments" : "Show generated tool arguments"}
            title={detailsOpen ? "Hide generated tool arguments" : "Show generated tool arguments"}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <span className={`codicon ${detailsOpen ? "codicon-chevron-down" : "codicon-chevron-right"}`} aria-hidden="true" />
          </button>
        )}
      </div>
      {detailsOpen && operation.details !== undefined && (
        <pre className={styles.details}>{operation.details}</pre>
      )}
    </div>
  )
}

export default LiveOperationStatus
