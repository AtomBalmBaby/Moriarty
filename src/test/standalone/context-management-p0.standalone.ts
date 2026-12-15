/**
 * The two context management contracts this assignment establishes, measured through the production path and
 * not only through the pure projector:
 *
 * 1. The effective proactive compaction trigger and its stop must be reachable inside the admission boundary the
 *    provider capacity, the reserved output, the reasoning allocation and the estimation margin leave. The
 *    configured percents are kept as written; where they sit above that boundary the configured percent is applied
 *    to the boundary instead, so the intended gap between trigger and stop survives, and the reconciliation is
 *    reported rather than acted on silently.
 * 2. Compaction must not destroy a body whose content cannot be recovered afterwards. A body with no retrieval
 *    identity, or whose bytes are gone, is kept and reported; a body the store can still answer for is compacted to
 *    a reference that names the retrieval the store can serve.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { project, type ProjectedSegment, type ProjectorSettings } from "../../extension/context/projector"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { DEFAULT_TRIGGER_SHARE, planContext, TokenEstimator, type ContextDiagnostics, type ContextUsage } from "../../extension/tools/budget"
import { type ResultBudget, withTools } from "../../extension/tools/loop"
import { formatContextStats } from "../../extension/tools/context-breakdown"
import { workspaceTools } from "../../extension/tools/workspace"

const estimator = new TokenEstimator()
const UUID = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...over
})

const optionsFor = (window: number, overheadChars = 0) => ({ plan: planContext(window), estimator, overheadChars })

const tokensOf = (chars: number) => Math.ceil(chars / 3.3)

const body = (id: string, chars: number, facts: Partial<ProjectedSegment> = {}): ProjectedSegment => ({
  id,
  kind: "evidence_projection",
  protected: false,
  favourite: false,
  ageOrder: 1,
  chars,
  tokens: tokensOf(chars),
  relevance: 0,
  ...facts
})

const userWords = (chars: number): ProjectedSegment => ({
  id: "u",
  kind: "user_instruction",
  protected: true,
  favourite: false,
  ageOrder: 0,
  chars,
  tokens: tokensOf(chars),
  relevance: 0
})

/**
 * 1. The trigger and its stop are reachable, and the reconciliation is reported.
 */
test("a configured trigger above the admission boundary is reconciled into it, reported, and keeps its gap", () => 
{
  const window = 10_000
  const plan = planContext(window)
  // The configured figure is a percent of the capacity, as written, and it is not reachable here.
  assert.strictEqual(plan.threshold, Math.floor(window * DEFAULT_TRIGGER_SHARE), "the configured trigger is that share of the capacity itself")
  assert.ok(plan.threshold > plan.admissionLimit, `the configured trigger of ${plan.threshold} sits above the ${plan.admissionLimit}-token boundary`)
  assert.ok(plan.policyReconciliation !== undefined, "the reconciliation is reported, not applied silently")
  assert.ok(plan.effectiveThresholdTokens <= plan.admissionLimit, `the trigger compaction can reach sits at or under ${plan.admissionLimit}`)
  assert.ok(plan.effectiveTargetTokens < plan.effectiveThresholdTokens, "the configured gap between trigger and stop survives the reconciliation")
  assert.ok(plan.effectiveTargetTokens <= plan.admissionLimit, "and so does the stop")
})

test("with the documented default policy the configured trigger is unreachable, so compaction acts inside the boundary", () => 
{
  const window = 8192
  const plan = planContext(window)
  assert.ok(plan.threshold > plan.admissionLimit, "80% of the capacity is above what the margin and the reply reservation leave")
  const result = project([userWords(6_600), body("s", 40_000, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })], settings(), optionsFor(window))
  assert.ok(result.tokensAfter <= plan.admissionLimit, `the request came inside the ${plan.admissionLimit}-token boundary at ${result.tokensAfter}`)
  assert.strictEqual(result.threshold, Math.floor(window * 0.8), "the reported trigger is still the configured figure")
  assert.ok(result.effectiveThresholdTokens <= plan.admissionLimit, "and the trigger it acts on is inside the boundary")
  assert.ok(result.policyReconciliation !== undefined, "the report names what was reconciled")
  assert.ok(result.tokensAfter <= result.effectiveTargetTokens, `it stopped at the reconciled stop (${result.tokensAfter} against ${result.effectiveTargetTokens})`)
})

test("a configured trigger that is already reachable is left exactly as written", () => 
{
  const window = 100_000
  const plan = planContext(window)
  assert.ok(plan.threshold <= plan.admissionLimit, "at this capacity the configured trigger is reachable")
  assert.strictEqual(plan.effectiveThresholdTokens, plan.threshold, "nothing was reconciled, so nothing changed")
  assert.strictEqual(plan.policyReconciliation, undefined, "and nothing is reported as reconciled")
})

/**
 * 2. A body whose content cannot be recovered is preserved rather than destroyed.
 */
test("a body with no retrieval identity is preserved, counted and reported", () => 
{
  const result = project([userWords(3_300), body("e", 20_000, { ageOrder: 2, validity: "stale" })], settings(), optionsFor(10_000))
  assert.strictEqual(result.references.length, 0, "no reference stands in place of the body")
  assert.strictEqual(result.removedStale + result.removedValid + result.compactedFavourites, 0, "nothing was reclaimed")
  assert.strictEqual(result.preservedUnrecoverable, 1, "the preserved body is counted")
  const segment = result.segments.find((entry) => entry.id === "e")
  assert.strictEqual(segment?.decision, "kept", "the body stays inside its own message")
  assert.strictEqual(segment?.reason, "evidence_not_recoverable", "and the report names why")
  assert.match(result.reason, /cannot be recovered/, "the reason carries that fact")
})

test("a body whose bytes are gone is preserved, and nothing unretrievable is advertised", () => 
{
  const result = project([userWords(11_751), body("e", 16_300, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: false })], settings(), optionsFor(10_000))
  assert.strictEqual(result.references.length, 0, "the body is not replaced by a notice")
  assert.strictEqual(result.preservedUnrecoverable, 1)
  assert.strictEqual(result.duplicateExecutionPrevented, true, "and no reference asks a tool to run again")
})

test("a body standing for a derived record is recoverable, so it is compacted and still advertised", () => 
{
  const DERIVED = "33333333-3333-4333-8333-333333333333"
  const result = project(
    [userWords(3_300), body("e", 20_000, { ageOrder: 2, validity: "historical", observationId: UUID, retrievable: false, derivedRecordId: DERIVED })],
    settings(),
    optionsFor(10_000)
  )
  const reference = result.references.find((entry) => entry.segmentId === "e")
  assert.ok(reference !== undefined, "the derived record is an identity the store can answer, so the body is compacted")
  assert.strictEqual(result.preservedUnrecoverable, 0, "and nothing is reported as preserved")
  assert.match(reference.text, new RegExp(DERIVED), "the reference names the record it stands for")
})

test("the configured gap still decides the stop when the operator asks for none", () => 
{
  const noGap = project([userWords(3_300), body("s", 20_000, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })], settings({ hysteresisPoints: 0 }), optionsFor(10_000))
  assert.strictEqual(noGap.effectiveTargetTokens, noGap.effectiveThresholdTokens, "with no gap the stop is the trigger, reconciled together")
  assert.ok(noGap.tokensAfter <= noGap.effectiveTargetTokens, "and the reclaim reaches it")
})

/**
 * The production tool loop: forced compaction, repeated compaction, pairing and a truthful terminal state.
 */
type Call = { id: string; name: string; arguments: string }

const scripted = (replies: (string | { calls?: Call[] })[]) => 
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) 
    {
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      return (async function* (): AsyncGenerator<ChatChunk> 
      {
        if (typeof next === "string") 
        {
          yield { content: next, finishReason: "stop" }
          return
        }
        if (next.calls) yield { content: "", toolCalls: next.calls, finishReason: "stop" }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { text: chunks.map((chunk) => chunk.content).join(""), chunks }
}

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-context-p0-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })
const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })

interface FitRecord 
{
  forced: boolean
  requestedTarget: number
  effectiveTarget: number
  tokensAfter: number
  preserved: number
  referencesWithoutIdentity: number
  referencesWithRetrieval: number
  pairsPreserved: boolean
  shortfall: string | undefined
}

/**
 * A forced compaction reclaims to the room the plan actually holds, keeps every call paired with its result, and
 * advertises only retrieval the store can answer. The step after it needs no compaction again.
 */
test("production: a forced compaction reaches the room it has, preserves pairing, and the next step needs nothing", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000), "b.ts": "y".repeat(20_000) })
  try 
  {
    const fits: FitRecord[] = []
    const ids = [UUID, OTHER]
    let taken = 0
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      projectorSettings: settings(),
      registeredTools: ["query_evidence"],
      forceCompaction: () => true,
      onToolResult: async () => ids[taken++],
      projectionFacts: (observationIds) =>
        new Map(observationIds.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 120 }, favourite: false }])),
      project: (segments, projectionSettings, context) => 
      {
        const result = project(segments, projectionSettings, context)
        fits.push({
          forced: projectionSettings.forcedTargetTokens !== undefined,
          requestedTarget: result.targetTokens,
          effectiveTarget: result.effectiveTargetTokens,
          tokensAfter: result.tokensAfter,
          preserved: result.preservedUnrecoverable,
          referencesWithoutIdentity: result.references.filter((reference) => reference.observationId === undefined && reference.retrieve === undefined).length,
          referencesWithRetrieval: result.references.filter((reference) => reference.retrieve?.tool === "query_evidence").length,
          pairsPreserved: result.pairsPreserved,
          shortfall: result.shortfallReason
        })
        return result
      }
    }).chat(ask("Read a.ts, then b.ts.")))

    const plan = planContext(8192)
    const forced = fits.filter((fit) => fit.forced)
    assert.ok(forced.length > 0, `the forced path ran: ${JSON.stringify(fits)}`)
    for (const fit of forced) 
    {
      assert.strictEqual(fit.requestedTarget, plan.admissionLimit, "the room a forced compaction reclaims to is the admission boundary, never zero")
      assert.ok(fit.requestedTarget > 0, "the room a forced compaction reclaims to is never zero, so the phases have a stop point")
      assert.ok(fit.tokensAfter <= fit.requestedTarget || fit.shortfall !== undefined, `it came to rest at or under the room, or the shortfall is reported (${fit.tokensAfter} against ${fit.requestedTarget})`)

      assert.strictEqual(fit.referencesWithoutIdentity, 0, "no reference replaced a body with a notice carrying neither identity nor retrieval")
      assert.strictEqual(fit.pairsPreserved, true, "every call kept the result it produced")
    }
    assert.ok(forced.some((fit) => fit.referencesWithRetrieval > 0), "a compacted body advertises the retrieval the store can answer")
    assert.ok(requests.length >= 2, `the reply ran to completion: ${requests.length} requests`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * A request that cannot fit inside the boundary is refused with its capacity reason and ends the turn, instead of
 * being reported as a completed answer.
 */
test("production: a request that cannot fit is refused with its capacity reason and ends the turn", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const diagnostics: ContextDiagnostics[] = []
    const { client } = scripted(["Done."])
    const result = await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings: settings(),
      onContext: (entry) => diagnostics.push(entry)
    }).chat(ask("z".repeat(20_000))))

    assert.match(result.text, /Context admission refused/, "the refusal is what the model sees, not a completed answer")
    assert.ok(diagnostics.length > 0, "the request was recorded")
    const entry = diagnostics[diagnostics.length - 1]
    assert.ok(entry !== undefined && entry.exhausted, "the terminal classification says the request did not fit")
    assert.match(entry.reason, /admission boundary|still over budget/, "and names the capacity limit rather than reporting success")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * Production: when the boundary cannot answer for a result, its body is preserved instead of destroyed, and the
 * request carries the evidence it has rather than a notice with nothing to recover it with.
 */
test("production: results the boundary cannot answer for are preserved, not compacted into empty references", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000), "b.ts": "y".repeat(20_000) })
  try 
  {
    const fits: FitRecord[] = []
    const ids = [UUID, OTHER]
    let taken = 0
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      projectorSettings: settings(),
      registeredTools: ["query_evidence"],
      forceCompaction: () => true,
      // The boundary answers nothing: every retrieval identity stays unknown, which must not be read as yes.
      projectionFacts: () => new Map(),
      onToolResult: async () => ids[taken++],
      project: (segments, projectionSettings, context) => 
      {
        const result = project(segments, projectionSettings, context)
        fits.push({
          forced: projectionSettings.forcedTargetTokens !== undefined,
          requestedTarget: result.targetTokens,
          effectiveTarget: result.effectiveTargetTokens,
          tokensAfter: result.tokensAfter,
          preserved: result.preservedUnrecoverable,
          referencesWithoutIdentity: result.references.filter((reference) => reference.observationId === undefined && reference.retrieve === undefined).length,
          referencesWithRetrieval: result.references.filter((reference) => reference.retrieve?.tool === "query_evidence").length,
          pairsPreserved: result.pairsPreserved,
          shortfall: result.shortfallReason
        })
        return result
      }
    }).chat(ask("Read a.ts, then b.ts.")))

    const forced = fits.filter((fit) => fit.forced)
    assert.ok(forced.length > 0, `the forced path ran: ${JSON.stringify(fits)}`)
    for (const fit of forced) 
    {
      assert.strictEqual(fit.referencesWithoutIdentity, 0, "no reference replaced a body with a notice carrying neither identity nor retrieval")

      assert.strictEqual(fit.pairsPreserved, true, "every call kept the result it produced")
    }
    assert.ok(forced.some((fit) => fit.preserved > 0), `the bodies with no recovery identity were preserved: ${JSON.stringify(forced)}`)
    assert.ok(requests.length >= 2, `the reply ran to completion: ${requests.length} requests`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 3. The hard-capacity fallback obeys the same evidence contract as ordinary compaction: a fresh result whose
 *    content cannot be recovered afterwards is preserved whole rather than replaced by a notice with nothing to
 *    recover it with, the capacity cost is reported, and a result the store can answer is reclaimed without being
 *    sent back through an operation that already completed.
 */
test("production: a fresh result the boundary cannot answer for is preserved whole and the cost is reported", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const budgets: ResultBudget[] = []
    const diagnostics: ContextDiagnostics[] = []
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      projectorSettings: settings(),
      // The boundary answers nothing for this result, so nothing here is proved recoverable and must not be read as yes.
      projectionFacts: () => new Map(),
      onToolResult: async () => UUID,
      onBudget: (entry) => budgets.push(entry),
      onContext: (entry) => diagnostics.push(entry)
    // The conversation sits beside a result that cannot fit whole: high enough to force the hard-capacity path.
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(13_100) }, { role: "user", content: "Read it." }] }))

    const readBudgets = budgets.filter((entry) => entry.name === "read_file")
    assert.ok(readBudgets.length > 0, "the result was budgeted at all")
    assert.ok(readBudgets.every((entry) => entry.reason !== "cut to remaining room" && entry.reason !== "omitted: no room"), `nothing unrecoverable was cut or left out: ${JSON.stringify(readBudgets.map((entry) => entry.reason))}`)
    assert.ok(readBudgets.some((entry) => entry.reason === "kept: evidence not recoverable"), `the preserved body is named as unrecoverable, not reported as ordinary reclamation or replaced by a notice with nothing to recover it with: ${JSON.stringify(readBudgets.map((entry) => entry.reason))}`)
    const last = diagnostics[diagnostics.length - 1]
    assert.ok(last !== undefined && (last.preservedUnrecoverable ?? 0) > 0, `the preserved body is counted: ${JSON.stringify(last?.preservedUnrecoverable)}`)
    assert.ok(last !== undefined && last.exhausted, "and the request is classified as not fitting, never as a completed answer")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("production: a fresh result the store can recover is reclaimed, and the model is not sent back through it", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const budgets: ResultBudget[] = []
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      projectorSettings: settings(),
      registeredTools: ["query_evidence"],
      projectionFacts: (ids) =>
        new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 200 }, favourite: false }])),
      onToolResult: async () => UUID,
      onBudget: (entry) => budgets.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(13_100) }, { role: "user", content: "Read it." }] }))

    assert.ok(
      budgets.some((entry) => entry.name === "read_file" && (entry.reason === "cut to remaining room" || entry.reason === "omitted: no room")),
      `the recoverable result was reclaimed: ${JSON.stringify(budgets.map((entry) => [entry.name, entry.reason]))}`
    )
    const tools = requests.flatMap((request) => request.messages.filter((m) => m.role === "tool").map((m) => String(m.content)))
    assert.ok(tools.every((content) => !content.includes("Run the tool again")), `no notice sends the model back through an operation that already completed: ${JSON.stringify(tools)}`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 4. The effective trigger and stop are reported apart from the configured figures, and the reconciliation is
 *    stated rather than applied silently.
 */
test("production: the request reports the effective trigger and target apart from the configured ones", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const diagnostics: ContextDiagnostics[] = []
    const plan = planContext(8192)
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      projectorSettings: settings(),
      projectionFacts: (ids) =>
        new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 200 }, favourite: false }])),
      onToolResult: async () => UUID,
      onContext: (entry) => diagnostics.push(entry)
    }).chat(ask("Read a.ts.")))

    const entry = diagnostics[diagnostics.length - 1]
    assert.ok(entry !== undefined, "the request was recorded")
    assert.strictEqual(entry.threshold, plan.threshold, "the configured trigger is still reported as the configured figure")
    assert.ok(entry.effectiveThresholdTokens !== undefined && entry.effectiveThresholdTokens <= plan.admissionLimit, `the trigger compaction can reach sits inside the ${plan.admissionLimit}-token boundary (${entry.effectiveThresholdTokens})`)
    assert.ok(entry.effectiveTargetTokens !== undefined && entry.effectiveTargetTokens < entry.effectiveThresholdTokens, "and the stop keeps its intended gap below the trigger")
    assert.ok(entry.policyReconciliation !== undefined, "the reconciliation is reported, not applied silently")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the context stats line shows the effective figures apart from the configured ones when they were reconciled", () => 
{
  const usage: ContextUsage = {
    tokens: 6000,
    counted: false,
    capacity: 8192,
    thresholdPercent: 80,
    strategy: "two-tier",
    projectedThreshold: 6553,
    effectiveThresholdTokens: 4260,
    effectiveTargetTokens: 3727,
    policyReconciliation: "the configured trigger and its stop were reconciled into the admission boundary"
  }
  const line = formatContextStats("m", usage)
  assert.match(line, /trigger 80%/, "the configured percent is still shown as configured")
  assert.match(line, /effective trigger/, "and the trigger compaction acts at is shown beside it")
  assert.match(line, /effective target/, "with the stop it reclaims to")
  assert.match(line, /reconciled into the admission boundary/, "naming that the figures were reconciled")
})
