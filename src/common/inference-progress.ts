import { toolActivityDescription } from "./tool-activity"
import type { InferenceProgressView, LiveOperationStatusData } from "./types"

export interface EffectivePrefillProgress {
  processed: number
  total: number
  cached: number
  percentage: number
}

export const effectivePrefillProgress = (
  snapshot: InferenceProgressView
): EffectivePrefillProgress => 
{
  const count = (value: number | undefined): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : undefined
  const processed = count(snapshot.processedPromptTokens)
  const total = count(snapshot.totalPromptTokens)
  const cached = count(snapshot.cachedPromptTokens) ?? 0
  if (processed === undefined || total === undefined || total <= 0) 
{
    return { processed: 0, total: 0, cached, percentage: 0 }
  }
  const effectiveProcessed = Math.max(0, processed - cached)
  const effectiveTotal = Math.max(0, total - cached)
  return {
    processed: effectiveProcessed,
    total: effectiveTotal,
    cached,
    percentage:
      effectiveTotal > 0
        ? Math.min(100, Math.max(0, (effectiveProcessed / effectiveTotal) * 100))
        : 0
  }
}

const countLabel = (value: number | undefined): string | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0
    ? value.toLocaleString("en-US")
    : undefined

const rateLabel = (value: number | undefined): string | undefined =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? `${value.toFixed(1)} tok/s`
    : undefined

const etaLabel = (seconds: number): string | undefined => 
{
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  const total = Math.ceil(seconds)
  if (total < 60) return `ETA ${total}s`
  if (total < 3600) 
{
    const minutes = Math.floor(total / 60)
    const remainingSeconds = total % 60
    return remainingSeconds
      ? `ETA ${minutes}m ${remainingSeconds}s`
      : `ETA ${minutes}m`
  }
  const hours = Math.floor(total / 3600)
  const remainingMinutes = Math.floor((total % 3600) / 60)
  return remainingMinutes
    ? `ETA ${hours}h ${remainingMinutes}m`
    : `ETA ${hours}h`
}

export const formatInferenceProgressStatus = (
  snapshot: InferenceProgressView,
  now: number = Date.now()
): string => 
{
  if (snapshot.phase === "prefilling") 
{
    const prefill = effectivePrefillProgress(snapshot)
    const parts: string[] = ["Prefill"]
    const processed = countLabel(prefill.processed)
    const total = countLabel(prefill.total)
    if (processed && total) parts.push(`${processed} / ${total}`)
    const rate = snapshot.processingRate && snapshot.processingRate > 0
      ? `${snapshot.processingRate.toFixed(1)} t/s`
      : undefined
    if (rate) parts.push(rate)
    if (prefill.total > prefill.processed && snapshot.processingRate) 
{
      const eta = etaLabel((prefill.total - prefill.processed) / snapshot.processingRate)
      if (eta) parts.push(eta)
    }
    const noConfirmedMs = now - snapshot.lastConfirmedProgressMs
    if (noConfirmedMs >= 30_000 && snapshot.telemetryAvailable) 
{
      return `Prefill · No confirmed progress for ${Math.floor(noConfirmedMs / 1000)}s`
    }
    return parts.join(" · ")
  }
  if (snapshot.phase === "thinking") 
{
    const parts = ["Thinking"]
    const tokens = countLabel(snapshot.reasoningTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "generating-response") 
{
    const parts = ["Generating"]
    const tokens = countLabel(snapshot.generatedOutputTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "generating-tool-call") 
{
    const parts = [
      snapshot.toolCallName
        ? toolActivityDescription(snapshot.toolCallName, undefined, "preparation")
        : "Preparing tool call"
    ]
    const tokens = countLabel(snapshot.toolCallTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "waiting-for-tool-acknowledgement") 
{
    return "Waiting for tool-result acknowledgement"
  }
  if (snapshot.phase === "waiting-for-provider-output") 
{
    return "Waiting for provider output"
  }
  if (snapshot.phase === "automatic-retry") 
{
    return "Automatic provider retry"
  }
  if (snapshot.phase === "timeout") 
{
    return "Provider continuation timed out"
  }
  if (snapshot.phase === "reconnecting") 
{
    const parts = ["Reconnecting"]
    if (snapshot.reconnectionAttempt) parts.push(`attempt ${snapshot.reconnectionAttempt}`)
    if (snapshot.reconnectionNextAttemptMs !== undefined) parts.push(`next in ${formatLiveElapsed(snapshot.reconnectionNextAttemptMs)}`)
    return parts.join(" · ")
  }
  if (snapshot.phase === "waiting-for-telemetry" || !snapshot.telemetryAvailable) 
{
    return "Waiting for model output · Provider progress unavailable"
  }
  return snapshot.phase === "completed"
    ? "Completed"
    : snapshot.phase === "cancelled"
      ? "Cancelled"
      : snapshot.phase === "failed"
        ? "Failed"
        : "Generating"
}

export const formatLiveElapsed = (elapsedMs: number): string => 
{
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return ""
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`
}

/**
 * Presentation fallback for operations that have not supplied authoritative
 * lifecycle timestamps. The start is owned by operation id, not the mounted
 * React component, so virtualization remounts cannot restart the clock.
 */
export class LiveOperationTimer 
{
  private readonly starts = new Map<string, number>()
  private readonly ends = new Map<string, number>()

  start(operationId: string, startedAtMs?: number, elapsedMs?: number, now: number = Date.now()): number 
{
    const existing = this.starts.get(operationId)
    if (existing !== undefined) return existing
    const started = startedAtMs !== undefined
      ? startedAtMs
      : elapsedMs !== undefined
        ? now - Math.max(0, elapsedMs)
        : now
    this.starts.set(operationId, started)
    return started
  }

  stop(operationId: string, endedAtMs: number): void 
{
    if (!this.ends.has(operationId)) this.ends.set(operationId, endedAtMs)
  }

  elapsed(operationId: string, now: number = Date.now(), startedAtMs?: number, endedAtMs?: number, suppliedElapsedMs?: number): number 
{
    const started = startedAtMs !== undefined
      ? this.start(operationId, startedAtMs)
      : this.start(operationId, undefined, suppliedElapsedMs, now)
    const ended = endedAtMs ?? this.ends.get(operationId)
    if (ended !== undefined) return Math.max(0, ended - started)
    return Math.max(0, now - started)
  }

  forget(operationId: string): void 
{
    this.starts.delete(operationId)
    this.ends.delete(operationId)
  }
}

export const liveOperationTimer = new LiveOperationTimer()

export const formatLiveEta = (milliseconds: number): string | undefined => 
{
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return undefined
  return etaLabel(milliseconds / 1000)
}

const inferenceIcon = (snapshot: InferenceProgressView): string => 
{
  switch (snapshot.phase) 
{
    case "prefilling":
      return "codicon-database"
    case "thinking":
      return "codicon-brain"
    case "generating-tool-call":
      return "codicon-tools"
    case "waiting-for-tool-acknowledgement":
      return "codicon-clock"
    case "waiting-for-provider-output":
    case "automatic-retry":
      return "codicon-loading"
    case "timeout":
      return "codicon-error"
    case "reconnecting":
      return "codicon-refresh"
    case "generating-response":
      return "codicon-comment-discussion"
    case "waiting-for-telemetry":
      return "codicon-clock"
    default:
      return "codicon-loading"
  }
}

/** Maps provider telemetry into the common live-operation presentation shape. */
export const liveOperationStatusFromInference = (
  snapshot: InferenceProgressView,
  elapsedMs?: number,
  additionalStatus?: readonly string[],
  operationIdOverride?: string
): LiveOperationStatusData => 
{
  const operationId = operationIdOverride ?? snapshot.requestId ?? snapshot.slotId ?? snapshot.providerId ?? "inference"
  const authoritativeElapsedMs = snapshot.elapsedMs ?? elapsedMs
  const base: LiveOperationStatusData = {
    operationId,
    kind: "processing",
    icon: inferenceIcon(snapshot),
    name: "Processing",
    ...(snapshot.startedAtMs !== undefined ? { startedAtMs: snapshot.startedAtMs } : {}),
    ...(snapshot.endedAtMs !== undefined ? { endedAtMs: snapshot.endedAtMs } : {}),
    ...(authoritativeElapsedMs !== undefined ? { elapsedMs: authoritativeElapsedMs } : {}),
    ...(additionalStatus?.length ? { additionalStatus } : {})
  }

  if (snapshot.phase === "prefilling") 
{
    const prefill = effectivePrefillProgress(snapshot)
    const status: LiveOperationStatusData = {
      ...base,
      kind: "prefill",
      name: "Prefill",
      ...(prefill.total > 0
        ? {
            currentTokens: prefill.processed,
            totalTokens: prefill.total,
            progressPercentage: prefill.percentage
          }
        : {}),
      ...(typeof snapshot.processingRate === "number" &&
      Number.isFinite(snapshot.processingRate) &&
      snapshot.processingRate > 0
        ? { processingRate: snapshot.processingRate }
        : {}),
      ...(typeof snapshot.processingRate === "number" &&
      snapshot.processingRate > 0 &&
      prefill.total > prefill.processed
        ? {
            estimatedTimeRemainingMs:
              ((prefill.total - prefill.processed) / snapshot.processingRate) * 1000
          }
        : {})
    }
    return status
  }
  if (snapshot.phase === "thinking") 
{
    return {
      ...base,
      kind: "thinking",
      name: "Thinking",
      ...(countLabel(snapshot.reasoningTokens)
        ? { currentTokens: snapshot.reasoningTokens }
        : {}),
      ...(typeof snapshot.processingRate === "number" &&
      Number.isFinite(snapshot.processingRate) &&
      snapshot.processingRate > 0
        ? { processingRate: snapshot.processingRate }
        : {})
    }
  }
  if (snapshot.phase === "generating-response") 
{
    return {
      ...base,
      kind: "response-generation",
      name: "Generating",
      ...(countLabel(snapshot.generatedOutputTokens)
        ? { currentTokens: snapshot.generatedOutputTokens }
        : {}),
      ...(typeof snapshot.processingRate === "number" &&
      Number.isFinite(snapshot.processingRate) &&
      snapshot.processingRate > 0
        ? { processingRate: snapshot.processingRate }
        : {})
    }
  }
  if (snapshot.phase === "generating-tool-call") 
{
    return {
      ...base,
      kind: "tool-call-generation",
      name: snapshot.toolCallName
        ? toolActivityDescription(snapshot.toolCallName, undefined, "preparation")
        : "Preparing tool call",
      ...(countLabel(snapshot.toolCallTokens)
        ? { currentTokens: snapshot.toolCallTokens }
        : {}),
      ...(typeof snapshot.processingRate === "number" &&
      Number.isFinite(snapshot.processingRate) &&
      snapshot.processingRate > 0
        ? { processingRate: snapshot.processingRate }
        : {})
    }
  }
  if (snapshot.phase === "waiting-for-tool-acknowledgement") 
{
    return {
      ...base,
      kind: "waiting",
      name: "Waiting for tool-result acknowledgement",
      description: "Copilot has not confirmed receipt",
      icon: "codicon-clock"
    }
  }
  if (snapshot.phase === "waiting-for-provider-output") 
{
    return {
      ...base,
      kind: "waiting",
      name: "Waiting for provider output",
      description: "Tool result acknowledged",
      icon: "codicon-loading"
    }
  }
  if (snapshot.phase === "automatic-retry") 
{
    return {
      ...base,
      kind: "processing",
      name: "Automatic provider retry",
      description: snapshot.providerError ?? "The provider turn is being retried",
      icon: "codicon-refresh"
    }
  }
  if (snapshot.phase === "timeout") 
{
    return {
      ...base,
      kind: "waiting",
      name: "Provider continuation timed out",
      description: "The existing SDK turn produced no resumed output",
      icon: "codicon-error"
    }
  }
  if (snapshot.phase === "reconnecting") 
{
    const additional: string[] = []
    if (snapshot.reconnectionAttempt !== undefined) additional.push(`attempt ${snapshot.reconnectionAttempt}`)
    if (snapshot.reconnectionNextAttemptMs !== undefined) additional.push(`next attempt in ${formatLiveElapsed(snapshot.reconnectionNextAttemptMs)}`)
    return {
      ...base,
      kind: "waiting",
      name: "Reconnecting to provider",
      description: snapshot.reconnectionError ?? "The provider connection was lost; recovery is retrying",
      ...(additional.length ? { additionalStatus: additional } : {})
    }
  }
  if (snapshot.phase === "waiting-for-telemetry" || !snapshot.telemetryAvailable) 
{
    return {
      ...base,
      kind: "waiting",
      name: "Waiting",
      description: "Waiting for model output",
      icon: "codicon-clock"
    }
  }
  if (snapshot.phase === "connecting" || snapshot.phase === "queued") 
{
    return {
      ...base,
      kind: "processing",
      name: snapshot.phase === "queued" ? "Queued" : "Connecting"
    }
  }
  return base
}
