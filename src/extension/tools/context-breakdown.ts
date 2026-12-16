/**
 * What a tool-loop request is made of, for the trace log. Each row is
 * measured in characters from what is sent; tokens are that count divided
 * by the loop's chars-per-token estimate, so only the server's own count
 * (see `formatCountedTokens`) is the real figure.
 */

import type { CompactionDecisionRecord, InferencePerformanceRecord, OperationStatistics } from "../context/diagnostics"

import type { ContextDiagnostics, ContextUsage } from "./budget"

export const BREAKDOWN_ROWS = {
  system: "system / agent instructions",
  toolInstructions: "tool instructions",
  projectInstructions: "project instructions",
  schemas: "tool schemas",
  context: "TODO / evidence context",
  history: "conversation history",
  calls: "model's tool calls",
  results: "tool results",
  closing: "closing prompt"
} as const

export type BreakdownRow = keyof typeof BREAKDOWN_ROWS

export type RowChars = Record<BreakdownRow, number>

export interface RequestBreakdown {
  rows: { row: BreakdownRow; label: string; chars: number; tokens: number }[]
  chars: number
  tokens: number
  charsPerToken: number
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

export const buildBreakdown = (chars: RowChars, charsPerToken: number): RequestBreakdown => 
{
  const rows = (Object.keys(BREAKDOWN_ROWS) as BreakdownRow[]).map((row) => ({
    row,
    label: BREAKDOWN_ROWS[row],
    chars: chars[row],
    tokens: Math.ceil(chars[row] / charsPerToken)
  }))
  return {
    rows,
    chars: sum(rows.map((line) => line.chars)),
    tokens: sum(rows.map((line) => line.tokens)),
    charsPerToken
  }
}

/** `10,100`: digits in groups of three. */
export const groupDigits = (n: number) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")

export const formatRequestBreakdown = (request: number, mode: string, breakdown: RequestBreakdown): string => 
{
  const labelWidth = Math.max("total".length, ...breakdown.rows.map((line) => line.label.length)) + 2
  const tokenWidth = Math.max(...[...breakdown.rows.map((line) => line.tokens), breakdown.tokens].map((n) => groupDigits(n).length))
  const charWidth = Math.max(...[...breakdown.rows.map((line) => line.chars), breakdown.chars].map((n) => groupDigits(n).length))
  const row = (label: string, tokens: number, chars: number) =>
    `  ${label.padEnd(labelWidth)}${groupDigits(tokens).padStart(tokenWidth)} tokens  (${groupDigits(chars).padStart(charWidth)} chars)`
  const total = row("total", breakdown.tokens, breakdown.chars)
  return [
    `[Context] tool-loop request ${request} (${mode}, ~${breakdown.charsPerToken.toFixed(1)} chars per token)`,
    ...breakdown.rows.map((line) => row(line.label, line.tokens, line.chars)),
    `  ${"-".repeat(total.length - 2)}`,
    total
  ].join("\n")
}

/** The server's count of the same request, against the breakdown's estimate. */
export const formatCountedTokens = (request: number, breakdown: RequestBreakdown, counted: number): string => 
{
  const off = counted ? ((breakdown.tokens - counted) / counted) * 100 : 0
  return `[Context] tool-loop request ${request} · server counted ${groupDigits(counted)} prompt tokens; breakdown estimated ${groupDigits(breakdown.tokens)} (${off >= 0 ? "+" : ""}${off.toFixed(1)}%)`
}

/** A request as Moriarty built it, before any provider adapter serializes or transforms it. */
export interface FullRequestPayload {
  mode: string
  messages: unknown[]
  /** The tool definitions offered with this request; empty when none are offered. */
  tools: unknown[]
}

/**
 * The whole request for the trace log. Capped at `limit` characters so one
 * large request cannot flood the log. The output is what Moriarty sent to the
 * adapter, not the bytes a provider receives.
 */
export const formatFullRequestTrace = (step: number, payload: FullRequestPayload, limit = 200_000): string => 
{
  const body = JSON.stringify({ messages: payload.messages, tools: payload.tools }, null, 2)
  const header = `[Context] tool-loop request ${step + 1} full payload (${payload.mode}; Moriarty-side, not provider-serialized; ${groupDigits(body.length)} chars)`
  if (body.length <= limit) return `${header}\n${body}`
  return `${header}\n${body.slice(0, limit)}\n… truncated at ${groupDigits(limit)} of ${groupDigits(body.length)} chars`
}

/**
 * One tool-loop request as counts for the log, including what the projector pruned and why. Counts only,
 * no content; every token figure is an estimate unless the server counted it (`formatCountedTokens`), and
 * utilization is prompt tokens, not memory occupancy.
 */
export const formatContextLog = (model: string, entry: ContextDiagnostics): string => 
{
  const { capacity, fresh, removed, projection } = entry
  const pruning = projection === undefined
    ? "projection not configured"
    : `${projection.enabled ? "projected threshold" : "pruning is off"} at ${projection.thresholdPercent}% of the context capacity (${groupDigits(projection.projectedThreshold)} tokens, stopping at ${groupDigits(projection.targetTokens)}), pruned stale=${projection.removedStale} valid=${projection.removedValid} favourites_compacted=${projection.compactedFavourites}${projection.targetAchieved === false ? " target not reached" : ""}; ${projection.reason}`
  return [
    `[Context] tool-loop request ${entry.request} (${model})`,
    `planned for ${groupDigits(capacity.tokens)} tokens from the ${capacity.basis ?? capacity.source}${capacity.assumed ? " (assumed)" : ""}`,
    `trigger ${groupDigits(entry.threshold)} of the capacity, reserve ${groupDigits(entry.reserved)}, margin ${groupDigits(entry.margin)}, prompt budget ${groupDigits(entry.promptBudget)}, admission boundary ${groupDigits(entry.admissionLimitTokens ?? 0)}`,
    `estimated ${groupDigits(entry.estimatedPromptTokens)} tokens, ${groupDigits(entry.remainingTokens)} left inside the admission boundary`,
    `utilization against the ${groupDigits(capacity.tokens)}-token context capacity ${entry.utilizationPercent}% (a prompt-token estimate, not what the server holds in memory)`,
    pruning,
    `fresh ${fresh.retained}/${fresh.total} cut=${fresh.cut} omitted=${fresh.omitted} preserved_unrecoverable=${entry.preservedUnrecoverable ?? 0} removedOlder=${removed.olderResults.results} removedFresh=${removed.freshResults.results} exhausted=${entry.exhausted}; reason=${entry.reason}`
  ].join(" · ")
}

/** Compact context statistics for the info log: capacity and its discovery source, the planning budget with its explicit
 * reservations, prompt usage with the context capacity as the consistent denominator, the admission boundary as its own
 * token figure, and the active strategy's trigger and target. The planning budget, the admission boundary and the trigger
 * are different figures and must not be read as interchangeable percentages. */
export const formatContextStats = (model: string, usage: ContextUsage): string =>
{
  const counted = usage.counted ? "server counted" : "Moriarty estimate"
  const capacity = usage.capacity ?? 0
  const budget = usage.planningBudget ?? 0
  const physical = capacity > 0 ? Math.round((usage.tokens / capacity) * 1000) / 10 : 0
  const source = usage.capacityBasis ?? usage.capacitySource ?? "unspecified"
  const reservations = usage.reasoningTokens || usage.outputTokens || usage.margin
    ? ` · reasoning ${groupDigits(usage.reasoningTokens ?? 0)} · output ${groupDigits(usage.outputTokens ?? 0)} · margin ${groupDigits(usage.margin ?? 0)}`
    : ""
  const headroom = usage.headroomTokens ?? Math.max(0, budget - usage.tokens)
  // The admission boundary is reported as its own token figure, never as another percentage of it.
  const admission = usage.admissionLimitTokens ?? 0
  const strategy = usage.strategy === undefined || usage.strategy === ""
    ? ""
    : ` · strategy ${usage.strategy} · trigger ${usage.thresholdPercent ?? 0}% (${groupDigits(usage.projectedThreshold ?? 0)} tokens) · target ${usage.targetPercent ?? 0}% (${groupDigits(usage.targetTokens ?? 0)} tokens)`
  // The configured figures are percents of the context capacity as written; the effective ones are what compaction
  // actually acts at inside the admission boundary. They are shown apart and never substituted for each other.
  const reconciled = usage.policyReconciliation === undefined || usage.policyReconciliation === ""
    ? ""
    : ` · effective trigger ${groupDigits(usage.effectiveThresholdTokens ?? usage.projectedThreshold ?? 0)} tokens · effective target ${groupDigits(usage.effectiveTargetTokens ?? usage.targetTokens ?? 0)} tokens · reconciled into the admission boundary`
  return `[Context] ${model} · capacity ${groupDigits(capacity)} (${source}) · planning budget ${groupDigits(budget)}${reservations} · prompt used ${groupDigits(usage.tokens)} (${counted}) · ${physical}% of the context capacity · admission boundary ${groupDigits(admission)} · headroom ${groupDigits(headroom)}${strategy}${reconciled}`
}

/** One compaction as it happened: what the strategy decided, what the shared machinery did, and whether the target was met. */
export const formatCompactionDecision = (record: CompactionDecisionRecord): string =>
{
  const shortfall = record.targetAchieved ? ""
    : ` · target not reached${record.shortfallReason === undefined ? "" : `: ${record.shortfallReason}`}`
  const problems = record.problems === undefined || record.problems.length === 0 ? "" : ` · problems: ${record.problems.join("; ")}`
  return [
    `[Context] compaction #${record.sequence} (${record.operationId}) · ${record.strategy} · ${record.trigger}`,
    `prompt ${groupDigits(record.promptTokensBefore)} → ${groupDigits(record.promptTokensAfter)} tokens · reclaimed ${groupDigits(record.tokensReclaimed)} · requested target ${groupDigits(record.requestedTargetTokens)}${shortfall}`,
    `projection: stale ${record.staleRemoved}, valid ${record.validRemoved}, favourites ${record.favouritesCompacted} compacted; ${record.referencesCreated} body(ies) replaced by references (evidence stays retrievable in the store); ${record.bodiesRemoved} result(s) removed from the conversation; ${record.protectedRetained} protected segment(s) retained`,
    `host-side duration ${record.durationMs} ms${problems}`
  ].join("\n")
}

/** One inference request's measured performance. Provider figures are shown only when reported; nothing is fabricated. */
export const formatInferencePerformance = (record: InferencePerformanceRecord): string =>
{
  const prompt = record.promptTokens === undefined
    ? "prompt tokens not reported"
    : `prompt ${groupDigits(record.promptTokens)} (${record.promptTokensSource === "provider" ? "provider" : "host estimate"})`
  const cached = record.cachedPromptTokens === undefined ? "" : ` · cached ${groupDigits(record.cachedPromptTokens)}`
  const processed = record.processedPromptTokens === undefined
    ? ""
    : ` · newly prefill ${groupDigits(record.processedPromptTokens)}${record.prefillMs === undefined ? "" : ` in ${groupDigits(record.prefillMs)} ms (provider, ${((record.processedPromptTokens / (record.prefillMs / 1000)) || 0).toFixed(1)} tok/s)`}`
  const generation = record.generationMs === undefined
    ? ""
    : ` · generation ${groupDigits(record.generationMs)} ms (host-measured)${record.outputTokens === undefined ? "" : ` · ${((record.outputTokens / (record.generationMs / 1000)) || 0).toFixed(1)} tok/s`}`
  const reasoning = record.reasoningTokens === undefined ? "reasoning tokens not reported" : `reasoning ${groupDigits(record.reasoningTokens)}`
  const output = record.outputTokens === undefined ? "output tokens not reported" : `output ${groupDigits(record.outputTokens)}`
  const total = record.totalMs === undefined ? "" : ` · total ${groupDigits(record.totalMs)} ms (host)`
  return `[Context] request ${record.requestId} (step ${record.step}) · ${prompt}${cached}${processed}${generation} · ${reasoning} · ${output}${total}`
}

/** The cumulative performance report at operation termination, over whatever the operation accumulated. */
export const formatOperationStatistics = (stats: OperationStatistics): string =>
{
  const c = stats.compactions
  return [
    `[Context] operation ${stats.operationId} (${stats.status}) cumulative`,
    `${stats.requests} inference request(s) · ${c.total} compaction(s): proactive ${c.proactive}, explicit ${c.explicit}, provider-exhaustion ${c.providerExhaustion}, tool-result-truncation ${c.toolResultTruncation}`,
    `tokens reclaimed ${groupDigits(stats.tokensReclaimed)} · prompt utilization peak ${stats.peakPromptUtilizationPercent}% avg ${stats.averagePromptUtilizationPercent}% of the context capacity (host estimates)`,
    `time: prefill ${groupDigits(stats.totalPrefillMs)} ms · generation ${groupDigits(stats.totalGenerationMs)} ms · tools ${groupDigits(stats.totalToolMs)} ms · compaction ${groupDigits(stats.totalCompactionMs)} ms · elapsed ${groupDigits(stats.elapsedMs)} ms`,
    `weighted throughput: prefill ${stats.averagePrefillTokensPerSecond} tok/s · generation ${stats.averageGenerationTokensPerSecond} tok/s`,
    `evidence retrievals ${stats.evidenceRetrievals} · forced recoveries ${stats.forcedRecoveryAttempts} · context exhaustion events ${stats.exhaustionEvents}`
  ].join("\n")
}
