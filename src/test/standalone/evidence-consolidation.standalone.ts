/**
 * Stage 11: lazy consolidation of compatible observations of one source version, exercised through the
 * production paths — the real tool dispatch, the real recording hook, the real byte store, the real boundary
 * and the read-only access service. Every test runs on a scratch project under the temporary directory; no code
 * here deletes a database or touches a sidecar, and the developer's project database is never opened.
 *
 * What these tests pin down: a derived record is provenance and coverage only — it is not an execution, not an
 * accepted fact and never an entry in `todo_tool_observations`; repeated equivalent requests reuse the same
 * immutable record; conflicting overlaps are refused instead of resolved by choosing a winner; different source
 * identities or content versions are never combined; evicted content is reported as unavailable and never
 * reconstructed; and lookup or consolidation writes events only, leaving observation and BLOB counts unchanged.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { recordToolResult } from "../../extension/chat/tool-evidence"
import { createPolicySource } from "../../extension/todos/evidence-config"
import { type CapturedResult, type EvidenceStream, ProjectEvidenceStore, storedOutcomeForObservation } from "../../extension/todos/evidence-store"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage, SqliteFile } from "../../extension/todos/sqlite"
import type { ConsolidatedRecord, ConsolidationRefusal, EvidenceAccess } from "../../extension/todos/types"
import { withEvidenceTools } from "../../extension/tools/evidence"
import { fingerprintContent } from "../../extension/tools/fingerprint"
import type { ToolCall } from "../../extension/tools/protocol"
import { workspaceTools } from "../../extension/tools/workspace"

interface Stage11 {
  root: string
  databasePath: string
  projectId: string
  repository: TodoRepository
  store: ProjectEvidenceStore
  access: EvidenceAccess
  scope: { projectFingerprint: string; conversationId: string; writer: string }
  /** Documents open in the editor, so a buffer reference is decided through the buffer. */
  open: Map<string, { text: string; version?: number }>
}

type Options = { roots?: string[]; limits?: Record<string, number>; open?: boolean }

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

const countOf = (file: string, sql: string, ...values: unknown[]): number =>
  Number((withSqlite(file, (database) => database.prepare(sql).get(...values)) as { n: number }).n)

const rowsOf = (file: string, sql: string, ...values: unknown[]): Record<string, unknown>[] =>
  withSqlite(file, (database) => database.prepare(sql).all(...values)) as Record<string, unknown>[]

/** The bytes as the store keeps them, for a synthetic capture that claims one source identity. */
const capturedOf = (invocationId: string, entries: { stream: EvidenceStream; bytes: Buffer }[]): CapturedResult => 
{
  const received = entries.reduce((sum, entry) => sum + entry.bytes.length, 0)
  const at = new Date().toISOString()
  return {
    invocationId,
    toolName: "read_file",
    args: {},
    executed: true,
    status: "exited",
    streams: Object.fromEntries(entries.map((entry) => [entry.stream, entry.bytes])),
    captureMode: "pipes",
    chunks: entries.map((entry, index) => ({ stream: entry.stream, seq: index, bytes: entry.bytes, receivedAt: at })),
    startedAt: at,
    finishedAt: at,
    exitCode: 0,
    terminationReason: "exit",
    capture: { originalBytes: received, capturedBytes: received, storedBytes: received, redaction: "none", encoding: "utf8" }
  }
}

const counts = (project: Stage11) => ({
  observations: countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ?", project.projectId),
  blobs: countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_blobs WHERE project_id = ?", project.projectId),
  evidenceRows: countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_evidence AS e JOIN todo_lists AS l ON l.id = e.list_id WHERE l.project_id = ?", project.projectId),
  dependencies: countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_dependencies AS d JOIN todo_tool_observations AS o ON o.id = d.source_observation_id WHERE o.project_id = ?", project.projectId),
  derived: countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_derived_records WHERE project_id = ?", project.projectId)
})

const asRecord = (value: ConsolidatedRecord | ConsolidationRefusal): ConsolidatedRecord => 
{
  assert.ok(!("state" in value), `consolidation was refused: ${"state" in value ? value.reason : ""}`)
  return value as ConsolidatedRecord
}

const runsOfText = (record: ConsolidatedRecord): string => record.segments.map((segment) => `${segment.fromLine}-${segment.toLine}`).join(",")

const withProject = async (prefix: string, run: (project: Stage11) => Promise<void>, options: Options = {}): Promise<void> => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(directory, "project")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const name = prefix.replace(/[^a-z]/g, "").slice(0, 24)
  const open = new Map<string, { text: string; version?: number }>()
  const roots = options.roots ?? [root]
  const repository = new TodoRepository(
    databasePath,
    { ...DEFAULT_EVIDENCE_STORAGE_LIMITS, ...(options.limits ?? {}) },
    () => roots,
    { openDocument: (absolute: string) => open.get(absolute) }
  )
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${roots[0]}`]), conversationId: name, writer: name }
  try 
{
    await repository.initialize()
    await repository.getList(scope)
    const access = await repository.evidenceAccess(scope)
    await run({
      root, databasePath, projectId: (rowsOf(databasePath, "SELECT id FROM todo_projects")[0] as { id: string }).id,
      repository, store: new ProjectEvidenceStore(new SqliteFile(databasePath), createPolicySource(root), root),
      access, scope, open
    })
  }
 finally 
{
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/** One read recorded the way the chat hook records it, from what the tool actually produced. */
const readOf = async (project: Stage11, call: ToolCall, invocationId: string): Promise<string> => 
{
  const tools = workspaceTools(project.root)
  const result = await tools.run(call)
  const observation = await recordToolResult({ repository: project.repository, scope: project.scope }, call, result, { invocationId })
  return observation.id
}

test("adjacent and overlapping runs from the same source merge once, with coverage and gaps reported exactly", async () => 
{
  await withProject("stage11-adjacent-", async (project) => 
{
    const text = ["alpha", "beta", "gamma", "delta", "epsilon"].map((line) => `${line}\n`).join("")
    fs.writeFileSync(path.join(project.root, "src", "a.ts"), text)
    const first = await readOf(project, { name: "read_file", args: { path: "src/a.ts", start_line: 1, end_line: 2 } }, "s11-adjacent-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/a.ts", start_line: 4, end_line: 5 } }, "s11-adjacent-2")
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    assert.equal(record.completeness, "gap", "line 3 is held by no contributor, so the combined coverage is not called complete")
    assert.deepEqual(record.gaps, [{ fromLine: 3, toLine: 3 }])
    assert.deepEqual(record.contributors, [first, second].sort())
    assert.equal(runsOfText(record), "1-2,4-5", "each run points at the bytes its own contributor already holds")

    // An agreeing overlap merges once; nothing is counted twice.
    const overlap = await readOf(project, { name: "read_file", args: { path: "src/a.ts", start_line: 1, end_line: 5 } }, "s11-adjacent-3")
    const merged = asRecord(await project.access.consolidate({ observationIds: [first, second, overlap] }))
    assert.equal(merged.completeness, "complete")
    assert.equal(merged.gaps.length, 0)
    const lines = new Set(merged.segments.flatMap((segment) => Array.from({ length: segment.toLine - segment.fromLine + 1 }, (_, index) => segment.fromLine + index)))
    assert.equal(lines.size, 5, "five source lines are covered once each, not once per contributor")
  })
})

test("a conflicting overlap refuses the whole request instead of choosing a winner", async () => 
{
  await withProject("stage11-conflict-", async (project) => 
{
    const text = "alpha\nbeta\ngamma\n"
    fs.writeFileSync(path.join(project.root, "src", "b.ts"), text)
    const honest = await readOf(project, { name: "read_file", args: { path: "src/b.ts", start_line: 1, end_line: 2 } }, "s11-conflict-1")
    const hash = await fingerprintContent(text)
    // A second claim over the same content version whose bytes do not agree with the first.
    const fake = await project.repository.recordToolObservation(project.scope, {
      toolName: "read_file",
      arguments: { path: "src/b.ts" },
      output: "1: alpha\n2: wrong\n",
      evidenceOutput: "1: alpha\n2: wrong\n",
      failed: false,
      requestId: "s11-conflict-2",
      sources: [{ path: "src/b.ts", role: "read", observedVersion: "disk", contentHash: hash }],
      capture: capturedOf("s11-conflict-2", [{ stream: "payload", bytes: Buffer.from("1: alpha\n2: wrong\n", "utf8") }])
    })
    const refusal = await project.access.consolidate({ observationIds: [honest, fake.id] })
    assert.ok("state" in refusal && refusal.state === "refused", `expected a refusal, got ${JSON.stringify(refusal)}`)
    assert.match(refusal.reason, /does not match|refused/)
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_derived_records WHERE project_id = ?", project.projectId), 0, "a refused request writes no record")
  })
})

test("different content versions or different source identities are never combined", async () => 
{
  await withProject("stage11-versions-", async (project) => 
{
    const firstText = "one\n"
    fs.writeFileSync(path.join(project.root, "src", "c.ts"), firstText)
    const before = await readOf(project, { name: "read_file", args: { path: "src/c.ts" } }, "s11-versions-1")
    fs.writeFileSync(path.join(project.root, "src", "c.ts"), "one\ntwo\n")
    const after = await readOf(project, { name: "read_file", args: { path: "src/c.ts" } }, "s11-versions-2")
    const refusal = await project.access.consolidate({ observationIds: [before, after] })
    assert.ok("state" in refusal, "two content versions of one file are not one coverage")
    assert.match(refusal.reason, /content versions/)

    fs.writeFileSync(path.join(project.root, "src", "d.ts"), "one\n")
    const other = await readOf(project, { name: "read_file", args: { path: "src/d.ts" } }, "s11-versions-3")
    const across = await project.access.consolidate({ observationIds: [after, other] })
    assert.ok("state" in across && across.state === "refused", "different sources are not merged")
    assert.match(across.reason, /different sources/)
  })
})

test("a repeated equivalent request reuses the same immutable record; a changed component cannot reuse it", async () => 
{
  await withProject("stage11-idempotent-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "e.ts"), "one\ntwo\nthree\nfour\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/e.ts", start_line: 1, end_line: 2 } }, "s11-idem-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/e.ts", start_line: 3, end_line: 4 } }, "s11-idem-2")
    const written = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    assert.equal(written.reused, false)
    const again = asRecord(await project.access.consolidate({ observationIds: [second, first] }))
    assert.equal(again.derivedRecordId, written.derivedRecordId, "the same contributors, the same version and the same stream are the same record")
    assert.equal(again.reused, true)
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_derived_records WHERE project_id = ?", project.projectId), 1)

    // The stored row is immutable: an update is refused rather than silently re-coverage'd.
    const updated = withSqlite(project.databasePath, (database) => 
{
      try 
{
        database.prepare("UPDATE evidence_derived_records SET completeness = 'complete' WHERE id = ?").run(written.derivedRecordId)
        return "changed"
      }
 catch (error) 
{
        return error instanceof Error ? error.message : String(error)
      }
    })
    assert.match(updated, /immutable/, "a derived record cannot be rewritten after it is made")
    const deleted = withSqlite(project.databasePath, (database) => 
{
      try 
{
        database.prepare("DELETE FROM evidence_derived_records WHERE id = ?").run(written.derivedRecordId)
        return "deleted"
      }
 catch (error) 
{
        return error instanceof Error ? error.message : String(error)
      }
    })
    assert.match(deleted, /immutable/, "a derived record cannot be deleted after it is made")
    const contributorDeleted = withSqlite(project.databasePath, (database) => 
{
      try 
{
        database.prepare("DELETE FROM evidence_derived_contributors WHERE derived_id = ?").run(written.derivedRecordId)
        return "deleted"
      }
 catch (error) 
{
        return error instanceof Error ? error.message : String(error)
      }
    })
    assert.match(contributorDeleted, /immutable/, "derived provenance cannot be deleted after it is made")

    // Evicting a component makes the stored coverage unusable.
    const config = path.join(project.root, ".moriarty", "config.json")
    fs.mkdirSync(path.join(project.root, ".moriarty"), { recursive: true })
    fs.writeFileSync(config, JSON.stringify({ evidence: { storage: { maxProjectBytes: 300, maxBlobBytes: 10_000 } } }))
    await project.store.record(capturedOf("s11-idem-evict", [{ stream: "payload", bytes: Buffer.from("x".repeat(500), "utf8") }]), { projectId: project.projectId })
    const refusal = await project.access.consolidate({ observationIds: [first, second] })
    assert.ok("state" in refusal, `expected reuse to be refused after eviction, got ${JSON.stringify(refusal)}`)
    assert.match(refusal.reason, /cannot be reused|evicted/)
  })
})

test("consolidation and repeated lookups write events only: observations, BLOBs and stored evidence stay exactly as they were", async () => 
{
  await withProject("stage11-no-growth-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "f.ts"), "one\ntwo\nthree\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/f.ts", start_line: 1, end_line: 2 } }, "s11-growth-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/f.ts", start_line: 3, end_line: 3 } }, "s11-growth-2")
    const before = counts(project)
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    await project.access.readDerived(record.derivedRecordId, { startLine: 1, endLine: 3 })
    await project.access.get(first)
    await project.access.range(first, { startLine: 1, endLine: 2 })
    await project.access.search(second, { query: "three" })
    await project.access.find({ path: "src/f.ts" })
    const after = counts(project)
    assert.equal(after.observations, before.observations, "no observation is created by a lookup or a consolidation")
    assert.equal(after.blobs, before.blobs, "no byte object is copied for a derived record")
    assert.equal(after.evidenceRows, before.evidenceRows, "no evidence-of-evidence row is written")
    assert.equal(after.derived, before.derived + 1)
    assert.equal(after.dependencies, before.dependencies, "a consolidation writes no dependency edge: it is not evidence of evidence")
    const provenance = asRecord(await project.access.consolidate({ observationIds: [second, first] }))
    assert.deepEqual(provenance.contributors, [first, second].sort(), "the reference keeps provenance: the contributors it was proved from")
    assert.equal(provenance.reused, true, "and reuses the same record instead of writing another")
    const bytes = rowsOf(project.databasePath, "SELECT e.content FROM todo_tool_evidence AS e JOIN todo_lists AS l ON l.id = e.list_id WHERE l.project_id = ?", project.projectId)
      .map((row) => String(row.content ?? ""))
    assert.ok(!bytes.some((content) => content.includes("derived_record")), "the derived record is provenance, not stored content")
  })
})

test("a derived record is reported as a record, never as an execution or an accepted fact", async () => 
{
  await withProject("stage11-not-an-execution-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "g.ts"), "one\ntwo\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/g.ts", start_line: 1, end_line: 1 } }, "s11-notexec-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/g.ts", start_line: 2, end_line: 2 } }, "s11-notexec-2")
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ? AND id = ?", project.projectId, record.derivedRecordId), 0)
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ? AND request_id = ?", project.projectId, record.derivedRecordId), 0)
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_evidence AS e JOIN todo_lists AS l ON l.id = e.list_id WHERE l.project_id = ? AND e.observation_id = ?", project.projectId, record.derivedRecordId), 0, "an id that is not an execution is never treated as one")

    const tools = withEvidenceTools(workspaceTools(project.root), project.access)
    const answer = JSON.parse((await tools.run({ name: "query_evidence", args: { operation: "reference", derived_record_id: record.derivedRecordId, start_line: 1, end_line: 2 } })).output) as Record<string, unknown>
    assert.equal(answer.operation, "reference")
    assert.equal(answer.derived_record_id, record.derivedRecordId)
    assert.ok("execution_id" in answer === false, "no execution is invented for a derived record")
    const foreign = JSON.parse((await tools.run({ name: "query_evidence", args: { operation: "reference", derived_record_id: "00000000-0000-4000-8000-000000000000", start_line: 1, end_line: 2 } })).output) as Record<string, unknown>
    assert.equal(foreign.state, "not_retrievable")
    assert.ok(String(foreign.reason).includes("no derived record"), "an id this project does not hold is not advertised as retrievable")
  })
})

test("evicted content stays unavailable through a derived record and is never reconstructed", async () => 
{
  await withProject("stage11-evicted-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "h.ts"), "one\ntwo\nthree\nfour\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/h.ts", start_line: 1, end_line: 2 } }, "s11-evict-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/h.ts", start_line: 3, end_line: 4 } }, "s11-evict-2")
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    fs.mkdirSync(path.join(project.root, ".moriarty"), { recursive: true })
    fs.writeFileSync(path.join(project.root, ".moriarty", "config.json"), JSON.stringify({ evidence: { storage: { maxProjectBytes: 200, maxBlobBytes: 10_000 } } }))
    await project.store.record(capturedOf("s11-evict-3", [{ stream: "payload", bytes: Buffer.from("y".repeat(400), "utf8") }]), { projectId: project.projectId })

    const span = await project.access.readDerived(record.derivedRecordId, { startLine: 1, endLine: 4 })
    assert.equal(span.state, "evicted", "the store reports what it holds: nothing here can be served")
    assert.equal(span.text ?? "", "", "no text is invented for content the store no longer holds")
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM evidence_derived_records WHERE project_id = ?", project.projectId), 1, "the record keeps its provenance; only its coverage changed")
    const outcome = withSqlite(project.databasePath, (database) => storedOutcomeForObservation(database, project.projectId, first))
    assert.equal(outcome?.streams[0]?.storageComplete, "evicted", "the original observation is still the record of what happened")
  })
})

test("cross-project consolidation is refused and names no restricted candidate", async () => 
{
  await withProject("stage11-cross-project-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "i.ts"), "one\ntwo\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/i.ts", start_line: 1, end_line: 1 } }, "s11-cross-1")

    const otherDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "stage11-other-project-"))
    const otherRoot = path.join(otherDirectory, "project")
    fs.mkdirSync(path.join(otherRoot, "src"), { recursive: true })
    const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: otherRoot }])
    const otherDatabase = await prepareProjectTodoStorage(storage)
    const name = "stage11other"
    const otherRepository = new TodoRepository(otherDatabase, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [otherRoot])
    const otherScope = { projectFingerprint: workspaceProjectFingerprint([`file://${otherRoot}`]), conversationId: name, writer: name }
    try 
{
      await otherRepository.initialize()
      await otherRepository.getList(otherScope)
      const otherAccess = await otherRepository.evidenceAccess(otherScope)
      const refusal = await otherAccess.consolidate({ observationIds: [first, "00000000-0000-4000-8000-000000000001"] })
      assert.ok("state" in refusal, "a record from another project cannot be merged here")
      assert.match(refusal.reason, /another project|names no|no observation/, `refusal said: ${refusal.reason}`)
      assert.ok(!JSON.stringify(refusal).includes(first), "the denied lookup names no restricted candidate")
    }
 finally 
{
      otherRepository.close()
      fs.rmSync(otherDirectory, { recursive: true, force: true })
    }
  })
})

test("current-source dispatch reuses stored content, consolidates when that is cheaper, and acquires only when current state is required", async () => 
{
  await withProject("stage11-dispatch-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "j.ts"), "one\ntwo\nthree\nfour\nfive\nsix\n")
    const whole = await readOf(project, { name: "read_file", args: { path: "src/j.ts", start_line: 1, end_line: 6 } }, "s11-dispatch-1")
    assert.equal((await project.access.planRetrieval({ observationIds: [whole], startLine: 2, endLine: 4 })).action, "reuse", "stored content already answers this request")

    const first = await readOf(project, { name: "read_file", args: { path: "src/j.ts", start_line: 1, end_line: 3 } }, "s11-dispatch-2")
    const second = await readOf(project, { name: "read_file", args: { path: "src/j.ts", start_line: 4, end_line: 6 } }, "s11-dispatch-3")
    const plan = await project.access.planRetrieval({ observationIds: [first, second], startLine: 2, endLine: 5 })
    assert.equal(plan.action, "consolidate", "no single record covers it, so the compatible contributors are merged")

    fs.writeFileSync(path.join(project.root, "src", "j.ts"), "one\ntwo\nthree\nfour\nfive\nchanged\n")
    const stale = await project.access.planRetrieval({ observationIds: [first, second], startLine: 6, endLine: 6, wantsCurrent: true })
    assert.equal(stale.action, "acquire", "a changed source needs one fresh authorized read, not a reconstruction from history")

    // An unsaved buffer is decided through the existing boundary: while it is open, its text is the current state.
    const absolute = path.join(project.root, "src", "j.ts")
    const bufferText = "one\ntwo\nthree\nfour\nfive\nchanged\nbuffer-only line\n"
    project.open.set(absolute, { text: bufferText, version: 3 })
    const bufferHash = await fingerprintContent(bufferText)
    const buffered = await project.repository.recordToolObservation(project.scope, {
      toolName: "read_file",
      arguments: { path: "src/j.ts" },
      output: "7: buffer-only line\n",
      evidenceOutput: "7: buffer-only line\n",
      failed: false,
      requestId: "s11-dispatch-3b",
      sources: [{ path: "src/j.ts", role: "read", observedVersion: "buffer", contentHash: bufferHash }],
      capture: capturedOf("s11-dispatch-3b", [{ stream: "payload", bytes: Buffer.from("7: buffer-only line\n", "utf8") }])
    })
    assert.equal(await project.access.matchesCurrentSource(buffered.id), true, "the boundary reads the buffer for a buffer reference")
    const throughBuffer = await project.access.planRetrieval({ observationIds: [buffered.id], startLine: 7, endLine: 7 })
    assert.equal(throughBuffer.action, "reuse")

    project.open.delete(absolute)
    assert.equal(await project.access.matchesCurrentSource(buffered.id), false, "the same record is historical once the buffer is gone")
  })
})

test("lookup summaries keep accepted facts and recorded observations apart, and a zero-match search stays a success", async () => 
{
  await withProject("stage11-lookup-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "k.ts"), "one\ntwo\n")
    const observed = await readOf(project, { name: "read_file", args: { path: "src/k.ts" } }, "s11-lookup-1")
    const summary = await project.access.lookupSummary("src/k.ts", 0, ["query_evidence"])
    assert.equal(summary.acceptedFacts, 0)
    assert.equal(summary.observations, 1)
    assert.match(summary.statement ?? "", /accepted facts are absent/)
    assert.match(summary.statement ?? "", /observations are present/, "observations present are reported as observations, not as absent evidence")
    assert.equal(summary.items[0].observationId, observed)
    assert.equal(summary.items[0].retrievable, true)
    assert.deepEqual(summary.items[0].coverage, [{ fromLine: 1, toLine: 2 }])

    const tools = withEvidenceTools(workspaceTools(project.root), project.access)
    const page = JSON.parse((await tools.run({ name: "query_evidence", args: { observation_id: observed, query: "nothing here" } })).output) as Record<string, unknown>
    assert.equal(page.match_count, 0)
    assert.equal(page.state, "retained", "zero matches is a successful result, not a failure")
    const unregistered = withEvidenceTools(workspaceTools(project.root), project.access)
    const denied = JSON.parse((await unregistered.run({ name: "query_evidence", args: { operation: "reference", derived_record_id: "00000000-0000-4000-8000-000000000002", start_line: 1, end_line: 2 } })).output) as Record<string, unknown>
    assert.equal(denied.state, "not_retrievable")
  })
})

test("complete, partial and gap coverage are stated as what the store holds; an excluded component is reported, not invented", async () => 
{
  await withProject("stage11-completeness-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "g1.ts"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n")
    const left = await readOf(project, { name: "read_file", args: { path: "src/g1.ts", start_line: 1, end_line: 2 } }, "s11-complete-1")
    const right = await readOf(project, { name: "read_file", args: { path: "src/g1.ts", start_line: 3, end_line: 4 } }, "s11-complete-2")
    const held = await readOf(project, { name: "read_file", args: { path: "src/g1.ts", start_line: 5, end_line: 5 } }, "s11-complete-3")
    const whole = asRecord(await project.access.consolidate({ observationIds: [left, right, held] }))
    assert.equal(whole.completeness, "complete", "every line the three contributors claim is held")

    // The same request with one contributor whose bytes no longer exists: that contributor is excluded and reported.
    withSqlite(project.databasePath, (database) => 
{
      const blob = database.prepare(
        "SELECT b.id FROM evidence_blobs AS b JOIN evidence_outcomes AS oc ON oc.payload_blob_id = b.id WHERE oc.observation_id = ? AND b.project_id = ?"
      ).get(held, project.projectId) as { id: string } | undefined
      assert.ok(blob !== undefined, "the record had its own byte object before eviction")
      database.prepare("UPDATE evidence_blobs SET evicted_at = ? WHERE id = ?").run(new Date().toISOString(), blob.id)
    })
    const partial = asRecord(await project.access.consolidate({ observationIds: [left, right, held] }))
    assert.equal(partial.completeness, "partial", "one contributor could not contribute, so the request is not reported as complete")
    assert.equal(partial.excluded?.length, 1, "the excluded contributor is reported as an exclusion")
    assert.match(String(partial.excluded?.[0]?.reason ?? ""), /evicted/, "in the words that say why")
    assert.ok(partial.contributors.includes(left) && partial.contributors.includes(right))

    // A gap stays a gap: two runs with nothing between them are not complete coverage.
    const far = await readOf(project, { name: "read_file", args: { path: "src/g1.ts", start_line: 7, end_line: 7 } }, "s11-complete-4")
    const withGap = asRecord(await project.access.consolidate({ observationIds: [left, far] }))
    assert.equal(withGap.completeness, "gap")
    assert.deepEqual(withGap.gaps, [{ fromLine: 3, toLine: 6 }])
  })
})

test("adjacent ranges merge into one run and overlapping lines are counted once, without copying bytes", async () => 
{
  await withProject("stage11-merge-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "h1.ts"), "one\ntwo\nthree\nfour\nfive\nsix\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/h1.ts", start_line: 1, end_line: 3 } }, "s11-merge-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/h1.ts", start_line: 4, end_line: 6 } }, "s11-merge-2")
    const firstRecord = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    const before = counts(project)
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    assert.equal(record.reused, true, "the same request reuses the record it already wrote")
    assert.equal(counts(project).blobs, before.blobs, "no byte object is written for a merge")
    assert.equal(counts(project).observations, before.observations, "and no new invocation is recorded for it")
    assert.equal(record.gaps.length, 0)
    const lines = new Set(record.segments.flatMap((segment) => Array.from({ length: segment.toLine - segment.fromLine + 1 }, (_, index) => segment.fromLine + index)))
    assert.equal(lines.size, 6, "six lines, each claimed once")
    for (const segment of record.segments) 
{
      assert.ok(record.contributors.includes(segment.holderObservationId), "every run is attributed to a real contributor")
    }
    assert.equal(firstRecord.derivedRecordId, record.derivedRecordId)
    // An agreeing overlap adds no line twice.
    const overlap = await readOf(project, { name: "read_file", args: { path: "src/h1.ts", start_line: 2, end_line: 5 } }, "s11-merge-3")
    const countsBeforeOverlap = counts(project)
    const merged = asRecord(await project.access.consolidate({ observationIds: [first, second, overlap] }))
    const counted = new Set(merged.segments.flatMap((segment) => Array.from({ length: segment.toLine - segment.fromLine + 1 }, (_, index) => segment.fromLine + index)))
    assert.equal(counted.size, 6)
    assert.equal(merged.gaps.length, 0)
    assert.equal(counts(project).blobs, countsBeforeOverlap.blobs, "and still no byte object is written for a merge")
  })
})

test("consolidation leaves the original records exactly as they were written", async () => 
{
  await withProject("stage11-unchanged-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "i1.ts"), "one\ntwo\nthree\nfour\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/i1.ts", start_line: 1, end_line: 2 } }, "s11-unchanged-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/i1.ts", start_line: 3, end_line: 4 } }, "s11-unchanged-2")
    const digestOf = (id: string): string => JSON.stringify(withSqlite(project.databasePath, (database) => database.prepare(
      "SELECT o.output AS output, e.content AS content, b.content_digest AS digest FROM todo_tool_observations o LEFT JOIN evidence_outcomes oc ON oc.observation_id = o.id LEFT JOIN evidence_blobs b ON b.id = oc.payload_blob_id LEFT JOIN todo_tool_evidence e ON e.observation_id = o.id WHERE o.project_id = ? AND o.id = ?"
    ).get(project.projectId, id)))
    const before = [digestOf(first), digestOf(second)]
    asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    assert.deepEqual([digestOf(first), digestOf(second)], before, "the invocation record and its byte object are untouched by a derived record")
    assert.equal(countOf(project.databasePath, "SELECT COUNT(*) AS n FROM todo_tool_observations WHERE project_id = ?", project.projectId), 2)
    const links = rowsOf(project.databasePath, "SELECT derived_id, observation_id FROM evidence_derived_contributors WHERE observation_id IN (?, ?)", first, second)
    assert.equal(links.length, 2, "the derived record names its contributors by their own identities")
    assert.ok(links.every((row) => String(row.derived_id) !== first && String(row.derived_id) !== second), "a contributor row is a record identity, never an execution")
  })
})

test("a fabricated coverage claim answers nothing: what no contributor holds stays a gap", async () => 
{
  await withProject("stage11-forged-", async (project) => 
{
    fs.writeFileSync(path.join(project.root, "src", "j1.ts"), "one\ntwo\nthree\nfour\n")
    const first = await readOf(project, { name: "read_file", args: { path: "src/j1.ts", start_line: 1, end_line: 2 } }, "s11-forged-1")
    const second = await readOf(project, { name: "read_file", args: { path: "src/j1.ts", start_line: 3, end_line: 4 } }, "s11-forged-2")
    const record = asRecord(await project.access.consolidate({ observationIds: [first, second] }))
    // A row that claims a line the contributors do not hold cannot be answered from it.
    withSqlite(project.databasePath, (database) => 
{
      const root = database.prepare("SELECT source_root_id FROM evidence_derived_records WHERE project_id = ? AND id = ?").get(project.projectId, record.derivedRecordId) as { source_root_id: string }
      database.prepare("INSERT INTO evidence_derived_records(id, project_id, source_root_id, source_path, source_hash, stream, request_key, completeness, segments_json, gaps_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ffffffff-ffff-4fff-8fff-ffffffffffff", project.projectId, root.source_root_id, "src/j1.ts", record.source.contentHash, "payload", "forged-key", "complete", JSON.stringify([{ fromLine: 9, toLine: 9, holderObservationId: first, blobDigest: "none", fromByte: 0, toByte: 4 }]), "[]", new Date().toISOString())
      database.prepare("INSERT INTO evidence_derived_contributors(derived_id, observation_id) VALUES (?, ?)").run("ffffffff-ffff-4fff-8fff-ffffffffffff", first)
    })
    const forged = await project.access.readDerived("ffffffff-ffff-4fff-8fff-ffffffffffff", { startLine: 9, endLine: 9 })
    assert.equal(forged.served.length, 0, "nothing is served for a line no contributor holds")
    assert.equal(forged.text, undefined, "and no text is invented for it")
    assert.ok(String(forged.reason ?? "").includes("cannot be served"), "the answer says what cannot be done")
    const real = await project.access.readDerived(record.derivedRecordId, { startLine: 1, endLine: 4 })
    assert.equal(real.state, "retained", "the record the store actually wrote still answers its own lines")
    assert.ok(String(real.text ?? "").includes("1: one"))
  })
})

test("an unauthorized root and another project cannot be consolidated, and the refusal names no candidate", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stage11-scope-"))
  const inside = path.join(directory, "inside")
  const outside = path.join(directory, "outside")
  for (const root of [inside, outside]) fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: inside }]))
  const writer = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [inside, outside])
  const reader = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [inside])
  const writerScope = { projectFingerprint: workspaceProjectFingerprint([`file://${inside}`]), conversationId: "stage11-writer", writer: "stage11-writer" }
  const readerScope = { projectFingerprint: workspaceProjectFingerprint([`file://${inside}`]), conversationId: "stage11-reader", writer: "stage11-reader" }
  try 
{
    await writer.initialize()
    await writer.getList(writerScope)
    fs.writeFileSync(path.join(outside, "src", "secret.ts"), "one\ntwo\n")
    const recorded = async (call: ToolCall, invocationId: string, text: string): Promise<string> => 
{
      const observation = await recordToolResult({ repository: writer, scope: writerScope }, call, { output: text, summary: "read", failed: false, rawOutput: text }, { invocationId })
      return observation.id
    }
    const outsideId = await recorded({ name: "read_file", args: { path: path.join(outside, "src", "secret.ts") } }, "s11-scope-outside", "1: one\n")
    const insideId = await recorded({ name: "read_file", args: { path: path.join(inside, "src", "plain.ts") } }, "s11-scope-inside", "1: one\n")
    const readerAccess = await reader.evidenceAccess(readerScope)
    const refusal = await readerAccess.consolidate({ observationIds: [outsideId, insideId] })
    assert.ok("state" in refusal, "a scope that does not hold the root cannot consolidate those records")
    assert.ok(!JSON.stringify(refusal).includes("secret.ts"), "the refusal names no restricted candidate")
    const crossProject = await readerAccess.consolidate({ observationIds: [outsideId, "00000000-0000-4000-8000-000000000003"] })
    assert.ok("state" in crossProject, "another project's record is not a component here")
    assert.equal(countOf(databasePath, "SELECT COUNT(*) AS n FROM evidence_derived_records WHERE project_id = ?", (rowsOf(databasePath, "SELECT id FROM todo_projects LIMIT 1")[0] as { id: string }).id), 0, "a denied scope writes no record")
  }
 finally 
{
    writer.close()
    reader.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
