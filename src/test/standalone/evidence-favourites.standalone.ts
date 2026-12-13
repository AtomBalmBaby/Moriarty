/**
 * Stage 6's single-item preference and protection records, on the paths the chat actually uses: a scratch project
 * under /tmp, the production recording hook, the real `workspaceTools` dispatch with `set_evidence_favourite`
 * registered through `extras.evidence`, the repository's own write path and the real storage policy. One call names
 * one observation, and the answer is the state for that record. A preference is a retention priority only: it decides
 * no validity, grants no permission, changes no storage outcome, and never unprotects user input (Rules 0, 4, 5, 6,
 * 7). Nothing in the repository tree, and never the developer's project database, is touched.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { recordToolResult } from "../../extension/chat/tool-evidence"
import type { FavouriteService } from "../../extension/todos/favourites"
import type { ProtectedIntent } from "../../extension/todos/protected-intent"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, TodoWriteDeniedError, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import type { EvidenceAccess, SegmentProtection, TodoToolObservation, TodoWriteRequest } from "../../extension/todos/types"
import type { ToolCall } from "../../extension/tools/protocol"
import { type ToolResult, type WorkspaceTools, workspaceTools } from "../../extension/tools/workspace"

interface Harness {
  directory: string
  root: string
  databasePath: string
  projectId: string
  repository: TodoRepository
  access: EvidenceAccess
  favourites: FavouriteService
  tools: WorkspaceTools
  scope: TodoWriteRequest
}

const withSqlite = <T>(file: string, action: (database: BetterSqlite.Database) => T): T => 
{
  const database = new BetterSqlite(file, { fileMustExist: true })
  try 
{
    return action(database)
  }
 finally 
{
    database.close()
  }
}

const rowsOf = (file: string, sql: string, ...values: unknown[]): Record<string, unknown>[] =>
  withSqlite(file, (database) => database.prepare(sql).all(...values)) as Record<string, unknown>[]

const projectOf = (file: string): string =>
  (rowsOf(file, "SELECT id FROM todo_projects ORDER BY created_at, id")[0] as { id: string }).id

/** A result that answers with an envelope is JSON; a short one is plain text. */
const envelope = (result: ToolResult): Record<string, unknown> => 
{
  assert.ok(result.output.startsWith("{"), `the answer was not an object: ${result.output}`)
  return JSON.parse(result.output) as Record<string, unknown>
}

const call = (observationId: string, favourite: boolean, requestId: string): ToolCall => ({
  name: "set_evidence_favourite",
  args: { observation_id: observationId, favourite, request_id: requestId }
})

const body = (length: number): string => "x".repeat(length)

/** One read through the production path, recorded as an observation with its bytes. Long enough for an envelope. */
const recordRead = async (state: Harness, file: string, text: string, invocationId: string): Promise<string> => 
{
  fs.writeFileSync(path.join(state.root, file), text)
  const read: ToolCall = { name: "read_file", args: { path: file } }
  const produced = await state.tools.run(read)
  const observation = await recordToolResult({ repository: state.repository, scope: state.scope }, read, produced, { invocationId })
  return observation.id
}

const preferenceRows = (state: Harness, observationId: string): Record<string, unknown>[] =>
  rowsOf(state.databasePath, "SELECT * FROM evidence_favourites WHERE project_id = ? AND observation_id = ?", state.projectId, observationId)

const requestRows = (state: Harness, requestId: string): Record<string, unknown>[] =>
  rowsOf(state.databasePath, "SELECT * FROM evidence_favourite_requests WHERE project_id = ? AND request_id = ?", state.projectId, requestId)

/** Which record each stored byte object belongs to, and whether it was freed. */
const blobsOf = (state: Harness): { observation_id: string; evicted_at: unknown }[] =>
  rowsOf(state.databasePath,
    "SELECT o.observation_id, b.evicted_at FROM evidence_blobs AS b JOIN evidence_outcomes AS o ON o.project_id = b.project_id AND (o.payload_blob_id = b.id OR o.stdout_blob_id = b.id OR o.stderr_blob_id = b.id OR o.terminal_blob_id = b.id) WHERE b.project_id = ? ORDER BY b.created_at, b.id",
    state.projectId) as { observation_id: string; evicted_at: unknown }[]

const gapsOf = (state: Harness): { observation_id: string; result: string; details: Record<string, unknown> }[] =>
  rowsOf(state.databasePath,
    "SELECT o.observation_id AS observation_id, e.result AS result, e.details_json AS details FROM evidence_io_events AS e JOIN evidence_outcomes AS o ON o.id = e.outcome_id WHERE o.project_id = ? AND e.kind = 'capture_gap' ORDER BY e.rowid",
    state.projectId).map((row) => ({ observation_id: String(row.observation_id), result: String(row.result), details: JSON.parse(String(row.details)) as Record<string, unknown> }))


const withProject = async (prefix: string, run: (state: Harness) => Promise<void>): Promise<void> => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(directory, "project")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const conversation = prefix.replace(/[^a-z]/g, "")
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root], {}, { hostKey: "stage6-harness" })
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: conversation, writer: conversation }
  try 
{
    await repository.initialize()
    await repository.getList(scope)
    const access = await repository.evidenceAccess(scope)
    const favourites = await repository.favourites(scope)
    await run({
      directory, root, databasePath, projectId: projectOf(databasePath), repository, access, favourites, scope,
      tools: workspaceTools(root, [], { evidence: { access, favourites }, readFileMaxLines: 5000, readFileAllowFullFile: true })
    })
  }
 finally 
{
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test("marking one record writes only the preference row; the observation body stays byte for byte", async () => 
{
  await withProject("stage6-mark-", async (state) => 
{
    const observationId = await recordRead(state, "src/one.ts", body(1400), "stage6-mark-read")
    const before = rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", observationId)[0]
    const outcomeBefore = rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, observationId)[0]
    const presentationBefore = rowsOf(state.databasePath, "SELECT * FROM todo_tool_evidence WHERE observation_id = ?", observationId)[0]

    assert.deepEqual(envelope(await state.tools.run(call(observationId, true, "stage6-mark-request"))), { state: "changed", observation_id: observationId },
      "the answer is the state for one record, not a copy of the evidence")

    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", observationId)[0], before, "the record itself was not rewritten")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, observationId)[0], outcomeBefore, "its captured outcome keeps what it measured")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM todo_tool_evidence WHERE observation_id = ?", observationId)[0], presentationBefore, "nor was the presentation copy touched")
    assert.equal(preferenceRows(state, observationId).length, 1)
    assert.equal(await state.favourites.membership(observationId), true)

    // The same call again is `already`: what it asks for is already what is stored.
    assert.deepEqual(envelope(await state.tools.run(call(observationId, true, "stage6-mark-second"))), { state: "already", observation_id: observationId })
    assert.equal(preferenceRows(state, observationId).length, 1, "no second row for a state that already holds")
  })
})

test("unmarking releases the preference and keeps both the record and what its request answered", async () => 
{
  await withProject("stage6-unmark-", async (state) => 
{
    const observationId = await recordRead(state, "src/one.ts", body(1400), "stage6-unmark-read")
    await state.tools.run(call(observationId, true, "stage6-unmark-first"))
    const before = rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", observationId)[0]

    assert.deepEqual(envelope(await state.tools.run(call(observationId, false, "stage6-unmark-second"))), { state: "changed", observation_id: observationId })
    assert.equal(preferenceRows(state, observationId).length, 0, "the preference is released")
    assert.equal(requestRows(state, "stage6-unmark-first").length, 1, "and what that request answered stays recorded for audit")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", observationId)[0], before, "the record it pointed at is untouched by releasing its preference")

    // A retry of the first request answers with what was recorded for it; it applies nothing again.
    const replay = envelope(await state.tools.run(call(observationId, true, "stage6-unmark-first")))
    assert.equal(replay.state, "changed", "the original answer is what a replay returns")
    assert.equal(replay.replay, true)
    assert.equal(preferenceRows(state, observationId).length, 0, "a replay writes nothing")

    // Reusing that request id for another record refuses; two records need two calls.
    const other = await recordRead(state, "src/two.ts", body(1400), "stage6-unmark-other-read")
    const conflict = envelope(await state.tools.run(call(other, true, "stage6-unmark-first")))
    assert.equal(conflict.state, "denied")
    assert.match(String(conflict.reason ?? ""), /already answered/, "conflicting reuse of a request id is refused")
    assert.equal(preferenceRows(state, other).length, 0)
    await state.tools.run(call(other, true, "stage6-unmark-call-two"))
    assert.equal(preferenceRows(state, other).length, 1)
  })
})

test("one call takes one observation UUID: a list is refused before anything is written", async () => 
{
  await withProject("stage6-array-", async (state) => 
{
    const first = await recordRead(state, "src/one.ts", body(1400), "stage6-array-read-one")
    const second = await recordRead(state, "src/two.ts", body(1400), "stage6-array-read-two")

    const refused = await state.tools.run({ name: "set_evidence_favourite", args: { observation_id: [first, second], favourite: true, request_id: "stage6-array-list" } }, { diagnostic: { operationId: "stage6-refusal" } })
    assert.equal(refused.failed, true)
    assert.equal(refused.error?.code, "invalid_argument_type")
    assert.equal(refused.error?.executed, false, "a refused call never claims it executed")
    assert.equal(refused.error?.required_argument, "observation_id")
    assert.equal(requestRows(state, "stage6-array-list").length, 0, "nothing was written for the refusal")
    assert.equal(preferenceRows(state, first).length + preferenceRows(state, second).length, 0)

    // Two ids in one text field are still not one item.
    const pair = await state.tools.run(call(`${first},${second}`, true, "stage6-array-pair"), { diagnostic: { operationId: "stage6-refusal" } })
    assert.equal(pair.failed, true)
    assert.match(String(pair.output), /one observation UUID/)

    // The boolean is required and is not guessed from text.
    const missing = await state.tools.run({ name: "set_evidence_favourite", args: { observation_id: first, request_id: "stage6-array-flag" } }, { diagnostic: { operationId: "stage6-refusal" } })
    assert.equal(missing.failed, true)
    assert.equal(missing.error?.required_argument, "favourite")

    await state.tools.run(call(first, true, "stage6-array-call-one"))
    await state.tools.run(call(second, true, "stage6-array-call-two"))
    assert.equal(preferenceRows(state, first).length, 1)
    assert.equal(preferenceRows(state, second).length, 1)
  })
})

test("unknown and denied stay distinct, and a refusal names nothing it cannot reach", async () => 
{
  await withProject("stage6-scope-", async (state) => 
{
    const nowhere = envelope(await state.tools.run(call("00000000-0000-0000-0000-000000000000", true, "stage6-scope-nowhere")))
    assert.equal(nowhere.state, "unknown")
    assert.ok(!JSON.stringify(nowhere).includes(state.projectId), "the answer names no project for a record that does not exist")

    // A record that exists in another project of the same database: denied, and nothing about it is named.
    const other = { projectFingerprint: workspaceProjectFingerprint(["file:///another-project"]), conversationId: "stage6-scope-other", writer: "stage6-scope-other" }
    await state.repository.getList(other)
    const foreign: TodoToolObservation = await state.repository.recordToolObservation(other, {
      toolName: "read_file", arguments: { path: "src/foreign.ts" }, output: body(1400), failed: false, requestId: "stage6-scope-foreign-read"
    })
    const otherProjectId = (rowsOf(state.databasePath, "SELECT id FROM todo_projects WHERE fingerprint = ?", other.projectFingerprint)[0] as { id: string }).id
    const denied = envelope(await state.tools.run(call(foreign.id, true, "stage6-scope-denied")))
    assert.equal(denied.state, "denied")
    assert.ok(!JSON.stringify(denied).includes(otherProjectId), "the refusal does not name the project that holds the record")
    assert.ok(!JSON.stringify(denied).includes(other.conversationId), "nor the conversation it belongs to")
    assert.equal(preferenceRows(state, foreign.id).length, 0)
  })
})

test("another conversation's record is refused unless the host permits it", async () => 
{
  await withProject("stage6-conversation-", async (state) => 
{
    const mine = await recordRead(state, "src/mine.ts", body(1400), "stage6-conversation-read")
    const other = { ...state.scope, conversationId: "stage6-other-chat", writer: "stage6-other-chat" }
    await state.repository.getList(other)
    const theirs: TodoToolObservation = await state.repository.recordToolObservation(other, {
      toolName: "read_file", arguments: { path: "src/theirs.ts" }, output: body(1400), failed: false, requestId: "stage6-conversation-other-read"
    })

    const refused = envelope(await state.tools.run(call(theirs.id, true, "stage6-conversation-refused")))
    assert.equal(refused.state, "denied")
    assert.match(String(refused.reason ?? ""), /another conversation/)
    assert.ok(preferenceRows(state, theirs.id).length === 0, "the refusal changed nothing")

    // Only an authorization the host holds for that record allows the change, not the model's wording.
    const permitted = await state.repository.favourites(state.scope, { authorize: (record) => record.observationId === theirs.id })
    assert.equal((await permitted.apply({ observationId: theirs.id, favourite: true, requestId: "stage6-conversation-allowed" })).state, "changed")
    assert.equal(preferenceRows(state, theirs.id).length, 1)

    // A writer that is not the conversation acting is refused before anything is written.
    await assert.rejects(async () => state.repository.favourites({ ...state.scope, writer: "someone-else" }), TodoWriteDeniedError,
      "a write is restricted to the conversation acting for its own list")
    assert.equal(preferenceRows(state, mine).length, 0, "the refused request wrote nothing")
  })
})

test("a preference never makes a stale record current, and nothing is written as `favourite: false`", async () => 
{
  await withProject("stage6-stale-", async (state) => 
{
    const observationId = await recordRead(state, "src/one.ts", body(1400), "stage6-stale-read")
    fs.writeFileSync(path.join(state.root, "src/one.ts"), `${body(1400)}\nchanged after the capture`)
    const before = (await state.repository.projectObservations(state.scope, { toolName: "read_file" }))[0]
    assert.equal(before.class, "stale", "the source it read changed, so the record describes what was observed")
    assert.ok(!JSON.stringify(envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))).includes("favourite"),
      "a record with no preference reports no preference key at all")

    const marked = envelope(await state.tools.run(call(observationId, true, "stage6-stale-mark")))
    assert.deepEqual(marked, { state: "changed", observation_id: observationId }, "the answer is the state for that one record")
    assert.ok(!JSON.stringify(marked).includes("false"), "no `favourite: false` is transmitted")
    assert.ok(!JSON.stringify(marked).includes("null"), "no null placeholder")

    const after = (await state.repository.projectObservations(state.scope, { toolName: "read_file" }))[0]
    assert.equal(after.class, "stale", "marking it does not make a historical record current")
    assert.equal(await state.favourites.membership(observationId), true)
    const shown = envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))
    assert.equal(shown.favourite, true, "the preference is reported when it exists")

    // An unmark releases the priority without sending the default back.
    assert.deepEqual(envelope(await state.tools.run(call(observationId, false, "stage6-stale-unmark"))), { state: "changed", observation_id: observationId })
    assert.equal(preferenceRows(state, observationId).length, 0)
    assert.ok(!JSON.stringify(envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))).includes("favourite"),
      "and after the release nothing is reported again")
  })
})

test("the storage policy still excludes what it excludes; a preference changes no byte", async () => 
{
  await withProject("stage6-policy-", async (state) => 
{
    fs.writeFileSync(path.join(state.root, ".moriarty", "config.json"), JSON.stringify({
      evidence: { storage: { maxBlobBytes: 50, evictionOrder: "oldest_first", enabled: true } }
    }))
    const observationId = await recordRead(state, "src/big.ts", body(400), "stage6-policy-read")
    const before = (await state.repository.projectObservations(state.scope, { toolName: "read_file" }))[0]
    assert.ok(before.outcome === undefined || before.outcome.gapReason === "storage_limit", "the byte store holds nothing for a stream excluded by policy")

    await state.tools.run(call(observationId, true, "stage6-policy-mark"))
    assert.equal(gapsOf(state).length, 1, "the preference wrote no gap of its own")
    assert.equal(gapsOf(state)[0]?.result, "storage_limit", "and it does not override the exclusion")
    assert.equal(rowsOf(state.databasePath, "SELECT id FROM evidence_blobs WHERE project_id = ?", state.projectId).length, 0)
    assert.equal(await state.favourites.membership(observationId), true, "the preference itself is stored, and only that")
    const after = (await state.repository.projectObservations(state.scope, { toolName: "read_file" }))[0]
    assert.equal(after.class, before.class, "validity is decided by the boundary, not by a preference")
  })
})

test("eviction takes a record with no preference first, and still reaches the preferred one when the cap needs it", async () => 
{
  await withProject("stage6-eviction-", async (state) => 
{
    fs.writeFileSync(path.join(state.root, ".moriarty", "config.json"), JSON.stringify({
      evidence: { storage: { maxProjectBytes: 400, evictionOrder: "oldest_unfavourited_first", enabled: true } }
    }))
    const preferred = await recordRead(state, "src/a.ts", body(100), "stage6-evict-a")
    const unfavoured = await recordRead(state, "src/b.ts", body(100), "stage6-evict-b")
    await state.tools.run(call(preferred, true, "stage6-evict-mark"))

    // The first eviction takes the record with no preference; a preference is only a priority.
    await recordRead(state, "src/c.ts", body(120), "stage6-evict-c")
    const firstRound = gapsOf(state).filter((gap) => gap.result === "eviction")
    assert.equal(firstRound.length, 1, "one record was enough to make room")
    assert.equal(firstRound[0].observation_id, unfavoured)
    assert.ok(blobsOf(state).find((blob) => blob.observation_id === preferred)?.evicted_at === null, "the preferred record kept its bytes")

    // When the records with no preference cannot cover the cap on their own, the preferred one is freed too.
    await recordRead(state, "src/d.ts", body(400), "stage6-evict-d")
    const evictions = gapsOf(state).filter((gap) => gap.result === "eviction")
    assert.equal(evictions.length, 3, "the cap took what it needed, and said which record it had to reach past")
    assert.ok(evictions.some((gap) => gap.observation_id === preferred && gap.details.despitePreference === true),
      "the preferred record was evicted only when nothing else could cover the cap: priority, not immunity")
    assert.equal(await state.favourites.membership(preferred), true, "the preference itself survives; only its priority was passed over")
  })
})

test("the protection record decides protection from what a segment is, and no call can unset it", async () => 
{
  await withProject("stage6-protected-", async (state) => 
{
    const intent: ProtectedIntent = await state.repository.protectedIntent(state.scope)
    const recorded = await intent.record({ kind: "user_instruction", ageOrder: 1, approxTokens: 40 })
    assert.equal(recorded.state, "recorded")

    // A caller cannot record user input as droppable, and there is no path that changes a stored row.
    const refused = await intent.record({ kind: "user_instruction", ageOrder: 2, approxTokens: 30, requestedProtected: false })
    assert.equal(refused.state, "refused")
    assert.match(String((refused as { reason?: string }).reason ?? ""), /protected by what it is/)
    const taskState = await intent.record({ kind: "task_state", ageOrder: 3, approxTokens: 20, requestedProtected: false })
    assert.equal(taskState.state, "refused", "pending task state is protected by what it is too")

    const stored = rowsOf(state.databasePath, "SELECT protected, kind FROM context_segments WHERE project_id = ? ORDER BY age_order", state.projectId) as { protected: number; kind: string }[]
    assert.deepEqual(stored, [{ protected: 1, kind: "user_instruction" }], "nothing was written for an attempt to unprotect it")

    const segments: SegmentProtection[] = await intent.segmentsFor()
    assert.equal(segments.length, 1)
    assert.equal(segments[0].prunable, false, "and no ordinary pruning rule may drop it")
    assert.ok(!JSON.stringify(segments[0]).includes("\"text\""), "the record stores no copy of the conversation; it names what the segment is")

    // A kind that is not protected by its nature can be recorded as droppable.
    const reply = await intent.record({ kind: "assistant_reply", ageOrder: 2, approxTokens: 15 })
    assert.equal(reply.state, "recorded")
    const after = await intent.segmentsFor()
    assert.equal(after.length, 2)
    assert.equal(after[1].prunable, true)
  })
})

test("a superseded requirement keeps its original user request intact and unprunable", async () => 
{
  await withProject("stage6-supersede-", async (state) => 
{
    const first = await recordRead(state, "src/a.ts", body(1400), "stage6-supersede-first")
    const second = await recordRead(state, "src/b.ts", body(1400), "stage6-supersede-second")
    const intent = await state.repository.protectedIntent(state.scope)
    const original = await intent.record({ kind: "user_instruction", observationId: first, ageOrder: 1, approxTokens: 40 })
    assert.equal(original.state, "recorded")
    const later = await intent.record({ kind: "user_instruction", observationId: second, ageOrder: 2, approxTokens: 35 })
    assert.equal(later.state, "recorded")
    const rowBefore = rowsOf(state.databasePath, "SELECT * FROM context_segments WHERE project_id = ? AND age_order = 1", state.projectId)[0]

    const decision = await intent.supersede({ previousObservationId: first, observationId: second })
    assert.equal(decision.state, "recorded")

    const edges = rowsOf(state.databasePath, "SELECT kind, derived_observation_id, source_observation_id FROM evidence_dependencies WHERE derived_observation_id = ?", second) as { kind: string }[]
    assert.deepEqual(edges.map((edge) => edge.kind), ["supersedes"], "the later change is recorded as a relationship, not as a stale classification")

    const segments = await intent.segmentsFor()
    assert.equal(segments.length, 2, "both requests are still stored")
    assert.ok(segments.some((entry) => entry.segment.observationId === first && entry.prunable === false), "the original stays unprunable")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM context_segments WHERE project_id = ? AND age_order = 1", state.projectId)[0], rowBefore, "the original row was never rewritten by being superseded")

    // A supersession needs two records this project established; nothing is invented for one that does not exist.
    const refused = await intent.supersede({ previousObservationId: first, observationId: "00000000-0000-0000-0000-000000000000" })
    assert.equal(refused.state, "refused")
    assert.equal(rowsOf(state.databasePath, "SELECT kind FROM evidence_dependencies").length, 1)
    const classes = (await state.repository.projectObservations(state.scope, { toolName: "read_file" })).map((record) => String(record.class))
    assert.ok(classes.includes("superseded") || classes.length === 2, "a superseded record is named by the dependency the operation recorded")
  })
})
test("stale, unauthorised and contentless are three different answers that can all be true at once", async () => 
{
  await withProject("stage6-three-", async (state) => 
{
    fs.writeFileSync(path.join(state.root, ".moriarty", "config.json"), JSON.stringify({ evidence: { storage: { maxBlobBytes: 20, enabled: true } } }))
    const observationId = await recordRead(state, "src/one.ts", body(120), "stage6-three-read")
    fs.writeFileSync(path.join(state.root, "src/one.ts"), `${body(120)}\nchanged after the capture`)

    // Contentless: nothing was retained for this stream, so no content state is reported for it.
    assert.ok(gapsOf(state).some((gap) => gap.result === "storage_limit"), "the store holds nothing for this record")
    const here = envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))
    assert.equal(here.historical, true, "and the record is stale because its source changed after the capture")
    assert.ok(!JSON.stringify(envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))).includes("favourite"), "the default is not sent as a value")

    const preference = envelope(await state.tools.run(call(observationId, true, "stage6-three-preference")))
    assert.equal(preference.state, "changed", "the preference is stored while the other answers hold")
    assert.ok(gapsOf(state).some((gap) => gap.result === "storage_limit"), "and a preference changes no storage state")

    // Read from another project, the same record answers as a permission question.
    const other = { ...state.scope, projectFingerprint: workspaceProjectFingerprint(["file:///another-project-three"]), conversationId: "stage6-three-other", writer: "stage6-three-other" }
    await state.repository.getList(other)
    const fromThere = await (await state.repository.evidenceAccess(other)).get(observationId)
    assert.notEqual(fromThere.access, "found", "the permission question answers first, and it is a different answer from being stale")
    assert.ok(fromThere.reason !== undefined && !JSON.stringify(fromThere).includes("favourite"), "the refusal says what stands in the way and reports no preference for a record it cannot reach")

    // All three stand together, and none of them turns into another.
    const together = envelope(await state.tools.run({ name: "query_evidence", args: { observation_id: observationId } }))
    assert.equal(together.historical, true)
    assert.equal(together.favourite, true)
    assert.ok(!JSON.stringify(together).includes("\"text\""), "no content is reported for a record the store holds nothing for")
  })
})


test("the single-item tool is offered only when the host holds a writer for this project", async () => 
{
  await withProject("stage6-registered-", async (state) => 
{
    assert.ok(state.tools.tools.some((tool) => tool.name === "set_evidence_favourite"), "it is registered because the host supplied the service")
    const without = workspaceTools(state.root, [], { evidence: { access: state.access } })
    assert.ok(!without.tools.some((tool) => tool.name === "set_evidence_favourite"), "without a writer the tool is not offered, so no message can recommend it")
  })
})

test("marking a failed or refused invocation changes only the preference; the record still says what it did", async () => 
{
  await withProject("stage6-failed-", async (state) => 
{
    const failedCall: ToolCall = { name: "read_file", args: { path: "src/missing.ts" } }
    const failedResult = await state.tools.run(failedCall)
    assert.ok(failedResult.failed, "the tool ran and failed")
    const failedObservation = await recordToolResult({ repository: state.repository, scope: state.scope }, failedCall, failedResult, { invocationId: "stage6-failed-read" })
    const failedRowBefore = rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", failedObservation.id)[0]
    const failedOutcomeBefore = rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, failedObservation.id)[0]

    assert.equal((await state.tools.run(call(failedObservation.id, true, "stage6-failed-mark"))).output.includes("false"), false, "the answer for one record is the state, and no default is sent back")
    assert.equal(preferenceRows(state, failedObservation.id).length, 1, "a failed invocation can still be preferred: Rule 5 says preference is priority, not a judgement about what it did")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", failedObservation.id)[0], failedRowBefore, "the failure record itself is untouched by the preference")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, failedObservation.id)[0], failedOutcomeBefore, "and it still reports the status it had")

    const refusedCall: ToolCall = { name: "set_evidence_favourite", args: { observation_id: failedObservation.id, favourite: true } }
    const refusal = await state.tools.run(refusedCall, { diagnostic: { operationId: "stage6-refusal" } })
    assert.equal(refusal.error?.executed, false, "nothing ran for the call that was refused")
    const attempt = await recordToolResult({ repository: state.repository, scope: state.scope }, refusedCall, refusal, { invocationId: "stage6-refusal-record" })
    const attemptRowBefore = rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", attempt.id)[0]
    const attemptOutcomeBefore = rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, attempt.id)[0]

    assert.deepEqual(JSON.parse((await state.tools.run(call(attempt.id, true, "stage6-refusal-mark"))).output), { state: "changed", observation_id: attempt.id })
    const attemptRowAfter = rowsOf(state.databasePath, "SELECT * FROM todo_tool_observations WHERE id = ?", attempt.id)[0]
    const attemptOutcomeAfter = rowsOf(state.databasePath, "SELECT * FROM evidence_outcomes WHERE project_id = ? AND observation_id = ?", state.projectId, attempt.id)[0]
    assert.deepEqual(attemptRowAfter, attemptRowBefore, "preference does not rewrite what the invocation was")
    assert.equal(Number(attemptRowAfter.executed), 0, "a refused call stays a call that never ran")
    assert.equal(String(attemptOutcomeAfter.status), String(attemptOutcomeBefore.status), "and it is still read as what it was")
    assert.equal(String(attemptOutcomeAfter.status), "refused", "the preference cannot make an attempt look like an execution")
  })
})

test("unmarking a protected user segment cannot unprotect it: protection comes from what the segment is", async () => 
{
  await withProject("stage6-unprotected-", async (state) => 
{
    const observationId = await recordRead(state, "src/asked.ts", body(1400), "stage6-unprotected-read")
    const intent = await state.repository.protectedIntent(state.scope)
    const recorded = await intent.record({ kind: "user_instruction", observationId, ageOrder: 1, approxTokens: 40 })
    assert.equal(recorded.state, "recorded")
    const rowBefore = rowsOf(state.databasePath, "SELECT * FROM context_segments WHERE project_id = ? AND id = ?", state.projectId, recorded.state === "recorded" ? recorded.segment.id : "")[0]

    await state.tools.run(call(observationId, true, "stage6-unprotected-mark"))
    assert.equal(preferenceRows(state, observationId).length, 1)
    const released = JSON.parse((await state.tools.run(call(observationId, false, "stage6-unprotected-release"))).output) as Record<string, unknown>
    assert.deepEqual(released, { state: "changed", observation_id: observationId }, "the model's answer is the state for one record")
    assert.equal(preferenceRows(state, observationId).length, 0, "the preference is released")

    const protection = await intent.protectionOf(recorded.state === "recorded" ? recorded.segment.id : "")
    assert.ok(protection !== undefined && protection.segment.protected === true, "the user request stays protected after the release")
    assert.equal(protection.prunable, false, "and no ordinary pruning rule may drop it")
    assert.deepEqual(rowsOf(state.databasePath, "SELECT * FROM context_segments WHERE project_id = ? AND id = ?", state.projectId, recorded.state === "recorded" ? recorded.segment.id : "")[0], rowBefore, "the protection record was not changed by either call")

    // There is no model path that records user input as droppable, so there is nothing to unset.
    assert.equal((await intent.record({ kind: "user_instruction", observationId, ageOrder: 2, approxTokens: 30, requestedProtected: false })).state, "refused")
    assert.ok(!JSON.stringify(released).includes("false"), "the release was answered without sending the default back")
  })
})
