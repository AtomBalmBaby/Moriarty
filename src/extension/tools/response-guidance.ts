/**
 * Stage 11: the one place a model-facing "what happened and what can be done next" message is written.
 *
 * Every entry states the same things, in the same order, and only when they are true for this call:
 * the trigger that produced the message, execution status, what was actually retained, the real observation
 * identities, recoverable coverage with its gaps, freshness, retrieval through a tool that is registered for
 * this reply, and the honest next action. Nothing is assumed: an unknown state is reported as unknown, never as
 * valid, complete, executed or permitted (Rule 4); a stale or unverified record is never presented as current
 * (Rule 3); content the store cannot serve is never advertised as retrievable (Rule 6); and a tool outside this
 * reply's registered set is never named. A zero-match search stays a success, "not run" is never a successful
 * execution, and a launch is never called a completion.
 */
import { QUERY_EVIDENCE_TOOL_NAME } from "../todos/types"

export interface GuidanceCoverage {
  /** Contiguous runs the store holds, as source lines. */
  runs: { fromLine: number; toLine: number }[]
  /** Lines no contributor holds. A gap is never written as covered. */
  gaps: { fromLine: number; toLine: number }[]
}

export type GuidanceExecution = "executed" | "refused" | "not_run" | "stopped" | "timed_out"

/** What is actually held for this call, not what a policy would like to claim. */
export type GuidanceRetention = "nothing" | "prefix" | "full" | "evicted" | "derived" | "current_acquisition"

export type GuidanceAction = "reuse" | "consolidate" | "retrieve" | "acquire" | "authorized_operation"

/** Whether a tool registered for this reply can serve stored content. A tool outside the registration is never named (Rule 6). */
export const canRetrieveThrough = (registeredTools: readonly string[]): boolean => registeredTools.includes(QUERY_EVIDENCE_TOOL_NAME)

export interface GuidanceFacts {
  trigger: string
  execution: GuidanceExecution
  retained: GuidanceRetention
  /** Real identities only. A derived record is named as a record, never as an execution. */
  observationIds?: string[]
  derivedRecordId?: string
  coverage?: GuidanceCoverage
  freshness: "current" | "stale" | "unknown" | "historical"
  /** Tools registered for this reply. A tool outside the list is never named. */
  registeredTools: readonly string[]
  action: GuidanceAction
}

const runsText = (runs: { fromLine: number; toLine: number }[]): string =>
  runs.map((run) => `${run.fromLine}-${run.toLine}`).join(", ")

const gapsText = (gaps: { fromLine: number; toLine: number }[]): string =>
  gaps.length === 0 ? "none" : gaps.map((gap) => `${gap.fromLine}-${gap.toLine}`).join(", ")

const EXECUTION_LINES: Record<GuidanceExecution, string> = {
  executed: "the call ran",
  refused: "the call was refused before execution, so nothing ran",
  not_run: "the call was not run",
  stopped: "execution stopped before the call completed",
  timed_out: "the call timed out; that is not a success"
}

const RETENTION_LINES: Record<GuidanceRetention, string> = {
  nothing: "nothing was retained",
  prefix: "a prefix is retained",
  full: "the whole result is retained",
  evicted: "its content was evicted; the record stays history and cannot be served",
  derived: "content is held through a derived record; the original observations are unchanged",
  current_acquisition: "current state was acquired by one authorized read"
}

const FRESHNESS_LINES: Record<GuidanceFacts["freshness"], string> = {
  current: "freshness is current",
  stale: "freshness is stale: this record describes what was true then, not what is true now",
  historical: "the record is historical",
  unknown: "freshness is unknown and is not read as current"
}

/** The action part. A stored result that already answers the request is never sent back through a rerun. */
const actionLine = (facts: GuidanceFacts): string => 
{
  const tool = canRetrieveThrough(facts.registeredTools) ? QUERY_EVIDENCE_TOOL_NAME : undefined
  const coverage = facts.coverage === undefined ? "" : ` for the lines it holds (${runsText(facts.coverage.runs)}), gaps ${gapsText(facts.coverage.gaps)}`
  switch (facts.action) 
{
    case "reuse":
      return tool === undefined
        ? `the stored content already answers this request, so nothing was merged or re-read${coverage}`
        : `the stored content already answers this request; read it through ${tool}${coverage}`
    case "consolidate":
      return `one derived record covers this request without duplicating bytes${facts.derivedRecordId === undefined ? "" : ` (${facts.derivedRecordId})`}${facts.observationIds?.length ? `, proved from ${facts.observationIds.join(", ")}` : ""}; the original observations stay as they were written`
    case "retrieve":
      if (tool === undefined) return "no retrieval tool is registered for this reply, so nothing here can be recommended as retrievable"
      if (facts.retained === "nothing" || facts.retained === "evicted") return `nothing is retrievable${coverage}; no retrieval tool is recommended`
      return `retrievable through ${tool}${coverage}`
    case "acquire":
      return facts.freshness === "stale" || facts.freshness === "unknown"
        ? "a fresh authorized read is required before relying on this record or editing the source it describes"
        : "no stored content covers the request, so a fresh authorized read is required"
    case "authorized_operation":
      return "the next step is a separately authorized operation; what is stored here grants no permission"
  }
}

/**
 * One entry, in audit order. A part is written only when it has something to say, so nothing unknown or absent
 * is implied by a default.
 */
export const guidanceFor = (facts: GuidanceFacts): string => 
{
  const parts = [
    facts.trigger,
    EXECUTION_LINES[facts.execution],
    RETENTION_LINES[facts.retained],
    facts.observationIds === undefined || facts.observationIds.length === 0
      ? undefined
      : `identities: ${facts.observationIds.join(", ")}`,
    facts.coverage === undefined || (facts.coverage.runs.length === 0 && facts.coverage.gaps.length === 0)
      ? undefined
      : `coverage${facts.coverage.runs.length === 0 ? " is none" : `: ${runsText(facts.coverage.runs)}`}, gaps: ${gapsText(facts.coverage.gaps)}`,
    FRESHNESS_LINES[facts.freshness],
    actionLine(facts)
  ].filter((part) => part !== undefined && part !== "")
  return parts.join("; ")
}

/**
 * Guidance bounded for use inside a compaction notice, so a notice cannot spend the context the cut meant to win.
 * Identities and the honest next action are always kept, because retrieving what was left out needs them; the
 * descriptive parts are added only while they fit, and coverage is listed as a bounded head so it stays readable.
 */
export const compactGuidanceFor = (facts: GuidanceFacts, maxChars: number): string =>
{
  const essential = [
    facts.observationIds === undefined || facts.observationIds.length === 0
      ? undefined
      : `identities: ${facts.observationIds.join(", ")}`,
    actionLine(facts)
  ].filter((part): part is string => part !== undefined && part !== "")
  let text = essential.join("; ")
  const parts = [
    facts.trigger,
    EXECUTION_LINES[facts.execution],
    RETENTION_LINES[facts.retained],
    facts.coverage === undefined
      ? undefined
      : `coverage${facts.coverage.runs.length === 0 ? " is none" : `: ${runsText(facts.coverage.runs.slice(0, 3))}${facts.coverage.runs.length > 3 ? ", …" : ""}`}, gaps: ${gapsText(facts.coverage.gaps)}`,
    FRESHNESS_LINES[facts.freshness]
  ]
  for (const part of parts)
  {
    if (part === undefined || part === "") continue
    const candidate = text.length === 0 ? part : `${text}; ${part}`
    // The bound is spent by optional parts only, so a long identity is never dropped for a description.
    if (text.length > 0 && candidate.length > maxChars) continue
    text = candidate
  }
  return text
}

/** Facts for one result slot, built only from what the loop and the store actually know. */
export const factsForSlot = (slot: {
  trigger: string
  execution: GuidanceExecution
  retained: GuidanceRetention
  observationId?: string
  coverage?: GuidanceCoverage
  freshness: GuidanceFacts["freshness"]
  registeredTools: readonly string[]
  action: GuidanceAction
}): GuidanceFacts => ({
  trigger: slot.trigger,
  execution: slot.execution,
  retained: slot.retained,
  ...(slot.observationId === undefined || slot.observationId === "" ? {} : { observationIds: [slot.observationId] }),
  ...(slot.coverage === undefined ? {} : { coverage: slot.coverage }),
  freshness: slot.freshness,
  registeredTools: slot.registeredTools,
  action: slot.action
})

/** The entry a write path gives when the fingerprint it holds no longer matches: the refusal is reported as a refusal, and the next step is an authorized read, not a retry with the old hash. */
export const staleHashGuidance = (registeredTools: readonly string[] = [], observationId?: string): string => guidanceFor({
  trigger: "the fingerprint this call holds does not match the source",
  execution: "refused",
  retained: "full",
  ...(observationId === undefined || observationId === "" ? {} : { observationIds: [observationId] }),
  freshness: "stale",
  registeredTools,
  action: "acquire"
})

