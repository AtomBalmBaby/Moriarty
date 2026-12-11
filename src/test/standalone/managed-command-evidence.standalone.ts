/**
 * Stage 4's evidence path: one execution, ordered events, exact per-stream byte ranges, and a terminal
 * state that says what actually happened. The fixture writer mirrors the project store's semantics; the
 * last test runs the same adapter against the real store through its public API.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import type { EngineExecutionRecord, ExecutionId, ExecutionLifecycleEvent, InvocationId, ManagedCommandScope, OutputChunk, SessionId } from "../../common/managed-command-contract"
import { CommandEvidenceAdapter, type CommandEvidenceEvent, type CommandEvidenceWriter } from "../../extension/command/evidence-adapter"
import { memoryEvidenceWriter, storeEvidenceWriter } from "../../extension/command/evidence-writer"
import { createPolicySource } from "../../extension/todos/evidence-config"
import { ProjectEvidenceStore, type StoredOutcome } from "../../extension/todos/evidence-store"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage, SqliteFile } from "../../extension/todos/sqlite"

const scope: ManagedCommandScope = { projectId: "p1", conversationId: "c1", ownerId: "o1", workspaceRoots: ["/workspace/project"], securityContextId: "sc1" }

const execution = (command: string): EngineExecutionRecord => ({
  executionId: "exec-1" as ExecutionId, invocationId: "inv-1" as InvocationId, sessionId: "ses-1" as SessionId,
  scope, command, cwd: "/workspace/project", captureMode: "pipes", startedAt: "2026-11-30T00:00:00.000Z",
  capturedComplete: "not_captured", capturedBytes: { stdout: 0, stderr: 0, terminal: 0 }, state: "accepted"
})

const chunk = (stream: "stdout" | "stderr", sequence: number, bytes: Buffer, offset: number): OutputChunk => ({
  executionId: "exec-1" as ExecutionId, sessionId: "ses-1" as SessionId, stream, sequence, byteOffset: offset, byteLength: bytes.length,
  bytes, receivedAt: `2026-11-30T00:00:0${sequence}.000Z`
})

const lifecycle = (type: ExecutionLifecycleEvent["type"], sequence: number, extra: Partial<ExecutionLifecycleEvent> = {}): ExecutionLifecycleEvent => ({
  executionId: "exec-1" as ExecutionId, sessionId: "ses-1" as SessionId, scope, type, sequence,
  at: `2026-11-30T00:01:0${sequence}.000Z`, ...extra
})

test("events are recorded in arrival order with exact half-open ranges per stream", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer, toolName: "run_command" })
  await adapter.recordStarted(execution("npm test"))
  await adapter.recordLifecycle(lifecycle("accepted", 0))
  await adapter.recordLifecycle(lifecycle("queued", 1))
  await adapter.recordLifecycle(lifecycle("starting", 2))
  await adapter.recordLifecycle(lifecycle("running", 3))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 4, Buffer.from("first\n"), 0))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stderr", 5, Buffer.from("warn\n"), 0))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 6, Buffer.from("second\n"), 6))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("npm test"), state: "exited", finishedAt: "2026-11-30T00:02:00.000Z", exitCode: 0 },
    evidenceRefs: [], capture: { originalBytes: 23, capturedBytes: 23, storedBytes: 23, redaction: "none", encoding: "utf8" },
    capturedComplete: "complete"
  })
  assert.deepEqual(record.events.map((event) => event.sequence), [0, 1, 2, 3, 4, 5, 6])
  const stdout = record.streams.find((stream) => stream.stream === "stdout")
  assert.deepEqual(stdout?.coverage, [{ fromByte: 0, toByte: 6 }, { fromByte: 6, toByte: 13 }])
  const stderr = record.streams.find((stream) => stream.stream === "stderr")
  assert.deepEqual(stderr?.coverage, [{ fromByte: 0, toByte: 5 }])
  assert.equal(record.executed, true)
  assert.equal(record.status, "exited")
})

test("a duplicate event is suppressed rather than written twice", async () => 
{
  const calls: CommandEvidenceEvent[] = []
  const base = memoryEvidenceWriter()
  const writer = { ...base, event: async (event: CommandEvidenceEvent) => 
{
 calls.push(event); await base.event(event, { invocationId: "inv-1", toolName: "run_command", args: {}, executed: true, status: "running", streams: {}, captureMode: "pipes", chunks: [], startedAt: "2026-11-30T00:00:00.000Z", capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" } }, { projectId: "p1" }) 
} }
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 4, Buffer.from("x"), 0))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 4, Buffer.from("x"), 0))
  assert.equal(calls.length, 1)
})

test("a byte range that does not match the arrival order is reported, not repaired", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("hello"), 0))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 2, Buffer.from("there"), 9))
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.equal(record?.failures.length, 1)
  assert.match(record?.failures[0]?.reason ?? "", /declares \[9,14\)/)
  assert.equal(record?.streams.find((stream) => stream.stream === "stdout")?.chunks, 1, "the mismatched chunk was not written")
})

test("what arrived and what the store kept are reported separately", async () => 
{
  const writer = memoryEvidenceWriter({ policy: { maxProjectBytes: 100, maxBlobBytes: 5, evictionOrder: "oldest_first", redactionMode: "presentation_only", enabled: true } })
  const adapter = new CommandEvidenceAdapter({ writer, maxCaptureBytes: 5 })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("0123456789"), 0))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("npm test"), state: "exited", exitCode: 0 },
    evidenceRefs: [], capture: { originalBytes: 10, capturedBytes: 10, storedBytes: 5, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  const stdout = record.streams.find((stream) => stream.stream === "stdout")
  assert.equal(stdout?.originalBytes, 10, "ten bytes arrived")
  assert.equal(stdout?.storedBytes, 5, "the store kept five of them")
  assert.equal(stdout?.storageComplete, "partial")
  assert.ok(record.failures.some((failure) => failure.stage === "append_chunk"), "the limit is reported, not quietly applied")
})
test("an empty stream and an uncaptured stream are different facts", async () => 
{
  const writer = memoryEvidenceWriter({ policy: { maxProjectBytes: 100, maxBlobBytes: 50, evictionOrder: "oldest_first", redactionMode: "presentation_only", enabled: true } })
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("grep foo src"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("match"), 0))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("grep foo src"), state: "exited", exitCode: 1 }, evidenceRefs: [],
    capture: { originalBytes: 5, capturedBytes: 5, storedBytes: 5, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  assert.equal(record.status, "exited")
  assert.equal(record.exitCode, 1, "a nonzero exit is a completed process, not a failed tool call")
  assert.equal(record.streams.find((stream) => stream.stream === "stdout")?.capturedComplete, "complete")
  assert.equal(record.streams.find((stream) => stream.stream === "stderr"), undefined, "stderr never arrived, so no record is invented for it")
})

test("a signal death is not turned into a successful exit code", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("sleep 30"))
  await adapter.recordLifecycle(lifecycle("running", 1))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("sleep 30"), state: "lost", signal: "SIGKILL", terminationReason: "lost" }, evidenceRefs: [],
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" }, capturedComplete: "not_captured"
  })
  assert.equal(record.status, "lost")
  assert.equal(record.exitCode, undefined)
  assert.equal(record.executed, true, "the process ran; its end is what was lost, not the fact that it ran")
})

test("a write that could not happen is reported as storage_error with no invented IDs", async () => 
{
  const writer = memoryEvidenceWriter({ failOn: (stage) => stage === "settle" ? new Error("the disk refused the write") : undefined })
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("npm test"), state: "exited", exitCode: 0 }, evidenceRefs: [],
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" }, capturedComplete: "not_captured"
  })
  assert.equal(record.retentionState, "storage_error")
  assert.match(record.reason ?? "", /refused the write/)
})

test("against the project store, the pending record is written first and retrieval reads what it holds", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-evidence-"))
  const root = path.join(directory, "project")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  const storage = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const databasePath = await prepareProjectTodoStorage(storage)
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const read = (sql: string) => 
{
    const database = new BetterSqlite(databasePath, { fileMustExist: true })
    try 
{
 return database.prepare(sql).get() as { id: string } 
}
 finally 
{
 database.close() 
}
  }
  await repository.initialize()
  const repoScope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "c1", writer: "c1" }
  await repository.getList(repoScope)
  const projectId = (read("SELECT id FROM todo_projects") as { id: string }).id
  const store = new ProjectEvidenceStore(new SqliteFile(databasePath), createPolicySource(root), root)
  const writer = storeEvidenceWriter(store)
  const adapter = new CommandEvidenceAdapter({ writer, toolName: "run_command", storeScope: () => ({ projectId }) })
  const input = execution("npm test")
  await adapter.recordStarted(input)
  const pending = await writer.read({ projectId }, "inv-1")
  assert.ok(pending, "the pending record exists before any byte arrives")
  assert.equal(pending.state, "pending", "crash recovery sees an incomplete execution, not a completed one")
  await adapter.appendChunk(input.executionId, chunk("stdout", 1, Buffer.from("hello\n"), 0))
  const record = await adapter.finalize(input.executionId, {
    execution: { ...input, state: "exited", exitCode: 0 }, evidenceRefs: [],
    capture: { originalBytes: 6, capturedBytes: 6, storedBytes: 6, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  assert.equal(writer.mode, "per_event")
  assert.ok(record.observationId.length > 0)
  const again = await adapter.retrieve(input.executionId)
  assert.equal(again?.observationId, record.observationId, "retrieval reads the same record; nothing is re-run and no second observation is created")
  const database = new BetterSqlite(databasePath, { fileMustExist: true })
  const observations = (database.prepare("SELECT COUNT(*) AS n FROM todo_tool_observations").get() as { n: number }).n
  database.close()
  assert.equal(observations, 1, "one invocation, not one per event")
  fs.rmSync(directory, { recursive: true, force: true })
})

test("a refused call is recorded as an attempt that never ran", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  const record = await adapter.recordRefusal({ executionId: "exec-2" as ExecutionId, invocationId: "inv-2" as InvocationId, sessionId: "ses-1" as SessionId, scope, command: "cat src/a.ts", cwd: "/workspace/project", captureMode: "not_applicable", startedAt: "2026-11-30T00:03:00.000Z" }, "the native reader answers this equivalently")
  assert.equal(record.executed, false)
  assert.equal(record.status, "refused")
  assert.equal(record.exitCode, undefined, "nothing ran, so there is no exit code to report")
  assert.match(record.reason ?? "", /equivalently/)
})

test("an output event delivered through the lifecycle is journaled once", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.recordLifecycle(lifecycle("output", 4, { chunk: chunk("stdout", 4, Buffer.from("hello"), 0) }))
  await adapter.recordLifecycle(lifecycle("output", 4, { chunk: chunk("stdout", 4, Buffer.from("hello"), 0) }))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("npm test"), state: "exited", exitCode: 0 }, evidenceRefs: [],
    capture: { originalBytes: 5, capturedBytes: 5, storedBytes: 5, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  assert.equal(record.events.filter((event) => event.type === "output").length, 1)
  assert.equal(record.streams.find((stream) => stream.stream === "stdout")?.chunks, 1)
})

test("an event that arrived out of order is recorded in the order it arrived, and the disorder is reported", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.recordLifecycle(lifecycle("running", 5))
  await adapter.recordLifecycle(lifecycle("exited", 3, { exitCode: 0 }))
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.deepEqual(record?.events.map((event) => event.sequence), [5, 3], "the arrival order is not rewritten to look tidy")
  assert.ok(record?.failures.some((failure) => /arrived after sequence 5/.test(failure.reason ?? "")), "the late arrival is reported as a problem, not repaired")
})

test("a negative or non-integer event sequence is refused rather than journalled", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.recordLifecycle(lifecycle("running", -1))
  await adapter.recordLifecycle(lifecycle("running", 1.5))
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.equal(record?.events.length, 0, "nothing was journalled for an unusable sequence")
  assert.equal(record?.failures.length, 2)
  assert.ok(writer.events.length === 0, "the store was never written for them")
})

test("an event naming an execution this adapter never recorded is refused without inventing a record", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await assert.rejects(() => adapter.appendChunk("exec-9" as ExecutionId, chunk("stdout", 1, Buffer.from("x"), 0)))
  assert.equal(await adapter.retrieve("exec-9" as ExecutionId), undefined, "no observation exists for an execution that was never recorded")
  assert.equal(writer.events.length, 0, "and nothing was written under an invented one")
})

test("retention reported as evicted comes from the store's fact, not from the adapter's guess", async () => 
{
  const base = memoryEvidenceWriter()
  const writer: CommandEvidenceWriter = {
    mode: "per_event",
    pending: base.pending,
    event: base.event,
    settle: base.settle,
    read: async (scope, invocationId): Promise<StoredOutcome | undefined> => 
{
      const outcome = await base.read(scope, invocationId)
      if (!outcome) return undefined
      return { ...outcome, storageComplete: "evicted", streams: outcome.streams.map((stream) => stream.stream === "stdout" && stream.storedBytes > 0 ? { ...stream, gapReason: "eviction", storageComplete: "evicted" } : stream) }
    }
  }
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("hello"), 0))
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.equal(record?.retentionState, "evicted")
  assert.ok(record?.evidenceRefs.some((ref) => ref.kind === "stdout"), "the content the store still names is referenced")
})

test("repeated finalization settles once and returns the original evidence record", async () => 
{
  const base = memoryEvidenceWriter()
  let settleCalls = 0
  const writer: CommandEvidenceWriter = {
    mode: "per_event",
    pending: base.pending,
    event: base.event,
    settle: async (captured, scope) => 
{
 settleCalls += 1; return base.settle(captured, scope) 
},
    read: base.read
  }
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  const input = { ...execution("npm test"), state: "exited" as const, exitCode: 0 }
  const first = await adapter.finalize("exec-1" as ExecutionId, {
    execution: input,
    evidenceRefs: [],
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
    capturedComplete: "not_captured"
  })
  const second = await adapter.finalize("exec-1" as ExecutionId, {
    execution: input,
    evidenceRefs: [],
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
    capturedComplete: "not_captured"
  })
  assert.equal(settleCalls, 1)
  assert.equal(first.outcomeId, second.outcomeId)
})

test("an invalid chunk does not poison a later valid chunk with the same sequence", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, { ...chunk("stdout", 1, Buffer.from("hello"), 0), byteLength: 99 })
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("hello"), 0))
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.equal(record?.streams.find((stream) => stream.stream === "stdout")?.storedBytes, 5)
})

test("partial capture remains partial in the store projection", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, chunk("stdout", 1, Buffer.from("hello"), 0))
  const record = await adapter.finalize("exec-1" as ExecutionId, {
    execution: { ...execution("npm test"), state: "exited", exitCode: 0 },
    evidenceRefs: [],
    capture: { originalBytes: 10, capturedBytes: 5, storedBytes: 5, redaction: "none", encoding: "utf8" },
    capturedComplete: "partial"
  })
  assert.equal(record.streams.find((stream) => stream.stream === "stdout")?.capturedComplete, "partial")
})

test("a chunk whose own byte length does not match what it carries is refused", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  await adapter.recordStarted(execution("npm test"))
  await adapter.appendChunk("exec-1" as ExecutionId, { ...chunk("stdout", 1, Buffer.from("hello"), 0), byteLength: 99 })
  const record = await adapter.retrieve("exec-1" as ExecutionId)
  assert.ok(record?.failures.some((failure) => /carries 5/.test(failure.reason ?? "")))
  assert.equal(writer.events.length, 0, "a chunk the numbers disagree about is not written")
})
