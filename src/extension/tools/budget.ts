import type { ToolResultIntegrity } from "../../common/types"

import { type GuidanceFacts, compactGuidanceFor, guidanceFor } from "./response-guidance"


/**
 * Keeping a tool conversation inside the model's context. Pure sums: the
 * loop asks how much a request may hold, how large one result may be, and
 * how many tokens a stretch of text is likely to be.
 *
 * Every request of a reply carries the whole conversation so far, tool
 * results included, so a few file reads fill a small local model's
 * context. A server asked for more than it holds cuts the conversation
 * from the front, which is where the tool instructions are, and the model
 * forgets how to call a tool. So the loop trims its own oldest results
 * first, and says so in their place.
 */

/** Code and paths run to fewer characters per token than prose; this errs towards counting too many. */
export const DEFAULT_CHARS_PER_TOKEN = 3.3

/** Under this, tool use is cramped whatever is trimmed: the tools' own description takes a quarter of it. */
export const SMALL_CONTEXT_TOKENS = 8192

export const SUPPORTED_CONTEXT_TOKENS = 65_536

/** Planned for when no server confirms a model's context and the user has not set one. */
export const FALLBACK_CONTEXT_TOKENS = SUPPORTED_CONTEXT_TOKENS

/** The share of a window held back against token-estimation error (design §8's buffer), when no configured margin says otherwise. */
export const ESTIMATION_MARGIN_SHARE = 0.1

/** The setting that asks for the estimation safety margin explicitly, as a whole percent of the context capacity. `0` is valid where the operator asks for no buffer. */
export const ESTIMATION_MARGIN_PERCENT_SETTING = "chatContextEstimationMarginPercent"
export const DEFAULT_ESTIMATION_MARGIN_PERCENT = 10
export const ESTIMATION_MARGIN_RANGE = { min: 0, max: 100 }

/** The configured estimation margin as a whole percent, or the documented default when the value is not one. The problem names what was rejected; nothing is silently replaced. */
export const resolveEstimationMarginPercent = (value: unknown): { percent: number; problem?: string } =>
{
  if (value === undefined || value === null) return { percent: DEFAULT_ESTIMATION_MARGIN_PERCENT }
  if (typeof value !== "number" || !Number.isInteger(value) || value < ESTIMATION_MARGIN_RANGE.min || value > ESTIMATION_MARGIN_RANGE.max)
  {
    return {
      percent: DEFAULT_ESTIMATION_MARGIN_PERCENT,
      problem: `moriarty.${ESTIMATION_MARGIN_PERCENT_SETTING} is ${String(value)}, not a whole number between ${ESTIMATION_MARGIN_RANGE.min} and ${ESTIMATION_MARGIN_RANGE.max}; the documented default of ${DEFAULT_ESTIMATION_MARGIN_PERCENT}% is used`
    }
  }
  return { percent: value }
}

/** The smallest prompt budget worth planning for; below it there is nothing to trim into. */
/** The most of the window an *automatic* reply reservation may take, so an assumed default cannot starve the prompt. An explicit configured reservation is never held to this share: it is respected up to the room beside the smallest usable prompt and the provider's stated output allowance, and an answer that cannot fit there is reported as the genuine capacity limitation. */
export const OUTPUT_RESERVE_SHARE = 0.25
export const MINIMUM_PROMPT_TOKENS = 512

/** The room assumed for a reply when the user has asked for none. */
export const DEFAULT_REPLY_RESERVE_TOKENS = 2048

/** The setting that asks for the reply's room, named when that room cannot fit. */
export const OUTPUT_TOKENS_SETTING = "moriarty.chatInferenceMaxOutputTokens"

/** The trigger percent pruning begins at when no configured percent says otherwise. A percent of the context capacity itself, not of a reduced budget. Policy, not capacity. */
export const DEFAULT_TRIGGER_SHARE = 0.8

/** Where compaction stops when no strategy resolves a target. A percent of the context capacity itself. */
export const TRIMMING_TARGET_SHARE = 0.65
/** The configured trigger and stop as written, and the figures compaction can actually act on. */
export interface PolicyReconciliation
{
  /** The configured trigger in tokens: a configured percent of the context capacity. */
  thresholdTokens: number
  /** The configured stop in tokens: the same kind of percent of the context capacity. */
  targetTokens: number
  /** The trigger compaction acts at: the configured percent applied to the admission boundary when the configured figure cannot be reached. */
  effectiveThresholdTokens: number
  /** Where compaction stops: reconciled together with the trigger, so their relationship survives. */
  effectiveTargetTokens: number
  /** Whether the configured trigger sat above the admission boundary and was reconciled into it. */
  reconciled: boolean
  /** What was reconciled, in the words the report carries. */
  reason?: string
}

/**
 * Reconciles a configured trigger and its stop **as a pair** into the room compaction can actually act in. The
 * configured percents are kept as written; only their denominator is reconciled, because a trigger taken from the
 * full capacity can sit above the admission boundary the reserved output, the reasoning allocation and the
 * estimation margin leave, where no compaction can ever reach it. Reconciling the pair together is what keeps the
 * trigger and its stop in their configured relationship: reconciling them independently could leave the stop above
 * the trigger, which would defeat the hysteresis the operator asked for. The report names the reconciliation.
 */
export const reconcilePolicyPair = (window: number, admissionLimit: number, triggerPercent: number, targetPercent: number): PolicyReconciliation =>
{
  const configuredTrigger = Math.floor((window * triggerPercent) / 100)
  const configuredTarget = Math.floor((window * targetPercent) / 100)
  if (admissionLimit <= 0 || configuredTrigger <= admissionLimit)
    return { thresholdTokens: configuredTrigger, targetTokens: configuredTarget, effectiveThresholdTokens: configuredTrigger, effectiveTargetTokens: configuredTarget, reconciled: false }
  return {
    thresholdTokens: configuredTrigger,
    targetTokens: configuredTarget,
    effectiveThresholdTokens: Math.max(0, Math.floor((admissionLimit * triggerPercent) / 100)),
    effectiveTargetTokens: Math.max(0, Math.floor((admissionLimit * targetPercent) / 100)),
    reconciled: true,
    reason: `the configured trigger of ${configuredTrigger} tokens and its stop of ${configuredTarget} tokens sit above the ${admissionLimit}-token admission boundary the reserved output, reasoning and estimation margin leave, so compaction acts at ${Math.max(0, Math.floor((admissionLimit * triggerPercent) / 100))} and stops at ${Math.max(0, Math.floor((admissionLimit * targetPercent) / 100))}`
  }
}

export type CapacitySource = "override" | "runtime" | "configured" | "listing" | "fallback" | "unspecified"

export interface ConfirmedCapacity {
  source: "runtime" | "configured" | "listing"
  tokens: number
}

/** What the capacity figure is a claim about: what a server stated, what the user set, or what planning assumes. */
export type CapacityBasis = "server-confirmed" | "user-setting" | "assumed-default" | "unspecified"

/** The reply's room as its own fact, so a reservation is never reported as context in use. */
export interface OutputReservation {
  /** The setting that asked for it. */
  setting: string
  configured: number
  effective: number
  /** Whether the figure asked for can fit beside a usable prompt budget. */
  cannotFit: boolean
  /** Whether the figure came from the operator's explicit setting value rather than an automatic calculation. An explicit reservation is held only to the room beside the smallest usable prompt and the provider's stated output allowance; an automatic one is held to OUTPUT_RESERVE_SHARE. */
  explicit: boolean
}

export interface ContextCapacity {
  tokens: number
  source: CapacitySource
  confirmed: boolean
  /** True when nothing a server stated backs the number: planning runs on an assumption. */
  assumed: boolean
  /** What `tokens` is a claim about, so it is never read as physical memory or KV occupancy. */
  basis: CapacityBasis
  advertised?: number
  slots?: number
  /** Combined provider context capacity, when exposed separately from usable input. */
  totalTokens?: number
  /** Usable prompt/input allowance, when provider exposes it separately. */
  promptTokens?: number
  /** Maximum provider output/completion allowance. */
  outputTokens?: number
  considered: ConfirmedCapacity[]
  warning?: string
}

/**
 * What one projector run decided, as counts only: the percent it was told to prune at,
 * that percent inside the planning budget, where it stopped for the next step, and how many
 * bodies each tier took. Nothing here is content, and nothing here is memory occupancy.
 */
export interface ProjectionReport {
  enabled: boolean
  /** The configured utilization percent (§4.6), as the setting gives it. */
  thresholdPercent: number
  /** That percent as tokens of the planning budget; the projector's own projected threshold. */
  projectedThreshold: number
  /** Where the projector stops so the next step does not need pruning again. */
  targetTokens: number
  /** The strategy that decided this projection, as the settings wrote it. */
  strategy?: string
  /** The effective post-compaction target as a percent of the planning budget, per the resolved strategy. */
  targetPercent?: number
  /** Whether the compaction came to rest at or under the requested target. */
  targetAchieved?: boolean
  /** Why the requested target could not be reached, when it was not. */
  shortfallReason?: string
  /** The trigger compaction actually acts at, reconciled into the admission boundary. */
  effectiveThresholdTokens?: number
  /** Where compaction actually stops, reconciled into the admission boundary. */
  effectiveTargetTokens?: number
  /** Bodies kept rather than compacted because their content cannot be recovered afterwards. */
  preservedUnrecoverable?: number
  removedStale: number
  removedValid: number
  compactedFavourites: number
  reason: string
  /** What the projector could not carry, stated as an actionable error rather than a silent fallback. */
  problems: string[]
}

export interface ContextDiagnostics {
  request: number
  capacity: {
    tokens: number;
    source: CapacitySource;
    confirmed: boolean;
    assumed?: boolean;
    basis?: CapacityBasis;
    advertised?: number;
    slots?: number;
    /** Provider-stated combined context capacity, when reported separately from usable input. */
    totalTokens?: number;
    /** Provider-stated usable prompt allowance, when reported. */
    promptTokens?: number;
    /** Provider-stated maximum output allowance, when reported. */
    outputTokens?: number;
  }
  reserved: number
  margin: number
  promptBudget: number
  estimatedPromptTokens: number
  remainingTokens: number
  utilizationPercent: number
  /** The configured compaction trigger in tokens: a configured percent of the model's context capacity, never of a reduced budget. */
  threshold: number;
  /** The hard admission boundary as tokens: whether a request may proceed at all. Not the trigger and not the planning budget. */
  admissionLimitTokens?: number
  projection?: ProjectionReport
  fresh: { total: number; retained: number; cut: number; omitted: number }
  removed: {
    olderResults: { results: number; chars: number; tokens: number }
    freshResults: { results: number; chars: number; tokens: number }
  }
  reason: string
  exhausted: boolean
  /** Bodies kept whole rather than compacted because the hard-capacity path cannot recover their content. */
  preservedUnrecoverable?: number
  /** The trigger compaction acts at, inside the admission boundary, once reconciliation moved it there. */
  effectiveThresholdTokens?: number
  /** Where compaction stops inside the admission boundary, once reconciliation moved it there. */
  effectiveTargetTokens?: number
  /** Why the configured trigger and its stop were reconciled into the admission boundary, when they were. */
  policyReconciliation?: string
  /** Tokens the request reserves for the model's thinking, held apart from the answer's reserve. */
  reasoningTokens: number
  /** The answer's own maximum as configuration asked for it, held apart from the reasoning allocation. */
  configuredOutputTokens: number
  /** The answer's allocation actually asked for after the context safety cap. */
  effectiveOutputTokens: number
  /** Whether the configured answer maximum was capped. */
  outputCapped: boolean
  /** Whether the configured answer maximum came from the operator's explicit setting value rather than an automatic calculation. */
  outputAllowanceExplicit?: boolean
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

export interface ContextPlan {
  /** Tokens the model's context holds. */
  window: number
  /**
   * Tokens the window holds for the model's thinking, as its own allocation; 0
   * when none is asked for. Never more than the room holds, so a budget larger
   * than the window reserves what it can and says so here rather than elsewhere.
   */
  reasoningTokens: number
  /** Tokens kept for the reply and its thinking together, at least the output cap; capped so `limit` keeps 512 tokens when the window allows. */
  reserved: number
  /** Tokens held back from the window against estimate error, as the configured estimation margin asks; 0 when the operator asks for none. */
  margin: number
  /**
   * The hard admission boundary: whether an inference request may proceed, derived from the
   * effective context capacity after the reasoning reservation, the output reservation and the
   * estimation safety margin. A capacity constraint, never a policy one.
   */
  admissionLimit: number
  /** Tokens an estimated prompt may take before pruning begins. */
  limit: number
  /** Where compaction stops: the selected strategy's target, a configured percent of the model's context capacity. */
  target: number
  /** Characters one tool result may run to. */
  resultChars: number
  /** Characters of tool notes kept for the next turn. */
  notesChars: number
  /** The output maximum requested by configuration. */
  configuredOutputTokens: number
  /** The output allocation actually used after the context safety cap. */
  effectiveOutputTokens: number
  /** Whether the configured output maximum was capped. */
  outputCapped: boolean
  /** The policy trigger pruning begins at: a configured percent of the model's context capacity. Kept apart from the admission boundary so neither is read as the other. */
  threshold: number
  /** The configured trigger reconciled into the admission boundary: the tokens compaction actually acts at. */
  effectiveThresholdTokens: number
  /** The configured target reconciled into the admission boundary: where compaction actually stops. */
  effectiveTargetTokens: number
  /** When a configured figure sat above the admission boundary and was reconciled into it, naming both figures. */
  policyReconciliation?: string
  /** The reply's room as its own fact, with the setting that asked for it. */
  reservation: OutputReservation
  /** When nothing can be planned: names which part is the reservation instead of reporting a negative budget. */
  refused?: string
}

/** What the planner is told about policy: the configured percents and the margin share. Absent values take the documented defaults. */
export interface PlanPolicy
{
  /** The estimation safety margin as a share of the context capacity. */
  marginShare?: number
  /** The configured compaction trigger, a percent of the context capacity. */
  thresholdPercent?: number
  /** The compaction target the selected strategy resolves to, a percent of the context capacity. */
  targetPercent?: number
  /** True when the answer reservation came from the operator's explicit setting value: an explicit figure is held only to genuine limitations, an automatic one to OUTPUT_RESERVE_SHARE. */
  outputAllowanceExplicit?: boolean
  /** The provider's stated maximum output allowance, when the provider reports one: a verified limitation an explicit reservation is respected up to. */
  providerOutputTokens?: number
}

/**
 * How a context of `window` tokens is shared out, given the reasoning allocation
 * the request asks for, the output cap each request sends, the ratio the estimator
 * learned, and the configured policy percents. The two allocations are kept apart:
 * thinking is reserved on its own and the answer under its own, so neither figure is
 * ever read as the other's, and the prompt budget is what is left of the window once
 * both are held back. The trigger and target percents are shares of `window` itself,
 * the authoritative context capacity, so a configured percent names the same tokens
 * whatever the reservations hold back.
 */
export const planContext = (
  window: number,
  maxResultChars = 100_000,
  outputTokens = 0,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
  reasoningTokens = 0,
  policy: PlanPolicy = {}
): ContextPlan =>
{
  const marginShare = policy.marginShare ?? ESTIMATION_MARGIN_SHARE
  const margin = Math.floor(window * marginShare)
  const configured = Number.isFinite(outputTokens) && outputTokens > 0 ? Math.floor(outputTokens) : 0
  const thinking = Number.isFinite(reasoningTokens) && reasoningTokens > 0 ? Math.floor(reasoningTokens) : 0
  const wanted = configured > 0 ? configured : DEFAULT_REPLY_RESERVE_TOKENS
  const room = window - margin - MINIMUM_PROMPT_TOKENS
  const ceiling = Number.isFinite(maxResultChars) ? Math.max(2000, Math.min(200_000, Math.round(maxResultChars))) : 100_000
  if (room < 0)
  {
    // The margin and the smallest usable prompt already fill the window: refuse to plan rather than report a negative budget.
    return {
      window,
      reasoningTokens: Math.min(thinking, Math.max(0, room)),
      reserved: 0,
      margin,
      limit: 0,
      admissionLimit: 0,
      threshold: 0,
      target: 0,
      effectiveThresholdTokens: 0,
      effectiveTargetTokens: 0,
      resultChars: 0,
      notesChars: 0,
      configuredOutputTokens: configured,
      effectiveOutputTokens: 0,
      outputCapped: configured > 0,
      reservation: { setting: OUTPUT_TOKENS_SETTING, configured, effective: 0, cannotFit: true, explicit: configured > 0 && policy.outputAllowanceExplicit === true },
      refused:
        `${OUTPUT_TOKENS_SETTING} asks ${wanted} tokens for the reply, but a ${window}-token window holds back ${margin} for estimation margin against the ${MINIMUM_PROMPT_TOKENS} its smallest usable prompt needs. The reservation cannot fit; nothing was planned. This is a reservation problem, not context in use.`
    }
  }
  // Thinking is reserved out of the room first, and never more of it than the
  // room holds, so the answer's reserve and the prompt budget stay non-negative
  // when a budget is larger than the window can carry.
  const reservedThinking = Math.min(thinking, Math.max(0, room))
  // The answer's reservation is what configuration asks for. An explicit configured figure is
  // respected up to the room beside the smallest usable prompt and the provider's stated output
  // allowance — never held to an artificial percentage share. Only an automatic reservation is
  // held to the sensible share of the window, so an assumed default cannot starve the prompt.
  // An answer that cannot fit is reported as the genuine capacity limitation naming the setting;
  // the configured value is never silently reduced, and the prompt budget is never starved to nothing.
  const explicitReservation = configured > 0 && policy.outputAllowanceExplicit === true
  const providerOutput = policy.providerOutputTokens !== undefined && Number.isFinite(policy.providerOutputTokens) && policy.providerOutputTokens > 0
    ? Math.floor(policy.providerOutputTokens)
    : undefined
  const besideRoom = Math.max(0, room - reservedThinking)
  const reserveCeiling = explicitReservation
    ? Math.min(providerOutput ?? Number.POSITIVE_INFINITY, besideRoom)
    : Math.min(Math.floor(window * OUTPUT_RESERVE_SHARE), besideRoom)
  const effective = Math.min(wanted, reserveCeiling)
  const limit = window - margin - reservedThinking - effective
  // The configured trigger and target are percents of the capacity as written, and both are also reconciled into
  // the admission boundary: a figure taken from the full capacity can sit above the room the reservations and the
  // estimation margin leave, where no compaction can ever reach it.
  const triggerPercent = policy.thresholdPercent ?? DEFAULT_TRIGGER_SHARE * 100
  const targetPolicyPercent = policy.targetPercent ?? TRIMMING_TARGET_SHARE * 100
  const thresholdConfigured = Math.floor((window * triggerPercent) / 100)
  const targetConfigured = Math.floor((window * targetPolicyPercent) / 100)
  const reconciliation = reconcilePolicyPair(window, limit, triggerPercent, targetPolicyPercent)
  const effectiveThresholdTokens = reconciliation.effectiveThresholdTokens
  const effectiveTargetTokens = reconciliation.effectiveTargetTokens
  const policyReconciliation = reconciliation.reason
  return {
    window,
    reasoningTokens: reservedThinking,
    reserved: reservedThinking + effective,
    margin,
    limit,
    // The admission boundary is a capacity figure: the request may proceed while it
    // fits beside the configured reservations. The trigger is policy and sits apart.
    admissionLimit: limit,
    // The trigger and the target are the configured percents of the model's context
    // capacity itself, never of this reduced budget.
    threshold: thresholdConfigured,
    target: targetConfigured,
    // The figures compaction actually acts on, reconciled into the admission boundary.
    effectiveThresholdTokens,
    effectiveTargetTokens,
    ...(policyReconciliation === undefined ? {} : { policyReconciliation }),
    resultChars: clamp(Math.floor(window * charsPerToken * 0.2), 2000, ceiling),
    notesChars: clamp(Math.floor(window * charsPerToken * 0.08), 1200, 6000),
    configuredOutputTokens: configured,
    effectiveOutputTokens: effective,
    outputCapped: configured > 0 && effective < configured,
    reservation: {
      setting: OUTPUT_TOKENS_SETTING,
      configured,
      effective,
      cannotFit: configured > 0 && configured > besideRoom,
      explicit: explicitReservation
    }
  }
}

/**
 * Characters to tokens, learning the ratio from what the server counts:
 * each request that reports its prompt tokens corrects the next estimate.
 */
export class TokenEstimator 
{
  private _charsPerToken = DEFAULT_CHARS_PER_TOKEN

  public tokens(chars: number): number 
{
    return Math.ceil(chars / this._charsPerToken)
  }

  /** A request of `chars` characters was counted as `promptTokens` by the server. */
  public observe(chars: number, promptTokens: number | undefined) 
{
    if (!promptTokens || chars < 200) return
    this._charsPerToken = clamp(chars / promptTokens, 2, 6)
  }

  public get charsPerToken() 
{
    return this._charsPerToken
  }
}

/** `text` up to `max` characters, ending on a whole line where one is near. */
export const cutToLine = (text: string, max: number): string => 
{
  if (text.length <= max) return text
  const newline = text.lastIndexOf("\n", max)
  return text.slice(0, newline > max / 2 ? newline : max)
}

/** What a cut result spends saying what was left out, counted before the cut so the reclamation is what the caller planned. */
export const cutNoticeTail = (omittedChars: number, facts?: GuidanceFacts, guidanceChars?: number): string =>
  `\n… cut to fit the model's context (${omittedChars} more characters)${facts === undefined ? "; ask for less at a time" : `; ${guidanceChars === undefined ? guidanceFor(facts) : compactGuidanceFor(facts, guidanceChars)}`}`

/** One result held to its share of the context, saying what was left out. */
export const fitResult = (output: string, maxChars: number, facts?: GuidanceFacts, guidanceChars?: number): string =>
  output.length <= maxChars
    ? output
    : `${cutToLine(output, maxChars)}${cutNoticeTail(output.length - maxChars, facts, guidanceChars)}`

/**
 * Cuts a result so the whole delivered message fits `totalChars`, counting the notice that says what was left out.
 * Budgeting the body alone lets the notice spend the reclamation the cut was meant to win. Returns `undefined`
 * when the notice alone cannot fit, which is the caller's signal to leave the result out instead of cutting it.
 */
export const fitResultDelivered = (output: string, totalChars: number, facts?: GuidanceFacts, guidanceChars?: number): string | undefined =>
{
  if (output.length <= totalChars) return output
  // The notice is sized by what was left out, so the body is found against the notice it will carry.
  let body = totalChars - cutNoticeTail(output.length - totalChars, facts, guidanceChars).length
  for (let attempt = 0; attempt < 3 && body > 0; attempt++)
  {
    const next = totalChars - cutNoticeTail(output.length - body, facts, guidanceChars).length
    if (next === body) break
    body = next
  }
  if (body <= 0) return undefined
  return `${cutToLine(output, body)}${cutNoticeTail(output.length - body, facts, guidanceChars)}`
}

const RESULT_INTEGRITY_PREFIX = "[result_integrity]"
/** Reported by Stage 11, left as found: this matches a literal backslash, so an emitted `[result_integrity]{...}` line is not stripped and a second compaction carries it twice. Rewriting it changes delivered sizes, so the stage measures the cost instead of silently altering behavior. */
const RESULT_INTEGRITY_LINE = /^\\[result_integrity\\].*$/

/** A model-readable copy of structured delivery metadata, kept as a single stable line. */
export const formatResultIntegrity = (integrity: ToolResultIntegrity): string =>
  `${RESULT_INTEGRITY_PREFIX}${JSON.stringify(integrity)}`

export const stripResultIntegrity = (output: string): string =>
  output.split("\n").filter((line) => !RESULT_INTEGRITY_LINE.test(line)).join("\n")

export const withResultIntegrity = (output: string, integrity: ToolResultIntegrity): string =>
  `${stripResultIntegrity(output).replace(/\n$/, "")}\n${formatResultIntegrity(integrity)}`

/**
 * The observation id a delivered result names for itself, read as found from the integrity envelope the
 * existing compaction already emitted beside it. This is how a body the conversation carries from an earlier
 * reply keeps the identity the store can be pointed at later, without a second record of it: nothing here
 * writes an id, and an envelope that names none leaves the id unknown rather than assumed.
 */
export const observedResultId = (output: string): string | undefined => {
  for (const line of output.split("\n")) {
    if (!line.startsWith(RESULT_INTEGRITY_PREFIX)) continue
    try {
      const parsed: unknown = JSON.parse(line.slice(RESULT_INTEGRITY_PREFIX.length))
      const id = typeof parsed === "object" && parsed !== null ? (parsed as { observationId?: unknown }).observationId : undefined
      return typeof id === "string" && id !== "" ? id : undefined
    }
    catch {
      return undefined
    }
  }
  return undefined
}

/** Fit a file read without cutting inside a source line and update the same integrity object passed to the model. */
export const fitFileResult = (
  output: string,
  maxChars: number,
  integrity: ToolResultIntegrity
): { output: string; integrity: ToolResultIntegrity } => 
{
  const clean = stripResultIntegrity(output)
  if (clean.length <= maxChars) 
{
    const next = {
      ...integrity,
      status: integrity.status === "partial" ? "partial" as const : integrity.status === "omitted" ? "omitted" as const : "complete" as const,
      rawChars: output.length,
      deliveredChars: clean.length
    }
    return {
      output: next.status === "complete" ? clean : withResultIntegrity(clean, next),
      integrity: next
    }
  }
  if (integrity.source?.kind !== "file" || !integrity.selected) 
{
    const omitted = clean.length - maxChars
    const kept = fitResult(clean, maxChars)
    const next = {
      ...integrity,
      status: "partial" as const,
      truncation: {
        stage: "per_result_cap" as const,
        reason: "per-result character budget",
        omittedChars: omitted
      },
      rawChars: clean.length,
      deliveredChars: kept.length
    }
    return { output: withResultIntegrity(kept, next), integrity: next }
  }

  const lines = clean.split("\n")
  const bodyStart = lines.findIndex((line) => /^\d+: /.test(line))
  if (bodyStart === -1) 
{
    const kept = cutToLine(clean, maxChars)
    const next = {
      ...integrity,
      status: "partial" as const,
      truncation: {
        stage: "per_result_cap" as const,
        reason: "per-result character budget",
        omittedChars: clean.length - kept.length
      },
      rawChars: clean.length,
      deliveredChars: kept.length
    }
    return { output: withResultIntegrity(kept, next), integrity: next }
  }

  const prefix = lines.slice(0, bodyStart).join("\n")
  const body = lines.slice(bodyStart)
  const selected = integrity.selected
  const keptBody: string[] = []
  let current = selected.startLine
  let length = prefix.length
  const bodyBudget = Math.max(1, maxChars - 800)
  let oversizedLine: number | undefined

  for (let i = 0; i < body.length; i++) 
{
    const line = body[i]
    const match = /^(\d+): /.exec(line)
    if (!match) break
    const candidate = keptBody.length ? 2 : 1
    if (length + candidate + line.length > bodyBudget) 
{
      if (line.length > 10_000) oversizedLine = Number(match[1])
      break
    }
    keptBody.push(line)
    length += candidate + line.length
    current = Number(match[1])
  }

  const deliveredEnd = keptBody.length ? current : undefined
  const omittedLines = deliveredEnd === undefined
    ? selected.endLine - selected.startLine + 1
    : selected.endLine - deliveredEnd
  const nextStartLine = deliveredEnd === undefined ? selected.startLine : deliveredEnd + 1
  const omittedChars = clean.length - (prefix.length + (keptBody.length ? 1 : 0) + keptBody.join("\n").length)
  const next: ToolResultIntegrity = {
    ...integrity,
    status: "partial",
    ...(deliveredEnd === undefined ? {} : {
      delivered: {
        startLine: selected.startLine,
        endLine: deliveredEnd,
        totalLines: selected.totalLines
      }
    }),
    truncation: {
      stage: "per_result_cap",
      reason: "per-result character budget",
      omittedChars,
      omittedLines,
      nextStartLine: nextStartLine <= selected.endLine ? nextStartLine : undefined,
      ...(oversizedLine !== undefined ? { nextCharStart: 1 } : {})
    },
    rawChars: clean.length,
    deliveredChars: prefix.length + (keptBody.length ? 1 : 0) + keptBody.join("\n").length
  }

  const qualifiedHeader = lines[0]
  const header = qualifiedHeader.includes("; partial delivery")
    ? qualifiedHeader
    : qualifiedHeader.replace(/\)$/, "") + (qualifiedHeader.includes(")") ? "; partial delivery)" : "")
  const keptPrefix = [header, ...lines.slice(1, bodyStart)]
  const bodyText = keptBody.join("\n")
  const continuation = deliveredEnd === undefined
    ? `delivery: partial\nselected_lines: ${selected.startLine}–${selected.endLine} of ${selected.totalLines}\ndelivered_lines: none\nnext_start_line: ${nextStartLine}${oversizedLine !== undefined ? "\nnext_char_start: 1" : ""}\nomitted_chars: ${omittedChars}`
    : `delivery: partial\nselected_lines: ${selected.startLine}–${selected.endLine} of ${selected.totalLines}\ndelivered_lines: ${selected.startLine}–${deliveredEnd} of ${selected.totalLines}\nnext_start_line: ${nextStartLine}${oversizedLine !== undefined ? "\nnext_char_start: 1" : ""}\nomitted_chars: ${omittedChars}`
  const kept = [keptPrefix.join("\n"), continuation, bodyText].filter((part) => part.length > 0).join("\n")
  return { output: withResultIntegrity(kept, next), integrity: next }
}

/** What stands in for a result trimmed out of the conversation: its first line, so the model knows what it was.
 * `guidanceChars` bounds the guidance so the notice cannot spend the context the trim was meant to win. */
export const trimmedResult = (output: string, facts?: GuidanceFacts, guidanceChars?: number): string =>
{
  const first = output.split("\n")[0].slice(0, 160)
  return `${first}\n[The rest was trimmed to save context. ${facts === undefined ? "Run the tool again if you need it." : guidanceChars === undefined ? guidanceFor(facts) : compactGuidanceFor(facts, guidanceChars)}]`
}

/** The prompt size of a conversation's latest model request: the server's count once it reports one, otherwise Moriarty's estimate. */
export interface ContextUsage {
  tokens: number
  counted: boolean
  /** What the request was planned against: the user's setting, or the size the server confirmed. */
  capacity?: number
  /** That capacity after the reply reserve and the estimate margin: what a prompt may take. */
  planningBudget?: number
  /** The configured compaction trigger percent, and that percent as tokens of the context capacity. */
  thresholdPercent?: number
  projectedThreshold?: number
  /** Prompt utilization as a share of the physical context capacity; the consistent denominator. */
  utilizationPercent?: number
  /** The admission boundary as tokens: the capacity left after the configured reservations. It decides whether a request proceeds. */
  admissionLimitTokens?: number
  /** The trigger compaction acts at as tokens inside the admission boundary, distinct from the configured figure. */
  effectiveThresholdTokens?: number
  /** Where compaction stops as tokens inside the admission boundary, distinct from the configured figure. */
  effectiveTargetTokens?: number
  /** Why the configured trigger and its stop were reconciled into the admission boundary, when they were. */
  policyReconciliation?: string
  reason?: string
  pruningEnabled?: boolean
  projectionReason?: string
  removedStale?: number
  removedValid?: number
  compactedFavourites?: number
  tokenLimit?: number
  systemTokens?: number
  conversationTokens?: number
  toolDefinitionsTokens?: number
  /** The active compaction strategy, its trigger and its target, for the status line and diagnostics. */
  strategy?: string
  targetPercent?: number
  targetTokens?: number
  /** What the capacity figure is a claim about, and how it was discovered. */
  capacitySource?: string
  capacityBasis?: CapacityBasis
  /** The planning budget's own parts: estimation margin and the two reservations. */
  margin?: number
  reasoningTokens?: number
  outputTokens?: number
  /** Whether the configured answer maximum came from the operator's explicit setting value rather than an automatic calculation. */
  outputAllowanceExplicit?: boolean
  /** Prompt tokens still available inside the planning budget. */
  headroomTokens?: number
  /** Prompt tokens as a share of physical capacity, with the capacity as its explicit denominator. */
  physicalUtilizationPercent?: number
}


/** The request as the composer row shows it: configured capacity, planning budget, projected threshold and what was pruned.
 * Every number here is an estimate of prompt tokens unless the server counted it; none of it is physical memory.
 */
export const usageForDisplay = (entry: ContextDiagnostics): ContextUsage => ({
  tokens: entry.estimatedPromptTokens,
  counted: false,
  capacity: entry.capacity.tokens,
  planningBudget: entry.promptBudget,
  thresholdPercent: entry.projection?.thresholdPercent ?? 0,
  projectedThreshold: entry.projection?.projectedThreshold ?? entry.threshold,
  utilizationPercent: entry.utilizationPercent,
  admissionLimitTokens: entry.admissionLimitTokens ?? 0,
  effectiveThresholdTokens: entry.projection?.effectiveThresholdTokens ?? entry.effectiveThresholdTokens,
  effectiveTargetTokens: entry.projection?.effectiveTargetTokens ?? entry.effectiveTargetTokens,
  policyReconciliation: entry.policyReconciliation,
  reason: entry.reason,
  pruningEnabled: entry.projection?.enabled ?? false,
  projectionReason: entry.projection?.reason,
  removedStale: entry.projection?.removedStale ?? 0,
  removedValid: entry.projection?.removedValid ?? 0,
  compactedFavourites: entry.projection?.compactedFavourites ?? 0,
  strategy: entry.projection?.strategy,
  targetPercent: entry.projection?.targetPercent,
  targetTokens: entry.projection?.targetTokens,
  capacitySource: entry.capacity.source,
  capacityBasis: entry.capacity.basis,
  margin: entry.margin,
  reasoningTokens: entry.reasoningTokens,
  outputTokens: entry.effectiveOutputTokens,
  outputAllowanceExplicit: entry.outputAllowanceExplicit,
  headroomTokens: Math.max(0, entry.promptBudget - entry.estimatedPromptTokens),
  physicalUtilizationPercent: entry.capacity.tokens > 0 ? Math.round((entry.estimatedPromptTokens / entry.capacity.tokens) * 1000) / 10 : 0
})

/** Holds live usage for the conversation that is running. Another conversation reads as no usage. */
export class ContextUsageStore 
{
  private conversationId = ""
  private usage: ContextUsage | undefined

  public record(conversationId: string | undefined, usage: ContextUsage): void 
{
    const key = conversationId ?? ""
    if (key !== this.conversationId) this.conversationId = key
    this.usage = usage
  }

  public read(conversationId: string | undefined): ContextUsage | undefined 
{
    return (conversationId ?? "") === this.conversationId ? this.usage : undefined
  }
}
