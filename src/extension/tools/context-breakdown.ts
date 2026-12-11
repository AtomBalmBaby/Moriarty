/**
 * What a tool-loop request is made of, for the trace log. Each row is
 * measured in characters from what is sent; tokens are that count divided
 * by the loop's chars-per-token estimate, so only the server's own count
 * (see `formatCountedTokens`) is the real figure.
 */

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

/** A request as Twinny built it, before any provider adapter serializes or transforms it. */
export interface FullRequestPayload {
  mode: string
  messages: unknown[]
  /** The tool definitions offered with this request; empty when none are offered. */
  tools: unknown[]
}

/**
 * The whole request for the trace log. Capped at `limit` characters so one
 * large request cannot flood the log. The output is what Twinny sent to the
 * adapter, not the bytes a provider receives.
 */
export const formatFullRequestTrace = (step: number, payload: FullRequestPayload, limit = 200_000): string => 
{
  const body = JSON.stringify({ messages: payload.messages, tools: payload.tools }, null, 2)
  const header = `[Context] tool-loop request ${step + 1} full payload (${payload.mode}; Twinny-side, not provider-serialized; ${groupDigits(body.length)} chars)`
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
    : `${projection.enabled ? "projected threshold" : "pruning is off"} at ${projection.thresholdPercent}% of the planning budget (${groupDigits(projection.projectedThreshold)} tokens, stopping at ${groupDigits(projection.targetTokens)}), pruned stale=${projection.removedStale} valid=${projection.removedValid} favourites_compacted=${projection.compactedFavourites}; ${projection.reason}`
  return [
    `[Context] tool-loop request ${entry.request} (${model})`,
    `planned for ${groupDigits(capacity.tokens)} tokens from the ${capacity.basis ?? capacity.source}${capacity.assumed ? " (assumed)" : ""}`,
    `threshold ${groupDigits(entry.threshold)}, reserve ${groupDigits(entry.reserved)}, margin ${groupDigits(entry.margin)}, prompt budget ${groupDigits(entry.promptBudget)}`,
    `estimated ${groupDigits(entry.estimatedPromptTokens)} tokens of that threshold, ${groupDigits(entry.remainingTokens)} left`,
    `utilization against the planning capacity ${entry.utilizationPercent}% (a prompt-token estimate, not what the server holds in memory)`,
    pruning,
    `fresh ${fresh.retained}/${fresh.total} cut=${fresh.cut} omitted=${fresh.omitted} removedOlder=${removed.olderResults.results} removedFresh=${removed.freshResults.results} exhausted=${entry.exhausted}; reason=${entry.reason}`
  ].join(" · ")
}

/** Compact context statistics for the info log: capacity, planning budget and prompt usage in one line. */
export const formatContextStats = (model: string, usage: ContextUsage): string =>
{
  const counted = usage.counted ? "server counted" : "Twinny estimate"
  return `[Context] ${model} · capacity ${groupDigits(usage.capacity ?? 0)} · planning budget ${groupDigits(usage.planningBudget ?? 0)} · prompt used ${usage.tokens} (${counted}) · threshold ${usage.thresholdPercent ?? 0}% (${groupDigits(usage.projectedThreshold ?? 0)} tokens)`
}
