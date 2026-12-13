/**
 * The compaction strategy framework.
 *
 * A strategy decides **when to compact, what to compact and how much**. Everything else stays with the shared
 * machinery: the projector owns pruning mechanics, bounded references, protected content (Rule 0), call/result
 * pairing and hard-capacity problems; the capacity planner owns reservations and the planning budget; the evidence
 * store stays untouched. A strategy never implements an independent context-management system.
 *
 * Each strategy is a list of ordered **phases**. A phase selects the segments it may compact (oldest-first within
 * its tier), says which trigger gate applies, where it stops reclaiming, and which reported counter its reclaims
 * feed. The projector executes the phases against the shared mechanics; the two-tier control group and the
 * aggressive experimental strategy differ only in these phase definitions.
 */
import type { ProjectedSegment, ProjectorSettings, SegmentReason } from "./projector"

/** The selectable strategies. `two-tier` is the experimental control group and the default. */
export type CompactionStrategyId = "two-tier" | "stale-first" | "aggressive"

/** A setting parameter a strategy reads; the settings UI shows only the selected strategy's parameters. */
export type CompactionParameter = "thresholdPercent" | "hysteresisPoints" | "targetPercent"

/** What the shared machinery hands a phase to select from. */
export interface CompactionPhaseInput {
  /** The unprotected, prunable segments of the working copy. */
  prunable: ProjectedSegment[]
  /** Current estimated usage, as the projection tracks it. */
  used: number
  /** Whether the request crossed the strategy's trigger. */
  crossing: boolean
  /** The trigger in tokens: a configured percent of the context capacity. */
  thresholdTokens: number
  /** Where this strategy stops reclaiming after crossing. */
  targetTokens: number
}

export interface CompactionPhase {
  /** The segments this phase may compact, in the order the strategy wants. */
  select(input: CompactionPhaseInput): ProjectedSegment[]
  /** The reason the projection reports for a body this phase reclaims. */
  reason: SegmentReason
  /** Whether the phase runs only when the request crossed the trigger. */
  onlyWhenCrossing: boolean
  /** Where the phase stops reclaiming: at the target, back at the trigger, or never on its own. */
  stopAt: "target" | "threshold" | "exhaustive"
  /** Which counter the projection reports for what this phase reclaims. */
  countedAs: "stale" | "valid" | "favourite"
}

export interface CompactionStrategy {
  id: CompactionStrategyId
  /** The name the log and the settings UI show. */
  label: string
  /** What the strategy does, in one sentence for documentation. */
  description: string
  /** The setting parameters this strategy reads. */
  parameters: readonly CompactionParameter[]
  /** Whether this strategy reads `targetPercent` as its post-compaction target. */
  usesTargetPercent: boolean
  /** Where the strategy stops reclaiming once its trigger is crossed, in tokens of the context capacity. */
  targetTokens(capacity: number, settings: ProjectorSettings): number
  /** The ordered phases, run by the shared projector machinery. */
  phases(): CompactionPhase[]
}

/** The aggressive strategy's default post-compaction target, in percent of the context capacity. */
export const AGGRESSIVE_DEFAULT_TARGET_PERCENT = 40

/** Oldest first within a tier, with the caller's relevance as the tie-breaker (§4.6). */
const byRank = (left: ProjectedSegment, right: ProjectedSegment): number =>
  left.relevance !== right.relevance ? right.relevance - left.relevance : left.ageOrder - right.ageOrder

const staleTier = (input: CompactionPhaseInput): ProjectedSegment[] =>
  input.prunable.filter((segment) => !segment.favourite && segment.validity === "stale").sort(byRank)

const validTier = (input: CompactionPhaseInput): ProjectedSegment[] =>
  input.prunable.filter((segment) => !segment.favourite && segment.validity !== "stale").sort(byRank)

const favouriteTier = (input: CompactionPhaseInput): ProjectedSegment[] =>
  input.prunable.filter((segment) => segment.favourite).sort(byRank)

/** The trigger and the hysteresis stop: the pre-existing two-tier procedure, as percents of the context capacity. */
const hysteresisTarget = (capacity: number, settings: ProjectorSettings): number =>
  Math.max(0, Math.floor((capacity * (settings.thresholdPercent - settings.hysteresisPoints)) / 100))

/** The configured target utilization, as its own percent of the context capacity. */
const targetPercentOf = (settings: ProjectorSettings): number =>
  settings.targetPercent ?? AGGRESSIVE_DEFAULT_TARGET_PERCENT

export const TWO_TIER: CompactionStrategy = {
  id: "two-tier",
  label: "Two-tier",
  description:
    "At the utilization trigger, compact the oldest non-favourite stale bodies first, then the rest of what can be pruned, " +
    "then favourites only if the hard limit requires it; stop at the hysteresis target below the trigger.",
  parameters: ["thresholdPercent", "hysteresisPoints"],
  usesTargetPercent: false,
  targetTokens: hysteresisTarget,
  phases: () => [
    { select: staleTier, reason: "oldest_stale_pruned", onlyWhenCrossing: true, stopAt: "target", countedAs: "stale" },
    { select: validTier, reason: "current_body_pruned", onlyWhenCrossing: true, stopAt: "target", countedAs: "valid" },
    { select: favouriteTier, reason: "favourite_compacted_to_reference", onlyWhenCrossing: true, stopAt: "threshold", countedAs: "favourite" }
  ]
}

export const STALE_FIRST: CompactionStrategy = {
  id: "stale-first",
  label: "Stale first",
  description:
    "Immediately remove stale bodies regardless of the trigger, then compact the rest at the trigger down to the hysteresis target.",
  parameters: ["thresholdPercent", "hysteresisPoints"],
  usesTargetPercent: false,
  targetTokens: hysteresisTarget,
  phases: () => [
    { select: staleTier, reason: "oldest_stale_pruned", onlyWhenCrossing: false, stopAt: "exhaustive", countedAs: "stale" },
    { select: validTier, reason: "current_body_pruned", onlyWhenCrossing: true, stopAt: "target", countedAs: "valid" },
    { select: favouriteTier, reason: "favourite_compacted_to_reference", onlyWhenCrossing: true, stopAt: "threshold", countedAs: "favourite" }
  ]
}

/**
 * The first experimental strategy. Instead of reclaiming a small amount near the trigger, it reclaims a
 * substantially larger amount in one operation: stale bodies first, then everything else prunable, down to the
 * configured target utilization. The target is a goal, not permission to discard protected content: protected
 * segments are never selected, and when the target cannot be reached the projection reports the actual result
 * and why.
 */
export const AGGRESSIVE: CompactionStrategy = {
  id: "aggressive",
  label: "Aggressive",
  description:
    "Crossing the trigger reclaims a substantially larger amount in one operation: stale bodies, then everything else prunable, " +
    "down to the configured target utilization; favourites are compacted only as far as the target requires.",
  parameters: ["thresholdPercent", "targetPercent"],
  usesTargetPercent: true,
  targetTokens: (capacity, settings) =>
    Math.max(0, Math.floor((capacity * targetPercentOf(settings)) / 100)),
  phases: () => [
    { select: staleTier, reason: "oldest_stale_pruned", onlyWhenCrossing: true, stopAt: "target", countedAs: "stale" },
    { select: validTier, reason: "current_body_pruned", onlyWhenCrossing: true, stopAt: "target", countedAs: "valid" },
    { select: favouriteTier, reason: "favourite_compacted_to_reference", onlyWhenCrossing: true, stopAt: "target", countedAs: "favourite" }
  ]
}

/** The functional strategies, by their selectable id. */
export const COMPACTOR_STRATEGIES: Readonly<Record<CompactionStrategyId, CompactionStrategy>> = {
  "two-tier": TWO_TIER,
  "stale-first": STALE_FIRST,
  aggressive: AGGRESSIVE
}

/** Resolve a selectable id; an unknown id resolves to undefined so the caller can refuse it rather than guess. */
export const resolveCompactionStrategy = (id: CompactionStrategyId | string): CompactionStrategy | undefined =>
  Object.prototype.hasOwnProperty.call(COMPACTOR_STRATEGIES, id)
    ? COMPACTOR_STRATEGIES[id as CompactionStrategyId]
    : undefined

/** The effective target percent a strategy uses, for reporting: hysteresis-derived or configured. */
export const targetPercentFor = (strategy: CompactionStrategy, settings: ProjectorSettings): number =>
  strategy.usesTargetPercent ? targetPercentOf(settings) : Math.max(0, settings.thresholdPercent - settings.hysteresisPoints)

/**
 * Strategies the design documents propose but this assignment does not make selectable. They are recorded here so
 * the extension point is explicit and the documentation can name what remains; they are never exposed as working
 * options.
 */
export const PLANNED_COMPACTION_STRATEGIES = [
  {
    id: "cache-aware",
    description:
      "Compaction that weighs provider-reported prefix reuse against reclaimed tokens, preserving stable prompt prefixes where measurable.",
    status: "not implemented"
  },
  {
    id: "adaptive-performance",
    description:
      "A performance-based controller deciding whether proactive compaction pays for itself from measured prefill/decode curves; independent of the hard capacity constraint (addendum §Follow-on).",
    status: "not implemented"
  },
  {
    id: "operational-state",
    description:
      "Reconstruction of the request from protected operative intent, TODO state and evidence references instead of tiered pruning.",
    status: "not implemented"
  }
] as const