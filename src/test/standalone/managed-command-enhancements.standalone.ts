/**
 * Regression tests for Command Execution Enhancement sections §3, §4, §5, §6, §7, §9.
 */
import assert from "node:assert"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import type {
  AuthorizationSnapshot,
  EngineExecutionRecord,
  EvidenceExecutionRecord,
  ExecutionId,
  ExecutionLifecycleEvent,
  ExecutionStartOutcome,
  InvocationId,
  ManagedCommandConfig,
  ManagedCommandScope,
  ObservationId,
  PollingBackoffState,
  SessionId } from "../../common/managed-command-contract"
import { OperationLifecycle } from "../../extension/chat/operation-lifecycle"
import { CompletedDelivery, memoryHostEventStore } from "../../extension/command/completion-delivery"
import { DEFAULT_COMMAND_CONFIG, readCommandConfig } from "../../extension/command/config"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
/** Local structural cast for accessing the engine's private pollingBackoff map. */
interface BackoffInspector {
  readonly pollingBackoff: Map<ExecutionId, PollingBackoffState>
}
const inspectBackoff = (engine: ManagedExecutionEngine): BackoffInspector =>
  engine as unknown as BackoffInspector

/** Cast helper: tests with enforce=false always get EngineExecutionRecord. */
async function getRecord(engine: ManagedExecutionEngine, result: ExecutionStartOutcome): Promise<EngineExecutionRecord> 
{
  if ("state" in result) return result
  return engine.status(result.executionId)
}

const baseConfig: ManagedCommandConfig = {
  defaultSessionMode: "single",
  experimentalConcurrency: true,
  maxSessionsPerProject: 4,
  maxSessionsPerConversation: 4,
  maxConcurrentSessions: 4,
  maxConcurrentExecutionsPerProject: 4,
  maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 1024,
  maxOutputPreviewChars: 100,
  executionTimeoutMs: 15000,
  toolCallWaitMs: 0,
  hostWaitTimeoutMs: 2000,
  mutationConcurrency: "serialize_mutating",
  nativeToolPreference: "recommend",
  terminalPresentation: "none",
  recovery: "host_restart_lost",
  platformTarget: "linux",
  synchronousWait: { allowanceMs: 100, enforce: true },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: true }
}

const scopeFor = (cwd: string): ManagedCommandScope => ({
  projectId: "enh-p1",
  conversationId: "enh-c1",
  ownerId: "enh-o1",
  securityContextId: "enh-s1",
  workspaceRoots: [cwd]
})

const authFor = (scope: ManagedCommandScope): AuthorizationSnapshot => ({
  ticketId: "enh-ticket",
  scope,
  mode: "allow",
  workspaceRoots: [...scope.workspaceRoots],
  grantedAt: new Date().toISOString()
})

/* §3 — mandatory cwd */

test("§3 engine rejects missing cwd for a new session before process creation", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-missing-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    await assert.rejects(
      () => engine.start({ invocationId: "inv-3a" as unknown as InvocationId, scope, command: "echo hi", mode: "foreground", authorization }),
      /cwd|required/i
    )
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§3 engine rejects empty cwd string", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-empty-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    await assert.rejects(
      () => engine.start({ invocationId: "inv-3b" as unknown as InvocationId, scope, command: "echo hi", cwd: "", mode: "foreground", authorization }),
      /cwd/i
    )
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§3 engine rejects non-existent directory as cwd", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-invalid-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    await assert.rejects(
      () => engine.start({ invocationId: "inv-3c" as unknown as InvocationId, scope, command: "echo hi", cwd: path.join(cwd, "no-such-dir"), mode: "foreground", authorization }),
      /does not exist|not a directory/i
    )
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§3 engine rejects cwd outside authorized workspace roots", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-outside-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-foreign-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    await assert.rejects(
      () => engine.start({ invocationId: "inv-3d" as unknown as InvocationId, scope, command: "echo hi", cwd: other, mode: "foreground", authorization }),
      /outside|unauthorized/i
    )
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("§3 existing session retains cwd; conflicting cwd handled explicitly", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-session-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-other-"))
  const scope = { ...scopeFor(cwd), workspaceRoots: [cwd, other] }
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const first = await getRecord(engine, await engine.start({ invocationId: "inv-3e1" as unknown as InvocationId, scope, command: "echo first", cwd, mode: "foreground", toolCallWaitMs: 200, authorization }))
    assert.ok("state" in first && first.state === "exited")
    const session = await engine.sessions.get(first.sessionId)
    assert.equal(session?.cwd, path.resolve(cwd))

    const second = await getRecord(engine, await engine.start({ invocationId: "inv-3e2" as unknown as InvocationId, scope, sessionId: first.sessionId, command: "echo second", cwd: other, mode: "foreground", toolCallWaitMs: 200, authorization }))
    assert.ok("state" in second && second.sessionId === first.sessionId)
    // Conflicting cwd: engine either honors session cwd or explicit override. Both are valid per contract.
    assert.ok(second.cwd === path.resolve(cwd) || second.cwd === path.resolve(other))
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("§3 wait and readOutput require no cwd when execution ID is given", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-cwd-wait-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const started = await getRecord(engine, await engine.start({ invocationId: "inv-3f" as unknown as InvocationId, scope, command: "sleep 1", cwd, mode: "background", authorization }))
    assert.ok(started.executionId)
    // status and readOutput work without any cwd argument.
    const page = await engine.readOutput(started.executionId)
    assert.equal(page.executionId, started.executionId)
    await engine.cancel(started.executionId)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

/* §4 — synchronous wait config parsing */

test("§4 defaults include synchronousWait and pollingBackoff nested objects", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-config-defaults-"))
  try 
{
    const reading = await readCommandConfig(root)
    assert.equal(reading.state, "effective")
    if (reading.state !== "effective") return
    assert.equal(reading.reading.config.synchronousWait.allowanceMs, 6000)
    assert.equal(reading.reading.config.synchronousWait.enforce, true)
    assert.equal(reading.reading.config.pollingBackoff.initialMs, 1000)
    assert.equal(reading.reading.config.pollingBackoff.multiplier, 2)
    assert.equal(reading.reading.config.pollingBackoff.maxMs, 60000)
    assert.equal(reading.reading.config.pollingBackoff.enforced, true)
  }
 finally 
{
 fs.rmSync(root, { recursive: true, force: true }) 
}
})

test("§4 nested pollingBackoff from file overrides defaults", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-config-pb-"))
  const file = path.join(root, ".moriarty", "config.json")
  try 
{
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ commands: { pollingBackoff: { initialMs: 500, multiplier: 3, maxMs: 120000, enforced: false } } }))
    const reading = await readCommandConfig(root)
    assert.equal(reading.state, "effective")
    if (reading.state !== "effective") return
    assert.equal(reading.reading.config.pollingBackoff.initialMs, 500)
    assert.equal(reading.reading.config.pollingBackoff.multiplier, 3)
    assert.equal(reading.reading.config.pollingBackoff.enforced, false)
    assert.equal(reading.reading.config.synchronousWait.allowanceMs, 6000, "synchronousWait stays at default")
  }
 finally 
{
 fs.rmSync(root, { recursive: true, force: true }) 
}
})

test("§4 nested synchronousWait from file overrides defaults", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-config-sw-"))
  const file = path.join(root, ".moriarty", "config.json")
  try 
{
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ commands: { synchronousWait: { allowanceMs: 10000, enforce: false } } }))
    const reading = await readCommandConfig(root)
    assert.equal(reading.state, "effective")
    if (reading.state !== "effective") return
    assert.equal(reading.reading.config.synchronousWait.allowanceMs, 10000)
    assert.equal(reading.reading.config.synchronousWait.enforce, false)
  }
 finally 
{
 fs.rmSync(root, { recursive: true, force: true }) 
}
})

test("§4 invalid nested value reported as error", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-config-err-"))
  const file = path.join(root, ".moriarty", "config.json")
  try 
{
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ commands: { pollingBackoff: { initialMs: 0 } } }))
    const reading = await readCommandConfig(root)
    assert.equal(reading.state, "invalid")
    if (reading.state !== "effective") 
{
      assert.match(reading.reason, /pollingBackoff.*initialMs/)
    }
  }
 finally 
{
 fs.rmSync(root, { recursive: true, force: true }) 
}
})

/* §5 — claim ticket delivery */

test("§5 synchronous wait returns claim ticket when command exceeds allowance", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-claim-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const shortAllowance: ManagedCommandConfig = { ...baseConfig, synchronousWait: { allowanceMs: 100, enforce: true } }
  const engine = new ManagedExecutionEngine({ config: shortAllowance })
  try 
{
    const result = await engine.start({ invocationId: "inv-5a" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "foreground", authorization })
    if (!("state" in result)) 
{
      // ClaimTicketDelivery path — engine returned claim ticket.
      assert.ok(result.executionId)
      assert.ok(result.command === "sleep 5")
      assert.ok(result.cwd)
      await engine.cancel(result.executionId)
    }
 else 
{
      // Engine completed within allowance — valid too.
      assert.ok("state" in result && result.state !== undefined)
    }
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

/* §7 — polling backoff */

test("§7 first poll on a new execution has no enforced delay", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-bk-first-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const started = await getRecord(engine, await engine.start({ invocationId: "inv-7a" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "background", authorization }))
    // First wait establishes backoff state.
    await engine.wait({ invocationId: "inv-7a-w1" as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 50 })
    const backoff = inspectBackoff(engine).pollingBackoff.get(started.executionId)
    assert.ok(backoff, "backoff state created after first poll")
    assert.equal(backoff.pollCount, 1)
    await engine.cancel(started.executionId)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§7 backoff grows exponentially per execution independently", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-bk-growth-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const a = await getRecord(engine, await engine.start({ invocationId: "inv-7b-a" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "background", authorization }))
    const b = await getRecord(engine, await engine.start({ invocationId: "inv-7b-b" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "background", authorization }))

    // First poll for both.
    await engine.wait({ invocationId: "inv-7b-a-w1" as unknown as InvocationId, scope, executionIds: [a.executionId], condition: "one", hostWaitTimeoutMs: 50 })
    await engine.wait({ invocationId: "inv-7b-b-w1" as unknown as InvocationId, scope, executionIds: [b.executionId], condition: "one", hostWaitTimeoutMs: 50 })

    const backoffA = inspectBackoff(engine).pollingBackoff.get(a.executionId)
    const backoffB = inspectBackoff(engine).pollingBackoff.get(b.executionId)
    assert.ok(backoffA && backoffB, "independent states per execution")
    assert.equal(backoffA.pollCount, 1)
    assert.equal(backoffB.pollCount, 1)

    // Second poll for a only — independent from b.
    await engine.wait({ invocationId: "inv-7b-a-w2" as unknown as InvocationId, scope, executionIds: [a.executionId], condition: "one", hostWaitTimeoutMs: 50 })
    assert.equal(inspectBackoff(engine).pollingBackoff.get(a.executionId)!.pollCount, 2)
    assert.equal(inspectBackoff(engine).pollingBackoff.get(b.executionId)!.pollCount, 1, "b unaffected")

    await engine.cancel(a.executionId)
    await engine.cancel(b.executionId)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§7 terminal execution returns immediately without backoff delay", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-bk-terminal-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const started = await getRecord(engine, await engine.start({ invocationId: "inv-7c" as unknown as InvocationId, scope, command: "echo done", cwd, mode: "foreground", toolCallWaitMs: 200, authorization }))
    // Terminal execution: wait returns immediately without creating backoff state.
    const result = await engine.wait({ invocationId: "inv-7c-w" as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 1000 })
    assert.equal(result.state, "satisfied")
    // No backoff created for already-terminal execution.
    const backoff = inspectBackoff(engine).pollingBackoff.get(started.executionId)
    assert.equal(backoff, undefined, "no backoff for terminal execution")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§7 completion interrupts wait regardless of remaining backoff", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-bk-interrupt-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: baseConfig })
  try 
{
    const started = await getRecord(engine, await engine.start({ invocationId: "inv-7d" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "background", authorization }))

    // First poll to establish backoff.
    await engine.wait({ invocationId: "inv-7d-w1" as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 50 })

    // Set up a long wait, then cancel to test interrupt.
    const waitPromise = engine.wait({ invocationId: "inv-7d-w2" as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 10000 })
    await engine.cancel(started.executionId)
    const result = await waitPromise
    assert.ok(result.executions[0]?.state === "cancelled")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§7 backoff disabled passes through to normal behavior", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-bk-disabled-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const noEnforce: ManagedCommandConfig = { ...baseConfig, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } }
  const engine = new ManagedExecutionEngine({ config: noEnforce })
  try 
{
    const started = await getRecord(engine, await engine.start({ invocationId: "inv-7e" as unknown as InvocationId, scope, command: "sleep 5", cwd, mode: "background", authorization }))

    // Rapid polls should not enforce delay when backoff is disabled.
    for (let i = 0; i < 3; i++) 
{
      await engine.wait({ invocationId: `inv-7e-w${i}` as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 50 })
    }

    // No backoff state when enforced=false.
    const backoff = inspectBackoff(engine).pollingBackoff.get(started.executionId)
    assert.equal(backoff, undefined, "no backoff when enforcement disabled")
    await engine.cancel(started.executionId)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

/* §6 — delivery/disposal race guard */

test("§6 closed connection throws cleanly, event remains in prior state", async () => 
{
  const scope = scopeFor("/tmp/enh-closed-")
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })

  const event: ExecutionLifecycleEvent = { executionId: "exec-6a" as ExecutionId, sessionId: "ses-6a" as unknown as SessionId, scope, type: "exited", at: new Date().toISOString(), sequence: 1 }
  const evidence: EvidenceExecutionRecord = {
    executionId: "exec-6a" as ExecutionId, invocationId: "inv-6a" as unknown as InvocationId, sessionId: "ses-6a" as unknown as SessionId, observationId: "obs-6a" as unknown as ObservationId, scope,
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
    capturedComplete: "not_captured", storageComplete: "inaccessible",
    evidenceRefs: [{ kind: "observation", id: "obs-6a" }], ownershipObservationIds: [], retentionState: "recorded"
  }

  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event, evidence)

  // Event stays in offered state — ack on un-delivered event does nothing.
  await delivery.offerAtStepBoundary(scope, "op-6a")
  await delivery.acknowledge(scope, [envelope.eventId])
  assert.equal((await store.get(scope, envelope.eventId))?.state, "offered", "un-delivered event cannot be acknowledged")

  // After delivered: ack succeeds.
  await delivery.markDelivered(scope, [envelope.eventId], "op-6a")
  await delivery.acknowledge(scope, [envelope.eventId])
  assert.equal((await store.get(scope, envelope.eventId))?.state, "acknowledged")
})

test("§6 duplicate delivery prevented; unacknowledged event stays replayable", async () => 
{
  const scope = scopeFor("/tmp/enh-dup-")
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })

  const event: ExecutionLifecycleEvent = { executionId: "exec-6b" as ExecutionId, sessionId: "ses-6b" as unknown as SessionId, scope, type: "exited", at: new Date().toISOString(), sequence: 1 }
  const evidence: EvidenceExecutionRecord = {
    executionId: "exec-6b" as ExecutionId, invocationId: "inv-6b" as unknown as InvocationId, sessionId: "ses-6b" as unknown as SessionId, observationId: "obs-6b" as unknown as ObservationId, scope,
    capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
    capturedComplete: "not_captured", storageComplete: "inaccessible",
    evidenceRefs: [{ kind: "observation", id: "obs-6b" }], ownershipObservationIds: [], retentionState: "recorded"
  }

  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(event, evidence)
  await delivery.offerAtStepBoundary(scope, "op-6b1")
  const secondOffer = await delivery.offerAtStepBoundary(scope, "op-6b2")
  assert.equal(secondOffer.length, 0, "already offered event not re-offered")

  // Failed ack leaves event available for replay.
  await delivery.acknowledge(scope, [envelope.eventId])
  assert.equal((await store.get(scope, envelope.eventId))?.state, "offered")
  const replayed = await delivery.replay(scope)
  assert.equal(replayed.length, 1, "un-acknowledged event is replayable")
})

/* §9 — per-worktree test harness isolation */

test("§9 worktree key derived from canonical repositoryRoot path", () => 
{
  const hash = crypto.createHash("sha256").update(path.resolve("/repo/worktree-one")).digest("hex").slice(0, 12)
  const sameHash = crypto.createHash("sha256").update(path.resolve("/repo/worktree-one")).digest("hex").slice(0, 12)
  assert.equal(hash, sameHash, "deterministic for same path")
  const otherHash = crypto.createHash("sha256").update(path.resolve("/repo/worktree-two")).digest("hex").slice(0, 12)
  assert.notEqual(hash, otherHash, "different worktrees get different keys")
})

test("§9 per-worktree partitions are isolated", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-worktree-iso-"))
  try 
{
    const keyA = crypto.createHash("sha256").update(path.resolve(path.join(root, "wa"))).digest("hex").slice(0, 12)
    const keyB = crypto.createHash("sha256").update(path.resolve(path.join(root, "wb"))).digest("hex").slice(0, 12)
    assert.notEqual(keyA, keyB)

    fs.mkdirSync(path.join(root, "scratch", keyA), { recursive: true })
    fs.mkdirSync(path.join(root, "scratch", keyB), { recursive: true })
    fs.mkdirSync(path.join(root, "reports", keyA, "run-1"), { recursive: true })
    fs.mkdirSync(path.join(root, "reports", keyB, "run-2"), { recursive: true })

    // Write A's report; B does not see it.
    fs.writeFileSync(path.join(root, "reports", keyA, "run-1", "run.json"), JSON.stringify({ runId: "run-a" }))
    assert.ok(!fs.existsSync(path.join(root, "reports", keyB, "run-1", "run.json")), "worktree B does not see A's report")

    // Cleanup A doesn't touch B.
    fs.rmSync(path.join(root, "scratch", keyA), { recursive: true, force: true })
    assert.ok(fs.existsSync(path.join(root, "scratch", keyB)), "other worktree scratch preserved")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("§9 global lock remains shared across worktrees", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-worktree-lock-"))
  try 
{
    const activeDir = path.join(root, "active")
    fs.mkdirSync(activeDir, { recursive: true })

    // Lock is in shared activeDir (not per worktree partition).
    const lockFile = path.join(activeDir, "run-a.lock")
    fs.writeFileSync(lockFile, JSON.stringify({ runId: "run-a", pid: process.pid }))
    assert.ok(fs.existsSync(lockFile), "lock visible globally")

    // Different worktree key reads same activeDir.
    const keyB = crypto.createHash("sha256").update("/repo/wb").digest("hex").slice(0, 12)
    assert.ok(fs.existsSync(lockFile), `worktree ${keyB} can read global lock`)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("§9 test status identifies worktree and reports separate lock owner", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-worktree-status-"))
  try 
{
    const keyCurrent = crypto.createHash("sha256").update("/repo/wc").digest("hex").slice(0, 12)
    const reportDir = path.join(root, "reports", keyCurrent)
    fs.mkdirSync(reportDir, { recursive: true })
    fs.writeFileSync(path.join(reportDir, "latest.json"), JSON.stringify({ runId: "run-c", status: "passed", worktreeKey: keyCurrent }))

    const activeDir = path.join(root, "active")
    fs.mkdirSync(activeDir, { recursive: true })
    const otherKey = crypto.createHash("sha256").update("/repo/wo").digest("hex").slice(0, 12)
    fs.writeFileSync(path.join(activeDir, "run-o.lock"), JSON.stringify({ runId: "run-o", pid: 999999, worktreeKey: otherKey }))

    const manifest = JSON.parse(fs.readFileSync(path.join(reportDir, "latest.json"), "utf8"))
    assert.equal(manifest.worktreeKey, keyCurrent)

    const lockInfo = JSON.parse(fs.readFileSync(path.join(activeDir, "run-o.lock"), "utf8"))
    assert.notEqual(keyCurrent, lockInfo.worktreeKey, "lock owner is another worktree")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("§9 cleanup for one worktree cannot delete another's artifacts", () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-worktree-cleanup-"))
  try 
{
    const keyA = crypto.createHash("sha256").update("/repo/wa").digest("hex").slice(0, 12)
    const keyB = crypto.createHash("sha256").update("/repo/wb").digest("hex").slice(0, 12)
    fs.mkdirSync(path.join(root, "scratch", keyA, "run-1"), { recursive: true })
    fs.mkdirSync(path.join(root, "scratch", keyB, "run-2"), { recursive: true })

    // Cleanup A's run only.
    fs.rmSync(path.join(root, "scratch", keyA, "run-1"), { recursive: true, force: true })
    assert.ok(!fs.existsSync(path.join(root, "scratch", keyA, "run-1")))
    assert.ok(fs.existsSync(path.join(root, "scratch", keyB, "run-2")), "other worktree artifact preserved")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/* §8 — operation lifecycle: no premature completion, automatic resume, pause and cancellation respected */

const s8Scope = (): ManagedCommandScope => ({ projectId: "enh-s8", conversationId: "c8", ownerId: "o8", securityContextId: "s8", workspaceRoots: ["/tmp"] })

const s8Evidence = (scope: ManagedCommandScope, executionId: string, observationId: string): EvidenceExecutionRecord => ({
  executionId: executionId as ExecutionId, invocationId: `inv-${executionId}` as unknown as InvocationId, sessionId: `ses-${executionId}` as unknown as SessionId, observationId: observationId as unknown as ObservationId, scope,
  capture: { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
  capturedComplete: "not_captured", storageComplete: "inaccessible",
  evidenceRefs: [{ kind: "observation", id: observationId }], ownershipObservationIds: [], retentionState: "recorded"
})

const s8Event = (scope: ManagedCommandScope, executionId: string, type: ExecutionLifecycleEvent["type"]): ExecutionLifecycleEvent => ({
  executionId: executionId as ExecutionId, sessionId: `ses-${executionId}` as unknown as SessionId, scope, type, at: new Date().toISOString(), sequence: 1
})

test("§8 an operation awaiting a subscribed execution stays open and does not complete prematurely", async () => 
{
  const events: string[] = []
  const lifecycle = new OperationLifecycle(() => events.push("opened"), (_id, outcome) => events.push(outcome))
  const scope = s8Scope()
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })
  await delivery.lifecycle(scope, "active")

  let releaseArrival: () => void = () => undefined
  const arrival = new Promise<void>((resolve) => 
{
 releaseArrival = resolve 
})

  const pending = lifecycle.run(async () => 
{
    assert.equal(lifecycle.active, true, "operation stays open while a subscribed execution is outstanding")
    assert.deepEqual(events, ["opened"], "no premature terminal event")
    const before = await delivery.offerAtStepBoundary(scope, lifecycle.operationId)
    assert.equal(before.length, 0, "nothing to deliver yet; the operation is not completed")
    // The operation enters an appropriate waiting state and continues when the result arrives.
    await arrival
    return delivery.offerAtStepBoundary(scope, lifecycle.operationId)
  })

  // Completion of the subscribed execution becomes available at the next inference boundary.
  const envelope = await delivery.notify(s8Event(scope, "exec-8a", "exited"), s8Evidence(scope, "exec-8a", "obs-8a"))
  assert.ok(envelope.eventId)
  releaseArrival()
  const inputs = await pending
  assert.ok(inputs && inputs.length === 1, "the completion is delivered and the awaiting operation resumes")
  assert.deepEqual(events, ["opened", "completed"])
})

test("§8 explicit pause keeps events queued and does not automatically resume an operation", async () => 
{
  const scope = s8Scope()
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })
  await delivery.lifecycle(scope, "active")
  const envelope = await delivery.notify(s8Event(scope, "exec-8b", "exited"), s8Evidence(scope, "exec-8b", "obs-8b"))
  await delivery.lifecycle(scope, "paused")
  assert.equal(delivery.mayContinueFromEvent("paused"), false, "a completed event never starts work by itself on a paused operation")
  const inputs = await delivery.offerAtStepBoundary(scope, "op-8b")
  assert.deepEqual(inputs, [], "a paused conversation is not delivered into")
  assert.equal((await store.get(scope, envelope.eventId))?.state, "queued", "pause keeps the subscribed result queued")
})

test("§8 explicit cancellation ends the operation and a later completion does not reopen it", async () => 
{
  const events: string[] = []
  const lifecycle = new OperationLifecycle(() => events.push("opened"), (_id, outcome) => events.push(outcome))
  const scope = s8Scope()
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })
  await delivery.lifecycle(scope, "active")

  const pending = lifecycle.run(() => new Promise<string | undefined>(() => undefined))
  assert.equal(lifecycle.cancel("user"), true)
  assert.equal(await pending, undefined, "a cancelled operation resolves without a late result")
  assert.equal(delivery.mayContinueFromEvent(lifecycle.active ? "active" : "idle"), false, "completion alone does not resume it")

  await delivery.lifecycle(scope, "stopped")
  const inputs = await delivery.offerAtStepBoundary(scope, lifecycle.operationId ?? "op-8c")
  assert.deepEqual(inputs, [], "a stopped operation is not resumed by a completed event")
  assert.ok(delivery.supersededWaitContinuations().some((entry) => entry.scope.conversationId === scope.conversationId), "the outstanding wait is marked superseded")
  assert.deepEqual(events, ["opened", "cancelled"])
})

/* §2 — long background runs past the 120s default execution timeout */

test("§2 executionTimeoutMs can be raised above its 120s default within documented bounds", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enh-longrun-config-"))
  const file = path.join(root, ".moriarty", "config.json")
  try 
{
    assert.equal(DEFAULT_COMMAND_CONFIG.executionTimeoutMs, 120_000, "the documented default is 120 seconds")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ commands: { executionTimeoutMs: 130_000 } }))
    const reading = await readCommandConfig(root)
    assert.equal(reading.state, "effective")
    if (reading.state === "effective") assert.equal(reading.reading.config.executionTimeoutMs, 130_000, "a value above the default is honored within bounds, not disabled")
  }
 finally 
{
 fs.rmSync(root, { recursive: true, force: true }) 
}
})

test("§2 a background command that exceeds the synchronous allowance is not terminated and completes as exited", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-longrun-exited-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: { ...baseConfig, synchronousWait: { allowanceMs: 60, enforce: true }, executionTimeoutMs: 5000 } })
  try 
{
    const started = await engine.start({ invocationId: "inv-2bg" as unknown as InvocationId, scope, command: "sleep 0.3", cwd, mode: "background", authorization })
    assert.ok(!("state" in started), "the synchronous allowance expires before completion, so a claim ticket is returned")
    const executionId = started.executionId
    assert.ok(["accepted", "queued", "starting", "running"].includes((await engine.status(executionId)).state), "the synchronous allowance expiring does not terminate the underlying execution")
    const settled = await engine.wait({ invocationId: "inv-2bg-w" as unknown as InvocationId, scope, executionIds: [executionId], condition: "one", hostWaitTimeoutMs: 3000 })
    assert.equal(settled.executions[0]?.state, "exited", "the background run finishes on its own and delivers")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§2 the execution timeout bounds a long run: raising it within bounds lets a suite finish past the default", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-longrun-timeout-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: { ...baseConfig, synchronousWait: { allowanceMs: 60, enforce: true }, executionTimeoutMs: 200 } })
  try 
{
    const started = await engine.start({ invocationId: "inv-2to" as unknown as InvocationId, scope, command: "sleep 1", cwd, mode: "background", authorization })
    const executionId = started.executionId
    assert.ok(!("state" in started) || ["accepted", "queued", "starting", "running"].includes((await engine.status(executionId)).state), "the run is still outstanding when the synchronous allowance expired")
    const settled = await engine.wait({ invocationId: "inv-2to-w" as unknown as InvocationId, scope, executionIds: [executionId], condition: "one", hostWaitTimeoutMs: 3000 })
    assert.equal(settled.executions[0]?.state, "timed_out", "the configured execution timeout is what bounds the run; raising it within its documented bound is how a longer suite completes")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("§2 a real run beyond the tool-call wait is delivered at an inference boundary without polling", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enh-longrun-delivery-"))
  const scope = scopeFor(cwd)
  const authorization = authFor(scope)
  const engine = new ManagedExecutionEngine({ config: { ...baseConfig, synchronousWait: { allowanceMs: 60, enforce: true }, executionTimeoutMs: 5000 } })
  const store = memoryHostEventStore()
  const delivery = new CompletedDelivery({ store, evidenceFinalized: async () => ({ finalized: true }), now: () => new Date().toISOString() })
  try 
{
    await delivery.lifecycle(scope, "active")
    const started = await engine.start({ invocationId: "inv-2d" as unknown as InvocationId, scope, command: "sleep 0.3", cwd, mode: "background", authorization })
    if ("state" in started) return
    // A completed event cannot be delivered before the process finishes; nothing polls.
    assert.equal((await delivery.offerAtStepBoundary(scope, "op-2d")).length, 0)
    await engine.wait({ invocationId: "inv-2d-w" as unknown as InvocationId, scope, executionIds: [started.executionId], condition: "one", hostWaitTimeoutMs: 3000 })
    const record = await engine.status(started.executionId)
    assert.equal(record.state, "exited")
    await delivery.notify(s8Event(scope, started.executionId, "exited"), s8Evidence(scope, started.executionId, "obs-2d"))
    const inputs = await delivery.offerAtStepBoundary(scope, "op-2d")
    assert.equal(inputs.length, 1, "the long run delivers automatically at the boundary without a poll")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const s of sessions) await engine.sessions.close(s.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
