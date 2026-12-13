/**
 * Stage 5: explicit stale-to-current resolution (§4.4). Every case runs on a scratch project under /tmp on the
 * production path: the real tool dispatch with `resolve_current_evidence` registered, the real TodoRepository,
 * the validity boundary and dependency index it owns, and the real read-only access service for stored content.
 * A lookup grants nothing. It answers from a verified observation where one already covers the current content,
 * performs one explicit authorized read where none does, and records that read with provenance to the old record.
 * No test deletes or resets a database; every project is fs.mkdtempSync scratch under /tmp.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { isRecordableToolResult, recordToolResult } from "../../extension/chat/tool-evidence"
import type { CurrentEvidenceResolver, ResolveCurrentRequest } from "../../extension/todos/current-resolution"
import { MAX_AMBIGUOUS_CANDIDATES } from "../../extension/todos/current-resolution"
import type { ObservedSourceReference } from "../../extension/todos/evidence"
import { observedSourceReferences } from "../../extension/todos/evidence"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository,workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage,resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import type { EvidenceAccess } from "../../extension/todos/types"
import { withEvidenceTools } from "../../extension/tools/evidence"
import { fingerprintContent } from "../../extension/tools/fingerprint"
import { patchedText, planLineEdits } from "../../extension/tools/line-edit"
import type { FileOpsSink } from "../../extension/tools/more"
import type { ToolCall } from "../../extension/tools/protocol"
import { WorkspaceView } from "../../extension/tools/view"
import type { EditSink, WorkspaceTools } from "../../extension/tools/workspace"
import { workspaceTools } from "../../extension/tools/workspace"

interface Stage5 {
  root: string
  databasePath: string
  projectId: string
  repository: TodoRepository
  access: EvidenceAccess
  resolver: CurrentEvidenceResolver
  tools: WorkspaceTools
  scope: { projectFingerprint: string; conversationId: string; writer: string }
  /** Documents open in the editor, so a buffer reference is judged against that buffer. */
  open: Map<string, { text: string; version?: number }>
  /** Authoritative reads the boundary made for this project, so "no second read" is a measured fact. */
  reads: { count: number }
}

type Options = {
  roots?: string[]
  /** The team's rules, reported by the view: a path they keep is refused before anything is read. */
  blocked?: string[]
  limits?: Record<string, number>
  /** Stands in for a source that changes between two reads through the same boundary. */
  read?: (canonical: string) => Promise<string | undefined>
}

const rowsOf = (file: string, sql: string, ...values: unknown[]): Record<string, unknown>[] => 
{
  const database = new BetterSqlite(file, { fileMustExist: true })
  try 
{
    return database.prepare(sql).all(...values) as Record<string, unknown>[]
  }
 finally 
{
    database.close()
  }
}

const countOf = (file: string, sql: string, ...values: unknown[]): number =>
  Number((rowsOf(file, sql, ...values)[0] as { n: number }).n)

const recordedReads = (project: Stage5, toolName = "resolve_current_evidence"): number =>
  countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ? AND tool_name = ?", project.projectId, toolName)

const eventsFor = (project: Stage5, key: string, operation: string): Record<string, unknown>[] =>
  rowsOf(project.databasePath, "SELECT operation, arguments_json, outcome FROM evidence_access_events WHERE project_id = ? AND observation_id = ? AND operation = ?", project.projectId, key, operation)

/** The write sink the dispatch acts through, on the scratch project itself. */
const writes = (): EditSink & Partial<FileOpsSink> => ({
  mode: "apply",
  async edit() 
{
 return { ok: false, message: "exact-text editing is not used by this stage" } 
},
  async create(file, content) 
{
    fs.writeFileSync(file, content)
    return { ok: true, message: "created", contentHash: await fingerprintContent(content), contentSource: "disk" }
  },
  async editLines(file, request) 
{
    const text = fs.readFileSync(file, "utf8")
    const patched = patchedText(text, await planLineEdits(text, request))
    fs.writeFileSync(file, patched)
    return { ok: true, message: "applied", contentHash: await fingerprintContent(patched), contentSource: "disk" }
  },
  async move(from, to) 
{
    fs.renameSync(from, to)
    return { ok: true, message: "moved", contentHash: await fingerprintContent(fs.readFileSync(to, "utf8")), contentSource: "disk" }
  },
  async remove(file) 
{
    fs.rmSync(file, { force: true })
    return { ok: true, message: "removed" }
  }
})

const withProject = async (prefix: string, run: (project: Stage5) => Promise<void>, options: Options = {}): Promise<void> => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(directory, "project")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const name = prefix.replace(/[^a-z]/g, "").slice(0, 24)
  const open = new Map<string, { text: string; version?: number }>()
  const reads = { count: 0 }
  const roots = options.roots ?? [root]
  // With a reader the boundary answers through it; without one it reads the saved file itself, so a gone file is
  // still decided as invalid rather than as unreadable.
  const readText = options.read === undefined ? undefined : async (canonical: string) => 
{
    reads.count += 1
    return options.read?.(canonical)
  }
  const repository = new TodoRepository(databasePath, { ...DEFAULT_EVIDENCE_STORAGE_LIMITS, ...(options.limits ?? {}) }, () => roots, {
    openDocument: (absolute) => open.get(absolute),
    ...(readText === undefined ? {} : { readText })
  })
  const view = new WorkspaceView(root, [], undefined, options.blocked ?? [])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${roots[0]}`]), conversationId: name, writer: name }
  try 
{
    await repository.initialize()
    await repository.getList(scope)
    const access = await repository.evidenceAccess(scope)
    const resolver = await repository.currentResolution(scope, { refused: (absolute) => view.refusal(absolute) })
    await run({
      root, databasePath, projectId: (rowsOf(databasePath, "SELECT id FROM todo_projects")[0] as { id: string }).id,
      repository, access, resolver, scope, open, reads,
      tools: withEvidenceTools(workspaceTools(root, [], { edits: writes(), git: false, instructions: false }), access, resolver)
    })
  }
 finally 
{
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/** Records one result the way the chat hook records it, from what the tool actually produced. */
const recordFor = async (project: Stage5, call: ToolCall, result: { output: string }, requestId: string): Promise<string> => 
{
  const observation = await project.repository.recordToolObservation(project.scope, {
    toolName: call.name,
    arguments: Object.fromEntries(Object.entries(call.args).map(([key, value]) => [key, String(value)])),
    output: result.output,
    evidenceOutput: result.output,
    failed: false,
    requestId,
    sources: observedSourceReferences({ name: call.name, args: call.args, output: result.output, failed: false })
  })
  return observation.id
}

const recordResult = async (project: Stage5, call: ToolCall, requestId: string): Promise<string> => 
{
  const result = await project.tools.run(call)
  assert.ok(!result.failed, result.output)
  return recordFor(project, call, result, requestId)
}

/** Records an observation for the references a tool named, without running a tool that cannot read them. */
const recordReference = async (project: Stage5, requestId: string, toolName: string, output: string, sources: ObservedSourceReference[]): Promise<string> => 
{
  const observation = await project.repository.recordToolObservation(project.scope, { toolName, arguments: { path: sources[0]?.path ?? "" }, output, evidenceOutput: output, failed: false, requestId, sources })
  return observation.id
}

/** One lookup through the registered tool, with what it answered and how many reads it took. */
const lookup = async (project: Stage5, request: ResolveCurrentRequest): Promise<Record<string, unknown>> => 
{
  const before = project.reads.count
  const result = await project.tools.run({ name: "resolve_current_evidence", args: Object.fromEntries(Object.entries(request).map(([key, value]) => [key === "observationId" ? "observation_id" : key === "contentHash" ? "content_hash" : key === "startLine" ? "start_line" : key === "endLine" ? "end_line" : key, value])) })
  assert.ok(!result.failed, result.output)
  return { ...(JSON.parse(result.output) as Record<string, unknown>), summary: result.summary, calls: project.reads.count - before }
}

test("four reads of one old version then an edit resolve every old UUID to the same independently verified current source version", async () => 
{
  await withProject("stage5-four-reads-", async (project) => 
{
    const before = "export const four = 1\n"
    const after = "export const four = 2\n"
    const file = "src/four.ts"
    fs.writeFileSync(path.join(project.root, file), before)
    const ids: string[] = []
    for (let read = 0; read < 4; read += 1) 
{
      ids.push(await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, `four-read-${read}`))
    }

    const call = { name: "edit_lines", args: { path: file, expected_hash: await fingerprintContent(before), edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["export const four = 2"] }] } }
    const edited = await project.tools.run(call)
    assert.ok(!edited.failed, edited.output)
    const editId = await recordFor(project, call, edited, "four-edit")

    for (const id of ids) 
{
      const answer = await lookup(project, { observationId: id })
      assert.equal(answer.state, "current", `${id} is stale for the current state but stays history`)
      assert.equal(answer.observation_id, editId, "every old UUID resolves to the same current source version")
      assert.equal(answer.content_hash, await fingerprintContent(after), "the hash is what the boundary read now, not what was recorded")
      assert.equal(answer.answered_from, "recorded_observation", "a verified record already covered this content, so no read was repeated")
    }
    assert.equal(recordedReads(project), 0, "the lookups invented no new version")
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ? AND tool_name = 'read_file'", project.projectId), 4, "nothing was pruned to make the answer")
  })
})

test("a deleted source returns no replacement", async () => 
{
  await withProject("stage5-deleted-", async (project) => 
{
    const text = "export const gone = 1\n"
    const file = "src/gone.ts"
    fs.writeFileSync(path.join(project.root, file), text)
    const id = await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, "gone-read")
    // Another file holds the same content. It is not this source and must never be offered in its place.
    fs.writeFileSync(path.join(project.root, "src/unrelated.ts"), text)
    fs.rmSync(path.join(project.root, file))
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "deleted")
    assert.equal(answer.previous_observation_id, id)
    assert.equal(answer.content_hash, undefined, "a deleted record carries no hash")
    assert.equal(answer.path, undefined, "and no path, because there is no current location for it")
    assert.ok(!(String(answer.reason ?? "").includes("unrelated")), "no unrelated file is named in its place")
    assert.equal(recordedReads(project), 0, "nothing was read to answer for a gone source")
  })
})

test("a renamed source resolves through its recorded link, not by hash guessing", async () => 
{
  await withProject("stage5-renamed-", async (project) => 
{
    const from = "src/before.ts"
    const to = "src/after.ts"
    const text = "export const renamed = 1\n"
    fs.writeFileSync(path.join(project.root, from), text)
    const read = await recordResult(project, { name: "read_file", args: { path: from, start_line: 1, end_line: 1 } }, "rename-read")
    const call = { name: "move_file", args: { from, to } }
    const moved = await project.tools.run(call)
    assert.ok(!moved.failed, moved.output)
    const moveId = await recordFor(project, call, moved, "rename-op")
    assert.ok(rowsOf(project.databasePath, "SELECT role FROM observation_source WHERE observation_id = ?", moveId).some((row) => row.role === "moved_to"), "the operation recorded the pair it named")

    const answer = await lookup(project, { observationId: read })
    assert.equal(answer.state, "moved", "the link the operation recorded is the only evidence of where it went")
    assert.equal(answer.path, to)
    assert.equal(answer.link, "recorded_move")
    assert.equal(answer.content_hash, undefined, "a move reports the location, not a fingerprint it did not verify")
    assert.ok(project.repository.dependencyIndex().recordedLinks(from).length === 1, "the link is what an operation established")
    assert.equal(recordedReads(project), 0, "no file with matching content was searched for")
    // A rename the host reported, with no operation-recorded pair, is followed as an event. The successor
    // is only reported when it can be verified, so the file has to be there.
    const lone = "src/lone.ts"
    const linked = "src/where-the-event-says.ts"
    fs.writeFileSync(path.join(project.root, lone), text)
    const eventOnly = await recordReference(project, "event-read", "read_file", `read ${lone}`, [{ path: lone, role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }])
    fs.renameSync(path.join(project.root, lone), path.join(project.root, linked))
    const reported = project.repository.dependencyIndex().noteEvent({ path: linked, reason: "rename", origin: "recorded_operation", from: lone })
    assert.ok(reported.event !== undefined, `the rename the host reported was recorded: ${reported.reason ?? ""}`)
    const throughEvent = await lookup(project, { observationId: eventOnly })
    assert.equal(throughEvent.state, "moved")
    assert.equal(throughEvent.path, linked, "the verified successor path, not a guess from matching content")
    assert.equal(throughEvent.link, "rename_event", "the link came from what the host reported, not from matching content")
  })
})

test("two identical-content files with the same old hash are ambiguous without path identity", async () => 
{
  await withProject("stage5-identical-", async (project) => 
{
    const text = "export const shared = 1\n"
    const hash = await fingerprintContent(text)
    for (const file of ["src/one.ts", "src/two.ts"]) fs.writeFileSync(path.join(project.root, file), text)
    for (const [index, file] of ["src/one.ts", "src/two.ts"].entries()) 
{
      await recordReference(project, `identical-${index}`, "read_file", `read ${file}`, [{ path: file, role: "read", observedVersion: "disk", contentHash: hash }])
    }
    const ambiguous = await lookup(project, { contentHash: hash })
    assert.equal(ambiguous.state, "ambiguous", "content alone never chooses a file")
    assert.equal((ambiguous.candidates as string[]).length, 2)
    const picked = await lookup(project, { contentHash: hash, path: "src/one.ts" })
    assert.equal(picked.state, "unchanged", "with the file named, that record is judged against its own source")
    assert.ok(picked.observation_id !== undefined)
    assert.equal(recordedReads(project), 0, "no read was performed to guess between the two")
  })
})

test("an evicted or stale-index record answers history_unavailable/unknown, never a current claim", async () => 
{
  await withProject("stage5-evicted-", async (project) => 
{
    // The project's own policy file is what evicts bytes. A smaller character budget on the repository only
    // shortens the presentation copy, so it could not make this claim.
    fs.mkdirSync(path.join(project.root, ".moriarty"), { recursive: true })
    fs.writeFileSync(path.join(project.root, ".moriarty", "config.json"), JSON.stringify({ evidence: { storage: { maxProjectBytes: 400, maxBlobBytes: 10_000, enabled: true } } }))
    const file = "src/big.ts"
    fs.writeFileSync(path.join(project.root, file), "x".repeat(600))
    const id = await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, "big-read")
    fs.writeFileSync(path.join(project.root, file), "y".repeat(300))
    await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, "big-read-2")
    assert.equal((await project.access.get(id)).completeness?.stored, "evicted", "the record is still listed after eviction")
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "history_unavailable", "content the store can no longer serve cannot be answered as current")
    assert.ok(String(answer.reason).includes("evicted"), String(answer.reason))
    assert.equal(answer.content_hash, undefined, "no current hash is offered for history the store cannot serve")

    // A file the tools could read but this project never recorded is a hint, not a lineage.
    fs.writeFileSync(path.join(project.root, "src/unrecorded.ts"), "export const never = 1\n")
    const hint = await lookup(project, { contentHash: await fingerprintContent("export const never = 1\n") })
    assert.equal(hint.state, "not_found", "nothing was recorded for that content, so nothing can be resolved from it")
    assert.ok(!(String(hint.reason ?? "").includes("unrecorded")), `a lookup that cannot read a path names nothing: ${String(hint.reason)}`)

    // A row recorded without its own fingerprint gets no invented one.
    const hit = await recordReference(project, "hit-read", "grep", "one hit in src/hit.ts", [{ path: "src/hit.ts", role: "read", observedVersion: "disk" }])
    const staleIndex = await lookup(project, { observationId: hit })
    assert.equal(staleIndex.state, "unknown", "the lookup says what it cannot decide instead of guessing")
    assert.equal(staleIndex.content_hash, undefined)
    assert.equal(recordedReads(project), 0, "the resolver stored nothing for this lookup")
  })
})

test("cross-project and unauthorized lookups are refused without naming candidates", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stage5-cross-project-"))
  const home = path.join(directory, "project")
  const other = path.join(directory, "other")
  for (const folder of [home, other]) fs.mkdirSync(path.join(folder, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: home }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const text = "export const across = 1\n"
  fs.writeFileSync(path.join(home, "src", "across.ts"), text)
  fs.writeFileSync(path.join(other, "src", "outside.ts"), text)
  const hash = await fingerprintContent(text)
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [home])
  const inside = { projectFingerprint: workspaceProjectFingerprint([`file://${home}`]), conversationId: "stage5inside", writer: "stage5inside" }
  const foreign = { projectFingerprint: workspaceProjectFingerprint([`file://${other}`]), conversationId: "stage5foreign", writer: "stage5foreign" }
  try 
{
    await repository.initialize()
    await repository.getList(inside)
    await repository.getList(foreign)
    const id = (await repository.recordToolObservation(inside, { toolName: "read_file", arguments: { path: "src/across.ts" }, output: `read ${text}`, evidenceOutput: text, failed: false, requestId: "cross-read", sources: [{ path: "src/across.ts", role: "read", observedVersion: "disk", contentHash: hash }] })).id
    const outsider = await repository.currentResolution(foreign)
    const denied = JSON.parse((await withEvidenceTools(workspaceTools(other), await repository.evidenceAccess(foreign), outsider).run({ name: "resolve_current_evidence", args: { observation_id: id } })).output) as Record<string, unknown>
    assert.equal(denied.state, "permission_denied", "a known record id is lineage, not permission")
    assert.ok(!(String(denied.reason).includes("across.ts")), `the refusal names nothing it cannot read: ${String(denied.reason)}`)
    assert.equal(denied.content_hash, undefined)

    // An observation recorded for a path outside the roots this caller was given.
    const outsideId = (await repository.recordToolObservation(inside, { toolName: "read_file", arguments: { path: `${other}/src/outside.ts` }, output: `read ${text}`, evidenceOutput: text, failed: false, requestId: "outside-read", sources: [{ path: `${other}/src/outside.ts`, role: "read", observedVersion: "disk", contentHash: hash }] })).id
    const scoped = await repository.currentResolution(inside)
    const insideAnswer = JSON.parse((await withEvidenceTools(workspaceTools(home), await repository.evidenceAccess(inside), scoped).run({ name: "resolve_current_evidence", args: { observation_id: outsideId } })).output) as Record<string, unknown>
    assert.equal(insideAnswer.state, "permission_denied")
    assert.ok(!(String(insideAnswer.reason).includes("outside.ts")), `no restricted candidate is named: ${String(insideAnswer.reason)}`)
  }
 finally 
{
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("unsaved editor changes resolve against the buffer for a buffer observation and against disk once the buffer closes", async () => 
{
  await withProject("stage5-buffer-", async (project) => 
{
    const file = "src/buffer.ts"
    const saved = "export const buffer = 1\n"
    const unsaved = `${saved}// only the open document has this\n`
    fs.writeFileSync(path.join(project.root, file), saved)
    const absolute = path.join(project.root, file)
    project.open.set(absolute, { text: unsaved, version: 7 })
    const bufferHash = await fingerprintContent(unsaved)
    const savedHash = await fingerprintContent(saved)
    const id = await recordReference(project, "buffer-read", "read_file", `read ${file}`, [{ path: file, role: "read", observedVersion: "buffer", contentHash: bufferHash, editorVersion: 7 }])

    const whileOpen = await lookup(project, { observationId: id })
    assert.equal(whileOpen.state, "unchanged", "while the buffer is open this lookup answers against that buffer")
    assert.equal(whileOpen.content_hash, bufferHash)
    assert.equal(whileOpen.verified_against, "buffer")

    project.open.delete(absolute)
    const closed = await lookup(project, { observationId: id })
    assert.equal(closed.state, "current", "once the buffer closes the saved file decides, and a closed buffer is not trusted")
    assert.equal(closed.content_hash, savedHash)
    assert.equal(closed.verified_against, "disk")
    assert.equal(recordedReads(project), 1, "the lookup that could not trust its record performed one read and stored it")
  })
})

test("concurrent modification during a lookup returns race/stale, not a current hash", async () => 
{
  const seen = { calls: 0 }
  const recorded = "export const raced = 1\n"
  await withProject("stage5-race-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src/raced.ts"), recorded)
    const id = await recordReference(project, "race-read", "read_file", "read src/raced.ts", [{ path: "src/raced.ts", role: "read", observedVersion: "disk", contentHash: await fingerprintContent(recorded) }])
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "unknown", "the source moved while this lookup was reading it")
    assert.ok(String(answer.reason).includes("race"), String(answer.reason))
    assert.equal(answer.content_hash, undefined, "a raced lookup makes no current claim")
    assert.equal(recordedReads(project), 0, "nothing was stored for a version that was already gone")
    assert.ok((answer.calls as number) >= 2, "the lookup read the source, then read it again for the race")
  }, {
    read: async () => 
{
      seen.calls += 1
      return `export const raced = ${seen.calls + 1}\n`
    }
  })
})

test("when no current observation exists, the resolver creates one authorized read and records the provenance link", async () => 
{
  await withProject("stage5-provenance-", async (project) => 
{
    const file = "src/first.ts"
    fs.writeFileSync(path.join(project.root, file), "export const first = 1\n")
    const old = await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, "provenance-read")
    const recordedHash = (rowsOf(project.databasePath, "SELECT content_hash AS hash FROM observation_source WHERE observation_id = ?", old)[0] as { hash: string }).hash
    fs.writeFileSync(path.join(project.root, file), "export const first = 2\n")

    const answer = await lookup(project, { observationId: old })
    assert.equal(answer.state, "current")
    assert.equal(answer.answered_from, "explicit_read_at_lookup_time", "the answer says where the information came from")
    assert.equal(recordedReads(project), 1, "exactly one read was stored for this lookup")
    const newId = String(answer.observation_id)
    const edges = project.repository.dependencyIndex().edgesFor(newId)
    assert.equal(edges.length, 1, "the new observation records its provenance to the old record")
    assert.equal(edges[0].kind, "supersedes")
    assert.equal(edges[0].sourceObservationId, old)
    assert.equal((rowsOf(project.databasePath, "SELECT content_hash AS hash FROM observation_source WHERE observation_id = ?", old)[0] as { hash: string }).hash, recordedHash, "the historical row was not rewritten")

    const event = eventsFor(project, old, "resolve_current")
    assert.equal(event.length, 1, "the lookup is recorded as one access event with its arguments and outcome")
    assert.deepEqual(JSON.parse(String(event[0].arguments_json)), { observation_id: old })
    assert.equal(event[0].outcome, "current")

    const again = await lookup(project, { observationId: old })
    assert.equal(again.observation_id, newId)
    assert.equal(recordedReads(project), 1, "a repeat answers from what was already recorded")
    assert.equal(eventsFor(project, old, "resolve_current").length, 2, "the repeat is still recorded as its own event")
  })
})

test("the old hash never appears as newly authorized current, and the invalidation projection never contains the new hash while an explicit lookup does", async () => 
{
  await withProject("stage5-notice-", async (project) => 
{
    const file = "src/notice.ts"
    const old = "export const notice = 1\n"
    fs.writeFileSync(path.join(project.root, file), old)
    const id = await recordResult(project, { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }, "notice-read")
    fs.writeFileSync(path.join(project.root, file), "export const notice = 2\n")
    const currentHash = await fingerprintContent("export const notice = 2\n")

    const classified = await project.repository.sourceValidity().classifyRecord([{ path: file, role: "read", observedVersion: "disk", contentHash: await fingerprintContent(old) }], id)
    const notice = classified.references[0].notice
    assert.ok(notice !== undefined, "the stale record can be rendered as a notice")
    assert.equal(notice?.originalHash, await fingerprintContent(old), "the notice carries the hash as it was observed")
    assert.ok(!JSON.stringify(notice).includes(currentHash), `an automatic invalidation must not carry a current hash: ${JSON.stringify(notice)}`)

    const explicit = await lookup(project, { observationId: id })
    assert.equal(explicit.content_hash, currentHash, "only the explicit, authorized lookup carries the verified current hash")
    assert.ok(String(explicit.summary).includes("resolve_current_evidence"), String(explicit.summary))
  })
})

test("a direct lookup returns the requested small current range in one response, avoiding a second tool call", async () => 
{
  const text = "line one\nline two\nline three\nline four\n"
  await withProject("stage5-range-", async (project) => 
{
    const file = "src/ranged.ts"
    fs.writeFileSync(path.join(project.root, file), text)
    const id = await recordReference(project, "range-read", "read_file", text, [{ path: file, role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }])
    const answer = await lookup(project, { observationId: id, startLine: 2, endLine: 3 })
    assert.ok(answer.range !== undefined, "the range asked for came back in the same response")
    assert.ok(!(String((answer.range as Record<string, unknown>).text).includes("line one")), "only the lines asked for are served")
    assert.equal(String((answer.range as Record<string, unknown>).text), String((await project.access.range(id, { startLine: 2, endLine: 3 })).text), "the range was served from stored content, not by reading the file again")
    assert.equal(recordedReads(project), 0, "no second tool call and no second observation")
  }, { read: async () => text })
})

test("a lookup against an observation whose tool was run_command answers not_applicable with a suggested operation", async () => 
{
  await withProject("stage5-command-", async (project) => 
{
    const id = await recordReference(project, "command-read", "run_command", "3 assertions passed", [])
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "not_applicable")
    assert.ok(String(answer.suggested_operation).includes("run the command again"), String(answer.suggested_operation))
    assert.equal(recordedReads(project), 0, "nothing here reruns a side-effecting command")
  })
})

test("a hash that resolves to a team-blocked path is refused without naming candidates", async () => 
{
  await withProject("stage5-blocked-", async (project) => 
{
    const text = "export const blocked = 1\n"
    fs.mkdirSync(path.join(project.root, "secret"), { recursive: true })
    fs.writeFileSync(path.join(project.root, "secret", "hidden.ts"), text)
    const id = await recordReference(project, "blocked-read", "read_file", "read secret/hidden.ts", [{ path: "secret/hidden.ts", role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }])
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "permission_denied")
    assert.ok(!(String(answer.reason).includes("hidden")), `the refusal names no restricted candidate: ${String(answer.reason)}`)
  }, { blocked: ["**/secret/**"] })
})

test("a lookup for a file inside .git is refused before any content is read", async () => 
{
  await withProject("stage5-git-", async (project) => 
{
    const text = "[remote]\nsecret = yes\n"
    fs.mkdirSync(path.join(project.root, ".git"), { recursive: true })
    fs.writeFileSync(path.join(project.root, ".git", "config"), text)
    const id = await recordReference(project, "git-read", "read_file", "read .git/config", [{ path: ".git/config", role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }])
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "permission_denied")
    assert.ok(!(String(answer.reason).includes("config")), `nothing under .git is named: ${String(answer.reason)}`)
    assert.equal(recordedReads(project), 0, "the lookup was refused before the read, not after it")
  })
})

test("a stale index row whose file changed twice during the call answers race with nothing stored", async () => 
{
  const seen = { calls: 0 }
  await withProject("stage5-twice-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src/twice.ts"), "export const twice = 1\n")
    const id = await recordReference(project, "twice-read", "read_file", "read src/twice.ts", [{ path: "src/twice.ts", role: "read", observedVersion: "disk", contentHash: await fingerprintContent("export const twice = 1\n") }])
    const answer = await lookup(project, { observationId: id })
    assert.equal(answer.state, "unknown")
    assert.ok(String(answer.reason).includes("race"), String(answer.reason))
    assert.equal(answer.content_hash, undefined, "no version of a source that moved twice is claimed as current")
    assert.equal(recordedReads(project), 0, "nothing is stored for content the lookup could not hold still")
    assert.ok((answer.calls as number) >= 2, "the second read is the retry that proved the source had moved twice")
  }, {
    read: async () => 
{
      seen.calls += 1
      return `export const twice = ${seen.calls + 1}\n`
    }
  })
})

test("a candidate list longer than the bound is returned as a bound, never as the whole set", async () => 
{
  await withProject("stage5-bound-", async (project) => 
{
    const text = "export const many = 1\n"
    const hash = await fingerprintContent(text)
    for (let index = 0; index < 12; index += 1) 
{
      const file = `src/many${index}.ts`
      fs.writeFileSync(path.join(project.root, file), text)
      await recordReference(project, `many-${index}`, "read_file", `read ${file}`, [{ path: file, role: "read", observedVersion: "disk", contentHash: hash }])
    }
    const answer = await lookup(project, { contentHash: hash })
    assert.equal(answer.state, "ambiguous")
    assert.equal((answer.candidates as string[]).length, MAX_AMBIGUOUS_CANDIDATES, "the list is bounded at the bound")
    assert.ok(String(answer.summary).includes("not the whole set"), String(answer.summary))
  })
})

test("an invocation-id alias pointing at another project is refused without naming candidates", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stage5-alias-"))
  const home = path.join(directory, "project")
  const other = path.join(directory, "other")
  for (const folder of [home, other]) fs.mkdirSync(path.join(folder, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: home }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const text = "export const aliased = 1\n"
  fs.writeFileSync(path.join(home, "src", "aliased.ts"), text)
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [home])
  const inside = { projectFingerprint: workspaceProjectFingerprint([`file://${home}`]), conversationId: "stage5aliasinside", writer: "stage5aliasinside" }
  const foreign = { projectFingerprint: workspaceProjectFingerprint([`file://${other}`]), conversationId: "stage5aliasforeign", writer: "stage5aliasforeign" }
  try 
{
    await repository.initialize()
    await repository.getList(inside)
    await repository.getList(foreign)
    await repository.recordToolObservation(inside, { toolName: "read_file", arguments: { path: "src/aliased.ts" }, output: `read ${text}`, evidenceOutput: text, failed: false, requestId: "alias-request", sources: [{ path: "src/aliased.ts", role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }] })
    const answer = JSON.parse((await withEvidenceTools(workspaceTools(other), await repository.evidenceAccess(foreign), await repository.currentResolution(foreign)).run({ name: "resolve_current_evidence", args: { observation_id: "alias-request" } })).output) as Record<string, unknown>
    assert.equal(answer.state, "permission_denied", "an alias is a record identity, not a right to read another project's record")
    assert.ok(!(String(answer.reason).includes(home)), `the refusal names nothing it cannot read: ${String(answer.reason)}`)
  }
 finally 
{
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("the hook declines a lookup as evidence content, so it writes only its own access event and the one read it stored", async () => 
{
  await withProject("stage5-decline-", async (project) => 
{
    const file = "src/declined.ts"
    fs.writeFileSync(path.join(project.root, file), "export const declined = 1\n")
    const read: ToolCall = { name: "read_file", args: { path: file, start_line: 1, end_line: 1 } }
    const produced = await project.tools.run(read)
    assert.ok(!produced.failed, produced.output)
    const recorded = await recordToolResult({ repository: project.repository, scope: project.scope }, read, produced, { invocationId: "stage5-decline-read" })

    fs.writeFileSync(path.join(project.root, file), "export const declined = 2\n")
    const call: ToolCall = { name: "resolve_current_evidence", args: { observation_id: recorded.id } }
    const answer = await project.tools.run(call)
    assert.ok(!answer.failed, answer.output)
    assert.equal(JSON.parse(answer.output).state, "current", "the lookup performed and stored the one read nothing else covered")

    assert.equal(isRecordableToolResult(call, answer), false, "so its own text is not kept as model-visible evidence content (§4.3)")
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations"), 2, "two records only: the read the model made and the one read this lookup performed")
    assert.equal(eventsFor(project, recorded.id, "resolve_current").length, 1, "the lookup is written as one access event with its arguments and outcome")

    const again = await project.tools.run(call)
    assert.equal(JSON.parse(again.output).answered_from, "recorded_observation", "a repeat answers from the record this lookup already stored, not by reading again")
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations"), 2, "and the repeat stores no second version")
    assert.equal(eventsFor(project, recorded.id, "resolve_current").length, 2, "the repeat is still recorded as its own event")
  })
})

test("a path this project may read but never recorded answers not_found, while a path it is not permitted to see stays permission_denied", async () => 
{
  await withProject("stage5-unrecorded-", async (project) => 
{
    const known = "src/known.ts"
    fs.writeFileSync(path.join(project.root, known), "export const known = 1\n")
    fs.mkdirSync(path.join(project.root, "secret"), { recursive: true })
    fs.writeFileSync(path.join(project.root, "secret", "hidden.ts"), "export const hidden = 1\n")
    const id = await recordReference(project, "unrecorded-read", "read_file", `read ${known}`, [{ path: known, role: "read", observedVersion: "disk", contentHash: await fingerprintContent("export const known = 1\n") }])

    const missing = await lookup(project, { observationId: id, path: "src/other.ts" })
    assert.equal(missing.state, "not_found", "the project may read that path, but nothing was recorded for it, so there is no version of it to resolve")
    assert.ok(!(String(missing.reason).includes("hidden")), `the lookup names nothing the caller cannot see: ${String(missing.reason)}`)

    const kept = await lookup(project, { observationId: id, path: "secret/hidden.ts" })
    assert.equal(kept.state, "permission_denied", "a path the rules keep is still refused, not reported as missing history")
    assert.ok(!(String(kept.reason).includes("hidden")), `the refusal names no restricted candidate: ${String(kept.reason)}`)
    assert.equal(recordedReads(project), 0, "neither answer read or stored anything")
  }, { blocked: ["**/secret/**"] })
})

test("Stage 11: dispatch follows current state — reuse what is stored, acquire when the source changed, and judge an open buffer through the boundary", async () => 
{
  await withProject("stage11-dispatch-", async (project) => 
{
    const file = "src/dispatch.ts"
    const text = "one\ntwo\nthree\n"
    fs.writeFileSync(path.join(project.root, file), text)
    const read = { name: "read_file", args: { path: file } }
    const readResult = await project.tools.run(read)
    const stored = await recordFor(project, read, readResult, "stage11-dispatch-read")
    assert.equal((await project.access.planRetrieval({ observationIds: [stored] })).action, "reuse", "the recorded content already answers the request, so nothing is re-run")

    // The source changed: what was recorded is no longer current state, so the honest answer is one fresh read.
    fs.writeFileSync(path.join(project.root, file), "one\ntwo\nthree\nfour\n")
    assert.equal((await project.access.planRetrieval({ observationIds: [stored], wantsCurrent: true })).action, "acquire", "current state is required, not a reconstruction from history")

    // An unsaved buffer is judged through the boundary: while it is open, its text is the current state.
    const absolute = path.join(project.root, file)
    const bufferText = `${text}buffer-only line\n`
    project.open.set(absolute, { text: bufferText, version: 4 })
    const bufferRecord = await recordReference(project, "stage11-dispatch-buffer", "read_file", "1: one\n2: two\n3: three\n4: buffer-only line", [{ path: file, role: "read", observedVersion: "buffer", contentHash: await fingerprintContent(bufferText) }])
    assert.equal(await project.access.matchesCurrentSource(bufferRecord), true, "the buffer reference matches the open document")
    assert.equal((await project.access.planRetrieval({ observationIds: [bufferRecord], wantsCurrent: true })).action, "reuse", "the buffer itself answers it, so no fresh read is asked for")
    project.open.delete(absolute)
    assert.equal(await project.access.matchesCurrentSource(bufferRecord), false, "once the buffer is gone the same record is historical")

    // A path that no longer exists is reported as such: nothing stored here stands for current state.
    fs.rmSync(path.join(project.root, file))
    assert.equal((await project.access.planRetrieval({ observationIds: [stored], wantsCurrent: true })).action, "acquire", "the source is gone, so the answer cannot be a claim about current state")
  })
})

test("Stage 11 dispatch names each current-state case through the existing boundary, including a reported rename", async () => 
{
  await withProject("stage11-cases-", async (project) => 
{
    const file = "src/before.ts"
    const text = "one\ntwo\n"
    fs.writeFileSync(path.join(project.root, file), text)
    const stored = await recordReference(project, "stage11-cases-read", "read_file", "1: one\n2: two\n", [{ path: file, role: "read", observedVersion: "disk", contentHash: await fingerprintContent(text) }])
    assert.equal((await project.access.freshnessOf(stored)).class, "current", "while the source matches what was recorded, the record is current")

    fs.writeFileSync(path.join(project.root, file), "one\ntwo\nchanged\n")
    const modified = await project.access.freshnessOf(stored)
    assert.equal(modified.class, "stale", "the record stays history; only its currency changes")
    assert.equal(modified.reason, "source_modified")

    // A rename is followed as the identity the host named, not as content that happens to match.
    const moved = "src/after.ts"
    fs.renameSync(path.join(project.root, file), path.join(project.root, moved))
    const index = project.repository.dependencyIndex()
    const reported = index.noteEvent({ path: moved, reason: "rename", origin: "recorded_operation", from: file })
    assert.ok(reported.event !== undefined, `the rename the host reported was recorded: ${reported.reason ?? ""}`)
    assert.equal(index.renamesFrom(file), moved, "the pair an operation named is the link the dispatch follows")
    const renamed = await project.access.freshnessOf(stored)
    assert.equal(renamed.class, "stale", "the path this record names is gone, so nothing here can be called current state")
    assert.equal(renamed.reason, "source_deleted")
    assert.equal((await project.access.planRetrieval({ observationIds: [stored], wantsCurrent: true })).action, "acquire", "current state needs one fresh authorized read, not a reconstruction from history")

    fs.rmSync(path.join(project.root, moved))
    const gone = await project.access.freshnessOf(stored)
    assert.equal(gone.reason, "source_deleted")
    assert.equal((await project.access.planRetrieval({ observationIds: [stored], wantsCurrent: true })).action, "acquire", "a source that is gone cannot be called current from history")
  })
})

test("a source the boundary cannot read is reported as unknown and never as current", async () => 
{
  await withProject("stage11-unreadable-", async (project) => 
{
    const file = "src/unreadable.ts"
    fs.writeFileSync(path.join(project.root, file), "one\ntwo\n")
    const stored = await recordReference(project, "stage11-unreadable-read", "read_file", "1: one\n2: two\n", [{ path: file, role: "read", observedVersion: "disk", contentHash: await fingerprintContent("one\ntwo\n") }])
    const summary = await project.access.lookupSummary(file, 0, [])
    assert.equal(summary.items[0].validity, "unknown", "unreadable is not a state the dispatch may invent (Rule 6)")
    assert.ok(String(summary.items[0].validityDetail ?? "").includes("could not be read"), "the answer says what it could not decide")
    assert.equal((await project.access.freshnessOf(stored)).class, "unknown")
    assert.equal((await project.access.planRetrieval({ observationIds: [stored], wantsCurrent: true })).action, "acquire")
  }, { read: async () => undefined })
})
