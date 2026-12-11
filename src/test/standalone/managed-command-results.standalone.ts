/**
 * Stage 4's projection layer: what a result says, and what it must not say. A bounded preview is shown as
 * a preview; an unknown end is not success; a refusal carries no exit code; and a read goes to what the
 * store retained rather than running the command again.
 */
import assert from "node:assert"
import { test } from "node:test"

import type { EngineExecutionRecord, ExecutionId, InvocationId, ManagedCommandConfig, ManagedCommandScope, OutputChunk, SessionId } from "../../common/managed-command-contract"
import type { ExecutionState } from "../../common/types"
import { CommandPolicy, type PolicyOutcome } from "../../extension/command/command-policy"
import { CommandEvidenceAdapter } from "../../extension/command/evidence-adapter"
import { memoryEvidenceWriter } from "../../extension/command/evidence-writer"
import { CommandResultProjector } from "../../extension/command/result-projector"

const CONFIG: ManagedCommandConfig = {
  defaultSessionMode: "single", experimentalConcurrency: false, maxSessionsPerProject: 8, maxSessionsPerConversation: 4,
  maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 2_000_000, maxOutputPreviewChars: 12,
  executionTimeoutMs: 120_000, toolCallWaitMs: 30_000, hostWaitTimeoutMs: 60_000,
  mutationConcurrency: "serialize_mutating", nativeToolPreference: "enforce",
  terminalPresentation: "session_terminal", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 0, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
}

const ROOT = "/workspace/project"
const scope: ManagedCommandScope = { projectId: "p1", conversationId: "c1", ownerId: "o1", workspaceRoots: [ROOT], securityContextId: "sc1" }
const EXECUTION = "exec-1" as ExecutionId
const INVOCATION = "inv-1" as InvocationId
const SESSION = "ses-1" as SessionId

const projectorFor = (writer: ReturnType<typeof memoryEvidenceWriter>, invocation: string) =>
  new CommandResultProjector({ config: CONFIG, retained: async (_executionId, stream) => writer.bytesOf(invocation, stream) })

const run = async (command: string, streams: { stdout?: Buffer; stderr?: Buffer }, state: ExecutionState, exitCode?: number) => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  const input: EngineExecutionRecord = {
    executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION, scope, command, cwd: ROOT, captureMode: "pipes",
    startedAt: "2026-11-30T00:00:00.000Z", state, exitCode, capturedComplete: "not_captured", capturedBytes: { stdout: 0, stderr: 0, terminal: 0 }
  }
  await adapter.recordStarted(input)
  await adapter.recordLifecycle({ executionId: EXECUTION, sessionId: SESSION, scope, type: "running", sequence: 0, at: "2026-11-30T00:00:00.500Z" })
  let offset = 0
  for (const [stream, bytes] of Object.entries(streams)) 
{
    if (!bytes) continue
    const event: OutputChunk = { executionId: EXECUTION, sessionId: SESSION, stream: stream as "stdout", sequence: offset + 1, byteOffset: offset, byteLength: bytes.length, bytes, receivedAt: "2026-11-30T00:00:01.000Z" }
    await adapter.appendChunk(EXECUTION, event)
    offset += bytes.length
  }
  const record = await adapter.finalize(EXECUTION, { execution: input, evidenceRefs: [], capture: { originalBytes: offset, capturedBytes: offset, storedBytes: offset, redaction: "none", encoding: "utf8" }, capturedComplete: offset > 0 ? "complete" : "not_captured" })
  return { record, projector: projectorFor(writer, INVOCATION) }
}

test("a quiet completed run is reported as it was, without an invented exit code", async () => 
{
  const { record, projector } = await run("npm test", {}, "exited")
  const result = await projector.project(record)
  assert.equal(result.executed, true)
  assert.equal(result.state, "exited")
  assert.deepEqual(result.actions, ["status", "read_output"])
})

test("a bounded preview is shown as a preview, not as the whole output", async () => 
{
  const big = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz")
  const { record, projector } = await run("npm test", { stdout: big }, "exited", 0)
  const result = await projector.project(record)
  assert.equal(result.exit_code, 0)
  assert.equal(result.output_preview?.stdout?.length, 12)
  assert.equal(result.output_preview?.stdout_truncated, true)
  assert.equal(result.streams[0].captured_complete, "complete", "the full output is still retained even though the preview was cut")
})

test("a nonzero exit with retained output keeps both facts visible", async () => 
{
  const { record, projector } = await run("grep foo src", { stdout: Buffer.from("match") }, "exited", 1)
  const result = await projector.project(record)
  assert.equal(result.exit_code, 1, "a completed process with a nonzero status is not a failed tool call")
  assert.equal(result.output_preview?.stdout, "match")
  assert.ok(result.evidence_refs.observation, "the invocation itself is referenced by the ID the store holds")
})

test("an execution whose end is unknown is never presented as success", async () => 
{
  const { record, projector } = await run("sleep 30", {}, "unknown")
  const result = await projector.project(record)
  assert.equal(result.state, "unknown")
  assert.equal(result.exit_code, undefined)
})

test("a soft refusal comes back as a refusal with the native tool that could answer", async () => 
{
  const policy = new CommandPolicy({ config: CONFIG, enabledTools: new Set(["read_file"]), roots: [ROOT] })
  const decision = await policy.evaluate({
    invocationId: INVOCATION, scope, command: "sed -n '1,2p' src/a.ts", mode: "foreground",
    authorization: { ticketId: "t1", mode: "ask", scope, workspaceRoots: [ROOT], grantedAt: "2026-11-30T00:00:00.000Z" }
  }) as PolicyOutcome
  assert.equal(decision.disposition, "soft_refuse")
  const result = new CommandResultProjector({ config: CONFIG, retained: async () => undefined }).projectRefusal(decision)
  assert.equal(result.executed, false)
  assert.equal(result.exit_code, undefined, "nothing ran, so nothing exited")
  assert.ok(result.reason)
})

test("reading a range goes to what the store retained and never runs the command again", async () => 
{
  const bytes = Buffer.from("line1\nline2\nline3\n")
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  const input: EngineExecutionRecord = {
    executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION, scope, command: "npm test", cwd: ROOT, captureMode: "pipes",
    startedAt: "2026-11-30T00:00:00.000Z", state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: bytes.length, stderr: 0, terminal: 0 }
  }
  await adapter.recordStarted(input)
  await adapter.appendChunk(EXECUTION, { executionId: EXECUTION, sessionId: SESSION, stream: "stdout", sequence: 1, byteOffset: 0, byteLength: bytes.length, bytes, receivedAt: "2026-11-30T00:00:01.000Z" })
  const record = await adapter.finalize(EXECUTION, { execution: input, evidenceRefs: [], capture: { originalBytes: bytes.length, capturedBytes: bytes.length, storedBytes: bytes.length, redaction: "none", encoding: "utf8" }, capturedComplete: "complete" })
  const middle = await projectorFor(writer, INVOCATION).readRange(record, "stdout", 6, 12)
  assert.equal(middle.text, "line2\n")
  assert.deepEqual(middle.coverage, [{ fromByte: 6, toByte: 12 }])
  assert.equal(middle.state, "retained")
})

test("a stream the store did not retain is reported as missing, not as empty output", async () => 
{
  const writer = memoryEvidenceWriter({ policy: { maxProjectBytes: 100, maxBlobBytes: 0, evictionOrder: "oldest_first", redactionMode: "presentation_only", enabled: true } })
  const adapter = new CommandEvidenceAdapter({ writer })
  const input: EngineExecutionRecord = {
    executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION, scope, command: "npm test", cwd: ROOT, captureMode: "pipes",
    startedAt: "2026-11-30T00:00:00.000Z", state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 10, stderr: 0, terminal: 0 }
  }
  await adapter.recordStarted(input)
  await adapter.appendChunk(EXECUTION, { executionId: EXECUTION, sessionId: SESSION, stream: "stdout", sequence: 1, byteOffset: 0, byteLength: 10, bytes: Buffer.from("0123456789"), receivedAt: "2026-11-30T00:00:01.000Z" })
  const record = await adapter.finalize(EXECUTION, {
    execution: input, evidenceRefs: [],
    capture: { originalBytes: 10, capturedBytes: 10, storedBytes: 0, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  const projector = projectorFor(writer, INVOCATION)
  const result = await projector.project(record)
  assert.equal(result.output_preview, undefined, "nothing was retained, so nothing can be shown as output")
  assert.equal(result.storage_complete, "inaccessible")
  assert.equal(result.capture_complete, "complete", "ten bytes still arrived; that is a separate fact from what was kept")
  const read = await projector.readRange(record, "stdout", 0, 10)
  assert.equal(read.state, "missing")
  assert.match(read.reason ?? "", /arrived but nothing was retained/)
  assert.deepEqual(read.coverage, [], "no retained range can be served")
})

test("a retained middle coverage range is sliced from the retained buffer, not original offsets", async () => 
{
  const writer = memoryEvidenceWriter()
  const adapter = new CommandEvidenceAdapter({ writer })
  const input: EngineExecutionRecord = {
    executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION, scope, command: "npm test", cwd: ROOT, captureMode: "pipes",
    startedAt: "2026-11-30T00:00:00.000Z", state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 10, stderr: 0, terminal: 0 }
  }
  await adapter.recordStarted(input)
  await adapter.appendChunk(EXECUTION, { executionId: EXECUTION, sessionId: SESSION, stream: "stdout", sequence: 1, byteOffset: 0, byteLength: 3, bytes: Buffer.from("xyz"), receivedAt: "2026-11-30T00:00:01.000Z" })
  const record = await adapter.finalize(EXECUTION, {
    execution: input, evidenceRefs: [], capture: { originalBytes: 10, capturedBytes: 3, storedBytes: 3, redaction: "none", encoding: "utf8" }, capturedComplete: "partial"
  })
  record.streams = record.streams.map((stream) => stream.stream === "stdout" ? { ...stream, coverage: [{ fromByte: 5, toByte: 8 }], storedBytes: 3 } : stream)
  const read = await projectorFor(writer, INVOCATION).readRange(record, "stdout", 5, 8)
  assert.equal(read.text, "xyz")
  assert.equal(read.state, "retained")
})

test("reading a range from a partially retained stream reports what was served, not what was asked for", async () => 
{
  const writer = memoryEvidenceWriter({ policy: { maxProjectBytes: 100, maxBlobBytes: 3, evictionOrder: "oldest_first", redactionMode: "presentation_only", enabled: true } })
  const adapter = new CommandEvidenceAdapter({ writer })
  const input: EngineExecutionRecord = {
    executionId: EXECUTION, invocationId: INVOCATION, sessionId: SESSION, scope, command: "npm test", cwd: ROOT, captureMode: "pipes",
    startedAt: "2026-11-30T00:00:00.000Z", state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 10, stderr: 0, terminal: 0 }
  }
  await adapter.recordStarted(input)
  await adapter.appendChunk(EXECUTION, { executionId: EXECUTION, sessionId: SESSION, stream: "stdout", sequence: 1, byteOffset: 0, byteLength: 10, bytes: Buffer.from("abcdefghij"), receivedAt: "2026-11-30T00:00:01.000Z" })
  const record = await adapter.finalize(EXECUTION, {
    execution: input, evidenceRefs: [],
    capture: { originalBytes: 10, capturedBytes: 10, storedBytes: 3, redaction: "none", encoding: "utf8" }, capturedComplete: "complete"
  })
  const read = await projectorFor(writer, INVOCATION).readRange(record, "stdout", 0, 10)
  assert.equal(read.state, "partial_prefix")
  assert.equal(read.text, "abc")
  assert.equal(read.truncated, true)
  assert.deepEqual(read.coverage, [{ fromByte: 0, toByte: 3 }])
  assert.match(read.reason ?? "", /only 3 retained bytes served out of the 10/)
})
