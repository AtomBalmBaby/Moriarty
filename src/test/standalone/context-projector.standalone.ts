/**
 * Stage 8: the projector that decides what one provider request carries (§4.6). Real settings reader, real
 * boundary facts, a real recorded observation, and a projection that writes nothing.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { recordToolResult } from "../../extension/chat/tool-evidence"
import { project, type ProjectedSegment, type ProjectionReference, type ProjectorSettings } from "../../extension/context/projector"
import { PROJECTOR_SETTING_KEYS, readProjectorSettings, TARGET_RANGE, THRESHOLD_RANGE, validateProjectorSettings } from "../../extension/context/settings"
import { prunableOf } from "../../extension/todos/protected-intent"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage, SqliteFile } from "../../extension/todos/sqlite"
import type { SegmentKind } from "../../extension/todos/types"
import { DEFAULT_CHARS_PER_TOKEN, planContext, TokenEstimator } from "../../extension/tools/budget"
import { workspaceTools } from "../../extension/tools/workspace"

const UUID = "11111111-1111-4111-8111-111111111111"
const OTHER = "22222222-2222-4222-8222-222222222222"

/** What the boundary and the store gave the projector, as the caller hands it over. */
type GivenFacts = Partial<ProjectedSegment>

const tokensOf = (chars: number) => Math.ceil(chars / DEFAULT_CHARS_PER_TOKEN)

const given = (id: string, kind: SegmentKind, chars: number, facts: GivenFacts = {}): ProjectedSegment => ({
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

const decisionOf = (result: { segments: ProjectedSegment[] }, id: string) => result.segments.find((segment) => segment.id === id)?.decision
const referenceFor = (result: { references: ProjectionReference[] }, id: string) => result.references.find((reference) => reference.segmentId === id)

/** A configuration reader that gives back what the test put into it, so an invalid value stays invalid. */
const readerOf = (values: Record<string, unknown>) => <T,>(key: string, fallback: T): T => values[key] === undefined ? fallback : values[key] as T

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage8-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

const recordedWorkspace = async (files: Record<string, string>, conversationId: string) => 
{
  const root = workspace(files)
  const projectHome = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(projectHome)
  const database = new SqliteFile(databasePath)
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId, writer: conversationId }
  await repository.initialize()
  await repository.getList(scope)
  return { root, database, repository, scope }
}

const rowCounts = async (database: SqliteFile) => 
{
  const tables = [
    "todo_tool_observations", "todo_tool_evidence", "evidence_outcomes", "evidence_blobs", "evidence_chunks",
    "evidence_io_events", "evidence_lines", "evidence_dependencies", "evidence_favourites",
    "evidence_favourite_requests", "evidence_access_events", "context_segments", "context_projections",
    "context_projection_segments"
  ]
  return database.read((db) => Object.fromEntries(
    tables.map((table) => [table, (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n])
  ))
}

test("the same segments, settings and token estimates produce the same projection, and the caller's rows are not modified", () => 
{
  const input = [
    given("u", "user_instruction", 3_300),
    given("s", "evidence_projection", 6_600, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true, observedHash: "xxh64:aaaaaaaaaaaaaaaa" }),
    given("c", "evidence_projection", 5_940, { ageOrder: 3, validity: "current", observationId: OTHER, retrievable: true })
  ]
  const snapshot = structuredClone(input)
  const first = project(input, settings(), optionsFor(10_000))
  const second = project(input, settings(), optionsFor(10_000))
  assert.deepStrictEqual(second, first, "the same request projected twice answers the same way")
  assert.deepStrictEqual(input, snapshot, "the projection copies what it was given; the caller's rows are untouched")
})

test("crossing the configured threshold prunes the oldest non-favourite stale bodies before valid ones", () => 
{
  const result = project([
    given("u", "user_instruction", 3_300),
    given("s1", "evidence_projection", 3_300, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true }),
    given("s2", "evidence_projection", 3_300, { ageOrder: 5, validity: "stale", observationId: OTHER, retrievable: true }),
    given("v", "evidence_projection", 19_800, { ageOrder: 1, validity: "current", observationId: OTHER, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.strictEqual(result.threshold, Math.floor((planContext(10_000).window * 80) / 100), "the threshold is a configured percent of the context capacity itself")
  assert.strictEqual(decisionOf(result, "s1"), "reference", "the oldest non-favourite stale body goes first")
  assert.ok(decisionOf(result, "s2") === "reference" || decisionOf(result, "s2") === "compact_reference", "then the next oldest stale body, before anything valid")
  assert.strictEqual(decisionOf(result, "u"), "kept", "and the user's own words are never a candidate")
  assert.ok(result.removedStale >= 2, "stale bodies are pruned before the valid one")
  // The valid body is reached only after the stale tier, and only because the reconciled stop point requires more
  // than the stale bodies reclaim: a configured target above the admission boundary cannot be the stop point.
  assert.deepStrictEqual(result.references.map((entry) => entry.segmentId), ["s1", "s2", "v"], "the stale tier is taken before the valid body, in age order")
  assert.ok(result.tokensAfter <= result.effectiveTargetTokens, "the reclaim reaches the stop point inside the admission boundary")
  assert.ok(result.policyReconciliation !== undefined, "the configured figures above the admission boundary are reported as reconciled")
})

test("a favourite is kept until the capacity requires its body, then compacted to a reference", () => 
{
  const plenty = project([
    given("u", "user_instruction", 3_300),
    given("s", "evidence_projection", 4_950, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true }),
    given("f", "evidence_projection", 8_580, { ageOrder: 3, favourite: true, validity: "current", observationId: OTHER, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.strictEqual(decisionOf(plenty, "f"), "kept", "the preference holds while capacity does not require the body")
  assert.strictEqual(plenty.compactedFavourites, 0)

  const required = project([
    given("u", "user_instruction", 13_200),
    given("f", "evidence_projection", 16_500, { ageOrder: 2, favourite: true, validity: "current", observationId: OTHER, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.strictEqual(required.compactedFavourites, 1, "the hard limit is what reaches the preference, not the threshold")
  assert.strictEqual(decisionOf(required, "f"), "reference")
  assert.ok(referenceFor(required, "f")?.retrieve !== undefined, "compacted to a retrievable reference")
  assert.strictEqual(decisionOf(required, "u"), "kept", "the protected content was not pruned instead")
})

test("protected user instructions, system policy and task state survive every tier, including a tight budget with a stale favourite", async () => 
{
  const { root, database, repository, scope } = await recordedWorkspace({ "a.ts": "MARKER\n" }, "stage8-protected")
  try 
{
    const intent = await repository.protectedIntent(scope)
    for (const [index, kind] of (["user_instruction", "system_policy", "task_state"] as SegmentKind[]).entries()) 
{
      const recorded = await intent.record({ kind, ageOrder: index + 1, approxTokens: 1_400 })
      assert.strictEqual(recorded.state, "recorded", `the ${kind} segment was recorded through Stage 6`)
    }
    const protections = await intent.segmentsFor()
    assert.ok(protections.every((entry) => entry.segment.protected && !entry.prunable), "Stage 6's protection holds for all three kinds")

    const staleFavourite = given("f", "evidence_projection", 4_950, {
      ageOrder: 4, favourite: true, validity: "stale", observationId: UUID, retrievable: true
    })
    const segments = protections.map((entry) => given(`p${entry.segment.ageOrder}`, entry.segment.kind, entry.segment.approxTokens * DEFAULT_CHARS_PER_TOKEN, {
      ageOrder: entry.segment.ageOrder, validity: "stale"
    })).concat(staleFavourite)
    const result = project(segments, settings({ thresholdPercent: 40 }), optionsFor(10_000))
    for (const segment of result.segments) 
{
      if (!segment.protected) continue
      assert.strictEqual(segment.decision, "kept", `a ${segment.kind} segment is never pruned, even when its class says stale`)
    }
    assert.ok(result.references.some((reference) => reference.segmentId === "f"), "the projection gives up the stale favourite, not the protected intent")
  }
 finally 
{
    repository.close()
    database.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the projection stops at the hysteresis target, so it is not needed again on the next step", () => 
{
  const options = optionsFor(10_000)
  const first = project([
    given("u", "user_instruction", 3_300),
    given("s", "evidence_projection", 13_200, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true }),
    given("c", "evidence_projection", 13_200, { ageOrder: 3, validity: "current", observationId: OTHER, retrievable: true })
  ], settings(), options)
  assert.ok(first.removedStale + first.removedValid > 0, "the projection had to prune something to get under the target")
  assert.ok(first.tokensAfter <= first.targetTokens, `it stops at the target (${first.tokensAfter} against ${first.targetTokens})`)
  const second = project(first.segments, settings(), options)
  assert.strictEqual(second.removedStale + second.removedValid + second.compactedFavourites, 0, "the next step needs no projection again")
  assert.ok(second.utilizationAfter < settings().thresholdPercent, `the next step reads ${second.utilizationAfter}% against the threshold`)
})

test("diagnostics report oldest stale removed, valid removed, favourites compacted, token estimates, the threshold reason and each retrieval reference", () => 
{
  const result = project([
    given("u", "user_instruction", 3_300),
    given("s", "evidence_projection", 3_300, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true, observedHash: "xxh64:bbbbbbbbbbbbbbbb", toolName: "read_file" }),
    given("c", "evidence_projection", 13_200, { ageOrder: 3, validity: "current", observationId: OTHER, retrievable: true, toolName: "grep" }),
    given("f", "evidence_projection", 9_900, { ageOrder: 4, favourite: true, validity: "historical", observationId: OTHER, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.ok(result.removedStale >= 1 && result.removedValid >= 1, `stale ${result.removedStale}, valid ${result.removedValid}`)
  assert.ok(result.reason.includes("threshold"), result.reason)
  assert.ok(result.tokensBefore > result.tokensAfter, `${result.tokensBefore} before, ${result.tokensAfter} after`)
  assert.ok(result.references.length >= 2, "each pruned body reports a reference")
  const stale = referenceFor(result, "s") as { observationId?: string; originalHash?: string; retrieve?: unknown }
  assert.ok(stale !== undefined && stale.observationId === UUID && stale.originalHash === "xxh64:bbbbbbbbbbbbbbbb", "the reference names the record and the hash as it was observed")
  assert.strictEqual((stale as { retrieve?: { tool: string } }).retrieve?.tool, "query_evidence", "and only a call the retrieval service can answer")
})

test("tool call/result pairing stays intact after compaction, including a multi-call reply", () => 
{
  const result = project([
    given("u", "user_instruction", 8_580),
    given("r1", "evidence_projection", 1_320, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true, callId: "call-1" }),
    given("r2", "evidence_projection", 6_600, { ageOrder: 3, validity: "stale", observationId: OTHER, retrievable: true, callId: "call-2" }),
    given("r3", "evidence_projection", 9_900, { ageOrder: 4, validity: "current", observationId: OTHER, retrievable: true, callId: "call-3" })
  ], settings(), optionsFor(10_000))
  assert.ok(result.removedStale + result.removedValid >= 2, `this reply is over the threshold and prunes: ${result.reason}`)
  for (const segment of result.segments) 
{
    if (segment.callId === undefined) continue
    assert.notStrictEqual(segment.decision, "removed", `the result for call ${segment.callId} is replaced inside its message, never dropped`)
    if (segment.decision !== "kept") assert.ok(referenceFor(result, segment.id) !== undefined, "and a body still stands in that message")
  }
  assert.strictEqual(result.pairsPreserved, true, "every call keeps the result it produced")
})

test("a projection never changes the evidence database", async () => 
{
  const { root, database, repository, scope } = await recordedWorkspace({ "a.ts": "MARKER\nline two\n" }, "stage8-readonly")
  try 
{
    const call = { name: "read_file", args: { path: "a.ts" } }
    const result = await workspaceTools(root).run(call, { diagnostic: { requestId: "stage8-readonly-request" } })
    const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: "stage8-readonly-invocation" })
    const favourites = await repository.favourites(scope)
    await favourites.apply({ observationId: observation.id, favourite: true, requestId: "stage8-readonly-favourite" })
    const intent = await repository.protectedIntent(scope)
    await intent.record({ kind: "user_instruction", ageOrder: 1, approxTokens: 200, observationId: observation.id })

    const before = await rowCounts(database)
    assert.ok(Object.values(before).some((count) => count > 0), `the real recording path wrote rows first: ${JSON.stringify(before)}`)
    project([
      given("u", "user_instruction", 660),
      given("e", "evidence_projection", 6_600, { ageOrder: 2, validity: "stale", observationId: observation.id, retrievable: true })
    ], settings(), optionsFor(10_000))
    assert.deepStrictEqual(await rowCounts(database), before, "the projection wrote nothing, including to the projection tables")
  }
 finally 
{
    repository.close()
    database.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("non-prunable context exceeding capacity fails transparently rather than dropping user text", () => 
{
  const result = project([
    given("u", "user_instruction", 30_000),
    given("p", "system_policy", 3_300)
  ], settings(), optionsFor(10_000))
  assert.ok(result.problems.length > 0, `reported rather than worked around: ${result.reason}`)
  for (const segment of result.segments) assert.strictEqual(segment.decision, "kept", "no user text was altered or dropped to make it fit")
  assert.strictEqual(result.removedStale + result.removedValid + result.compactedFavourites, 0)
})

test("no negative budget or starvation is possible: a zero-margin case and a tiny window each report the reason", () => 
{
  const tiny = project([given("u", "user_instruction", 6_600)], settings(), optionsFor(400))
  assert.ok(tiny.threshold >= 0 && tiny.targetTokens >= 0, `threshold ${tiny.threshold}, target ${tiny.targetTokens}`)
  assert.ok(tiny.problems.length > 0, tiny.reason)

  const noMargin = project([given("u", "user_instruction", 2_000)], settings(), optionsFor(9))
  assert.ok(Number.isFinite(noMargin.threshold) && noMargin.threshold >= 0, `zero margin: threshold ${noMargin.threshold}`)
  assert.ok(noMargin.problems.length > 0, noMargin.reason)
  assert.ok(noMargin.utilizationBefore >= 0 && noMargin.utilizationAfter >= 0, `${noMargin.utilizationBefore}% / ${noMargin.utilizationAfter}%`)
  assert.ok(noMargin.tokensAfter <= noMargin.tokensBefore, "and the projection never invents room it does not have")
})

test("a stale favourite is compacted as history and never made current", () => 
{
  const result = project([
    given("u", "user_instruction", 18_150),
    given("f", "evidence_projection", 9_900, { ageOrder: 2, favourite: true, validity: "stale", observationId: UUID, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.strictEqual(result.segments.find((segment) => segment.id === "f")?.validity, "stale", "a preference does not change the class the boundary gave (Rule 5)")
  assert.strictEqual(result.compactedFavourites, 1, "it is compacted only because the capacity requires it")
})

test("a dependency that exists only as history does not make a record current", () => 
{
  const result = project([
    given("u", "user_instruction", 3_300),
    given("h", "evidence_projection", 9_900, { ageOrder: 2, validity: "historical", observationId: UUID, retrievable: true }),
    given("c", "evidence_projection", 14_850, { ageOrder: 3, validity: "current", observationId: OTHER, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.ok(result.removedValid >= 1, `the historical body is pruned as history, not reported as stale: ${result.reason}`)
  assert.strictEqual(result.removedStale, 0, "nothing was called stale that the boundary did not class as stale")
})

test("an evicted blob advertises no retrieval, and its body is preserved rather than destroyed", () => 
{
  const result = project([
    given("u", "user_instruction", 11_751),
    given("e", "evidence_projection", 16_300, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: false })
  ], settings(), optionsFor(10_000))
  const reference = referenceFor(result, "e") as { retrieve?: unknown } | undefined
  assert.strictEqual(referenceFor(result, "e"), undefined, "no reference stands in place of a body whose content cannot be recovered")
  assert.strictEqual(decisionOf(result, "e"), "kept", "the body stays in chronological order inside its own message")
  assert.strictEqual(result.duplicateExecutionPrevented, true, "and no reference asks for the tool to run again")
  assert.strictEqual(result.segments.find((segment) => segment.id === "e")?.reason, "evidence_not_recoverable", "and the report names why it was kept rather than compacted")
  assert.strictEqual(result.preservedUnrecoverable, 1, "the preserved body is counted, so the capacity cost is visible")
})

test("the threshold at its minimum with a large tool-definition cost still prunes what it can", () =>
{
  const result = project([
    given("u", "user_instruction", 1_650),
    given("s", "evidence_projection", 8_580, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })
  ], settings({ thresholdPercent: THRESHOLD_RANGE.min }), optionsFor(10_000, 4_950))
  assert.ok(result.tokensBefore > result.threshold, `the tool definitions put the request past the ${THRESHOLD_RANGE.min}% threshold`)
  assert.strictEqual(result.removedStale, 1, "the prunable stale body is what is given up")
  assert.strictEqual(result.targetAchieved, false, "a zero-percent target cannot be reached; the shortfall is reported, not forced")
  assert.ok(result.tokensAfter < result.tokensBefore, "and the reclaim still happened toward the impossible target")
})

test("utilization exactly on the threshold counts as crossing it", () => 
{
  const result = project([
    given("u", "user_instruction", 11_751),
    given("s", "evidence_projection", 14_648, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })
  ], settings(), optionsFor(10_000))
  assert.strictEqual(result.tokensBefore, result.threshold, `the request sits exactly on the threshold (${result.tokensBefore})`)
  assert.ok(result.removedStale + result.compactedFavourites >= 1, result.reason)
  assert.ok(result.tokensAfter <= result.targetTokens, `${result.tokensAfter} against the hysteresis target ${result.targetTokens}`)
})

test("a reference carries only the hash as this record observed it, never a replacement", () => 
{
  const result = project([
    given("u", "user_instruction", 11_751),
    given("s", "evidence_projection", 14_648, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true, observedHash: "xxh64:cccccccccccccccc" })
  ], settings(), optionsFor(10_000))
  const reference = referenceFor(result, "s") as { originalHash?: string; text: string } | undefined
  assert.ok(reference !== undefined)
  assert.strictEqual(reference?.originalHash, "xxh64:cccccccccccccccc")
  const envelope = JSON.parse(reference?.text ?? "{}") as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(envelope).sort(), ["delivery", "observation_id", "original_hash", "reason", "retrieve"], "sparse as §4.7 requires, with no field a new hash could hide in")
  assert.strictEqual((envelope.retrieve as { tool: string }).tool, "query_evidence", "and the only call it names is the read-only retrieval tool")
})

test("a projection never prunes a user request that a later decision superseded", () => 
{
  const result = project([
    given("u1", "user_instruction", 6_600, { ageOrder: 1, validity: "superseded" }),
    given("u2", "user_instruction", 6_600, { ageOrder: 2 }),
    given("s", "evidence_projection", 14_850, { ageOrder: 3, validity: "stale", observationId: UUID, retrievable: true })
  ], settings(), optionsFor(10_000))
  for (const segment of result.segments.filter((entry) => entry.kind === "user_instruction")) 
{
    assert.strictEqual(segment.decision, "kept", `the original request ${segment.id} stays, superseded or not (Rule 0)`)
  }
  assert.ok(result.removedStale >= 1 || result.tokensAfter <= result.targetTokens, result.reason)
})

test("the settings reader reports an unusable value instead of quietly substituting the default", () => 
{
    const outOfRange = readProjectorSettings(readerOf({ [PROJECTOR_SETTING_KEYS.thresholdPercent]: 120 }))
  assert.ok(outOfRange.problems.some((problem) => problem.includes("outside")), outOfRange.problems.join("; "))
  assert.strictEqual(outOfRange.settings.thresholdPercent, 120, "the value as it was given, not a replaced one")

    const wrongType = readProjectorSettings(readerOf({ [PROJECTOR_SETTING_KEYS.hysteresisPoints]: 5.5 }))
  assert.ok(wrongType.problems.some((problem) => problem.includes("whole number")), wrongType.problems.join("; "))

  const refused = project([given("u", "user_instruction", 11_751), given("s", "evidence_projection", 6_600, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })], settings({ thresholdPercent: 120 }), optionsFor(10_000))
  assert.ok(refused.problems.length > 0, refused.reason)
  assert.strictEqual(refused.removedStale + refused.removedValid + refused.compactedFavourites, 0, "the projection does not act on a setting it cannot use")

  const absent = readProjectorSettings((_key, fallback) => fallback)
  assert.deepStrictEqual(absent.settings, { ...settings(), targetPercent: TARGET_RANGE.default }, "an absent value takes the documented default, including the new target setting")
  assert.deepStrictEqual(validateProjectorSettings(absent.settings), [])

  const off = project([given("u", "user_instruction", 11_751), given("s", "evidence_projection", 6_600, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })], settings({ enabled: false }), optionsFor(10_000))
  assert.strictEqual(off.removedStale + off.removedValid + off.compactedFavourites, 0, "pruning off keeps every body; the request is still reported against its budget")

  assert.ok(off.tokensAfter > 0, "disabled projection preserves a non-empty request; hard-budget fit remains the loop's responsibility")
})

test("Stage 9 inline settings change the threshold used by the next projection request", () => 
{
  const values = { chatContextAutoPruning: true, chatContextMaxUtilization: 40, chatContextPruneStrategy: "two-tier" }
  const read = readProjectorSettings(readerOf(values)).settings
  const segment = given("evidence", "evidence_projection", 140_000, { validity: "stale", ageOrder: 1, observationId: UUID, retrievable: true })
  const projected = project([segment], read, optionsFor(100_000))
  assert.equal(projected.threshold, Math.floor(planContext(100_000).window * 0.4), "the configured percent of the context capacity itself")
  assert.equal(projected.removedStale, 1, "the next request applies the changed minimum threshold")
})
test("the stale-first setting remains available while protecting user instructions", () => 
{
  const selected = readProjectorSettings(readerOf({ chatContextAutoPruning: true, chatContextMaxUtilization: 40, chatContextPruneStrategy: "stale-first" })).settings
  const user = given("user", "user_instruction", 100, { ageOrder: 1 })
  const stale = given("stale", "evidence_projection", 20_000, { ageOrder: 2, validity: "stale", observationId: UUID, retrievable: true })
  const result = project([user, stale], selected, optionsFor(10_000))
  assert.equal(decisionOf(result, "user"), "kept")
  assert.equal(result.removedStale, 1)
  // The same stale body without a retrieval identity is preserved instead of destroyed, so what this measures is the
  // strategy's availability and the user's protection, not the recovery contract.
  const unproven = project([user, given("stale", "evidence_projection", 20_000, { ageOrder: 2, validity: "stale" })], selected, optionsFor(10_000))
  assert.equal(unproven.removedStale, 0, "a stale body with no recoverable identity is not compacted away")
  assert.equal(unproven.preservedUnrecoverable, 1, "and it is reported as preserved")
})

test("Stage 11: a segment standing for several contributors is compacted to one derived reference, not the contributor list", () => 
{
  const DERIVED = "33333333-3333-4333-8333-333333333333"
  const segment = given("s3", "evidence_projection", 40_000, {
    observationId: UUID,
    toolName: "read_file",
    callId: "call-1",
    validity: "historical",
    retrievable: true,
    derivedRecordId: DERIVED,
    consolidatedCoverage: [{ fromLine: 1, toLine: 5 }, { fromLine: 9, toLine: 10 }],
    observedHash: "xxh64:aaaaaaaaaaaaaaaa"
  })
  const inputs = [given("s1", "user_instruction", 400), segment]
  const crossed = settings({ thresholdPercent: 40 })
  const result = project(inputs, crossed, optionsFor(20_000))
  const reference = referenceFor(result, "s3")
  assert.ok(reference !== undefined, "the body was compacted inside its own message")
  assert.match(reference.text, new RegExp(DERIVED), "the reference names the derived record it stands for")
  assert.match(reference.text, /1-5/, "and the runs the contributors proved, not a claim about the whole file")
  assert.doesNotMatch(reference.text, /22222222/, "contributor ids are not repeated once the record carries them")
  assert.equal(reference.retrieve?.tool, "query_evidence", "retrieval is still offered because the store can serve it")
  assert.ok(result.pairsPreserved, "the call keeps the result it produced")
  const estimator = new TokenEstimator()
  // The same reference spelled out with every contributor id, which is what the compact form avoids.
  const verbose = `${reference.text}, contributors: ${UUID}, ${OTHER}`
  console.log("compact reference audit:", `${verbose.length} characters (${estimator.tokens(verbose.length)} estimator tokens) against ${reference.text.length} characters (${estimator.tokens(reference.text.length)} tokens): saved ${verbose.length - reference.text.length} characters and ${estimator.tokens(verbose.length) - estimator.tokens(reference.text.length)} tokens`)
  assert.ok(reference.text.length < verbose.length, "the compact reference is the smaller model-facing payload")

  const again = project(inputs, crossed, optionsFor(20_000))
  assert.equal(JSON.stringify(again.references), JSON.stringify(result.references), "the same inputs decide the same way again")

  const unserveable = given("s4", "evidence_projection", 40_000, { observationId: UUID, validity: "historical", retrievable: false, derivedRecordId: DERIVED, consolidatedCoverage: [{ fromLine: 1, toLine: 2 }] })
  const held = project([given("s1", "user_instruction", 400), unserveable], crossed, optionsFor(20_000))
  const compact = referenceFor(held, "s4")
  assert.ok(compact !== undefined && compact.retrieve === undefined, "nothing the store cannot answer is advertised as retrievable")
})

test("the compact consolidated reference is decided the same way on every pass, and a request with room carries the record again", () => 
{
  const DERIVED = "33333333-3333-4333-8333-333333333333"
  const segment = given("s3", "evidence_projection", 60_000, {
    observationId: UUID,
    toolName: "read_file",
    validity: "historical",
    retrievable: true,
    storedRange: { fromLine: 1, toLine: 120 },
    derivedRecordId: DERIVED,
    consolidatedCoverage: [{ fromLine: 1, toLine: 40 }, { fromLine: 41, toLine: 60 }]
  })
  const inputs = [given("s1", "user_instruction", 400), segment]

  // Below the threshold nothing is pruned and no reference is invented.
  const room = project(inputs, settings({ thresholdPercent: 90 }), optionsFor(30_000))
  assert.equal(decisionOf(room, "s3"), "kept")
  assert.equal(referenceFor(room, "s3"), undefined)

  // Over the threshold the same segment becomes one reference naming the derived record and the runs it holds.
  const crossed = project(inputs, settings({ thresholdPercent: 40 }), optionsFor(20_000))
  const first = referenceFor(crossed, "s3")
  assert.ok(first !== undefined, "the body is replaced inside its own message, never dropped")
  assert.ok(first.text.includes(DERIVED) && first.text.includes("1-40"), first.text)
  assert.equal(crossed.pairsPreserved, true)

  const again = project(inputs, settings({ thresholdPercent: 40 }), optionsFor(20_000))
  assert.equal(JSON.stringify(again.references), JSON.stringify(crossed.references), "the same inputs decide the same way again")
  const carried = project([given("s1", "user_instruction", 400), segment], settings({ thresholdPercent: 95 }), optionsFor(30_000))
  assert.equal(decisionOf(carried, "s3"), "kept", "pruning a prompt never deletes the observation: a request with room carries it again")
})
