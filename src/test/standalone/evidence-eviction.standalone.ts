/**
 * The eviction pass, tested against the statement it replaced. A scratch project, the real store, the real
 * connection: every number here is measured by the test. The reference is the correlated statement the pass
 * used to run, executed against a snapshot of the same database state, so the comparison is between two
 * implementations of one rule and not against an expectation written by hand.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createPolicySource } from "../../extension/todos/evidence-config"
import { type CapturedResult, ProjectEvidenceStore } from "../../extension/todos/evidence-store"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage, SqliteFile } from "../../extension/todos/sqlite"

/** The statement this correction replaces, kept here as the reference it is compared against. */
const REPLACED_STATEMENT = "SELECT b.id, b.stored_bytes, (SELECT COUNT(*) AS n FROM evidence_favourites AS f JOIN evidence_outcomes AS o ON o.observation_id = f.observation_id WHERE o.project_id = b.project_id AND (o.stdout_blob_id = b.id OR o.stderr_blob_id = b.id OR o.terminal_blob_id = b.id OR o.payload_blob_id = b.id)) AS preferred FROM evidence_blobs AS b WHERE b.project_id = ? AND b.evicted_at IS NULL AND b.storage_kind = 'inline' ORDER BY preferred, b.created_at, b.id LIMIT 1"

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

const projectOf = (file: string): string =>
  (withSqlite(file, (database) => database.prepare("SELECT id FROM todo_projects").get()) as { id: string }).id

const countOf = (file: string, sql: string): number =>
  (withSqlite(file, (database) => database.prepare(sql).get()) as { n: number }).n

const heldBytesOf = (file: string, projectId: string): number =>
  (withSqlite(file, (database) => database.prepare("SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM evidence_blobs WHERE project_id = ? AND evicted_at IS NULL").get(projectId)) as { n: number }).n

const capturedOf = (invocationId: string, bytes: Buffer): CapturedResult => 
{
  const arrivedAt = new Date().toISOString()
  return {
    invocationId,
    toolName: "run_command",
    args: { command: "check" },
    executed: true,
    status: "exited",
    streams: {},
    captureMode: "pipes",
    chunks: [{ stream: "payload", seq: 0, bytes, receivedAt: arrivedAt }],
    startedAt: arrivedAt,
    finishedAt: arrivedAt,
    exitCode: 0,
    terminationReason: "exit",
    capture: { originalBytes: bytes.length, capturedBytes: bytes.length, storedBytes: 0, redaction: "none", encoding: "utf8" }
  }
}

/** The byte objects the store reports as evicted, in the order it evicted them. */
const evictedInOrder = (file: string): { blobId: string; despitePreference: boolean }[] =>
  withSqlite(file, (database) => database
    .prepare("SELECT details_json FROM evidence_io_events WHERE kind = 'capture_gap' ORDER BY rowid")
    .all()
    .map((row) => JSON.parse((row as { details_json: string }).details_json) as { evictedBlob?: string; despitePreference?: boolean })
    .filter((details) => details.evictedBlob !== undefined)
    .map((details) => ({ blobId: details.evictedBlob as string, despitePreference: details.despitePreference === true })) as { blobId: string; despitePreference: boolean }[])

const blobOf = (file: string, projectId: string, invocationId: string): string =>
  (withSqlite(file, (database) => database
    .prepare("SELECT o.payload_blob_id AS blob_id FROM evidence_outcomes AS o JOIN todo_tool_observations AS t ON t.id = o.observation_id WHERE t.project_id = ? AND t.request_id = ?")
    .get(projectId, invocationId)) as { blob_id: string }).blob_id

/**
 * What the replaced statement would have taken, run against a snapshot of the state before the write.
 * It applies its own updates to the snapshot, so it answers with the sequence it actually produced.
 */
const referenceSequence = (snapshot: string, projectId: string, cap: number, payloadBytes: number): string[] =>
  withSqlite(snapshot, (database) => 
  {
    const needed = payloadBytes - (cap - heldBytesOf(snapshot, projectId))
    const taken: string[] = []
    let freed = 0
    while (freed < needed) 
    {
      const candidate = database.prepare(REPLACED_STATEMENT).get(projectId) as { id: string; stored_bytes: number } | undefined
      if (!candidate) break
      taken.push(candidate.id)
      database.prepare("UPDATE evidence_blobs SET inline_bytes = NULL, evicted_at = ? WHERE id = ?").run(new Date().toISOString(), candidate.id)
      freed += candidate.stored_bytes
    }
    return taken
  })

interface ScratchProject 
{
  root: string
  databasePath: string
  projectId: string
  store: ProjectEvidenceStore
  snapshot: (name: string) => string
}

const withProject = async (prefix: string, run: (project: ScratchProject) => Promise<void>): Promise<void> => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const root = path.join(directory, "project")
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const conversation = prefix.replace(/[^a-z]/g, "")
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: conversation, writer: conversation }
  try 
  {
    await repository.initialize()
    // The project row exists once the repository has read its list; that is the production path.
    await repository.getList(scope)
    await run({
      root,
      databasePath,
      projectId: projectOf(databasePath),
      store: new ProjectEvidenceStore(new SqliteFile(databasePath), createPolicySource(root), root),
      snapshot: (name: string) => 
      {
        // The WAL is checkpointed first, so the copy holds everything the store has committed.
        withSqlite(databasePath, (database) => database.pragma("wal_checkpoint(FULL)"))
        const copy = path.join(directory, name)
        fs.copyFileSync(databasePath, copy)
        return copy
      }
    })
  }
 finally 
  {
    repository.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test("a capped write takes the same records in the same order the replaced statement produced, across pages", async () => 
{
  await withProject("evictionorder-", async (project) => 
  {
    const config = path.join(project.root, ".moriarty", "config.json")
    fs.writeFileSync(config, JSON.stringify({ evidence: { storage: { maxProjectBytes: 1_000_000, maxBlobBytes: 10_000 } } }))
    const payload = (index: number): Buffer => Buffer.from(`${"x".repeat(990)}${index}`, "utf8")
    for (let index = 0; index < 150; index += 1) 
    {
      await project.store.record(capturedOf(`order-${index}`, payload(index)), { projectId: project.projectId })
    }
    // The oldest record carries a preference, so the cap has to reach past it.
    const oldestBlob = blobOf(project.databasePath, project.projectId, "order-0")
    const oldestObservation = (withSqlite(project.databasePath, (database) => database
      .prepare("SELECT observation_id FROM evidence_outcomes WHERE payload_blob_id = ?").get(oldestBlob)) as { observation_id: string }).observation_id
    withSqlite(project.databasePath, (database) => database
      .prepare("INSERT INTO evidence_favourites(observation_id, project_id, marked_at) VALUES (?, ?, ?)")
      .run(oldestObservation, project.projectId, new Date().toISOString()))

    const snapshot = project.snapshot("order-snapshot.sqlite")
    const expected = referenceSequence(snapshot, project.projectId, 1_000, payload(150).length)
    fs.writeFileSync(config, JSON.stringify({ evidence: { storage: { maxProjectBytes: 1_000, maxBlobBytes: 10_000 } } }))
    await project.store.record(capturedOf("order-150", payload(150)), { projectId: project.projectId })

    const evicted = evictedInOrder(project.databasePath)
    const last = evicted[evicted.length - 1]
    assert.ok(evicted.length > 64, `the pass crossed a page bound (${evicted.length} records)`)
    assert.deepEqual(evicted.map((entry) => entry.blobId), expected, "the corrected pass took the records the replaced statement would have taken, in its order")
    assert.equal(last?.blobId, oldestBlob, "the preferred record was reached last, because priority is not immunity from the cap")
    assert.equal(last?.despitePreference, true, "and it reported that the cap had to reach past it")
    assert.equal(countOf(project.databasePath, `SELECT COUNT(*) AS n FROM evidence_favourites WHERE project_id = '${project.projectId}'`), 1, "the preference itself survives the eviction")
    assert.equal(countOf(project.databasePath, `SELECT COUNT(*) AS n FROM evidence_blobs WHERE project_id = '${project.projectId}'`), 151, "no blob row was deleted: eviction empties the inline bytes and reports the state")
  })
})

test("bytes shared by two records are accounted to both, and neither is silently dropped", async () => 
{
  await withProject("evictionshared-", async (project) => 
  {
    const config = path.join(project.root, ".moriarty", "config.json")
    fs.writeFileSync(config, JSON.stringify({ evidence: { storage: { maxProjectBytes: 1_000_000, maxBlobBytes: 10_000 } } }))
    const bytes = Buffer.from("the same output twice", "utf8")
    await project.store.record(capturedOf("shared-1", bytes), { projectId: project.projectId })
    await project.store.record(capturedOf("shared-2", bytes), { projectId: project.projectId })
    await project.store.record(capturedOf("shared-filler", Buffer.from("y".repeat(2_000), "utf8")), { projectId: project.projectId })
    const sharedBlob = blobOf(project.databasePath, project.projectId, "shared-1")
    assert.equal(blobOf(project.databasePath, project.projectId, "shared-2"), sharedBlob, "the two records share one byte object")

    const snapshot = project.snapshot("shared-snapshot.sqlite")
    const cap = 1_000
    const needed = 500 - (cap - heldBytesOf(snapshot, project.projectId))
    fs.writeFileSync(config, JSON.stringify({ evidence: { storage: { maxProjectBytes: cap, maxBlobBytes: 10_000 } } }))
    await project.store.record(capturedOf("shared-3", Buffer.from("z".repeat(500), "utf8")), { projectId: project.projectId })
    assert.ok(needed > 0, "the write needed room")

    const evicted = evictedInOrder(project.databasePath)
    assert.ok(evicted.some((entry) => entry.blobId === sharedBlob), "the cap reached the shared bytes")
    const reported = withSqlite(project.databasePath, (database) => database
      .prepare("SELECT gap_reason, storage_complete FROM evidence_outcomes WHERE payload_blob_id = ?")
      .all(sharedBlob) as { gap_reason: string | null; storage_complete: number }[])
    assert.equal(reported.length, 2, "both records that name the bytes are reported")
    assert.ok(reported.every((row) => row.gap_reason === "eviction" && row.storage_complete === 0), "each reports an eviction and no longer claims complete storage")
  })
})