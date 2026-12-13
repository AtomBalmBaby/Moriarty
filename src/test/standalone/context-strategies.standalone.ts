/**
 * Selectable context-compaction strategies: the framework, the aggressive experimental strategy against the
 * two-tier control group on identical deterministic input, the settings contract, and the typed diagnostic
 * records the output channel renders. Pure and deterministic - no clock dependence in the projections, no
 * provider, no filesystem.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import { project, type ProjectedSegment, type ProjectorSettings } from "../../extension/context/projector"
import {
  PROJECTOR_SETTING_KEYS,
  readProjectorSettings,
  TARGET_RANGE,
  THRESHOLD_RANGE,
  validateProjectorSettings
} from "../../extension/context/settings"
import {
  AGGRESSIVE,
  AGGRESSIVE_DEFAULT_TARGET_PERCENT,
  COMPACTOR_STRATEGIES,
  PLANNED_COMPACTION_STRATEGIES,
  resolveCompactionStrategy,
  targetPercentFor,
  TWO_TIER
} from "../../extension/context/strategies"
import { MAX_RECORDED_COMPACTIONS, OperationContextDiagnostics } from "../../extension/context/diagnostics"
import { prunableOf } from "../../extension/todos/protected-intent"
import { DEFAULT_CHARS_PER_TOKEN, planContext, TokenEstimator } from "../../extension/tools/budget"
import {
  formatCompactionDecision,
  formatContextStats,
  formatInferencePerformance,
  formatOperationStatistics
} from "../../extension/tools/context-breakdown"

const tokensOf = (chars: number) => Math.ceil(chars / DEFAULT_CHARS_PER_TOKEN)

const given = (id: string, kind: ProjectedSegment["kind"], chars: number, facts: Partial<ProjectedSegment> = {}): ProjectedSegment => ({
  id,
  kind,
  protected: !prunableOf(kind),
  favourite: facts.favourite ?? false,
  ageOrder: facts.ageOrder ?? 0,
  chars,
  tokens: tokensOf(chars),
  relevance: facts.relevance ?? 0,
  ...facts
})

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...over
})

const optionsFor = (window: number, overheadChars = 0) => ({
  plan: planContext(window),
  estimator: new TokenEstimator(),
  overheadChars
})

const readerOf = (values: Record<string, unknown>) => <T,>(key: string, fallback: T): T =>
  values[key] === undefined ? fallback : (values[key] as T)

/**
 * The deterministic workload both strategies see identically: a user instruction, three stale bodies, two current
 * bodies and a favourite body sized so the request crosses the 80% trigger of the 100,000-token context capacity.
 * The control group stops at its 75% hysteresis target after one stale body; aggressive reclaims down to its 40% target.
 */
const workload = (): ProjectedSegment[] =>
{
  const charsOf = (tokens: number) => Math.round(tokens * DEFAULT_CHARS_PER_TOKEN)
  return [
    given("u", "user_instruction", charsOf(2_000), { ageOrder: 1 }),
    given("s1", "evidence_projection", charsOf(8_000), { ageOrder: 2, validity: "stale", observationId: "11111111-1111-4111-8111-111111111111", retrievable: true }),
    given("s2", "evidence_projection", charsOf(8_000), { ageOrder: 3, validity: "stale", observationId: "22222222-2222-4222-8222-422222222222", retrievable: true }),
    given("s3", "evidence_projection", charsOf(8_000), { ageOrder: 4, validity: "stale", observationId: "33333333-3333-4333-8333-333333333333", retrievable: true }),
    given("v1", "evidence_projection", charsOf(28_000), { ageOrder: 5, validity: "current", observationId: "44444444-4444-4444-8444-444444444444", retrievable: true }),
    given("v2", "evidence_projection", charsOf(14_000), { ageOrder: 6, validity: "current", observationId: "55555555-5555-5555-8555-555555555555", retrievable: true }),
    given("f", "evidence_projection", charsOf(14_000), { ageOrder: 7, validity: "current", favourite: true, observationId: "66666666-6666-6666-8666-666666666666", retrievable: true })
  ]
}


test("the framework resolves the selectable strategies and refuses everything else", () => 
{
  assert.strictEqual(resolveCompactionStrategy("two-tier")?.id, "two-tier")
  assert.strictEqual(resolveCompactionStrategy("stale-first")?.id, "stale-first")
  assert.strictEqual(resolveCompactionStrategy("aggressive")?.id, "aggressive")
  assert.strictEqual(resolveCompactionStrategy("cache-aware"), undefined, "a planned strategy is not a selectable working option")
  assert.strictEqual(resolveCompactionStrategy("adaptive-performance"), undefined)
  assert.strictEqual(resolveCompactionStrategy("operational-state"), undefined)
  assert.ok(Object.keys(COMPACTOR_STRATEGIES).length === 3, "exactly the three functional strategies are registered")
  assert.ok(PLANNED_COMPACTION_STRATEGIES.every((entry) => entry.status === "not implemented"), "the proposed strategies are documented, not implemented")
  assert.strictEqual(TWO_TIER.id, "two-tier", "the control group keeps its own definition in the framework")
  assert.strictEqual(AGGRESSIVE.parameters.includes("targetPercent"), true, "aggressive reads the target parameter")
  assert.strictEqual(TWO_TIER.parameters.includes("targetPercent"), false, "two-tier does not read the target parameter")
})

test("aggressive reclaims a substantially larger amount than two-tier on identical input", () => 
{
  const input = workload()
  const trigger = Math.floor((100_000 * settings().thresholdPercent) / 100)
  const twoTier = project(input, settings({ strategy: "two-tier" }), optionsFor(100_000))
  const aggressive = project(input, settings({ strategy: "aggressive", targetPercent: 40 }), optionsFor(100_000))

  assert.ok(twoTier.tokensBefore >= trigger, `the workload crosses the trigger: ${twoTier.tokensBefore} of the 100,000-token capacity`)
  assert.ok(aggressive.tokensAfter < twoTier.tokensAfter, `aggressive leaves less behind: ${aggressive.tokensAfter} vs ${twoTier.tokensAfter}`)
  const twoTierReclaimed = twoTier.tokensBefore - twoTier.tokensAfter
  const aggressiveReclaimed = aggressive.tokensBefore - aggressive.tokensAfter
  assert.ok(aggressiveReclaimed > twoTierReclaimed * 2, `one operation reclaims ${aggressiveReclaimed} tokens against the control group's ${twoTierReclaimed}`)
  assert.ok(aggressive.tokensAfter <= aggressive.targetTokens, `the aggressive target of ${aggressive.targetTokens} tokens is reached: ${aggressive.tokensAfter}`)
  assert.strictEqual(aggressive.targetAchieved, true)
  assert.strictEqual(aggressive.strategy, "aggressive")
  assert.strictEqual(aggressive.targetPercent, 40)
  assert.strictEqual(twoTier.targetPercent, 75, "two-tier keeps its hysteresis-derived target")
})

test("both strategies preserve chronological pairing, protected content and honest retrieval", () => 
{
  const input = workload()
  for (const strategy of ["two-tier", "aggressive"] as const) 
  {
    const result = project(input, settings({ strategy, targetPercent: 40 }), optionsFor(100_000))
    assert.strictEqual(result.pairsPreserved, true, `${strategy}: a call and its result stay paired`)
    assert.strictEqual(result.duplicateExecutionPrevented, true, `${strategy}: only read-only retrieval is ever advertised`)
    const user = result.segments.find((segment) => segment.id === "u")
    assert.strictEqual(user?.decision, "kept", `${strategy}: the user's own words are never a candidate`)
    assert.strictEqual(user?.reason, "protected_by_rule_0")
    assert.strictEqual(result.segments.length, input.length, `${strategy}: no message is dropped, only its body is replaced`)
    for (const reference of result.references) 
    {
      assert.ok(reference.text.length <= 480, "a reference cannot eat the room it freed")
      if (reference.retrieve !== undefined) assert.strictEqual(reference.retrieve.tool, "query_evidence")
    }
    const compactedIds = new Set(result.references.map((reference) => reference.segmentId))
    for (const segment of result.segments.filter((entry) => entry.kind === "evidence_projection")) 
    {
      const wasCompactable = compactedIds.has(segment.id)
      assert.strictEqual(segment.decision === "kept" || wasCompactable, true, `${strategy}: every evidence segment is kept or compacted, never silently removed`)
    }
  }
})

test("the deterministic workload compares compaction counts, peak sizes and remaining context across steps", () => 
{
  // A fixed growth step: each step the conversation gains one more stale evidence body of the same size.
  const growth = 6_600
  const run = (strategy: ProjectorSettings["strategy"]) => 
  {
    let segments = workload()
    let compactions = 0
    let peak = 0
    let reclaimedTotal = 0
    let afterSum = 0
    let steps = 0
    for (let step = 0; step < 6; step++) {
      const result = project(segments, settings({ strategy, targetPercent: 40 }), optionsFor(100_000))
      peak = Math.max(peak, result.tokensBefore)
      steps += 1
      if (result.tokensAfter < result.tokensBefore) {
        compactions += 1
        reclaimedTotal += result.tokensBefore - result.tokensAfter
        afterSum += result.tokensAfter
      }
      // The next step keeps what this step carries, plus the growth: the projection's own view of the request.
      segments = result.segments.map((segment) => ({ ...segment, decision: undefined, reason: undefined }))
      segments.push(given(`g${step}`, "evidence_projection", growth, { ageOrder: 10 + step, validity: "stale", observationId: "77777777-7777-4777-8777-777777777777", retrievable: true }))
    }
    return { compactions, peak, reclaimedTotal, averageAfter: steps > 0 ? afterSum / steps : 0, steps }
  }
  const twoTier = run("two-tier")
  const aggressive = run("aggressive")
  assert.ok(aggressive.compactions <= twoTier.compactions, `deeper single operations need fewer compactions: ${aggressive.compactions} vs ${twoTier.compactions}`)
  assert.ok(aggressive.reclaimedTotal >= twoTier.reclaimedTotal, "aggressive reclaims at least as much overall")
  assert.ok(aggressive.averageAfter < twoTier.averageAfter, "aggressive keeps the prompt smaller on average")
  const budget = planContext(100_000).limit
  assert.ok(aggressive.peak <= budget, "the peak stays inside the planning budget")
})

test("protected content above the target is reported as a shortfall, never discarded", () => 
{
  // A protected user instruction plus a stale body cross the 80% trigger of the 100,000-token
  // capacity, and the instruction alone comes to rest above the 40% target.
  const charsOf = (tokens: number) => Math.round(tokens * DEFAULT_CHARS_PER_TOKEN)
  const result = project(
    [given("u", "user_instruction", charsOf(70_000), { ageOrder: 1 }), given("s", "evidence_projection", charsOf(12_000), { ageOrder: 2, validity: "stale", retrievable: true })],
    settings({ strategy: "aggressive", targetPercent: 40 }),
    optionsFor(100_000)
  )
  assert.strictEqual(result.targetAchieved, false, "the target was not reached")
  assert.ok(result.shortfallReason !== undefined, "and the report says why")
  assert.match(String(result.shortfallReason), /protected or kept content/)
  const user = result.segments.find((segment) => segment.id === "u")
  assert.strictEqual(user?.decision, "kept", "the user's instruction stays whatever the target asks")
  assert.strictEqual(result.problems.length, 0, "this is a shortfall report, not a capacity failure")
})

test("structurally valid percent combinations are accepted; only unusable values are refused", () =>
{
  // A target close to, or above, the trigger is an unconventional preference, not a structural invalidity.
  assert.deepStrictEqual(validateProjectorSettings(settings({ strategy: "aggressive", thresholdPercent: 40, targetPercent: 35 })), [], "a target below the trigger needs no mandatory gap")
  assert.deepStrictEqual(validateProjectorSettings(settings({ strategy: "aggressive", thresholdPercent: 40, targetPercent: 98 })), [], "a target above the trigger is structurally valid")
  // A whole percent up to 100 is structurally valid for the trigger, and zero hysteresis is valid.
  assert.deepStrictEqual(validateProjectorSettings(settings({ thresholdPercent: 98 })), [])
  assert.deepStrictEqual(validateProjectorSettings(settings({ thresholdPercent: 100 })), [])
  assert.deepStrictEqual(validateProjectorSettings(settings({ hysteresisPoints: 0 })), [], "no mandatory hysteresis gap")

  const outOfRange = settings({ strategy: "aggressive", targetPercent: TARGET_RANGE.max + 5 })
  assert.ok(validateProjectorSettings(outOfRange).some((problem) => problem.includes("outside")), "a target above the range is reported")
  const aboveTrigger = settings({ thresholdPercent: 101 })
  assert.ok(validateProjectorSettings(aboveTrigger).some((problem) => problem.includes("outside")), "a trigger above 100 is reported")

  // A target that two-tier does not read must not block two-tier.
  assert.deepStrictEqual(validateProjectorSettings(settings({ strategy: "two-tier", targetPercent: 999 })), [], "an irrelevant parameter is not a problem for two-tier")
  assert.ok(validateProjectorSettings(settings({ strategy: "cache-aware" as ProjectorSettings["strategy"] })).length > 0, "an unknown strategy is still refused")
})

test("the settings reader carries the documented defaults and live changes reach the next projection", () => 
{
  const absent = readProjectorSettings((_key, fallback) => fallback)
  assert.strictEqual(absent.settings.strategy, "two-tier", "the control group stays the default")
  assert.strictEqual(absent.settings.targetPercent, TARGET_RANGE.default)
  assert.strictEqual(absent.settings.targetPercent, AGGRESSIVE_DEFAULT_TARGET_PERCENT)
  assert.deepStrictEqual(validateProjectorSettings(absent.settings), [])

  const values: Record<string, unknown> = { chatContextAutoPruning: true, chatContextMaxUtilization: 80, chatContextPruneStrategy: "two-tier", chatContextCompactionTarget: 40 }
  const before = readProjectorSettings(readerOf(values)).settings
  // The reader is consulted again at the next planning boundary; a changed value arrives without a restart.
  values[PROJECTOR_SETTING_KEYS.strategy] = "aggressive"
  values[PROJECTOR_SETTING_KEYS.targetPercent] = 30
  const after = readProjectorSettings(readerOf(values)).settings
  assert.strictEqual(before.strategy, "two-tier")
  assert.strictEqual(after.strategy, "aggressive")
  assert.strictEqual(after.targetPercent, 30)
  const segment = given("s", "evidence_projection", 60_000, { validity: "stale", ageOrder: 1, retrievable: true })
  const projected = project([given("u", "user_instruction", 3_300), segment], after, optionsFor(20_000))
  assert.strictEqual(projected.strategy, "aggressive", "the changed strategy decides the next projection")
  assert.strictEqual(projected.targetPercent, 30)
})

test("the accumulator keeps accurate cumulative statistics with weighted throughputs", () => 
{
  const diagnostics = new OperationContextDiagnostics("op-test", 0, () => 10_000)
  diagnostics.recordCompaction({
    strategy: "aggressive", trigger: "proactive", promptTokensBefore: 1000, promptTokensAfter: 400,
    requestedTargetTokens: 400, tokensReclaimed: 600, referencesCreated: 3, bodiesRemoved: 0,
    staleRemoved: 2, validRemoved: 1, favouritesCompacted: 0, protectedRetained: 2,
    durationMs: 25, targetAchieved: true
  })
  diagnostics.recordCompaction({
    strategy: "aggressive", trigger: "provider-exhaustion", promptTokensBefore: 900, promptTokensAfter: 500,
    requestedTargetTokens: 400, tokensReclaimed: 400, referencesCreated: 2, bodiesRemoved: 1,
    staleRemoved: 1, validRemoved: 1, favouritesCompacted: 0, protectedRetained: 2,
    durationMs: 15, targetAchieved: false, shortfallReason: "protected content"
  })
  diagnostics.recordRequestPerformance({ requestId: "r1", step: 1, promptTokens: 1000, promptTokensSource: "provider", cachedPromptTokens: 800, processedPromptTokens: 200, prefillMs: 100, outputTokens: 100, totalMs: 500, generationMs: 400, capacityUtilizationPercent: 60 })
  diagnostics.recordRequestPerformance({ requestId: "r2", step: 2, promptTokens: 1200, promptTokensSource: "provider", cachedPromptTokens: 1000, processedPromptTokens: 200, prefillMs: 300, outputTokens: 300, totalMs: 900, generationMs: 600, capacityUtilizationPercent: 80 })
  // A request the provider left silent contributes no fabricated prefill or generation time.
  diagnostics.recordRequestPerformance({ requestId: "r3", step: 3, promptTokens: 700, promptTokensSource: "host-estimate", capacityUtilizationPercent: 40 })
  diagnostics.recordToolExecution(120, false)
  diagnostics.recordToolExecution(80, true)
  diagnostics.recordContextRecovery("exhaustion")
  diagnostics.recordContextRecovery("forced-recovery")
  diagnostics.finish("completed")

  const stats = diagnostics.statistics()
  assert.strictEqual(stats.requests, 3)
  assert.strictEqual(stats.compactions.total, 2)
  assert.strictEqual(stats.compactions.proactive, 1)
  assert.strictEqual(stats.compactions.providerExhaustion, 1)
  assert.strictEqual(stats.tokensReclaimed, 1000)
  assert.strictEqual(stats.peakPromptUtilizationPercent, 80)
  assert.strictEqual(stats.averagePromptUtilizationPercent, 60)
  assert.strictEqual(stats.totalPrefillMs, 400)
  assert.strictEqual(stats.totalGenerationMs, 1000)
  assert.strictEqual(stats.totalToolMs, 200)
  assert.strictEqual(stats.totalCompactionMs, 40)
  // Weighted, not averaged: 400 processed prefill tokens over 400 ms; 400 output tokens over 1000 ms.
  assert.strictEqual(stats.averagePrefillTokensPerSecond, 1000)
  assert.strictEqual(stats.averageGenerationTokensPerSecond, 400)
  assert.strictEqual(stats.evidenceRetrievals, 1)
  assert.strictEqual(stats.forcedRecoveryAttempts, 1)
  assert.strictEqual(stats.exhaustionEvents, 1)
  assert.strictEqual(stats.elapsedMs, 10_000)
  assert.strictEqual(stats.status, "completed")
  const compactions = diagnostics.recentCompactions()
  assert.strictEqual(compactions.length, 2)
  assert.strictEqual(compactions[0].sequence, 1)
  assert.strictEqual(compactions[1].sequence, 2)
  assert.strictEqual(compactions[1].operationId, "op-test")
})

test("missing provider performance metrics are never fabricated", () => 
{
  const diagnostics = new OperationContextDiagnostics("op-silent", 0, () => 5_000)
  diagnostics.recordRequestPerformance({ requestId: "r1", step: 1, promptTokens: 900, promptTokensSource: "host-estimate", totalMs: 800 })
  const stats = diagnostics.statistics()
  assert.strictEqual(stats.totalPrefillMs, 0)
  assert.strictEqual(stats.totalGenerationMs, 0)
  assert.strictEqual(stats.averagePrefillTokensPerSecond, 0, "no prefill time means no throughput claim")
  assert.strictEqual(stats.averageGenerationTokensPerSecond, 0)
  const line = formatInferencePerformance(diagnostics.recentPerformance()[0])
  assert.match(line, /host estimate/)
  assert.ok(!/cached/.test(line), "a silent provider shows nothing cached")
  assert.ok(!line.includes("cached 0"), "no zero is invented for an unreported figure")
  assert.match(line, /reasoning tokens not reported/)
  assert.match(line, /output tokens not reported/)
})

test("the accumulator bounds its record history while counts stay complete", () => 
{
  const diagnostics = new OperationContextDiagnostics("op-bounded", 0, () => 1_000)
  for (let i = 0; i < MAX_RECORDED_COMPACTIONS + 10; i++) 
  {
    diagnostics.recordCompaction({
      strategy: "two-tier", trigger: "proactive", promptTokensBefore: 100, promptTokensAfter: 90,
      requestedTargetTokens: 90, tokensReclaimed: 10, referencesCreated: 1, bodiesRemoved: 0,
      staleRemoved: 1, validRemoved: 0, favouritesCompacted: 0, protectedRetained: 0,
      durationMs: 1, targetAchieved: true
    })
  }
  assert.strictEqual(diagnostics.recentCompactions().length, MAX_RECORDED_COMPACTIONS, "the rendered history stays bounded")
  assert.strictEqual(diagnostics.statistics().compactions.total, MAX_RECORDED_COMPACTIONS + 10, "the cumulative count never drops records")
})

test("the output channel renders the typed records without becoming their source", () => 
{
  const diagnostics = new OperationContextDiagnostics("op-render", 1_000, () => 2_000)
  diagnostics.recordCompaction({
    strategy: "aggressive", trigger: "tool-result-truncation", promptTokensBefore: 150_000, promptTokensAfter: 61_000,
    requestedTargetTokens: 68_000, tokensReclaimed: 89_000, referencesCreated: 12, bodiesRemoved: 2,
    staleRemoved: 8, validRemoved: 4, favouritesCompacted: 1, protectedRetained: 5,
    durationMs: 41, targetAchieved: false, shortfallReason: "every prunable body was compacted"
  })
  const record = diagnostics.recentCompactions()[0]
  const rendered = formatCompactionDecision(record)
  assert.match(rendered, /compaction #1 \(op-render\) · aggressive · tool-result-truncation/)
  assert.match(rendered, /150,000 → 61,000 tokens · reclaimed 89,000/)
  assert.match(rendered, /target not reached: every prunable body was compacted/)
  assert.match(rendered, /12 body\(ies\) replaced by references/)
  assert.match(rendered, /5 protected segment\(s\) retained/)
  assert.match(rendered, /host-side duration 41 ms/)

  diagnostics.recordRequestPerformance({ requestId: "r1", step: 1, promptTokens: 64_894, promptTokensSource: "provider", cachedPromptTokens: 40_000, processedPromptTokens: 24_894, prefillMs: 1_240, outputTokens: 812, totalMs: 10_300, generationMs: 9_060 })
  const performance = formatInferencePerformance(diagnostics.recentPerformance()[0])
  assert.match(performance, /prompt 64,894 \(provider\)/)
  assert.match(performance, /cached 40,000/)
  assert.match(performance, /newly prefill 24,894 in 1,240 ms \(provider/)
  assert.match(performance, /generation 9,060 ms \(host-measured\)/)

  diagnostics.recordToolExecution(50, true)
  diagnostics.finish("cancelled")
  const stats = diagnostics.statistics()
  const cumulative = formatOperationStatistics(stats)
  assert.match(cumulative, /operation op-render \(cancelled\) cumulative/)
  assert.match(cumulative, /1 inference request\(s\) · 1 compaction\(s\): proactive 0, explicit 0, provider-exhaustion 0, tool-result-truncation 1/)
  assert.match(cumulative, /weighted throughput/)
  assert.match(cumulative, /evidence retrievals 1/)

  const status = formatContextStats("test-model", {
    tokens: 64_894, counted: true, capacity: 262_144, planningBudget: 170_394,
    thresholdPercent: 80, projectedThreshold: 136_315, targetPercent: 40, targetTokens: 68_158,
    strategy: "aggressive", capacityBasis: "server-confirmed", margin: 26_214,
    reasoningTokens: 0, outputTokens: 2_048, headroomTokens: 105_500, physicalUtilizationPercent: 24.8
  })
  assert.match(status, /^\[Context\] test-model · capacity 262,144 \(server-confirmed\)/)
  assert.match(status, /planning budget 170,394 · reasoning 0 · output 2,048 · margin 26,214/)
  assert.match(status, /prompt used 64,894 \(server counted\) · 24\.8% of the context capacity/)
  assert.match(status, /headroom 105,500 · strategy aggressive · trigger 80% \(136,315 tokens\) · target 40% \(68,158 tokens\)/)
})

test("strategy target semantics: hysteresis for the control group, configured percent for aggressive", () => 
{
  const budget = 100_000
  assert.strictEqual(TWO_TIER.targetTokens(budget, settings({ thresholdPercent: 80, hysteresisPoints: 5 })), Math.floor((budget * 75) / 100))
  assert.strictEqual(AGGRESSIVE.targetTokens(budget, settings({ thresholdPercent: 80, targetPercent: 40 })), Math.floor((budget * 40) / 100))
  assert.strictEqual(AGGRESSIVE.targetTokens(budget, settings({ thresholdPercent: 80 })), Math.floor((budget * AGGRESSIVE_DEFAULT_TARGET_PERCENT) / 100), "an absent target takes the documented default")
  assert.strictEqual(targetPercentFor(TWO_TIER, settings({ thresholdPercent: 80, hysteresisPoints: 5 })), 75)
  assert.strictEqual(targetPercentFor(AGGRESSIVE, settings({ targetPercent: 40 })), 40)
  assert.strictEqual(THRESHOLD_RANGE.default, 80, "the trigger default is unchanged")
})