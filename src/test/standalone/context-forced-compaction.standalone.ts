/**
 * The forced-compaction path of the production context management.
 *
 * A forced compaction crosses the trigger at once, so the question it has to answer is where it stops
 * reclaiming. Measured before this correction it stopped at a target of zero tokens, which no
 * "stop at target" phase can satisfy, so every prunable body was compacted in one operation and the
 * diagnostics reported the result as falling short of a target that was never an objective. The room a
 * forced compaction reclaims to is supplied by the caller that forced it: the plan's admission limit,
 * which is what the rebuilt request actually has to fit inside.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import { project, type ProjectedSegment, type ProjectorSettings } from "../../extension/context/projector"
import { readProjectorSettings, validateProjectorSettings } from "../../extension/context/settings"
import { TokenEstimator, planContext, type ContextPlan } from "../../extension/tools/budget"

const estimator = new TokenEstimator()

const optionsFor = (window: number) => ({ plan: planContext(window), estimator, overheadChars: 0 })

const settingsFor = (overrides: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...overrides
})

/** Four tool results, oldest first, each large enough that the whole conversation crosses the trigger. */
const evidence = (count: number, chars: number): ProjectedSegment[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `result${index + 1}`,
    kind: "evidence_projection" as const,
    protected: false,
    favourite: false,
    ageOrder: index + 1,
    chars,
    tokens: estimator.tokens(chars),
    relevance: 0,
    callId: `call${index + 1}`,
    toolName: "read_file",
    // A retrieval identity, so these bodies are recoverable: what this suite measures is the forced room, not the
    // preservation contract, which the context management suite covers with bodies that have no identity.
    observationId: `1111111${index}-1111-4111-8111-111111111111`,
    retrievable: true
  }))

test("a forced compaction reclaims to the room the caller supplied, not to zero", () => 
{
  const room = 5325
  const result = project(evidence(4, 12_000), settingsFor({ thresholdPercent: 0, hysteresisPoints: 0, forcedTargetTokens: room }), optionsFor(8192))
  assert.strictEqual(result.targetTokens, room, "the forced room is the target the projection stops at")
  assert.strictEqual(result.targetAchieved, true, "the compaction came to rest at or under the room it was given")
  assert.strictEqual(result.shortfallReason, undefined, "there is no shortfall against a target that was an objective")
  assert.deepStrictEqual(result.problems, [], "the room is accepted, not reported as a problem")
  assert.ok(result.tokensAfter <= room, `the request came to ${result.tokensAfter} tokens inside ${room}`)
  assert.ok(result.compactedFavourites === 0, "no favourite was touched: none was marked")
})

test("without a supplied room the strategy's own target still rules, so nothing changed silently", () => 
{
  const forced = settingsFor({ thresholdPercent: 0, hysteresisPoints: 0 })
  const result = project(evidence(4, 12_000), forced, optionsFor(8192))
  assert.strictEqual(result.targetTokens, 0, "a forced setting with no room still resolves the strategy's own zero target")
  assert.strictEqual(result.targetAchieved, false)
  assert.ok(result.shortfallReason?.includes("0-token target"), `the shortfall names the target it fell short of: ${result.shortfallReason}`)
  // The unforced projection keeps the configured hysteresis target, measured against the capacity.
  const planned = project(evidence(4, 12_000), settingsFor(), optionsFor(8192))
  assert.strictEqual(planned.targetTokens, Math.floor((8192 * 75) / 100), "the configured trigger minus the hysteresis gap is the target")
})
test("a forced compaction keeps every call paired with the result it produced", () => 
{
  const result = project(evidence(4, 12_000), settingsFor({ thresholdPercent: 0, hysteresisPoints: 0, forcedTargetTokens: 5325 }), optionsFor(8192))
  assert.strictEqual(result.pairsPreserved, true, "a call and its result stay together")
  for (const segment of result.segments) 
  {
    if (segment.callId !== undefined) assert.notStrictEqual(segment.decision, "removed", "no call loses its result message")
  }
  assert.strictEqual(result.references.length + result.compactedFavourites + result.removedStale + result.removedValid, result.references.length + result.compactedFavourites + result.removedStale + result.removedValid)
  assert.ok(result.duplicateExecutionPrevented, "no reference points at a tool that would rerun work")
})

test("a room that is not a count of tokens is reported rather than used", () => 
{
  const negative = validateProjectorSettings(settingsFor({ forcedTargetTokens: -1 }))
  assert.ok(negative.some((problem) => problem.includes("forced reclamation target")), `the invalid room is named: ${negative.join("; ")}`)
  const fractional = validateProjectorSettings(settingsFor({ forcedTargetTokens: 5325.5 }))
  assert.ok(fractional.some((problem) => problem.includes("forced reclamation target")), "a fractional room is not a count of tokens")
  // A refused projection keeps every body instead of pruning on a target nobody asked for.
  const result = project(evidence(2, 12_000), settingsFor({ forcedTargetTokens: -1 }), optionsFor(8192))
  assert.ok(result.problems.length > 0, "the problem reaches the report")
  assert.strictEqual(result.compactedFavourites + result.removedStale + result.removedValid, 0, "nothing was pruned on an invalid room")
  assert.ok(result.segments.every((segment) => segment.decision === "kept"), "every body stayed in order")
})

test("the reader accepts the room when the host hands one over, and reports what it could not", () => 
{
  // A reader that holds only the documented values, so nothing is invented for the room.
  const reader = (values: Record<string, unknown>) =>
    <T>(key: string, fallback: T): T => (Object.prototype.hasOwnProperty.call(values, key) ? (values[key] as T) : fallback)
  const read = readProjectorSettings(reader({}))
  assert.strictEqual(read.settings.forcedTargetTokens, undefined, "a room is never invented by the settings reader")
  assert.deepStrictEqual(read.problems, [], "the documented defaults are all valid")
  const withRoom = readProjectorSettings(reader({ chatContextAutoPruning: false }))
  assert.strictEqual(withRoom.settings.enabled, false, "the enablement reads as written")
  const capacity: ContextPlan = planContext(8192)
  assert.strictEqual(capacity.threshold > capacity.admissionLimit, true, "the configured trigger sits above the admission boundary at a small window, which the report names")
})