/**
 * Stage 8 (§4.6): what one provider request carries.
 *
 * Pure and deterministic. The projector reads segments, reports decisions and writes nothing: no evidence row,
 * no rewritten transcript, no change to a stored record (Rule 2). The same segments, settings and token
 * estimates give the same projection - no clock, no random value, no filesystem, and the caller's array and rows
 * are not modified.
 *
 * Being pruned means a body is replaced by a bounded reference inside its own message, never dropped: a call and
 * the result it produced stay paired, so a provider that expects one tool message per call still gets it, and no
 * decision can make a side-effecting tool run again. A reference carries the observation id, the hash as this
 * record observed it (never a replacement - Rule 3), why the body is not carried, and only retrieval the store
 * can actually answer (Rule 6). Facts the caller did not give stay unknown and are never read as current,
 * retained or retrievable (Rule 4).
 */
import { prunableOf } from "../todos/protected-intent"
import type { StaleReason, ValidityClass } from "../todos/source-validity"
import type { SegmentKind } from "../todos/types"
import { reconcilePolicyPair, type ContextPlan, type TokenEstimator } from "../tools/budget"

import { validateProjectorSettings } from "./settings"
import { resolveCompactionStrategy, targetPercentFor, type CompactionStrategyId } from "./strategies"

/** What the projection decided for one segment. `removed` is only for a body not carried in this request. */
export type SegmentDecision = "kept" | "reference" | "compact_reference" | "removed"

/** Why a segment ended as it did, in the words the projection reports. */
export type SegmentReason =
  | "kept_in_order"
  | "protected_by_rule_0"
  | "oldest_stale_pruned"
  | "current_body_pruned"
  | "favourite_compacted_to_reference"
  | "not_carried_in_this_request"
  | "pruning_not_allowed"
  | "evidence_not_recoverable"

/** §4.6's settings as written. `two-tier` is the default control group; `stale-first` prunes stale bodies regardless of the threshold; `aggressive` reclaims deeply to a configured target. */
export interface ProjectorSettings {
  enabled: boolean
  /** Design §8's range, a whole percent in steps of 5. */
  thresholdPercent: number
  strategy: CompactionStrategyId
  /** How far below the threshold the projection stops, so it is not needed again a step later. */
  hysteresisPoints: number
  /** The post-compaction target utilization in percent, read by strategies that use it. Absent takes the strategy's default. */
  /** Room a forced compaction reclaims down to, in tokens of the context capacity, supplied by the caller that forced it. Absent means the strategy's own target. */
  forcedTargetTokens?: number
  targetPercent?: number
}

/** §4.6's segment as written, plus what the boundary has to hand the projector to decide anything. */
export interface ProjectedSegment {
  id: string
  kind: SegmentKind
  observationId?: string
  protected: boolean
  favourite: boolean
  ageOrder: number
  chars: number
  tokens: number
  /** A tie-breaker only; it never outranks what a user asked for (Rule 0). */
  relevance: number
  // Additive. An absent fact stays unknown, never assumed (Rule 4). `decision` and `reason` are the projection's own report.
  /** What Stage 4's boundary decided for this record. A user instruction is never stale (Rule 0). */
  validity?: ValidityClass
  /** Recorded reason for a source that is no longer current, only when an event gave one. */
  staleReason?: StaleReason
  /** The fingerprint as this record observed it: the only hash a reference may carry (Rule 3). */
  observedHash?: string
  /** The call this result answers, so a compacted body stays paired with its call. */
  callId?: string
  toolName?: string
  /** Whether the byte store can still answer content for it. Unknown is not read as yes (Rule 6). */
  retrievable?: boolean
  storedRange?: { fromLine: number; toLine: number }
  /** Whether the active plan depends on this fact, so a notice is worth what it costs. */
  planDependsOnIt?: boolean
  /** Whether this segment's body is in the request at all; a body not carried can be left out entirely. */
  carriedInRequest?: boolean
  /** Stage 11: the derived record this segment stands for, so the request carries its coverage summary instead of several observation ids. */
  derivedRecordId?: string
  /** The runs the contributors hold for it. A gap is never written as covered. */
  consolidatedCoverage?: { fromLine: number; toLine: number }[]
  decision?: SegmentDecision
  reason?: SegmentReason
}

type RetrievedCall = { tool: "query_evidence"; startLine?: number; endLine?: number }

/** The bounded reference a pruned body becomes, sparse as §4.7 requires: no empty field, no placeholder. */
export interface ProjectionReference {
  segmentId: string
  observationId?: string
  toolName?: string
  /** Never a replacement hash; the one this record observed (Rule 3). */
  originalHash?: string
  reason: SegmentReason
  staleReason?: StaleReason
  /** Only what the store can answer. An evicted record advertises nothing. */
  retrieve?: RetrievedCall
  /** Only a real derived record id, never an execution id invented for one. */
  derivedRecordId?: string
  /** The runs the store can serve for this reference, as the consolidation reported them. */
  coverage?: { fromLine: number; toLine: number }[]
  /** The text that stands in its own message, bounded so a reference cannot eat the room it freed. */
  text: string
}

export interface ProjectorOptions {
  /** Stage 7's plan. `plan.window` is the authoritative context capacity: the strategy's trigger and target and every utilization percentage are percents of that capacity, never of the reduced planning budget. */
  plan: ContextPlan
  /** Reused from `budget.ts` and asked read-only, so the numbers stay estimates. */
  estimator: TokenEstimator
  /** Tool definitions and the closing prompt: what the request carries besides segment bodies. */
  overheadChars: number
  /** The retrieval tools this reply actually offers. A reference names one only when it is on this set (Rule 6). */
  registeredTools?: readonly string[]
}

/** §4.6 as written; the additions say where each reference came from and what the projection refused to do. */
export interface ProjectionResult {
  segments: ProjectedSegment[]
  removedStale: number
  removedValid: number
  compactedFavourites: number
  tokensBefore: number
  tokensAfter: number
  utilizationBefore: number
  utilizationAfter: number
  /** The configured trigger in tokens: a configured percent of the context capacity. */
  threshold: number
  reason: string
  pairsPreserved: boolean
  duplicateExecutionPrevented: boolean
  /** Where the projection stops, so it is not needed again a step later. */
  targetTokens: number
  references: ProjectionReference[]
  /** What was refused or could not be planned, stated as an actionable error rather than a silent default. */
  problems: string[]
  /** The strategy that decided this projection's when/what/how-much, as the settings wrote it. */
  strategy: CompactionStrategyId
  /** The effective post-compaction target as a percent of the context capacity, per the resolved strategy. */
  targetPercent: number
  /** Whether the result came to rest at or under the target. */
  targetAchieved: boolean
  /** Why the target could not be reached, when it was not: protected content, exhaustion of prunable bodies, or no compaction needed. */
  shortfallReason?: string
  /** The trigger compaction actually acts at, reconciled into the admission boundary. */
  effectiveThresholdTokens: number
  /** Where compaction actually stops, reconciled into the admission boundary. */
  effectiveTargetTokens: number
  /** Bodies kept rather than compacted because their content cannot be recovered afterwards. */
  preservedUnrecoverable: number
  /** Whether the request crossed the trigger this projection acted on, so a decision that reclaimed nothing stays distinguishable from one that never ran. */
  crossed: boolean
  /** When a configured figure sat above the admission boundary and was reconciled into it, naming both figures. */
  policyReconciliation?: string
}

/** A reference is held to this, so pruning cannot be replaced by a notice larger than the body it freed. */
export const MAX_REFERENCE_CHARS = 480

const percentOf = (tokens: number, capacity: number): number => (capacity > 0 ? Math.round((tokens / capacity) * 1000) / 10 : 0)

/** A kind that is protected by what it is, or protection the record already holds, keeps a segment out of every tier. */
const prunableBy = (segment: ProjectedSegment): boolean => prunableOf(segment.kind) && !segment.protected
/**
 * Whether this body's content can still be recovered after it is compacted: an observation the store can answer,
 * or a derived record that is one. Unknown is not read as yes (Rule 6), so an unproven identity is not recovered.
 */
const recoverableOf = (segment: ProjectedSegment): boolean =>
  segment.retrievable === true || segment.derivedRecordId !== undefined

const bounded = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value)

/** Only a call the store can answer: the tool is named when content is retrievable, a bounded range only when one was recorded. */
const retrieveFor = (segment: ProjectedSegment, registeredTools?: readonly string[]): RetrievedCall | undefined =>
  segment.retrievable !== true
    ? undefined
    : registeredTools !== undefined && !registeredTools.includes("query_evidence")
      ? undefined
      : { tool: "query_evidence", ...(segment.storedRange === undefined ? {} : { startLine: segment.storedRange.fromLine, endLine: segment.storedRange.toLine }) }

const referenceText = (reference: Omit<ProjectionReference, "text">): string => 
{
  const envelope: Record<string, unknown> = {}
  if (reference.observationId !== undefined) envelope.observation_id = reference.observationId
  if (reference.toolName !== undefined && reference.toolName !== "") envelope.tool = bounded(reference.toolName, 60)
  if (reference.derivedRecordId !== undefined) 
{
    // A consolidated reference carries the derived record and the runs its contributors hold, not the contributor graph.
    envelope.derived_record_id = reference.derivedRecordId
    if (reference.coverage !== undefined && reference.coverage.length > 0) envelope.coverage = reference.coverage.map((run) => `${run.fromLine}-${run.toLine}`)
  }
  if (reference.originalHash !== undefined) envelope.original_hash = bounded(reference.originalHash, 70)
  envelope.delivery = "reference"
  envelope.reason = reference.reason
  if (reference.staleReason !== undefined) envelope.stale_reason = reference.staleReason
  if (reference.retrieve !== undefined) 
{
    envelope.retrieve = { tool: reference.retrieve.tool, start_line: reference.retrieve.startLine, end_line: reference.retrieve.endLine }
  }
  const full = JSON.stringify(envelope)
  if (full.length <= MAX_REFERENCE_CHARS) return full
  // Bounded, and honest about being bounded: the id and what happened, with nothing the message cannot carry.
  return JSON.stringify({
    ...(reference.observationId === undefined ? {} : { observation_id: reference.observationId }),
    delivery: "reference",
    reason: reference.reason,
    bounded_to: MAX_REFERENCE_CHARS
  })
}

/**
 * The projection for one request.
 */
export const project = (
  segments: ProjectedSegment[],
  settings: ProjectorSettings,
  options: ProjectorOptions
): ProjectionResult => 
{
  const problems = validateProjectorSettings(settings)
  const capacity = options.plan.window
  const work = segments.map((segment) => ({ ...segment }))
  const tokensOf = (chars: number): number => options.estimator.tokens(chars)
  const bodyTokens = (segment: ProjectedSegment): number => segment.tokens > 0 ? segment.tokens : tokensOf(segment.chars)
  const carriedTokens = (segment: ProjectedSegment): number => segment.carriedInRequest === false ? 0 : bodyTokens(segment)

  const strategy = resolveCompactionStrategy(settings.strategy)
  const thresholdTokens = problems.length === 0 && capacity > 0 ? Math.floor((capacity * settings.thresholdPercent) / 100) : 0
  // A forced compaction reclaims to the room the caller actually has. A zero target cannot stop a phase whose
  // stop point is the target, so the phases would exhaust and compact every prunable body, including bodies
  // that were never over any trigger. The caller supplies that room; without it the strategy's own target rules.
  const forcedTarget = settings.forcedTargetTokens
  const targetTokens = problems.length === 0 && capacity > 0 && strategy !== undefined
    ? forcedTarget !== undefined ? Math.max(0, Math.floor(forcedTarget)) : strategy.targetTokens(capacity, settings)
    : 0
  // The configured figures are percents of the context capacity, as written. Where either sits above the admission
  // boundary the reservations and margin leave, compaction can never reach it, so the configured percent is applied
  // to that boundary instead: the trigger and its stop keep their intended gap and stay inside the room. This is
  // reported as a reconciliation, never a substituted setting.
  const admissionLimit = options.plan.admissionLimit
  const configuredTargetTokens = targetTokens
  // A forced compaction reclaims to the room the caller supplied, which is already inside the boundary, so the
  // pair is not reconciled again. Otherwise the configured trigger and the strategy's stop are reconciled together,
  // so a stop cannot end up above the trigger it reclaims down to.
  const reconciliation = forcedTarget === undefined && problems.length === 0 && strategy !== undefined
    ? reconcilePolicyPair(capacity, admissionLimit, settings.thresholdPercent, targetPercentFor(strategy, settings))
    : { thresholdTokens, targetTokens: configuredTargetTokens, effectiveThresholdTokens: thresholdTokens, effectiveTargetTokens: configuredTargetTokens, reconciled: false }
  const effectiveThresholdTokens = problems.length === 0 ? reconciliation.effectiveThresholdTokens : 0
  const effectiveTargetTokens = problems.length === 0 ? reconciliation.effectiveTargetTokens : 0
  const policyReconciliation = reconciliation.reason

  const tokensBefore = work.reduce((sum, segment) => sum + carriedTokens(segment), 0) + tokensOf(options.overheadChars)
  let used = tokensBefore
  const references: ProjectionReference[] = []
  let removedStale = 0
  let removedValid = 0
  let compactedFavourites = 0
  let preservedUnrecoverable = 0

  const decide = (segment: ProjectedSegment, decision: SegmentDecision, reason: SegmentReason): void => 
{
    segment.decision = decision
    segment.reason = reason
  }

  const prune = (segment: ProjectedSegment, reason: SegmentReason): boolean => 
{
    if (segment.carriedInRequest === false) 
{
      decide(segment, "removed", reason)
      used -= bodyTokens(segment)
      segment.tokens = 0
      return true
    }
    // A body whose content cannot be recovered afterwards is not compacted. Replacing it with a notice that carries
    // no identity the store can answer destroys the evidence for good; keeping it and saying why is the truthful
    // alternative, and the report names the capacity cost of that choice.
    if (!recoverableOf(segment)) 
    {
      decide(segment, "kept", "evidence_not_recoverable")
      preservedUnrecoverable++
      return false
    }
    const base: Omit<ProjectionReference, "text"> = {
      segmentId: segment.id,
      ...(segment.observationId === undefined ? {} : { observationId: segment.observationId }),
      ...(segment.toolName === undefined || segment.toolName === "" ? {} : { toolName: bounded(segment.toolName, 60) }),
      ...(segment.observedHash === undefined ? {} : { originalHash: bounded(segment.observedHash, 70) }),
      ...(segment.derivedRecordId === undefined ? {} : { derivedRecordId: segment.derivedRecordId }),
      ...(segment.consolidatedCoverage === undefined || segment.consolidatedCoverage.length === 0 ? {} : { coverage: segment.consolidatedCoverage }),
      reason,
      ...(segment.staleReason === undefined ? {} : { staleReason: segment.staleReason }),
      ...(retrieveFor(segment, options.registeredTools) === undefined ? {} : { retrieve: retrieveFor(segment, options.registeredTools) })
    }
    const reference: ProjectionReference = { ...base, text: referenceText(base) }
    references.push(reference)
    // The body is replaced inside its own message, never dropped, so the call it answers stays paired.
    decide(segment, segment.retrievable === true ? "reference" : "compact_reference", reason)
    const cost = tokensOf(reference.text.length)
    used -= bodyTokens(segment) - cost
    // What this segment now costs the request is the reference, not the body it was.
    segment.tokens = cost
    return true
  }

  const crossing = problems.length === 0 && capacity > 0 && tokensBefore >= effectiveThresholdTokens

  if (problems.length > 0 || !settings.enabled) 
{
    for (const segment of work) decide(segment, "kept", prunableBy(segment) ? "pruning_not_allowed" : "protected_by_rule_0")
  }
 else 
{
    // 0. What the projection can never prune: user instructions, system/tool policy and the pending task state.
    for (const segment of work) 
{
      if (!prunableBy(segment)) decide(segment, "kept", "protected_by_rule_0")
    }
    const prunable = work.filter((segment) => prunableBy(segment) && segment.decision === undefined)
    // The strategy's ordered phases decide when, what and how much to compact; everything around them - protection,
    // pruning mechanics, bounded references, call/result pairing and the hard capacity check - is the shared machinery
    // every strategy uses. At or under the trigger no phase gated on crossing runs, so every body stays in
    // chronological order, each with the class the boundary gave it, and a stale body is never rendered as current.
    if (strategy !== undefined) {
      for (const phase of strategy.phases()) {
        if (phase.onlyWhenCrossing && !crossing) continue
        for (const segment of phase.select({ prunable, used, crossing, thresholdTokens: effectiveThresholdTokens, targetTokens: effectiveTargetTokens })) 
        {
          if (phase.stopAt === "target" && used <= effectiveTargetTokens) break
          // A forced compaction zeroes its own trigger, so a tier that stops at the trigger stops at a figure no
          // reclamation can reach and would run to exhaustion, compacting favourites the room never required. Its stop
          // is the room the caller supplied instead: favourites are reached only as far as that room requires (Rule 5).
          if (phase.stopAt === "threshold" && used <= (settings.forcedTargetTokens === undefined ? effectiveThresholdTokens : effectiveTargetTokens)) break
          // A body whose content cannot be recovered is kept, so it is counted as nothing reclaimed.
          if (!prune(segment, phase.reason)) continue
          if (phase.countedAs === "stale") removedStale++
          else if (phase.countedAs === "valid") removedValid++
          else compactedFavourites++
        }
      }
    }
    for (const segment of work) if (segment.decision === undefined) decide(segment, "kept", "kept_in_order")
    if (used > capacity)
    {
      problems.push(
        `what cannot be pruned comes to ${used} tokens against the ${capacity}-token context capacity: the request cannot be carried inside the model's context, and no user text was altered to make it fit`
      )
    }
  }

  const tokensAfter = work.reduce((sum, segment) => sum + carriedTokens(segment), 0) + tokensOf(options.overheadChars)
  const pairsPreserved = work.every(
    (segment) => segment.callId === undefined || segment.decision === undefined || segment.decision !== "removed"
  )
  const duplicateExecutionPrevented = references.every((reference) => reference.retrieve === undefined || reference.retrieve.tool === "query_evidence")

  const counted = removedStale + removedValid + compactedFavourites
  const reason = problems.length > 0
    ? problems.join("; ")
    : !settings.enabled
      ? `pruning is off; the request comes to ${used} tokens against the ${capacity}-token context capacity and nothing was pruned`
      : counted === 0 && preservedUnrecoverable > 0
        ? `the request stands at ${used} tokens against the ${capacity}-token context capacity; ${preservedUnrecoverable} prunable body(ies) were kept rather than compacted because their content cannot be recovered, so nothing was reclaimed and the capacity cost is reported as it stands`
        : counted === 0
          ? `at or under the ${settings.thresholdPercent}% threshold (${used} tokens against the ${capacity}-token context capacity); every body kept in chronological order, each with the class the boundary gave it, so a stale one is never rendered as current`
        : [
            `crossed the ${settings.thresholdPercent}% threshold${
              settings.strategy === "stale-first"
                ? " with the stale-first strategy, so stale bodies go regardless of the threshold"
                : settings.strategy === "aggressive" && strategy !== undefined
                  ? ` with the aggressive strategy, reclaiming in one operation to the ${targetPercentFor(strategy, settings)}% target (${targetTokens} tokens)`
                : ""
            }`,
            `${removedStale} oldest non-favourite stale body(-ies) pruned first`,
            removedValid > 0 ? `then ${removedValid} body(ies) that are not stale` : undefined,
            compactedFavourites > 0 ? `then ${compactedFavourites} favourite body(ies) compacted to references because the hard limit required it` : undefined,
            `stopped at the ${settings.strategy === "aggressive" ? "target" : "hysteresis target"} of ${targetTokens} tokens (${percentOf(targetTokens, capacity)}% of the context capacity)`
          ].filter((part) => part !== undefined).join(", ")

  const targetAchieved = problems.length === 0 && tokensAfter <= targetTokens
  const shortfallReason =
    targetAchieved || problems.length > 0
      ? undefined
      : counted > 0
        ? `every prunable body was compacted; the remaining ${tokensAfter} tokens are protected or kept content, above the ${targetTokens}-token target`
        : crossing
          ? `nothing prunable was available to compact; the request stands at ${tokensAfter} tokens, above the ${targetTokens}-token target`
          : `the request stayed under the trigger and nothing was compacted, so the ${targetTokens}-token target below it was not exercised`

  return {
    segments: work,
    removedStale,
    removedValid,
    compactedFavourites,
    tokensBefore,
    tokensAfter,
    utilizationBefore: percentOf(tokensBefore, capacity),
    utilizationAfter: percentOf(tokensAfter, capacity),
    threshold: thresholdTokens,
    reason,
    pairsPreserved,
    duplicateExecutionPrevented,
    targetTokens,
    effectiveThresholdTokens,
    effectiveTargetTokens,
    preservedUnrecoverable,
    crossed: crossing,
    ...(policyReconciliation === undefined ? {} : { policyReconciliation }),
    references,
    problems,
    strategy: settings.strategy,
    targetPercent: strategy !== undefined
      ? forcedTarget !== undefined ? percentOf(targetTokens, capacity) : targetPercentFor(strategy, settings)
      : 0,
    targetAchieved,
    ...(shortfallReason === undefined ? {} : { shortfallReason })
  }
}
