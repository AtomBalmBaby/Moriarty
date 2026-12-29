import assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type { ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import type { ChildProcessTransport } from "../../extension/command/child-process-transport"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
import { ManagedSessionLimitError, ManagedSessionManager } from "../../extension/command/session-manager"
import type { TransportCompletion, TransportDispatchRequest } from "../../extension/command/transport-protocol"

const config: ManagedCommandConfig = {
  defaultSessionMode: "single",
  experimentalConcurrency: true,
  maxSessionsPerProject: 2,
  maxSessionsPerConversation: 2,
  maxConcurrentSessions: 2,
  maxConcurrentExecutionsPerProject: 4,
  maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 1024 * 1024,
  maxOutputPreviewChars: 4000,
  executionTimeoutMs: 3000,
  toolCallWaitMs: 100,
  hostWaitTimeoutMs: 100,
  mutationConcurrency: "serialize_mutating",
  nativeToolPreference: "recommend",
  terminalPresentation: "none",
  recovery: "host_restart_lost",
  platformTarget: "linux",
  synchronousWait: { allowanceMs: 0, enforce: false },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
}

class StubTransport implements ChildProcessTransport 
{
  readonly pid = 0
  dispatch(_request: TransportDispatchRequest): Promise<TransportCompletion> 
{
    throw new Error("not used")
  }
  async cancelActive(_reason: "cancel" | "timeout"): Promise<TransportCompletion> 
{
    throw new Error("not used")
  }
  async reset(): Promise<void> 
{}
  async close(): Promise<"verified" | "unresolved"> 
{
 return "verified" 
}
}

class BarrierCloseTransport implements ChildProcessTransport 
{
  readonly pid = 0
  readonly closeEntered = createBarrier()
  readonly closeRelease = createBarrier()
  closeError?: Error
  closeOutcome: "verified" | "unresolved" = "verified"
  dispatch(_request: TransportDispatchRequest): Promise<TransportCompletion> 
{
 throw new Error("not used") 
}
  async cancelActive(_reason: "cancel" | "timeout"): Promise<TransportCompletion> 
{
 throw new Error("not used") 
}
  async reset(): Promise<void> 
{}
  async close(): Promise<"verified" | "unresolved"> 
{
    this.closeEntered.resolve()
    await this.closeRelease.promise
    if (this.closeError) throw this.closeError
    return this.closeOutcome
  }
}

function createBarrier(): { promise: Promise<void>; resolve: () => void } 
{
  let resolve!: () => void
  const promise = new Promise<void>(done => 
{
 resolve = done 
})
  return { promise, resolve }
}

test("explicit cwd and temporary sessions get independent identities", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cwd-"))
  const scope: ManagedCommandScope = {
    projectId: "p-cwd", conversationId: "c-cwd", ownerId: "o-cwd", securityContextId: "s-cwd", workspaceRoots: [cwd]
  }
  const roomy = { ...config, maxSessionsPerProject: 3, maxSessionsPerConversation: 3, maxConcurrentSessions: 3 }
  const manager = new ManagedSessionManager({ config: roomy })
  try 
{
    const persistent = await manager.create({ scope, cwd, allowExperimentalConcurrency: false })
    const temporaryA = await manager.create({ scope, cwd, temporary: true, allowExperimentalConcurrency: true })
    const temporaryB = await manager.create({ scope, cwd, temporary: true, allowExperimentalConcurrency: true })
    assert.equal(persistent.cwd, path.resolve(cwd))
    assert.equal(temporaryA.cwd, path.resolve(cwd))
    assert.notEqual(temporaryA.sessionId, temporaryB.sessionId)
    assert.equal(temporaryA.temporary, true)
  }
 finally 
{
    for (const session of await manager.list(scope)) 
{
      await manager.close(session.sessionId, "host_shutdown")
    }
    assert.equal((await manager.list(scope)).length, 0, "temporary and persistent sessions leave no active resource behind")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("implicit session reuses and experimental sessions enforce limits", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-sessions-"))
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  const manager = new ManagedSessionManager({ config })
  try 
{
    const implicitA = await manager.create({ scope, cwd, allowExperimentalConcurrency: false })
    const implicitB = await manager.create({ scope, cwd, allowExperimentalConcurrency: false })
    assert.equal(implicitA.sessionId, implicitB.sessionId)

    const first = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(first.sessionId)
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)
  }
 finally 
{
    const sessions = await manager.list(scope)
    for (const session of sessions) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("explicit session selection rejects cross-scope access", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-scope-"))
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  const manager = new ManagedSessionManager({ config })
  try 
{
    await manager.create({ scope, cwd })
    const otherScope = { ...scope, ownerId: "other-owner", securityContextId: "other-security" }
    const matching = await manager.list(otherScope)
    assert.deepEqual(matching, [])
  }
 finally 
{
    await manager.close(await (async () => 
{
      const sessions = await manager.list(scope)
      return sessions[0]?.sessionId
    })() as never, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("concurrent creation and reset are serialized and enforce session limits", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-create-race-"))
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  const manager = new ManagedSessionManager({ config })
  try 
{
    const a = manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const b = manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const c = manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const results = await Promise.allSettled([a, b, c])
    assert.equal(results.filter(result => result.status === "fulfilled").length, 2)
  }
 finally 
{
    const sessions = await manager.list(scope)
    for (const session of sessions) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("simultaneous cross-conversation creation cannot exceed global and project limits", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-create-barrier-"))
  const raceConfig = { ...config, maxSessionsPerProject: 2, maxSessionsPerConversation: 2, maxConcurrentSessions: 2 }
  const manager = new ManagedSessionManager({
    config: raceConfig,
    transportFactory: () => new StubTransport()
  })
  let releaseFirst!: () => void
  const gate = new Promise<void>(resolve => 
{
 releaseFirst = resolve 
})
  const originalList = manager.list.bind(manager)
  const mutableManager = manager as unknown as {
    list(scope: ManagedCommandScope): Promise<import("../../common/managed-command-contract").ShellSessionRecord[]>
  }
  mutableManager.list = async scope => 
{
    await gate
    return originalList(scope)
  }
  try 
{
    const a = manager.create({
      scope: { projectId: "p", conversationId: "c1", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] },
      cwd,
      allowExperimentalConcurrency: true
    })
    const b = manager.create({
      scope: { projectId: "p", conversationId: "c2", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] },
      cwd,
      allowExperimentalConcurrency: true
    })
    const c = manager.create({
      scope: { projectId: "p", conversationId: "c3", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] },
      cwd,
      allowExperimentalConcurrency: true
    })
    await Promise.resolve()
    releaseFirst()
    const results = await Promise.allSettled([a, b, c])
    assert.equal(results.filter(result => result.status === "fulfilled").length, 2)
  }
 finally 
{
    releaseFirst()
    for (const session of await manager.list({ projectId: "p", conversationId: "c1", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] })) 
{
      await manager.close(session.sessionId, "host_shutdown")
    }
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("close releases capacity and reset replacement failure is releasable", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-lifecycle-capacity-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  let factoryCalls = 0
  const manager = new ManagedSessionManager({
    config: limited,
    transportFactory: () => 
{
      factoryCalls++
      if (factoryCalls === 2) throw new Error("intentional reset replacement failure")
      return new StubTransport()
    }
  })
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  try 
{
    const first = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => manager.reset(first.sessionId), /reset replacement/)
    assert.equal((await manager.get(first.sessionId))?.state, "failed")
    const replacement = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(replacement.sessionId)
    await manager.close(replacement.sessionId, "requested")
    const afterClose = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(afterClose.sessionId)
  }
 finally 
{
    for (const session of await manager.list(scope)) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("failed creation releases session capacity", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-create-failure-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  let calls = 0
  const manager = new ManagedSessionManager({
    config: limited,
    transportFactory: () => 
{
      calls++
      if (calls === 1) throw new Error("intentional factory failure")
      return new StubTransport()
    }
  })
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  try 
{
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /intentional/)
    const retry = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(retry.sessionId)
  }
 finally 
{
    for (const session of await manager.list(scope)) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("session limits are enforced regardless of the experimental flag", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-session-limits-"))
  const disabled = { ...config, experimentalConcurrency: false }
  const manager = new ManagedSessionManager({ config: disabled })
  const c1 = { projectId: "p", conversationId: "c1", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  const c2 = { projectId: "p", conversationId: "c2", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const created = await manager.create({ scope: c1, cwd, allowExperimentalConcurrency: true })
    assert.ok(created.sessionId, "the experimental flag no longer refuses admission on its own")
  } 
finally 
{
    for (const session of await manager.list(c1)) 
    {
      await manager.close(session.sessionId, "host_shutdown")
    }
  }
  const fixtureManager = new ManagedSessionManager({ config: { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 2, maxConcurrentSessions: 2 } })
  try 
{
    await fixtureManager.create({ scope: c1, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => fixtureManager.create({ scope: c2, cwd, allowExperimentalConcurrency: true }), /limit/)
  } 
finally 
{
    for (const scope of [c1, c2]) 
    {
      for (const session of await fixtureManager.list(scope)) 
      {
        await fixtureManager.close(session.sessionId, "host_shutdown")
      }
    }
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("close retains capacity until cleanup and failed close retains ownership", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-close-admission-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  const transport = new BarrierCloseTransport()
  const manager = new ManagedSessionManager({ config: limited, transportFactory: () => transport })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const first = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const closing = manager.close(first.sessionId, "requested")
    await transport.closeEntered.promise
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)
    transport.closeRelease.resolve()
    await closing
    const after = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(after.sessionId)
  }
 finally 
{
    for (const session of await manager.list(scope)) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  const failedTransport = new BarrierCloseTransport()
  failedTransport.closeError = new Error("intentional close failure")
  const failedManager = new ManagedSessionManager({ config: limited, transportFactory: () => failedTransport })
  try 
{
    const failed = await failedManager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const closing = failedManager.close(failed.sessionId, "requested")
    await failedTransport.closeEntered.promise
    await assert.rejects(() => failedManager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)
    failedTransport.closeRelease.resolve()
    await assert.rejects(closing, /close failure/)
    assert.equal((await failedManager.get(failed.sessionId))?.state, "failed")
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("repeated unresolved close and failed reset cleanup retain ownership", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-unresolved-lifecycle-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  const transport = new BarrierCloseTransport()
  transport.closeOutcome = "unresolved"
  const manager = new ManagedSessionManager({ config: limited, transportFactory: () => transport })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const session = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const firstClose = manager.close(session.sessionId, "requested")
    await transport.closeEntered.promise
    transport.closeRelease.resolve()
    await assert.rejects(firstClose, /cleanup is unresolved/)
    assert.equal((await manager.get(session.sessionId))?.state, "failed")
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)

    const secondClose = manager.close(session.sessionId, "requested")
    await assert.rejects(secondClose, /cleanup is unresolved/)
    assert.equal((await manager.get(session.sessionId))?.state, "failed")
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)

    const resetTransport = new BarrierCloseTransport()
    resetTransport.closeOutcome = "unresolved"
    resetTransport.closeRelease.resolve()
    const resetManager = new ManagedSessionManager({ config: limited, transportFactory: () => resetTransport })
    const resetSession = await resetManager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => resetManager.reset(resetSession.sessionId), /cleanup is unresolved/)
    assert.equal((await resetManager.get(resetSession.sessionId))?.state, "failed")
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("successful repeated close recovery releases retained session capacity", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-close-recovery-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  const transport = new BarrierCloseTransport()
  transport.closeOutcome = "unresolved"
  transport.closeRelease.resolve()
  const manager = new ManagedSessionManager({ config: limited, transportFactory: () => transport })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const session = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => manager.close(session.sessionId, "requested"), /cleanup is unresolved/)
    assert.equal((await manager.get(session.sessionId))?.state, "failed")
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)
    transport.closeOutcome = "verified"
    await manager.close(session.sessionId, "requested")
    assert.equal((await manager.get(session.sessionId))?.state, "closed")
    const recovered = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(recovered.sessionId)
  }
 finally 
{
    for (const session of await manager.list(scope)) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("competing reset and close cannot create replacement transport", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-reset-close-race-"))
  const transport = new BarrierCloseTransport()
  let factoryCalls = 0
  const manager = new ManagedSessionManager({
    config,
    transportFactory: () => 
{
      factoryCalls++
      return transport
    }
  })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const session = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const reset = manager.reset(session.sessionId)
    await transport.closeEntered.promise
    const closing = manager.close(session.sessionId, "requested")
    transport.closeRelease.resolve()
    await assert.rejects(reset, /changed|closed|resetting/)
    await closing
    assert.equal((await manager.get(session.sessionId))?.state, "closed")
    assert.equal(factoryCalls, 1)
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("reset replaces transport and close marks terminal state", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-reset-"))
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  const manager = new ManagedSessionManager({ config })
  try 
{
    const session = await manager.create({ scope, cwd })
    const before = manager.transport(session.sessionId)
    const reset = await manager.reset(session.sessionId)
    assert.equal(reset.state, "idle")
    assert.notEqual(before, manager.transport(session.sessionId))
    await manager.close(session.sessionId, "requested")
    assert.equal((await manager.get(session.sessionId))?.state, "closed")
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("zero configured limits mean unlimited admission", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-unlimited-"))
  const unlimited = { ...config, maxSessionsPerProject: 0, maxSessionsPerConversation: 0, maxConcurrentSessions: 0 }
  const manager = new ManagedSessionManager({ config: unlimited, transportFactory: () => new StubTransport() })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    for (let index = 0; index < 5; index += 1) 
{
      const session = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
      assert.ok(session.sessionId)
    }
    assert.equal(manager.capacity(scope).liveSessions, 5)
  } 
finally 
{
    for (const session of manager.listLive()) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("closed sessions never count against live capacity", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-closed-capacity-"))
  const limited = { ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 }
  const manager = new ManagedSessionManager({ config: limited, transportFactory: () => new StubTransport() })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const first = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await manager.close(first.sessionId, "requested")
    const second = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.ok(second.sessionId, "a historically closed session does not occupy live capacity")
    assert.equal(manager.capacity(scope).liveSessions, 1)
  } 
finally 
{
    for (const session of manager.listLive()) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("limit refusal names the exact limit, consumption and occupying sessions", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-limit-error-"))
  const limited = { ...config, maxSessionsPerProject: 8, maxSessionsPerConversation: 8, maxConcurrentSessions: 2 }
  const manager = new ManagedSessionManager({ config: limited, transportFactory: () => new StubTransport() })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    const first = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    const second = await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), (error: unknown) => 
{
      assert.ok(error instanceof ManagedSessionLimitError)
      assert.equal(error.limitKey, "maxConcurrentSessions")
      assert.equal(error.limit, 2)
      assert.equal(error.live, 2)
      assert.ok(error.occupyingSessionIds.includes(first.sessionId))
      assert.ok(error.occupyingSessionIds.includes(second.sessionId))
      return true
    })
    const report = manager.capacity(scope)
    assert.equal(report.limits.maxConcurrentSessions, 2)
    assert.equal(report.liveSessions, 2)
  } 
finally 
{
    for (const session of manager.listLive()) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("retired conversation sessions and shutdown close shells after explicit settlement", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-retirement-"))
  const manager = new ManagedSessionManager({ config, transportFactory: () => new StubTransport() })
  const engine = new ManagedExecutionEngine({ config, sessions: manager })
  const base = { projectId: "p", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  const scopeA = { ...base, conversationId: "c1" }
  const scopeB = { ...base, conversationId: "c2" }
  try 
{
    const a = await manager.create({ scope: scopeA, cwd, allowExperimentalConcurrency: true })
    const b = await manager.create({ scope: scopeB, cwd, allowExperimentalConcurrency: true })
    const retired = await engine.closeRetiredSessions("c1", "conversation_closed")
    assert.deepEqual(retired.closed, [b.sessionId])
    assert.deepEqual(retired.cancelled, [], "no execution was running, so nothing was terminated")
    assert.equal((await manager.get(b.sessionId))?.state, "closed")
    assert.equal((await manager.get(a.sessionId))?.state, "idle")
    const shutdown = await engine.shutdown()
    assert.deepEqual(shutdown.closed, [a.sessionId])
    assert.equal((await manager.get(a.sessionId))?.state, "closed")
    assert.equal(manager.capacity(scopeA).liveSessions, 0)
  } 
finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("applyConfig moves the resolved limits into admission", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-apply-config-"))
  const manager = new ManagedSessionManager({ config: { ...config, maxConcurrentSessions: 0 }, transportFactory: () => new StubTransport() })
  const engine = new ManagedExecutionEngine({ config: { ...config, maxConcurrentSessions: 0 }, sessions: manager })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd] }
  try 
{
    engine.applyConfig({ ...config, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1 })
    assert.equal(manager.capacity(scope).limits.maxConcurrentSessions, 1)
    await manager.create({ scope, cwd, allowExperimentalConcurrency: true })
    await assert.rejects(() => manager.create({ scope, cwd, allowExperimentalConcurrency: true }), /limit/)
  } 
finally 
{
    for (const session of manager.listLive()) await manager.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
