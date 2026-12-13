/**
 * Context policy consolidation regression. One authoritative capacity, configured percents
 * that reference it directly, user configuration authority without artificial restrictions,
 * best-effort compaction toward a requested objective, and overflow as a recoverable
 * operational condition rather than an integrity violation.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { prunableOf } from "../../extension/todos/protected-intent"
import { project, type ProjectedSegment, type ProjectorSettings } from "../../extension/context/projector"
import {
  DEFAULT_HYSTERESIS_POINTS,
  HYSTERESIS_RANGE,
  PROJECTOR_SETTING_KEYS,
  readProjectorSettings,
  TARGET_RANGE,
  THRESHOLD_RANGE,
  validateProjectorSettings
} from "../../extension/context/settings"
import { resolveCompactionStrategy } from "../../extension/context/strategies"
import {
  ContextDiagnostics,
  DEFAULT_CHARS_PER_TOKEN,
  DEFAULT_ESTIMATION_MARGIN_PERCENT,
  ESTIMATION_MARGIN_PERCENT_SETTING,
  ESTIMATION_MARGIN_RANGE,
  planContext,
  resolveEstimationMarginPercent,
  TokenEstimator
} from "../../extension/tools/budget"
import { withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

type Reply = string | { text?: string }

/** A client that plays the scripted replies in turn and records every request it actually received. */
const scripted = (replies: Reply[]) =>
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest)
    {
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      const reply = typeof next === "string" ? { text: next } : next
      return (async function* (): AsyncGenerator<ChatChunk>
      {
        for (let i = 0; i < (reply.text ?? "").length; i += 7) yield { content: (reply.text ?? "").slice(i, i + 7) }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>) =>
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { text: chunks.map((chunk) => chunk.content).join("") }
}

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings =>
({
  enabled: true,
  thresholdPercent: THRESHOLD_RANGE.default,
  strategy: "two-tier",
  hysteresisPoints: DEFAULT_HYSTERESIS_POINTS,
  ...over
})

const optionsFor = (capacity: number) => ({ plan: planContext(capacity), estimator: new TokenEstimator(), overheadChars: 0 })

const given = (id: string, kind: ProjectedSegment["kind"], tokens: number, facts: Partial<ProjectedSegment> = {}): ProjectedSegment =>
({
  id,
  kind,
  protected: !prunableOf(kind),
  favourite: false,
  ageOrder: 0,
  chars: Math.round(tokens * DEFAULT_CHARS_PER_TOKEN),
  tokens,
  relevance: 0,
  ...facts
})

test("configured percents reference the context capacity directly at 64K, 256K and 512K", () =>
{
  for (const capacity of [65_536, 262_144, 524_288])
  {
    const options = optionsFor(capacity)
    const ninety = project([given("u", "user_instruction", 1_000)], settings({ thresholdPercent: 90 }), options)
    assert.strictEqual(ninety.threshold, Math.floor((capacity * 90) / 100), `${capacity}: a 90% trigger is that share of the capacity itself`)
    assert.strictEqual(ninety.utilizationBefore, Math.round((1_000 / capacity) * 1000) / 10, `${capacity}: utilization is prompt tokens over the physical capacity, never over a reduced budget`)
    const target = project([given("u", "user_instruction", 1_000)], settings({ strategy: "aggressive", thresholdPercent: 90, targetPercent: 40 }), options)
    assert.strictEqual(target.targetTokens, Math.floor((capacity * 40) / 100), `${capacity}: a 40% target is that share of the capacity itself`)
  }
  // The assignment's worked example at a 524,288-token capacity.
  const big = optionsFor(524_288)
  assert.strictEqual(project([given("u", "user_instruction", 1_000)], settings({ thresholdPercent: 90 }), big).threshold, 471_859)
  assert.strictEqual(project([given("u", "user_instruction", 1_000)], settings({ strategy: "aggressive", thresholdPercent: 90, targetPercent: 40 }), big).targetTokens, 209_715)
  assert.strictEqual(project([given("u", "user_instruction", 1_000)], settings({ thresholdPercent: 98 }), big).threshold, 513_802)
})

test("high utilization thresholds up to 100% are accepted and act when crossed", () =>
{
  assert.deepStrictEqual(validateProjectorSettings(settings({ thresholdPercent: 98 })), [])
  assert.deepStrictEqual(validateProjectorSettings(settings({ thresholdPercent: 100 })), [])
  const capacity = 65_536
  const ninetyEight = project(
    [given("u", "user_instruction", 10_000), given("s", "evidence_projection", 55_000, { ageOrder: 2, validity: "stale", retrievable: true })],
    settings({ thresholdPercent: 98 }),
    optionsFor(capacity)
  )
  assert.strictEqual(ninetyEight.threshold, 64_225, "the 98% trigger is 64,225 tokens of the 65,536-token capacity")
  assert.strictEqual(ninetyEight.removedStale, 1, "crossing it compacts the stale body")
  const full = project(
    [given("u", "user_instruction", 10_000), given("s", "evidence_projection", 55_536, { ageOrder: 2, validity: "stale", retrievable: true })],
    settings({ thresholdPercent: 100 }),
    optionsFor(capacity)
  )
  assert.strictEqual(full.threshold, capacity, "a 100% trigger is the whole capacity")
  assert.strictEqual(full.removedStale, 1, "a request standing at the capacity crosses it")
})

test("low compaction targets are permitted, and an unachievable one is a reported shortfall, not a rejection", () =>
{
  const capacity = 65_536
  // A 10% target is 6,553 tokens; essential protected context needs 18,000, so the lowest
  // valid utilization is achieved and the shortfall is reported honestly.
  const result = project(
    [given("u", "user_instruction", 18_000), given("s", "evidence_projection", 4_000, { ageOrder: 2, validity: "stale", retrievable: true })],
        settings({ strategy: "aggressive", thresholdPercent: 30, targetPercent: 10 }),
    optionsFor(capacity)
  )
  assert.strictEqual(result.targetTokens, 6_553, "the configured 10% target is planned as given, never rewritten")
  assert.strictEqual(result.targetAchieved, false, "the objective was not reached")
  assert.ok(result.shortfallReason !== undefined && /protected or kept content/.test(result.shortfallReason), `and the report says why: ${result.shortfallReason}`)
  assert.ok(result.tokensAfter < 22_000, "the prunable body was reclaimed toward the objective")
  assert.ok(result.tokensAfter > result.targetTokens, "the achieved utilization is the lowest the essential context allows")
  assert.strictEqual(result.problems.length, 0, "an unachievable target is a shortfall, not a capacity failure")
  assert.strictEqual(result.removedStale, 1, "compaction still happened toward the objective")
  // A zero target is structurally valid and reported the same way.
  const zero = project(
    [given("u", "user_instruction", 10_000), given("s", "evidence_projection", 45_000, { ageOrder: 2, validity: "stale", retrievable: true })],
    settings({ strategy: "aggressive", thresholdPercent: 80, targetPercent: 0 }),
    optionsFor(capacity)
  )
  assert.strictEqual(zero.targetTokens, 0)
  assert.strictEqual(zero.targetAchieved, false)
  assert.strictEqual(zero.removedStale, 1)
})

test("zero discretionary reserves are valid, and invalid margin values are reported, not replaced silently", () =>
{
  assert.deepStrictEqual(resolveEstimationMarginPercent(0), { percent: 0 }, "a zero margin is technically valid")
  assert.strictEqual(resolveEstimationMarginPercent(undefined).percent, DEFAULT_ESTIMATION_MARGIN_PERCENT, "absent takes the documented default")
  for (const bad of [-5, 1.5, 101, "10"])
  {
    const read = resolveEstimationMarginPercent(bad)
    assert.strictEqual(read.percent, DEFAULT_ESTIMATION_MARGIN_PERCENT, `${bad}: the documented default is used`)
    assert.ok(read.problem !== undefined && read.problem.includes(ESTIMATION_MARGIN_PERCENT_SETTING), `${bad}: the rejection is named, not silent`)
  }
  assert.ok(ESTIMATION_MARGIN_RANGE.min === 0 && ESTIMATION_MARGIN_RANGE.max === 100)
  // A zero margin leaves the whole capacity beside the configured reservations.
  const noMargin = planContext(65_536, 100_000, 0, DEFAULT_CHARS_PER_TOKEN, 0, { marginShare: 0 })
  assert.strictEqual(noMargin.margin, 0)
  assert.strictEqual(noMargin.limit, 65_536 - 2_048, "the prompt budget is the capacity beside the reply reservation")
  const defaultMargin = planContext(65_536, 100_000, 0, DEFAULT_CHARS_PER_TOKEN, 0)
  assert.strictEqual(defaultMargin.margin, 6_553, "the sensible default is ten percent")
  // Zero hysteresis: compaction stops at the trigger itself, with no mandatory gap.
  const capacity = 65_536
  const noGap = project(
    [given("u", "user_instruction", 10_000), given("s", "evidence_projection", 45_000, { ageOrder: 2, validity: "stale", retrievable: true })],
    settings({ hysteresisPoints: 0 }),
    optionsFor(capacity)
  )
  assert.strictEqual(noGap.targetTokens, noGap.threshold, "with no gap the stop is the trigger")
  assert.ok(noGap.tokensAfter <= noGap.targetTokens)
  assert.deepStrictEqual(validateProjectorSettings(settings({ hysteresisPoints: 0 })), [])
  assert.ok(HYSTERESIS_RANGE.min === 0)
})

test("an initial prompt over the physical capacity is reported transparently and no user text is altered", () =>
{
  const result = project(
    [given("u", "user_instruction", 12_000), given("p", "system_policy", 3_000)],
    settings(),
    optionsFor(10_000)
  )
  assert.ok(result.problems.length > 0, `reported rather than worked around: ${result.reason}`)
  assert.match(result.problems.join("; "), /10,000-token context capacity|10000-token context capacity|10000-token/, "the genuine capacity limitation is named")
  for (const segment of result.segments) assert.strictEqual(segment.decision, "kept", "no user text was altered or dropped to make it fit")
  assert.strictEqual(result.removedStale + result.removedValid + result.compactedFavourites, 0)
})

test("overflow at the loop is a recoverable limitation: named capacity, named reservations, nothing dispatched", async () =>
{
  const { client, requests } = scripted(["Answered."])
  const diagnostics: ContextDiagnostics[] = []
  const reply = await collect(
    withTools(client, workspaceTools(fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-policy-"))), {
      mode: "native",
      contextWindow: () => 4_096,
      generationLimits: () => ({ maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 2_048 }),
      onContext: (entry) => diagnostics.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(20_000) }, { role: "user", content: "Answer." }] })
  )
  assert.match(reply.text, /Context admission refused/, "the overflow is reported")
  assert.match(reply.text, /4096-token context capacity/, "the actual capacity limitation is named")
  assert.match(reply.text, /holds back 1024 reserved tokens and a 409-token estimation margin, leaving 2663 for the prompt/, "every configured reservation is named as itself")
  assert.strictEqual(requests.length, 0, "a request known to exceed capacity is never submitted")
  const entry = diagnostics[diagnostics.length - 1]
  assert.ok(entry !== undefined)
  assert.strictEqual(entry.capacity.tokens, 4_096, "the authoritative capacity is reported")
  assert.strictEqual(entry.threshold, Math.floor(4_096 * 0.8), "the configured trigger is a percent of the capacity")
  assert.strictEqual(entry.admissionLimitTokens, 2_663, "the admission boundary is its own capacity figure")
  assert.strictEqual(entry.utilizationPercent, Math.round(entry.estimatedPromptTokens / 4_096 * 1000) / 10, "utilization uses the physical capacity as its denominator")
  assert.strictEqual(entry.exhausted, true, "and the overflow itself is reported, not hidden")
})

test("a zero configured estimation margin flows through the loop and is honoured", async () =>
{
  const { client, requests } = scripted(["Answered."])
  const diagnostics: ContextDiagnostics[] = []
  const reply = await collect(
    withTools(client, workspaceTools(fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-policy-"))), {
      mode: "native",
      contextWindow: () => 4_096,
      estimationMarginPercent: 0,
      generationLimits: () => ({ maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 2_048 }),
      onContext: (entry) => diagnostics.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(20_000) }, { role: "user", content: "Answer." }] })
  )
  const entry = diagnostics[diagnostics.length - 1]
  assert.ok(entry !== undefined)
  assert.strictEqual(entry.margin, 0, "the configured zero margin is applied, not silently overridden")
  assert.strictEqual(entry.admissionLimitTokens, 3_072, "the capacity beside the reply reservation is the admission boundary")
  assert.match(reply.text, /holds back 1024 reserved tokens, leaving 3072 for the prompt/, "with no margin there is no margin clause")
  assert.strictEqual(requests.length, 0)
})

test("every selectable strategy decides under the one policy and reports against the capacity", () =>
{
  const capacity = 262_144
  const workload = () =>
  [
    given("u", "user_instruction", 20_000, { ageOrder: 1 }),
    given("s1", "evidence_projection", 25_000, { ageOrder: 2, validity: "stale", retrievable: true }),
    given("s2", "evidence_projection", 25_000, { ageOrder: 3, validity: "stale", retrievable: true }),
    given("s3", "evidence_projection", 25_000, { ageOrder: 4, validity: "stale", retrievable: true }),
    given("v1", "evidence_projection", 80_000, { ageOrder: 5, validity: "current", retrievable: true }),
    given("f", "evidence_projection", 40_000, { ageOrder: 6, favourite: true, validity: "current", retrievable: true })
  ]
  for (const id of ["two-tier", "stale-first", "aggressive"] as const)
  {
    const strategy = resolveCompactionStrategy(id)
    assert.ok(strategy !== undefined, `${id} is selectable`)
    const result = project(workload(), settings({ strategy: id, targetPercent: 40 }), optionsFor(capacity))
    assert.strictEqual(result.strategy, id, `${id}: the record names the strategy that decided`)
    assert.strictEqual(result.threshold, Math.floor((capacity * 80) / 100), `${id}: the trigger is a percent of the capacity`)
    assert.strictEqual(result.pairsPreserved, true, `${id}: calls and results stay paired`)
    assert.strictEqual(result.duplicateExecutionPrevented, true, `${id}: only read-only retrieval is advertised`)
    assert.strictEqual(result.segments.find((segment) => segment.id === "u")?.decision, "kept", `${id}: the user's instruction survives`)
    assert.ok(result.tokensAfter <= result.tokensBefore, `${id}: compaction never invents room`)
  }
  const aggressive = project(workload(), settings({ strategy: "aggressive", targetPercent: 40 }), optionsFor(capacity))
  assert.strictEqual(aggressive.targetTokens, Math.floor((capacity * 40) / 100), "aggressive stops at its configured percent of the capacity")
})

test("all context settings are registered in package.json with their documented defaults and ranges", () =>
{
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
    contributes: { configuration: { properties: Record<string, Record<string, unknown>> } }
  }
  const properties = manifest.contributes.configuration.properties
  const maxUtilization = properties["moriarty.chatContextMaxUtilization"]
  assert.strictEqual(maxUtilization.minimum, 0, "the trigger allows the whole range down to 0")
  assert.strictEqual(maxUtilization.maximum, 100, "the trigger allows up to 100%")
  assert.strictEqual(maxUtilization.default, THRESHOLD_RANGE.default)
  const target = properties["moriarty.chatContextCompactionTarget"]
  assert.strictEqual(target.minimum, 0, "a low target carries no arbitrary minimum requirement")
  assert.strictEqual(target.maximum, 100)
  assert.strictEqual(target.default, TARGET_RANGE.default)
  const hysteresis = properties["moriarty.chatContextHysteresisPoints"]
  assert.ok(hysteresis !== undefined, "the hysteresis setting is registered")
  assert.strictEqual(hysteresis.default, DEFAULT_HYSTERESIS_POINTS)
  assert.strictEqual(hysteresis.minimum, 0, "zero hysteresis is a selectable value")
  const margin = properties[`moriarty.${ESTIMATION_MARGIN_PERCENT_SETTING}`]
  assert.ok(margin !== undefined, "the estimation margin setting is registered")
  assert.strictEqual(margin.default, DEFAULT_ESTIMATION_MARGIN_PERCENT)
  assert.strictEqual(margin.minimum, 0, "a zero margin is a selectable value")
  assert.strictEqual(properties["moriarty.chatContextAutoPruning"].default, true)
  const strategy = properties["moriarty.chatContextPruneStrategy"]
  assert.deepStrictEqual(strategy.enum, ["two-tier", "stale-first", "aggressive"])
  assert.strictEqual(strategy.default, "two-tier")
  assert.strictEqual(PROJECTOR_SETTING_KEYS.hysteresisPoints, "chatContextHysteresisPoints", "the reader key is the registered setting")
})

test("live configuration changes reach the next projection without a restart", () =>
{
  const values: Record<string, unknown> = {
    [PROJECTOR_SETTING_KEYS.enabled]: true,
    [PROJECTOR_SETTING_KEYS.thresholdPercent]: 80,
    [PROJECTOR_SETTING_KEYS.strategy]: "two-tier",
    [PROJECTOR_SETTING_KEYS.hysteresisPoints]: 5,
    [PROJECTOR_SETTING_KEYS.targetPercent]: 40
  }
  const reader = <T,>(key: string, fallback: T): T => (values[key] === undefined ? fallback : (values[key] as T))
  const before = readProjectorSettings(reader).settings
  assert.strictEqual(before.thresholdPercent, 80)
  values[PROJECTOR_SETTING_KEYS.thresholdPercent] = 98
  values[PROJECTOR_SETTING_KEYS.strategy] = "aggressive"
  values[PROJECTOR_SETTING_KEYS.targetPercent] = 10
  values[PROJECTOR_SETTING_KEYS.hysteresisPoints] = 0
  const after = readProjectorSettings(reader).settings
  assert.strictEqual(after.thresholdPercent, 98, "the changed trigger arrives without a restart")
  assert.strictEqual(after.strategy, "aggressive")
  assert.strictEqual(after.targetPercent, 10, "the low target arrives as configured")
  assert.strictEqual(after.hysteresisPoints, 0)
  assert.deepStrictEqual(validateProjectorSettings(after), [], "the changed combination is structurally valid")
  const projected = project(
    [given("u", "user_instruction", 10_000), given("s", "evidence_projection", 55_000, { ageOrder: 2, validity: "stale", retrievable: true })],
    after,
    optionsFor(65_536)
  )
  assert.strictEqual(projected.threshold, 64_225, "the next request uses the configured 98% trigger")
  assert.strictEqual(projected.targetTokens, 6_553, "and the configured 10% target")
  assert.strictEqual(projected.strategy, "aggressive")
})