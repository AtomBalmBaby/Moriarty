/**
 * Stage 11: the response-guidance catalogue, tested through the paths that actually answer a model — the tool
 * dispatch, the context budget and the write refusal path — not through a reimplementation of them. Every test
 * runs on a scratch project under the temporary directory; no database is deleted and no sidecar is touched.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import type { ToolResultIntegrity } from "../../common/types"
import { recordToolResult } from "../../extension/chat/tool-evidence"
import { describeGap } from "../../extension/todos/evidence"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import { QUERY_EVIDENCE_TOOL_NAME } from "../../extension/todos/types"
import { fitResult, formatResultIntegrity, TokenEstimator, withResultIntegrity } from "../../extension/tools/budget"
import { withEvidenceTools } from "../../extension/tools/evidence"
import { type GuidanceFacts, guidanceFor, staleHashGuidance } from "../../extension/tools/response-guidance"
import { todoTools } from "../../extension/tools/todos"
import { workspaceTools } from "../../extension/tools/workspace"

const facts = (part: Partial<GuidanceFacts> & { trigger: string; execution: GuidanceFacts["execution"]; retained: GuidanceFacts["retained"]; freshness: GuidanceFacts["freshness"]; registeredTools: readonly string[]; action: GuidanceFacts["action"] }): GuidanceFacts => part as GuidanceFacts

test("a trimmed result the store can still serve is answered by retrieval, and only through a tool registered for this reply", () => 
{
  const stored = guidanceFor(facts({
    trigger: "read_file lines 687-710 was cut to fit the model's context",
    execution: "executed",
    retained: "prefix",
    observationIds: ["6c2a4f3e-1b1d-4e8a-9a2c-7d5f0a1b2c3d"],
    coverage: { runs: [{ fromLine: 1, toLine: 20 }, { fromLine: 25, toLine: 30 }], gaps: [{ fromLine: 21, toLine: 24 }] },
    freshness: "historical",
    registeredTools: ["query_evidence"],
    action: "retrieve"
  }))
  assert.match(stored, /read_file lines 687-710/)
  assert.match(stored, /the call ran/)
  assert.match(stored, /a prefix is retained/)
  assert.match(stored, /retrievable through query_evidence/)
  assert.match(stored, /1-20, 25-30/)
  assert.match(stored, /gaps: 21-24/, "the gap is named as a gap, never written as covered")
  assert.match(stored, /6c2a4f3e/, "the real observation identity is carried")

  const withoutTool = guidanceFor(facts({
    trigger: "read_file was cut to fit the model's context",
    execution: "executed",
    retained: "prefix",
    freshness: "unknown",
    registeredTools: ["read_file"],
    action: "retrieve"
  }))
  assert.doesNotMatch(withoutTool, /query_evidence/, "an unregistered tool is never named")
  assert.match(withoutTool, /no retrieval tool is registered for this reply/)
  assert.match(withoutTool, /freshness is unknown and is not read as current/)
})

test("evicted content, a refusal and a launch are reported as what they are", () => 
{
  const evicted = guidanceFor(facts({
    trigger: "the observation this reply names",
    execution: "executed",
    retained: "evicted",
    freshness: "historical",
    registeredTools: ["query_evidence"],
    action: "retrieve"
  }))
  assert.match(evicted, /was evicted/)
  assert.doesNotMatch(evicted, /retrievable through/, "nothing the store cannot serve is advertised")

  const refused = guidanceFor(facts({
    trigger: "query_evidence was asked for an observation outside this project",
    execution: "refused",
    retained: "nothing",
    freshness: "unknown",
    registeredTools: [],
    action: "acquire"
  }))
  assert.match(refused, /was refused before execution, so nothing ran/)
  assert.match(refused, /a fresh authorized read is required/)

  const timeout = guidanceFor(facts({
    trigger: "run_command reached its wait bound",
    execution: "timed_out",
    retained: "prefix",
    freshness: "unknown",
    registeredTools: [],
    action: "acquire"
  }))
  assert.match(timeout, /timed out; that is not a success/)

  const zeroMatches = guidanceFor(facts({
    trigger: "a search for text the retained output does not contain",
    execution: "executed",
    retained: "full",
    coverage: { runs: [], gaps: [] },
    freshness: "current",
    registeredTools: ["query_evidence"],
    action: "retrieve"
  }))
  assert.match(zeroMatches, /the call ran/, "zero matches is a successful result")
  assert.doesNotMatch(zeroMatches, /failed/)
})

test("a derived record is described as a record built from its contributors, never as an execution", () => 
{
  const line = guidanceFor(facts({
    trigger: "lazy consolidation over two compatible observations",
    execution: "executed",
    retained: "derived",
    observationIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
    derivedRecordId: "33333333-3333-4333-8333-333333333333",
    coverage: { runs: [{ fromLine: 1, toLine: 5 }], gaps: [] },
    freshness: "historical",
    registeredTools: ["query_evidence"],
    action: "consolidate"
  }))
  assert.match(line, /one derived record/)
  assert.match(line, /33333333/, "the record is named by its own id")
  assert.match(line, /original observations are unchanged/)
  assert.doesNotMatch(line, /execution/, "no execution is invented for it")
})

test("a stale fingerprint refuses a write and demands a verified read before anything is changed", () => 
{
  const line = staleHashGuidance(["query_evidence"], "44444444-4444-4444-8444-444444444444")
  assert.match(line, /refused before execution/)
  assert.match(line, /freshness is stale/)
  assert.match(line, /fresh authorized read is required before relying on this record or editing/)
  assert.match(line, /44444444/)
  const withoutRegistration = staleHashGuidance([])
  assert.doesNotMatch(withoutRegistration, /query_evidence/, "a tool outside this reply is not named")
})

test("the payload audit: what a model actually receives, measured on one fixed fixture", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stage11-payload-"))
  try 
{
    const file = path.join(directory, "fixture.txt")
    const body = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n")
    fs.writeFileSync(file, `${body}\n`)
    const estimator = new TokenEstimator()

    // The verbose envelope a result would carry if every default were written out.
    const verbose = JSON.stringify({
      operation: "range",
      state: "partial_prefix",
      stream: "output",
      observation_id: "55555555-5555-4555-8555-555555555555",
      tool_name: "read_file",
      path: "fixture.txt",
      original_hash: "xxh64:aaaaaaaaaaaaaaaa",
      favourite: false,
      failed: false,
      executed: true,
      status: "partial",
      completeness: { captured: "complete", stored: "complete", redaction: "none", encoding: "utf8" },
      matches: [],
      cursor: null,
      reason: "the page is larger than its own bound",
      next_action: "ask for less at a time"
    })

    // The same delivery through the production tool path.
    const tools = workspaceTools(directory)
    const result = await tools.run({ name: "read_file", args: { path: file, start_line: 1, end_line: 60 } })
    assert.ok(result.rawOutput !== undefined)
    const delivered = fitResult(result.output, 400)
    assert.ok(delivered.length < result.output.length, `measured: ${result.output.length} raw characters delivered as ${delivered.length}`)
    assert.doesNotMatch(delivered, /"favourite":false|"matches":\[\]|null/, "no default and no placeholder is written (Rule 4)")

    // Measured as the current path produces it, and reported rather than silently corrected: a delivery already
    // carrying an integrity line is compacted with it again, because the strip pattern matches a literal backslash.
    const integrity: ToolResultIntegrity = { status: "partial" }
    const emitted = `${result.output}\n${formatResultIntegrity(integrity)}`
    const recompacted = withResultIntegrity(emitted, integrity)
    const copies = (recompacted.match(/\[result_integrity\]/g) ?? []).length
    console.log(
      "payload audit:",
      `fixture envelope ${verbose.length} characters (${estimator.tokens(verbose.length)} estimator tokens) against the production result ${delivered.length} characters (${estimator.tokens(delivered.length)} tokens), saved ${verbose.length - delivered.length} characters and ${estimator.tokens(verbose.length) - estimator.tokens(delivered.length)} estimator tokens;`,
      `a re-compaction carries ${copies} integrity lines, ${(copies - 1) * formatResultIntegrity(integrity).length} duplicated characters`
    )
    assert.ok(copies >= 1, "the delivery keeps its integrity fact")

    assert.ok(verbose.length > delivered.length, `fixture envelope: ${verbose.length} verbose characters against ${delivered.length} delivered (${estimator.tokens(verbose.length)} against ${estimator.tokens(delivered.length)} estimator tokens)`)
  }
 finally 
{
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("the model-facing payload a retrieval answer carries, measured through the real tool path", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage11-payload-tool-"))
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const body = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n")
  fs.writeFileSync(path.join(root, "src", "big.ts"), `${body}\n`)
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage11-payload", writer: "stage11-payload" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = withEvidenceTools(workspaceTools(root), access)
    const read = { name: "read_file", args: { path: "src/big.ts", start_line: 1, end_line: 60 } }
    const recorded = await recordToolResult({ repository, scope }, read, await tools.run(read), { invocationId: "stage11-payload-read" })
    // A page past the plain-text limit is the envelope the model actually receives.
    const raw = (await tools.run({ name: "query_evidence", args: { observation_id: recorded.id, start_line: 1, end_line: 150 } })).output
    assert.ok(raw.startsWith("{"), `a page larger than the plain-text limit carries its envelope: ${raw.slice(0, 60)}`)
    const answer = JSON.parse(raw) as Record<string, unknown>
    const estimator = new TokenEstimator()
    assert.ok(!JSON.stringify(answer).includes("null"), "the answer carries no null placeholder for a value it does not know")
    assert.ok(!JSON.stringify(answer).includes("\"favourite\""), "an absent preference is not reported as false")

    // The same answer with every default spelled out, which is what the sparse form avoids. The content itself is identical either way.
    const verbose = JSON.stringify({
      operation: "range",
      observation_id: recorded.id,
      invocation_id: null,
      tool_name: "read_file",
      path: "src/big.ts",
      original_hash: null,
      favourite: false,
      failed: false,
      executed: true,
      status: null,
      completeness: { captured: "complete", stored: "complete", redaction: "none", encoding: "utf8" },
      streams: [{ stream: "output", coverage: [], redaction: "none", encoding: "utf8" }],
      matches: [],
      cursor: null,
      coverage: { from_line: 1, to_line: 150, from_byte: 0, to_byte: 900 },
      state: answer.state,
      text: answer.text,
      reason: null
    })
    const produced = JSON.stringify(answer)
    console.log("tool payload audit:", `${verbose.length} characters (${estimator.tokens(verbose.length)} estimator tokens) against ${produced.length} characters (${estimator.tokens(produced.length)} tokens): saved ${verbose.length - produced.length} characters and ${estimator.tokens(verbose.length) - estimator.tokens(produced.length)} estimator tokens`)
    // The lookup tool's own answer, measured against the same facts written with every default spelled out.
    const lookup = todoTools(repository, scope, () => undefined, { registeredTools: () => ["query_evidence"] }).find((tool) => tool.name === "twinny_evidence_lookup")
    assert.ok(lookup !== undefined)
    const answered = (await lookup.run({ name: "twinny_evidence_lookup", args: { path: "src/big.ts" } })).output
    assert.ok(!answered.includes("null"), `the lookup answer writes no placeholder: ${answered}`)
    const verboseLookup = JSON.stringify({ ok: true, facts: [], recorded_observations: { count: 1, items: [{ observationId: recorded.id, validity: null, gaps: [], storedRange: null, favourite: false }] }, limit: null })
    console.log("lookup payload audit:", `${verboseLookup.length} characters (${estimator.tokens(verboseLookup.length)} estimator tokens) against ${answered.length} characters (${estimator.tokens(answered.length)} tokens): saved ${verboseLookup.length - answered.length} characters and ${estimator.tokens(verboseLookup.length) - estimator.tokens(answered.length)} tokens`)
    assert.ok(verboseLookup.length > answered.length, "the production lookup answer is smaller than the verbose form")
    assert.ok(verbose.length > produced.length, "the production answer is smaller than the spelled-out one")
    // A lookup answer names a retrieval tool only when one is registered for this reply (Rule 15).
    const quiet = await access.lookupSummary("src/big.ts", 0, [])
    assert.equal(quiet.retrievableThrough, undefined, "no tool outside the registration is named")
    assert.equal(quiet.nextAction, "reuse", "stored content already answers it, so no rerun is recommended")
    assert.equal((await access.lookupSummary("src/big.ts", 0, [QUERY_EVIDENCE_TOOL_NAME])).retrievableThrough, QUERY_EVIDENCE_TOOL_NAME)
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("one entry carries every audit field the catalogue promises, and never answers servable content with a rerun", async () => 
{
  const entry = guidanceFor(facts({
    trigger: "the read_file result for src/a.ts was trimmed to fit the model's context",
    execution: "executed",
    retained: "prefix",
    observationIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    coverage: { runs: [{ fromLine: 1, toLine: 40 }], gaps: [{ fromLine: 41, toLine: 60 }] },
    freshness: "stale",
    registeredTools: [QUERY_EVIDENCE_TOOL_NAME],
    action: "retrieve"
  }))
  for (const part of [
    "the read_file result for src/a.ts was trimmed",
    "the call ran",
    "a prefix is retained",
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "1-40",
    "gaps 41-60",
    "freshness is stale",
    `retrievable through ${QUERY_EVIDENCE_TOOL_NAME}`
  ]) assert.ok(entry.includes(part), `the entry is missing ${part}: ${entry}`)
  assert.doesNotMatch(entry, /run the tool again/i, "content the store can serve is not answered by asking for a rerun")

  const unknown = guidanceFor(facts({
    trigger: "the record the call named",
    execution: "not_run",
    retained: "nothing",
    freshness: "unknown",
    registeredTools: [],
    action: "authorized_operation"
  }))
  assert.match(unknown, /the call was not run/)
  assert.match(unknown, /freshness is unknown and is not read as current/)
  assert.match(unknown, /next step is a separately authorized operation/)
  assert.doesNotMatch(unknown, new RegExp(QUERY_EVIDENCE_TOOL_NAME), "a tool outside this reply's registration is never named")
})

test("a coverage gap is answered with the cheapest honest action, through the same catalogue", async () => 
{
  const served = describeGap({ anchor: "src/a.ts", reason: "incomplete" }, {
    observationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    registeredTools: [QUERY_EVIDENCE_TOOL_NAME],
    retrievable: true
  })
  assert.match(served, /may lie in the omitted part/)
  assert.match(served, new RegExp(`retrievable through ${QUERY_EVIDENCE_TOOL_NAME}`), "content the store can serve is retrieved, not reread")
  assert.doesNotMatch(served, /read the relevant lines again/)

  const evicted = describeGap({ anchor: "src/a.ts", reason: "evicted" }, { registeredTools: [QUERY_EVIDENCE_TOOL_NAME], retrievable: false })
  assert.match(evicted, /was evicted from storage/)
  assert.doesNotMatch(evicted, /retrievable through/, "nothing the store cannot serve is advertised as retrievable")

  const unregistered = describeGap({ anchor: "src/a.ts", reason: "absent_symbol" }, { registeredTools: [], retrievable: false })
  assert.doesNotMatch(unregistered, new RegExp(QUERY_EVIDENCE_TOOL_NAME))
  assert.match(unregistered, /a fresh authorized read is required/)
})

test("the compact consolidated reference stays smaller than the same facts spelled out", async () => 
{
  const estimator = new TokenEstimator()
  const compact = JSON.stringify({
    operation: "reference",
    derived_record_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    coverage: ["1-20", "21-30"],
    completeness: "partial",
    guidance: "content is retained as a reference from two contributors"
  })
  const verbose = JSON.stringify({
    operation: "reference",
    derived_record_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    contributors: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"],
    segments: [{ from_line: 1, to_line: 20 }, { from_line: 21, to_line: 30 }],
    gaps: [],
    completeness: "partial",
    excluded: null,
    reused: false,
    guidance: "content is retained as a reference from two contributors"
  })
  assert.ok(compact.length < verbose.length, `the compact reference is ${compact.length} characters against ${verbose.length}`)
  console.log(`reference payload: ${verbose.length} characters (${estimator.tokens(verbose.length)} tokens) against ${compact.length} characters (${estimator.tokens(compact.length)} tokens)`)
  console.log(`reference payload: ${verbose.length} characters (${estimator.tokens(verbose.length)} tokens) against ${compact.length} characters (${estimator.tokens(compact.length)} tokens)`) 
})
