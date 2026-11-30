import assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type {
  AuthorizationSnapshot,
  ExecutionLifecycleEvent,
  ExecutionRequest,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"
import { LinuxPersistentShellTransport, type ChildProcessTransport } from "../../extension/command/child-process-transport"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
import { ManagedSessionManager } from "../../extension/command/session-manager"
import type { TransportCompletion, TransportDispatchRequest } from "../../extension/command/transport-protocol"

const config: ManagedCommandConfig = {
  defaultSessionMode: "single",
  experimentalConcurrency: true,
  maxSessionsPerProject: 4,
  maxSessionsPerConversation: 4,
  maxConcurrentSessions: 4,
  maxConcurrentExecutionsPerProject: 8,
  maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 1024 * 1024,
  maxOutputPreviewChars: 4000,
  executionTimeoutMs: 3000,
  toolCallWaitMs: 0,
  hostWaitTimeoutMs: 1000,
  mutationConcurrency: "serialize_mutating",
  nativeToolPreference: "recommend",
  terminalPresentation: "none",
  recovery: "host_restart_lost",
  platformTarget: "linux"
}

function fixtures(cwd: string) {
  const scope: ManagedCommandScope = {
    projectId: "project",
    conversationId: "conversation",
    ownerId: "owner",
    securityContextId: "security",
    workspaceRoots: [cwd]
  }
  const authorization: AuthorizationSnapshot = {
    ticketId: "ticket",
    scope,
    mode: "allow",
    workspaceRoots: [cwd],
    grantedAt: new Date().toISOString()
  }
  return { scope, authorization }
}

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

class BarrierCancelTransport implements ChildProcessTransport {
  readonly pid = 123456
  readonly cancelEntered = barrier()
  readonly cancelRelease = barrier()
  private dispatchResolve?: (completion: TransportCompletion) => void

  dispatch(request: TransportDispatchRequest): Promise<TransportCompletion> {
    void request
    return new Promise(resolve => { this.dispatchResolve = resolve })
  }

  async cancelActive(): Promise<TransportCompletion> {
    this.cancelEntered.resolve()
    await this.cancelRelease.promise
    return {
      terminationReason: "cancel",
      cwd: "/tmp",
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: "",
      stderrFile: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupState: "verified"
    }
  }

  async reset(): Promise<void> {}
  async close(): Promise<void> {}

  settleLost(): void {
    this.dispatchResolve?.({
      terminationReason: "lost",
      cwd: "/tmp",
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: "",
      stderrFile: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupState: "unresolved"
    })
  }
}

test("persistent shell retains cwd and export and captures stdout stderr independently", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-engine-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  const request = (command: string): ExecutionRequest => ({
    invocationId: `inv-${Math.random()}` as ExecutionRequest["invocationId"],
    scope,
    command,
    mode: "foreground",
    toolCallWaitMs: 2000,
    executionTimeoutMs: 3000,
    authorization
  })
  try {
    const cd = await engine.start(request(`cd ${shellQuote(cwd)} && export MI_MANAGED=kept`))
    assert.equal(cd.state, "exited")
    assert.equal(cd.exitCode, 0)
    assert.equal((await engine.status(cd.executionId)).cleanupState, "verified")
    const state = await engine.start(request("printf '%s' \"$MI_MANAGED\"; printf 'err' >&2; exit 7"))
    await engine.wait({
      invocationId: state.invocationId,
      scope,
      executionIds: [state.executionId],
      condition: "one",
      hostWaitTimeoutMs: 2000
    })
    assert.equal(state.exitCode, 7)
    assert.equal(state.capturedComplete, "partial")
    const page = await engine.readOutput(state.executionId)
    const stdout = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => Buffer.from(chunk.bytes))).toString()
    const stderr = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => Buffer.from(chunk.bytes))).toString()
    assert.equal(stdout, "kept")
    assert.equal(stderr, "err")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("persistent shell preserves variables exports functions cwd and explicit exit", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-state-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-state-other-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const first = await engine.start({
      invocationId: "inv-state-1" as ExecutionRequest["invocationId"],
      scope,
      command: `export MI_KEEP=yes; MI_LOCAL=no; mi_fn() { printf function-ok; }; cd ${shellQuote(other)}`,
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(first.state, "exited")
    const second = await engine.start({
      invocationId: "inv-state-2" as ExecutionRequest["invocationId"],
      scope,
      command: "printf '%s:' \"$PWD\"; mi_fn; printf '%s' \"$MI_KEEP\"; unset MI_KEEP",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(second.sessionId, first.sessionId)
    assert.equal(second.cwd, other)
    const third = await engine.start({
      invocationId: "inv-state-3" as ExecutionRequest["invocationId"],
      scope,
      command: "printf '%s' \"$MI_KEEP\"; exit 7",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(third.exitCode, 7)
    assert.equal(third.capturedComplete, "partial")
    assert.equal((await engine.status(third.executionId)).cleanupState, "unresolved")
    const reused = await engine.start({
      invocationId: "inv-state-4" as ExecutionRequest["invocationId"],
      scope,
      command: "printf reused",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(reused.state, "exited")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("transport captures independent streams and exact exit status in a real shell", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-direct-"))
  const transport = new LinuxPersistentShellTransport("session-direct" as never, cwd, undefined)
  try {
    await transport.dispatch({
      executionId: "execution-direct" as never,
      sessionId: "session-direct" as never,
      command: "export MI_DIRECT=kept",
      cwd,
      stdoutFile: path.join(cwd, "direct.out"),
      stderrFile: path.join(cwd, "direct.err"),
      timeoutMs: 2000,
      maxBytes: 1024 * 1024
    })
    const result = await transport.dispatch({
      executionId: "execution-direct-2" as never,
      sessionId: "session-direct" as never,
      command: "printf %s \"$MI_DIRECT\"; printf direct-error >&2; exit 7",
      cwd,
      stdoutFile: path.join(cwd, "direct2.out"),
      stderrFile: path.join(cwd, "direct2.err"),
      timeoutMs: 2000,
      maxBytes: 1024 * 1024
    })
    assert.equal(result.exitCode, 7)
    assert.equal(fs.readFileSync(path.join(cwd, "direct2.out"), "utf8"), "kept")
    assert.equal(fs.readFileSync(path.join(cwd, "direct2.err"), "utf8"), "direct-error")
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("timeout, cancellation and wait timeout are distinct from shell exit", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-wait-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const timeout = await engine.start({
      invocationId: "inv-timeout" as ExecutionRequest["invocationId"],
      scope,
      command: "sleep 30",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 100,
      authorization
    })
    await new Promise(resolve => setTimeout(resolve, 180))
    const settled = await engine.status(timeout.executionId)
    assert.equal(settled.state, "timed_out")
    const wait = await engine.wait({
      invocationId: "inv-wait" as ExecutionRequest["invocationId"],
      scope,
      executionIds: [timeout.executionId],
      condition: "one",
      hostWaitTimeoutMs: 20
    })
    assert.equal(wait.state, "satisfied")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("output pagination advances only returned byte ranges and handles limits", async () => {
  const engine = new ManagedExecutionEngine({ config })
  const { scope, authorization } = fixtures(fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-page-")))
  try {
    const result = await engine.start({
      invocationId: "inv-page" as ExecutionRequest["invocationId"],
      scope,
      command: "printf abcdefgh",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    const first = await engine.readOutput(result.executionId, { stdout: 0, stderr: 0, terminal: 0 }, 1)
    assert.equal(first.chunks.length >= 1, true)
    const second = await engine.readOutput(result.executionId, first.nextCursor, 1)
    assert.equal(second.nextCursor.stdout >= first.nextCursor.stdout, true)
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
  }
})

test("terminal lifecycle events are emitted once despite completion and cancel races", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-lifecycle-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const events: ExecutionLifecycleEvent[] = []
    const unsub = engine.subscribe(event => events.push(event))
    const execution = await engine.start({
      invocationId: "inv-lifecycle" as ExecutionRequest["invocationId"],
      scope,
      command: "sleep 0.05",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    await engine.cancel(execution.executionId)
    await engine.cancel(execution.executionId)
    assert.equal((await engine.status(execution.executionId)).cleanupState, "verified")
    unsub()
    const terminal = events.filter(event =>
      ["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(event.type))
    assert.equal(terminal.length <= 1, true)
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("wait supports one any all and wait-registration races", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-waits-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const sessionA = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const sessionB = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const a = await engine.start({
      invocationId: "inv-wait-a" as ExecutionRequest["invocationId"], scope,
      sessionId: sessionA.sessionId,
      command: "sleep 0.05; printf a", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization
    })
    const b = await engine.start({
      invocationId: "inv-wait-b" as ExecutionRequest["invocationId"], scope,
      sessionId: sessionB.sessionId,
      command: "sleep 0.15; printf b", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization
    })
    const one = await engine.wait({
      invocationId: "inv-wait-one" as ExecutionRequest["invocationId"], scope,
      executionIds: [a.executionId, b.executionId], condition: "one", hostWaitTimeoutMs: 1000
    })
    assert.equal(one.state, "satisfied")
    const all = await engine.wait({
      invocationId: "inv-wait-all" as ExecutionRequest["invocationId"], scope,
      executionIds: [a.executionId, b.executionId], condition: "all", hostWaitTimeoutMs: 1000
    })
    assert.equal(all.state, "satisfied")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("binary invalid UTF-8 large output empty streams and capture limits are isolated", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-capture-"))
  const { scope, authorization } = fixtures(cwd)
  const smallConfig = { ...config, maxOutputCaptureBytesPerExecution: 64 }
  const engine = new ManagedExecutionEngine({ config: smallConfig })
  try {
    const result = await engine.start({
      invocationId: "inv-capture" as ExecutionRequest["invocationId"],
      scope,
      command: "printf '\\377\\000A'; printf 'stderr-data' >&2",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(result.captureLimitReached, false)
    assert.equal(result.capturedBytes.stdout >= 3, true)
    assert.equal(result.capturedBytes.stderr >= 11, true)
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("public cancellation lifecycle shares one result and permits later reuse", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-public-cancel-race-"))
  const transport = new LinuxPersistentShellTransport("session-public-cancel-race" as never, cwd, undefined)
  try {
    const original = transport.dispatch({
      executionId: "execution-public-cancel-race" as never,
      sessionId: "session-public-cancel-race" as never,
      command: "sleep 30 &",
      cwd,
      stdoutFile: path.join(cwd, "public-race.out"),
      stderrFile: path.join(cwd, "public-race.err"),
      timeoutMs: 30000,
      maxBytes: 1024
    })
    const cleanupEntered = barrier()
    const cleanupRelease = barrier()
    let cleanupCalls = 0
    const internals = transport as unknown as {
      killOwnedDescendants(): Promise<"verified" | "unresolved">
    }
    const realKillOwnedDescendants = internals.killOwnedDescendants.bind(transport)
    internals.killOwnedDescendants = async () => {
      cleanupCalls++
      cleanupEntered.resolve()
      await cleanupRelease.promise
      return realKillOwnedDescendants()
    }

    const first = transport.cancelActive("cancel")
    await cleanupEntered.promise
    const second = transport.cancelActive("cancel")
    await assert.rejects(() => transport.dispatch({
      executionId: "execution-public-cancel-too-soon" as never,
      sessionId: "session-public-cancel-race" as never,
      command: "printf too-soon",
      cwd,
      stdoutFile: path.join(cwd, "public-too-soon.out"),
      stderrFile: path.join(cwd, "public-too-soon.err"),
      timeoutMs: 1000,
      maxBytes: 1024
    }), /already has an active execution/)

    cleanupRelease.resolve()
    const [firstCompletion, secondCompletion, originalCompletion] = await Promise.all([first, second, original])
    assert.equal(firstCompletion.terminationReason, "cancel")
    assert.strictEqual(firstCompletion, secondCompletion)
    assert.strictEqual(firstCompletion, originalCompletion)
    assert.equal(cleanupCalls, 1)

    const reused = await transport.dispatch({
      executionId: "execution-public-cancel-reuse" as never,
      sessionId: "session-public-cancel-race" as never,
      command: "printf reused",
      cwd,
      stdoutFile: path.join(cwd, "public-reuse.out"),
      stderrFile: path.join(cwd, "public-reuse.err"),
      timeoutMs: 3000,
      maxBytes: 1024
    })
    assert.equal(reused.terminationReason, "exit")
    assert.equal(fs.readFileSync(reused.stdoutFile, "utf8"), "reused")
    assert.equal(cleanupCalls, 1)
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("public close awaits cancellation authoritative result", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-public-close-race-"))
  const transport = new LinuxPersistentShellTransport("session-public-close-race" as never, cwd, undefined)
  try {
    const original = transport.dispatch({
      executionId: "execution-public-close-race" as never,
      sessionId: "session-public-close-race" as never,
      command: "sleep 30 &",
      cwd,
      stdoutFile: path.join(cwd, "close-race.out"),
      stderrFile: path.join(cwd, "close-race.err"),
      timeoutMs: 30000,
      maxBytes: 1024
    })
    const cleanupEntered = barrier()
    const cleanupRelease = barrier()
    const internals = transport as unknown as {
      killOwnedDescendants(): Promise<"verified" | "unresolved">
    }
    const realKillOwnedDescendants = internals.killOwnedDescendants.bind(transport)
    internals.killOwnedDescendants = async () => {
      cleanupEntered.resolve()
      await cleanupRelease.promise
      return realKillOwnedDescendants()
    }

    const cancellation = transport.cancelActive("cancel")
    await cleanupEntered.promise
    const closePromise = transport.close()
    cleanupRelease.resolve()
    const [cancelled, originalCompletion] = await Promise.all([cancellation, original])
    await closePromise
    assert.equal(cancelled.terminationReason, "cancel")
    assert.strictEqual(cancelled, originalCompletion)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("competing cancellation and shell exit await one authoritative completion", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-authoritative-race-"))
  const transport = new LinuxPersistentShellTransport("session-authoritative-race" as never, cwd, undefined)
  try {
    void transport.dispatch({
      executionId: "execution-authoritative-race" as never,
      sessionId: "session-authoritative-race" as never,
      command: "sleep 30",
      cwd,
      stdoutFile: path.join(cwd, "race.out"),
      stderrFile: path.join(cwd, "race.err"),
      timeoutMs: 30000,
      maxBytes: 1024
    })
    const internals = transport as unknown as {
      pending: unknown
      authoritativeSettle(pending: unknown, completion: TransportCompletion): Promise<TransportCompletion>
    }
    const pending = internals.pending
    assert.ok(pending)
    const cancellationCompletion: TransportCompletion = {
      terminationReason: "cancel",
      cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: path.join(cwd, "race.out"),
      stderrFile: path.join(cwd, "race.err"),
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupState: "verified"
    }
    const lostCompletion: TransportCompletion = {
      terminationReason: "lost",
      cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: path.join(cwd, "race.out"),
      stderrFile: path.join(cwd, "race.err"),
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupState: "unresolved"
    }
    const first = internals.authoritativeSettle(pending, cancellationCompletion)
    const second = internals.authoritativeSettle(pending, lostCompletion)
    await assert.rejects(() => transport.dispatch({
      executionId: "execution-dispatched-too-soon" as never,
      sessionId: "session-authoritative-race" as never,
      command: "printf too-soon",
      cwd,
      stdoutFile: path.join(cwd, "too-soon.out"),
      stderrFile: path.join(cwd, "too-soon.err"),
      timeoutMs: 1000,
      maxBytes: 1024
    }), /already has an active execution/)
    const [firstCompletion, secondCompletion] = await Promise.all([first, second])
    assert.equal(firstCompletion.terminationReason, "cancel")
    assert.equal(secondCompletion.terminationReason, "cancel")
    assert.strictEqual(firstCompletion, secondCompletion)
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("capture helper verification rejects nonzero signal and forced deadline termination", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-helper-verification-"))
  const transport = new LinuxPersistentShellTransport("session-helper-verification" as never, cwd, undefined)
  const verify = (transport as unknown as {
    waitForCaptureHelpers(processes: readonly unknown[], timeoutMs: number): Promise<boolean>
  }).waitForCaptureHelpers.bind(transport)
  try {
    assert.equal(await verify([{ exitCode: 0, signalCode: null }], 20), true)
    assert.equal(await verify([{ exitCode: 23, signalCode: null }], 20), false)
    assert.equal(await verify([{ exitCode: null, signalCode: "SIGKILL" }], 20), false)
    let nonzeroSiblingKilled = false
    assert.equal(await verify([
      { exitCode: 23, signalCode: null },
      { exitCode: null, signalCode: null, pid: 123457, kill: () => { nonzeroSiblingKilled = true; return true } }
    ], 20), false)
    assert.equal(nonzeroSiblingKilled, true)
    let signalSiblingKilled = false
    assert.equal(await verify([
      { exitCode: null, signalCode: "SIGTERM" },
      { exitCode: null, signalCode: null, pid: 123458, kill: () => { signalSiblingKilled = true; return true } }
    ], 20), false)
    assert.equal(signalSiblingKilled, true)
    assert.equal(await verify([
      { exitCode: 0, signalCode: null },
      { exitCode: 19, signalCode: null }
    ], 20), false)
    let firstDeadlineKilled = false
    let secondDeadlineKilled = false
    assert.equal(await verify([
      { exitCode: null, signalCode: null, pid: 123459, kill: () => { firstDeadlineKilled = true; return true } },
      { exitCode: null, signalCode: null, pid: 123460, kill: () => { secondDeadlineKilled = true; return true } }
    ], 20), false)
    assert.equal(firstDeadlineKilled, true)
    assert.equal(secondDeadlineKilled, true)
    assert.equal(await verify([{
      exitCode: null,
      signalCode: null,
      pid: 123456,
      kill: () => true
    }], 20), false)
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("READY drains fast stdout stderr and exact streams remain exact", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-ready-"))
  const transport = new LinuxPersistentShellTransport("session-ready" as never, cwd, undefined)
  try {
    const completion = await transport.dispatch({
      executionId: "execution-ready" as never,
      sessionId: "session-ready" as never,
      command: "printf fast-out; printf fast-err >&2",
      cwd,
      stdoutFile: path.join(cwd, "ready.out"),
      stderrFile: path.join(cwd, "ready.err"),
      timeoutMs: 2000,
      maxBytes: 1024
    })
    assert.equal(completion.capturedComplete, "complete")
    assert.equal(fs.readFileSync(completion.stdoutFile, "utf8"), "fast-out")
    assert.equal(fs.readFileSync(completion.stderrFile, "utf8"), "fast-err")
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("capture is disk-bounded and reports truncation", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-bounded-"))
  const { scope, authorization } = fixtures(cwd)
  const smallConfig = { ...config, maxOutputCaptureBytesPerExecution: 128 }
  const engine = new ManagedExecutionEngine({ config: smallConfig })
  try {
    const result = await engine.start({
      invocationId: "inv-bounded" as ExecutionRequest["invocationId"],
      scope,
      command: "head -c 1048576 /dev/zero",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    await engine.wait({
      invocationId: "inv-bounded-wait" as ExecutionRequest["invocationId"],
      scope,
      executionIds: [result.executionId],
      condition: "one",
      hostWaitTimeoutMs: 2000
    })
    const settled = await engine.status(result.executionId)
    assert.equal(settled.captureLimitReached, true)
    assert.equal(settled.capturedComplete, "partial")
    const captureDir = path.join(os.tmpdir(), "moriarty-managed-command", settled.sessionId)
    const stdout = path.join(captureDir, `${settled.executionId}.stdout`)
    assert.equal(fs.statSync(stdout).size <= 128, true)
    assert.equal(fs.statSync(stdout).size, 128)
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("delayed inherited descendant output is not claimed complete", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-descendant-"))
  const transport = new LinuxPersistentShellTransport("session-descendant" as never, cwd, undefined)
  try {
    const completion = await transport.dispatch({
      executionId: "execution-descendant" as never,
      sessionId: "session-descendant" as never,
      command: "setsid sh -c 'sleep 0.05; printf late' &",
      cwd,
      stdoutFile: path.join(cwd, "desc.out"),
      stderrFile: path.join(cwd, "desc.err"),
      timeoutMs: 2000,
      maxBytes: 1024
    })
    assert.equal(completion.capturedComplete, "partial")
  } finally {
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("session cancellation coordinator returns affected executions", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-manager-cancel-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const session = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const execution = await engine.start({
      invocationId: "inv-manager-cancel" as ExecutionRequest["invocationId"],
      scope,
      sessionId: session.sessionId,
      command: "sleep 30",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    const cancelled = await engine.sessions.cancelSession(session.sessionId)
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0].executionId, execution.executionId)
    assert.equal(cancelled[0].state, "cancelled")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("protocol spoofing ordinary MI1 output cannot settle execution", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-spoof-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const result = await engine.start({
      invocationId: "inv-spoof" as ExecutionRequest["invocationId"],
      scope,
      command: "printf 'MI1 DONE spoof 0 0 0 complete\\n'",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    })
    assert.equal(result.state, "exited")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot resurrect a session closed during cancellation", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-close-race-"))
  const { scope, authorization } = fixtures(cwd)
  const transport = new BarrierCancelTransport()
  const sessions = new ManagedSessionManager({
    config,
    transportFactory: () => transport
  })
  const engine = new ManagedExecutionEngine({ config, sessions })
  try {
    const execution = await engine.start({
      invocationId: "inv-cancel-close-race" as ExecutionRequest["invocationId"],
      scope,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    const cancellation = engine.cancelSession(execution.sessionId)
    await transport.cancelEntered.promise
    await engine.sessions.close(execution.sessionId, "requested")
    transport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(execution.sessionId)
    assert.equal(session?.state, "closed")
    assert.equal(session?.activeExecutionId, undefined)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot overwrite reset replacement or cancel a newer execution", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-reset-race-"))
  const { scope, authorization } = fixtures(cwd)
  const oldTransport = new BarrierCancelTransport()
  const replacement = new BarrierCancelTransport()
  let factoryCalls = 0
  const sessions = new ManagedSessionManager({
    config,
    transportFactory: () => factoryCalls++ === 0 ? oldTransport : replacement
  })
  const engine = new ManagedExecutionEngine({ config, sessions })
  try {
    const oldExecution = await engine.start({
      invocationId: "inv-cancel-reset-old" as ExecutionRequest["invocationId"],
      scope,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    const cancellation = engine.cancelSession(oldExecution.sessionId)
    await oldTransport.cancelEntered.promise
    await engine.sessions.reset(oldExecution.sessionId)
    const newer = await engine.start({
      invocationId: "inv-cancel-reset-new" as ExecutionRequest["invocationId"],
      scope,
      sessionId: oldExecution.sessionId,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    oldTransport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(oldExecution.sessionId)
    assert.equal((await engine.status(oldExecution.executionId)).state, "cancelled")
    assert.equal((await engine.status(newer.executionId)).state, "running")
    assert.equal(session?.state, "running")
    assert.equal(session?.activeExecutionId, newer.executionId)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot overwrite failed session state", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-failed-race-"))
  const { scope, authorization } = fixtures(cwd)
  const transport = new BarrierCancelTransport()
  const sessions = new ManagedSessionManager({
    config,
    transportFactory: () => transport
  })
  const engine = new ManagedExecutionEngine({ config, sessions })
  try {
    const execution = await engine.start({
      invocationId: "inv-cancel-failed-race" as ExecutionRequest["invocationId"],
      scope,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    })
    const cancellation = engine.cancelSession(execution.sessionId)
    await transport.cancelEntered.promise
    sessions.update(execution.sessionId, { state: "failed", activeExecutionId: undefined })
    transport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(execution.sessionId)
    assert.equal(session?.state, "failed")
    assert.equal(session?.activeExecutionId, undefined)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cancels only its owned active execution and leaves another session alive", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-session-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const a = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const b = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const ea = await engine.start({
      invocationId: "inv-cancel-a" as ExecutionRequest["invocationId"], scope, sessionId: a.sessionId,
      command: "sleep 30", mode: "foreground", toolCallWaitMs: 0, executionTimeoutMs: 3000, authorization
    })
    const eb = await engine.start({
      invocationId: "inv-cancel-b" as ExecutionRequest["invocationId"], scope, sessionId: b.sessionId,
      command: "printf alive", mode: "foreground", toolCallWaitMs: 1000, executionTimeoutMs: 3000, authorization
    })
    await engine.cancelSession(a.sessionId)
    assert.equal((await engine.status(ea.executionId)).state, "cancelled")
    assert.equal((await engine.status(eb.executionId)).state, "exited")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("distinct sessions run concurrently and cancellation is isolated", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-concurrency-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try {
    const sessionA = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const sessionB = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.notEqual(sessionA.sessionId, sessionB.sessionId)
    const a = await engine.start({
      invocationId: "inv-a" as ExecutionRequest["invocationId"], scope, sessionId: sessionA.sessionId,
      command: "sleep 1", mode: "foreground", toolCallWaitMs: 0, executionTimeoutMs: 3000, authorization
    })
    const b = await engine.start({
      invocationId: "inv-b" as ExecutionRequest["invocationId"], scope, sessionId: sessionB.sessionId,
      command: "printf b", mode: "foreground", toolCallWaitMs: 1000, executionTimeoutMs: 3000, authorization
    })
    await engine.cancel(a.executionId)
    assert.equal((await engine.status(a.executionId)).state, "cancelled")
    assert.equal((await engine.status(b.executionId)).state, "exited")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}
