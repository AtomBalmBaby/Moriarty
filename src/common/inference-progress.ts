import type { InferenceProgressView } from "./types"

export interface EffectivePrefillProgress {
  processed: number
  total: number
  cached: number
  percentage: number
}

export const effectivePrefillProgress = (
  snapshot: InferenceProgressView
): EffectivePrefillProgress => {
  const count = (value: number | undefined): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : undefined
  const processed = count(snapshot.processedPromptTokens)
  const total = count(snapshot.totalPromptTokens)
  const cached = count(snapshot.cachedPromptTokens) ?? 0
  if (processed === undefined || total === undefined || total <= 0) {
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

const etaLabel = (seconds: number): string | undefined => {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  const total = Math.ceil(seconds)
  if (total < 60) return `ETA ${total}s`
  if (total < 3600) {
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
): string => {
  if (snapshot.phase === "prefilling") {
    const prefill = effectivePrefillProgress(snapshot)
    const parts: string[] =
      prefill.total > 0
        ? [`Prefill ${prefill.percentage.toFixed(1)}%`]
        : ["Prefill"]
    const processed = countLabel(prefill.processed)
    const total = countLabel(prefill.total)
    if (processed && total) parts.push(`${processed} / ${total} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    if (prefill.total > prefill.processed && snapshot.processingRate) {
      const eta = etaLabel((prefill.total - prefill.processed) / snapshot.processingRate)
      if (eta) parts.push(eta)
    }
    const noConfirmedMs = now - snapshot.lastConfirmedProgressMs
    if (noConfirmedMs >= 30_000 && snapshot.telemetryAvailable) {
      return `Prefill · No confirmed progress for ${Math.floor(noConfirmedMs / 1000)}s`
    }
    return parts.join(" · ")
  }
  if (snapshot.phase === "thinking") {
    const parts = ["Thinking"]
    const tokens = countLabel(snapshot.reasoningTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "generating-response") {
    const parts = ["Generating"]
    const tokens = countLabel(snapshot.generatedOutputTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "generating-tool-call") {
    const parts = [`Tool call${snapshot.toolCallName ? `: ${snapshot.toolCallName}` : ""}`]
    const tokens = countLabel(snapshot.toolCallTokens)
    if (tokens) parts.push(`${tokens} tokens`)
    const rate = rateLabel(snapshot.processingRate)
    if (rate) parts.push(rate)
    return parts.join(" · ")
  }
  if (snapshot.phase === "waiting-for-telemetry" || !snapshot.telemetryAvailable) {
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
