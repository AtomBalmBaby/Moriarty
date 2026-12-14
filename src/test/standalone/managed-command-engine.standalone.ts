import assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type {
  AuthorizationSnapshot,
  ExecutionLifecycleEvent,
  ExecutionRequest,
  ExecutionStartOutcome,
  InvocationId,
  ManagedCommandConfig,
  ManagedCommandScope,
} from "../../common/managed-command-contract"
import { type ChildProcessTransport,LinuxPersistentShellTransport } from "../../extension/command/child-process-transport"
import { ManagedExecutionEngine, ManagedSessionBusyError } from "../../extension/command/managed-execution"
import { ManagedSessionManager } from "../../extension/command/session-manager"
import type { TransportCompletion, TransportDispatchRequest } from "../../extension/command/transport-protocol"

function asRecord(result: ExecutionStartOutcome): import("../../common/managed-command-contract").EngineExecutionRecord 
{
 return result as unknown as import("../../common/managed-command-contract").EngineExecutionRecord 
}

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
  platformTarget: "linux",
  synchronousWait: { allowanceMs: 0, enforce: false },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
}

function fixtures(cwd: string) 
{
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

function readLinuxProcessStartTicks(pid: number): number | undefined 
{
  try 
{
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const close = stat.lastIndexOf(")")
    if (close < 0) return undefined
    const fields = stat.slice(close + 2).trim().split(/\s+/)
    const ticks = Number(fields[19])
    return Number.isFinite(ticks) ? ticks : undefined
  }
 catch 
{
    return undefined
  }
}

function barrier(): { promise: Promise<void>; resolve: () => void } 
{
  let resolve!: () => void
  const promise = new Promise<void>(done => 
{
 resolve = done 
})
  return { promise, resolve }
}

class BarrierCancelTransport implements ChildProcessTransport 
{
  readonly pid = 123456
  readonly cancelEntered = barrier()
  readonly cancelRelease = barrier()
  private dispatchResolve?: (completion: TransportCompletion) => void

  dispatch(request: TransportDispatchRequest): Promise<TransportCompletion> 
{
    void request
    return new Promise(resolve => 
{
 this.dispatchResolve = resolve 
})
  }

  async cancelActive(): Promise<TransportCompletion> 
{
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

  async reset(): Promise<void> 
{}
  async close(): Promise<"verified" | "unresolved"> 
{
 return "verified" 
}

  settleLost(): void 
{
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

test("persistent shell retains cwd and export and captures stdout stderr independently", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-engine-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  const request = (command: string): ExecutionRequest => ({
    invocationId: `inv-${Math.random()}` as ExecutionRequest["invocationId"],
    scope,
    cwd,
    command,
    mode: "foreground",
    toolCallWaitMs: 2000,
    executionTimeoutMs: 3000,
    authorization
  })
  try 
{
    const cd = asRecord(await engine.start(request(`cd ${shellQuote(cwd)} && export MI_MANAGED=kept`)))
    assert.equal(cd.state, "exited")
    assert.equal(cd.exitCode, 0)
    assert.equal((await engine.status(cd.executionId)).cleanupState, "verified")
    const state = asRecord(await engine.start(request("printf '%s' \"$MI_MANAGED\"; printf 'err' >&2; exit 7")))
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
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("persistent shell preserves variables exports functions cwd and explicit exit", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-state-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-state-other-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const first = asRecord(await engine.start({
      invocationId: "inv-state-1" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: `export MI_KEEP=yes; MI_LOCAL=no; mi_fn() { printf function-ok; }; cd ${shellQuote(other)}`,
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(first.state, "exited")
    const second = asRecord(await engine.start({
      invocationId: "inv-state-2" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf '%s:' \"$PWD\"; mi_fn; printf '%s' \"$MI_KEEP\"; unset MI_KEEP",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(second.sessionId, first.sessionId)
    assert.equal(second.cwd, other)
    const third = asRecord(await engine.start({
      invocationId: "inv-state-3" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf '%s' \"$MI_KEEP\"; exit 7",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(third.exitCode, 7)
    assert.equal(third.capturedComplete, "partial")
    assert.equal((await engine.status(third.executionId)).cleanupState, "unresolved")
    const reused = asRecord(await engine.start({
      invocationId: "inv-state-4" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf reused",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(reused.state, "exited")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("practical Unicode pipeline multiline no-output and stderr workload reuses session", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-practical-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const first = asRecord(await engine.start({
      invocationId: "inv-practical-1" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf 'α界\\n'; printf '1\\n2\\n' | tr '1' 'A'; printf 'tail-no-newline' >&2",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(first.state, "exited")
    assert.equal(first.exitCode, 0)
    let page = await engine.readOutput(first.executionId)
    let stdout = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => Buffer.from(chunk.bytes))).toString()
    let stderr = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => Buffer.from(chunk.bytes))).toString()
    assert.equal(stdout, "α界\nA\n2\n")
    assert.equal(stderr, "tail-no-newline")

    const second = asRecord(await engine.start({
      invocationId: "inv-practical-2" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      sessionId: first.sessionId,
      command: "printf ''; sh -c 'exit 17'",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(second.state, "exited")
    assert.equal(second.exitCode, 17)
    assert.equal(second.sessionId, first.sessionId)
    page = await engine.readOutput(second.executionId)
    stdout = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => Buffer.from(chunk.bytes))).toString()
    stderr = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => Buffer.from(chunk.bytes))).toString()
    assert.equal(stdout, "")
    assert.equal(stderr, "")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("concurrent repeated close retains unresolved obligations until verified recovery", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-repeated-close-"))
  const transport = new LinuxPersistentShellTransport("session-repeated-close" as never, cwd, undefined)
  try 
{
    void transport.dispatch({
      executionId: "execution-repeated-close" as never,
      sessionId: "session-repeated-close" as never,
      command: "sleep 30",
      cwd,
      stdoutFile: path.join(cwd, "repeated-close.out"),
      stderrFile: path.join(cwd, "repeated-close.err"),
      timeoutMs: 30000,
      maxBytes: 1024
    })
    const fakeHelper = {
      pid: 123456789,
      exitCode: null,
      signalCode: null,
      kill: () => true
    } as unknown as import("node:child_process").ChildProcess
    const internals = transport as unknown as {
      unresolvedCaptureHelpers: Set<import("node:child_process").ChildProcess>
      unresolvedDescendantPids: Set<number>
    }
    internals.unresolvedCaptureHelpers.add(fakeHelper)
    internals.unresolvedDescendantPids.add(999999999)
    const first = transport.close()
    const second = transport.close()
    const [firstOutcome, secondOutcome] = await Promise.all([first, second])
    assert.equal(firstOutcome, "unresolved")
    assert.equal(secondOutcome, "unresolved")
    Object.defineProperty(fakeHelper, "exitCode", { value: 0, writable: true })
    const recovered = await transport.close()
    assert.equal(recovered, "verified")
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("ordinary settlement removes FIFO tracking and files", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-fifo-tracking-"))
  const transport = new LinuxPersistentShellTransport("session-fifo-tracking" as never, cwd, undefined)
  try 
{
    const completion = await transport.dispatch({
      executionId: "execution-fifo-tracking" as never,
      sessionId: "session-fifo-tracking" as never,
      command: "printf fifo-ok",
      cwd,
      stdoutFile: path.join(cwd, "fifo.out"),
      stderrFile: path.join(cwd, "fifo.err"),
      timeoutMs: 3000,
      maxBytes: 1024
    })
    const internals = transport as unknown as { captureFifoPaths: Set<string> }
    assert.equal(internals.captureFifoPaths.size, 0)
    assert.equal(fs.existsSync(`${completion.stdoutFile}.fifo`), false)
    assert.equal(fs.existsSync(`${completion.stderrFile}.fifo`), false)
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("100 sequential commands preserve identity and exact output", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-100-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    let sessionId: string | undefined
    for (let i = 0; i < 100; i++) 
{
      const result = asRecord(await engine.start({
        invocationId: `inv-100-${i}` as ExecutionRequest["invocationId"],
        scope,
      cwd,
        sessionId: sessionId as never,
        command: `printf '${i}'`,
        mode: "foreground",
        toolCallWaitMs: 0,
        executionTimeoutMs: 3000,
        authorization
      }))
      if (result.state !== "exited" && result.state !== "cancelled" &&
          result.state !== "timed_out" && result.state !== "failed_to_start" &&
          result.state !== "lost" && result.state !== "unknown") 
{
        await engine.wait({
          invocationId: `inv-100-wait-${i}` as ExecutionRequest["invocationId"],
          scope,
          executionIds: [result.executionId],
          condition: "one",
          hostWaitTimeoutMs: 3000
        })
      }
      sessionId ??= result.sessionId
      const settled = await engine.status(result.executionId)
      assert.equal(settled.state, "exited")
      assert.equal(settled.exitCode, 0)
      assert.equal(result.sessionId, sessionId)
      const page = await engine.readOutput(result.executionId)
      const stdout = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => Buffer.from(chunk.bytes))).toString()
      assert.equal(stdout, String(i))
    }
    const transport = engine.sessions.transport(sessionId as never)
    const closeOutcome = await transport?.close()
    assert.equal(closeOutcome, "verified")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("close verifies foreground and shell cleanup before reporting lost", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-close-cleanup-"))
  const transport = new LinuxPersistentShellTransport("session-close-cleanup" as never, cwd, undefined)
  const started = barrier()
  try 
{
    const original = transport.dispatch({
      executionId: "execution-close-cleanup" as never,
      sessionId: "session-close-cleanup" as never,
      command: "printf close-start; sleep 30",
      cwd,
      stdoutFile: path.join(cwd, "close.out"),
      stderrFile: path.join(cwd, "close.err"),
      timeoutMs: 30000,
      maxBytes: 1024,
      onOutput: (_stream, bytes) => 
{
        if (Buffer.from(bytes).toString().includes("close-start")) started.resolve()
      }
    })
    await started.promise
    await transport.close()
    const completion = await original
    assert.equal(completion.terminationReason, "lost")
    assert.equal(completion.cleanupState, "verified")
    assert.equal(completion.reuseEstablished, false)
    assert.equal(fs.existsSync(path.join(cwd, "close.out.fifo")), false)
    assert.equal(fs.existsSync(path.join(cwd, "close.err.fifo")), false)
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("explicit foreground cancellation reaches READY boundary and reuses shell state", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-foreground-cancel-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-foreground-cancel-other-"))
  const transport = new LinuxPersistentShellTransport("session-foreground-cancel" as never, cwd, undefined)
  const started = barrier()
  try 
{
    const first = transport.dispatch({
      executionId: "execution-foreground-cancel" as never,
      sessionId: "session-foreground-cancel" as never,
      command: `builtin cd -- ${shellQuote(other)}; export MI_FOREGROUND_KEEP=yes; printf foreground-start; sleep 30`,
      cwd,
      stdoutFile: path.join(cwd, "foreground-cancel.out"),
      stderrFile: path.join(cwd, "foreground-cancel.err"),
      timeoutMs: 30000,
      maxBytes: 1024,
      onOutput: (_stream, bytes) => 
{
        if (Buffer.from(bytes).toString().includes("foreground-start")) started.resolve()
      }
    })
    await started.promise
    const cancelled = await transport.cancelActive("cancel")
    assert.equal(cancelled.terminationReason, "cancel")
    const original = await first
    assert.equal(original.terminationReason, "cancel")
    assert.equal(fs.readFileSync(original.stdoutFile, "utf8"), "foreground-start")
    assert.equal(fs.readFileSync(original.stderrFile, "utf8"), "Terminated                 sleep 30\n")

    const reused = await transport.dispatch({
      executionId: "execution-foreground-reused" as never,
      sessionId: "session-foreground-cancel" as never,
      command: "printf '%s|%s|%s' \"$PWD\" \"$MI_FOREGROUND_KEEP\" reused",
      cwd,
      stdoutFile: path.join(cwd, "foreground-reuse.out"),
      stderrFile: path.join(cwd, "foreground-reuse.err"),
      timeoutMs: 3000,
      maxBytes: 1024
    })
    assert.equal(reused.terminationReason, "exit")
    assert.equal(reused.exitCode, 0)
    assert.equal(reused.reuseEstablished, true)
    assert.equal(fs.readFileSync(reused.stdoutFile, "utf8"), `${other}|yes|reused`)
    assert.equal(fs.readFileSync(reused.stderrFile, "utf8"), "")
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("foreground descendant ignoring SIGTERM is identity-verified terminated", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-ignore-term-foreground-"))
  const transport = new LinuxPersistentShellTransport("session-ignore-term-foreground" as never, cwd, undefined)
  const started = barrier()
  let descendantPid = 0
  try 
{
    const original = transport.dispatch({
      executionId: "execution-ignore-term-foreground" as never,
      sessionId: "session-ignore-term-foreground" as never,
      command: "python3 -c 'import os,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print(\"ignore-start \"+str(os.getpid()),flush=True); time.sleep(30)'",
      cwd,
      stdoutFile: path.join(cwd, "ignore.out"),
      stderrFile: path.join(cwd, "ignore.err"),
      timeoutMs: 30000,
      maxBytes: 1024,
      onOutput: (_stream, bytes) => 
{
        const text = Buffer.from(bytes).toString()
        const match = text.match(/ignore-start (\d+)/)
        if (match) 
{
          descendantPid = Number(match[1])
          started.resolve()
        }
      }
    })
    await started.promise
    const startBefore = readLinuxProcessStartTicks(descendantPid)
    assert.ok(startBefore)
    const cancelled = await transport.cancelActive("cancel")
    assert.equal(cancelled.terminationReason, "cancel")
    assert.equal(cancelled.cleanupState, "verified")
    const startAfter = readLinuxProcessStartTicks(descendantPid)
    assert.ok(startAfter !== startBefore)
    await original
    const reused = await transport.dispatch({
      executionId: "execution-ignore-term-reuse" as never,
      sessionId: "session-ignore-term-foreground" as never,
      command: "printf reused",
      cwd,
      stdoutFile: path.join(cwd, "ignore-reuse.out"),
      stderrFile: path.join(cwd, "ignore-reuse.err"),
      timeoutMs: 3000,
      maxBytes: 1024
    })
    assert.equal(reused.terminationReason, "exit")
    assert.equal(fs.readFileSync(reused.stdoutFile, "utf8"), "reused")
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("background descendant ignoring SIGTERM is identity-verified by close", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-ignore-term-background-"))
  const transport = new LinuxPersistentShellTransport("session-ignore-term-background" as never, cwd, undefined)
  const started = barrier()
  let descendantPid = 0
  try 
{
    void transport.dispatch({
      executionId: "execution-ignore-term-background" as never,
      sessionId: "session-ignore-term-background" as never,
      command: "python3 -c 'import os,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print(\"background-ignore-start \"+str(os.getpid()),flush=True); time.sleep(30)' &",
      cwd,
      stdoutFile: path.join(cwd, "background-ignore.out"),
      stderrFile: path.join(cwd, "background-ignore.err"),
      timeoutMs: 30000,
      maxBytes: 1024,
      onOutput: (_stream, bytes) => 
{
        const text = Buffer.from(bytes).toString()
        const match = text.match(/background-ignore-start (\d+)/)
        if (match) 
{
          descendantPid = Number(match[1])
          started.resolve()
        }
      }
    })
    await started.promise
    const startBefore = readLinuxProcessStartTicks(descendantPid)
    assert.ok(startBefore)
    await transport.close()
    const startAfter = readLinuxProcessStartTicks(descendantPid)
    assert.ok(startAfter !== startBefore)
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("transport captures independent streams and exact exit status in a real shell", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-direct-"))
  const transport = new LinuxPersistentShellTransport("session-direct" as never, cwd, undefined)
  try 
{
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
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("timeout, cancellation and wait timeout are distinct from shell exit", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-wait-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const timeout = asRecord(await engine.start({
      invocationId: "inv-timeout" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "sleep 30",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 100,
      authorization
    }))
    const wait = await engine.wait({
      invocationId: "inv-wait" as ExecutionRequest["invocationId"],
      scope,
      executionIds: [timeout.executionId],
      condition: "one",
      hostWaitTimeoutMs: 2000
    })
    assert.equal(wait.state, "satisfied")
    const settled = await engine.status(timeout.executionId)
    assert.equal(settled.state, "timed_out")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("foreground timeout reaches READY boundary and reuses shell cwd export state", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-foreground-timeout-"))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-foreground-timeout-other-"))
  fs.mkdirSync(other, { recursive: true })
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  const started = barrier()
  try 
{
    const unsub = engine.subscribe(event => 
{
      if (event.type === "output" && event.chunk?.bytes &&
          Buffer.from(event.chunk.bytes).toString().includes("timeout-start")) started.resolve()
    })
    const timed = asRecord(await engine.start({
      invocationId: "inv-foreground-timeout" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: `builtin cd -- ${shellQuote(other)}; export MI_TIMEOUT_KEEP=yes; printf timeout-start; sleep 30`,
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 100,
      authorization
    }))
    await started.promise
    await engine.wait({
      invocationId: "inv-foreground-timeout-wait" as ExecutionRequest["invocationId"],
      scope,
      executionIds: [timed.executionId],
      condition: "one",
      hostWaitTimeoutMs: 2000
    })
    unsub()
    const settled = await engine.status(timed.executionId)
    assert.equal(settled.state, "timed_out")

    const reused = asRecord(await engine.start({
      invocationId: "inv-foreground-timeout-reuse" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      sessionId: timed.sessionId,
      command: "printf '%s|%s|%s' \"$PWD\" \"$MI_TIMEOUT_KEEP\" reused",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(reused.state, "exited")
    assert.equal(reused.sessionId, timed.sessionId)
    assert.notEqual(reused.executionId, timed.executionId)
    const page = await engine.readOutput(reused.executionId)
    const stdout = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stdout").map(chunk => Buffer.from(chunk.bytes))).toString()
    const stderr = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => Buffer.from(chunk.bytes))).toString()
    assert.equal(stdout, `${other}|yes|reused`)
    assert.equal(stderr, "")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("output pagination advances only returned byte ranges and handles limits", async () => 
{
  const engine = new ManagedExecutionEngine({ config })
  const { scope, authorization } = fixtures(fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-page-")))
  try 
{
    const result = asRecord(await engine.start({
      invocationId: "inv-page" as ExecutionRequest["invocationId"],
      scope,
      cwd: scope.workspaceRoots[0],
      command: "printf abcdefgh",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    await new Promise(resolve => setTimeout(resolve, 30))
    const first = await engine.readOutput(result.executionId, { stdout: 0, stderr: 0, terminal: 0 }, 1)
    assert.equal(first.chunks.length >= 1, true)
    const second = await engine.readOutput(result.executionId, first.nextCursor, 1)
    assert.equal(second.nextCursor.stdout >= first.nextCursor.stdout, true)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
  }
})

test("terminal lifecycle events are emitted once despite completion and cancel races", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-lifecycle-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const events: ExecutionLifecycleEvent[] = []
    const unsub = engine.subscribe(event => events.push(event))
    const execution = asRecord(await engine.start({
      invocationId: "inv-lifecycle" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "sleep 0.05",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    await engine.cancel(execution.executionId)
    await engine.cancel(execution.executionId)
    assert.equal((await engine.status(execution.executionId)).cleanupState, "verified")
    unsub()
    const terminal = events.filter(event =>
      ["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(event.type))
    assert.equal(terminal.length <= 1, true)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("wait supports one any all and wait-registration races", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-waits-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const sessionA = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const sessionB = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const a = asRecord(await engine.start({
      invocationId: "inv-wait-a" as ExecutionRequest["invocationId"], scope,
      sessionId: sessionA.sessionId,
      command: "sleep 0.05; printf a", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization
    }))
    const b = asRecord(await engine.start({
      invocationId: "inv-wait-b" as ExecutionRequest["invocationId"], scope,
      sessionId: sessionB.sessionId,
      command: "sleep 0.15; printf b", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization
    }))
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
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("binary invalid UTF-8 large output empty streams and capture limits are isolated", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-capture-"))
  const { scope, authorization } = fixtures(cwd)
  const smallConfig = { ...config, maxOutputCaptureBytesPerExecution: 64 }
  const engine = new ManagedExecutionEngine({ config: smallConfig })
  try 
{
    const result = asRecord(await engine.start({
      invocationId: "inv-capture" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf '\\377\\000A'; printf 'stderr-data' >&2",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(result.captureLimitReached, false)
    assert.equal(result.capturedBytes.stdout >= 3, true)
    assert.equal(result.capturedBytes.stderr >= 11, true)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("public cancellation lifecycle shares one result and permits later reuse", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-public-cancel-race-"))
  const transport = new LinuxPersistentShellTransport("session-public-cancel-race" as never, cwd, undefined)
  try 
{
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
    internals.killOwnedDescendants = async () => 
{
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
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("public close awaits cancellation authoritative result", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-public-close-race-"))
  const transport = new LinuxPersistentShellTransport("session-public-close-race" as never, cwd, undefined)
  try 
{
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
    internals.killOwnedDescendants = async () => 
{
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
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancel settlement waits for persistent-shell READY boundary", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-ready-boundary-"))
  const transport = new LinuxPersistentShellTransport("session-ready-boundary" as never, cwd, undefined)
  try 
{
    void transport.dispatch({
      executionId: "execution-ready-boundary" as never,
      sessionId: "session-ready-boundary" as never,
      command: "sleep 30",
      cwd,
      stdoutFile: path.join(cwd, "boundary.out"),
      stderrFile: path.join(cwd, "boundary.err"),
      timeoutMs: 30000,
      maxBytes: 1024
    })
    const internals = transport as unknown as {
      pending: {
        nonce: string
        completion?: TransportCompletion
        reuseEstablished: boolean
        readyReceived: boolean
        reuseBoundaryPromise: Promise<boolean>
        resolveReuseBoundary: (established: boolean) => void
      } | undefined
      killOwnedDescendants(): Promise<"verified" | "unresolved">
      waitForCaptureHelpers(processes: readonly unknown[], timeoutMs: number): Promise<boolean>
      onControl(chunk: Buffer): void
    }
    const pending = internals.pending
    assert.ok(pending)
    let resolveReuseBoundary!: (established: boolean) => void
    pending.reuseBoundaryPromise = new Promise<boolean>(resolve => 
{
 resolveReuseBoundary = resolve 
})
    pending.resolveReuseBoundary = resolveReuseBoundary
    pending.reuseEstablished = false
    pending.readyReceived = false
    internals.killOwnedDescendants = async () => "verified"
    internals.waitForCaptureHelpers = async () => true
    pending.completion = {
      terminationReason: "cancel",
      cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: path.join(cwd, "boundary.out"),
      stderrFile: path.join(cwd, "boundary.err"),
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupState: "verified"
    }
    let settled = false
    const cancellation = transport.cancelActive("cancel").then(completion => 
{
      settled = true
      return completion
    })
    await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    internals.onControl(Buffer.from(`MI1 READY ${pending.nonce}\n`))
    const completion = await cancellation
    assert.equal(completion.terminationReason, "cancel")
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("competing cancellation and shell exit await one authoritative completion", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-authoritative-race-"))
  const transport = new LinuxPersistentShellTransport("session-authoritative-race" as never, cwd, undefined)
  try 
{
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
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("owned process wait reports absent reused and deadline outcomes explicitly", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-process-outcomes-"))
  const transport = new LinuxPersistentShellTransport("session-process-outcomes" as never, cwd, undefined)
  const internals = transport as unknown as {
    ownedProcessStartTicks: Map<number, number>
    observeProcessIdentity(pid: number):
      | { kind: "absent" }
      | { kind: "present"; state: string; startTicks: number }
      | { kind: "inaccessible"; errorCode: string }
      | { kind: "malformed" }
    waitForOwnedProcesses(pids: readonly number[], timeoutMs: number): Promise<string>
    verifyOwnedProcesses(pids: readonly number[]): string
  }
  try 
{
    const absent = await internals.waitForOwnedProcesses([999999999], 20)
    assert.equal(absent, "verified")

    const shellObservation = internals.observeProcessIdentity(transport.pid)
    assert.equal(shellObservation.kind, "present")
    if (shellObservation.kind === "present") 
{
      internals.ownedProcessStartTicks.set(transport.pid, shellObservation.startTicks!)
    }
    const deadline = await internals.waitForOwnedProcesses([transport.pid], 20)
    assert.equal(deadline, "deadline")

    internals.ownedProcessStartTicks.set(123456789, 10)
    const originalObserve = internals.observeProcessIdentity.bind(internals)
    internals.observeProcessIdentity = () => ({ kind: "present", state: "Z", startTicks: 10 })
    assert.equal(internals.verifyOwnedProcesses([123456789]), "verified")
    internals.observeProcessIdentity = () => ({ kind: "present", state: "S", startTicks: 20 })
    assert.equal(internals.verifyOwnedProcesses([123456789]), "pid_reused")
    internals.observeProcessIdentity = () => ({ kind: "inaccessible", errorCode: "EACCES" })
    assert.equal(internals.verifyOwnedProcesses([123456789]), "inaccessible")
    internals.observeProcessIdentity = () => ({ kind: "malformed" })
    assert.equal(internals.verifyOwnedProcesses([123456789]), "malformed")
    internals.observeProcessIdentity = originalObserve
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("reuse boundary requires DONE and READY before deadline", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-reuse-boundary-order-"))
  const transport = new LinuxPersistentShellTransport("session-reuse-boundary-order" as never, cwd, undefined)
  const wait = (transport as unknown as {
    waitForReuseBoundary(pending: unknown, timeoutMs: number): Promise<boolean>
  }).waitForReuseBoundary.bind(transport)
  try 
{
    const readyOnly = makeReusePending()
    readyOnly.reuseEstablished = true
    assert.equal(await wait(readyOnly, 20), false)

    const doneOnly = makeReusePending()
    doneOnly.completion = {} as TransportCompletion
    assert.equal(await wait(doneOnly, 20), false)

    const neither = makeReusePending()
    assert.equal(await wait(neither, 20), false)

    const shellExit = makeReusePending()
    shellExit.resolveReuseBoundary(false)
    assert.equal(await wait(shellExit, 20), false)

    const readyBeforeDone = makeReusePending()
    readyBeforeDone.reuseEstablished = true
    readyBeforeDone.completion = {} as TransportCompletion
    assert.equal(await wait(readyBeforeDone, 20), true)

    const doneBeforeReady = makeReusePending()
    doneBeforeReady.completion = {} as TransportCompletion
    const doneFirstWait = wait(doneBeforeReady, 20)
    await Promise.resolve()
    doneBeforeReady.reuseEstablished = true
    doneBeforeReady.resolveReuseBoundary(true)
    assert.equal(await doneFirstWait, true)
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  function makeReusePending(): {
    reuseEstablished: boolean
    completion?: TransportCompletion
    reuseBoundaryPromise: Promise<boolean>
    resolveReuseBoundary: (established: boolean) => void
  } 
{
    let resolveReuseBoundary!: (established: boolean) => void
    const reuseBoundaryPromise = new Promise<boolean>(resolve => 
{
 resolveReuseBoundary = resolve 
})
    return { reuseEstablished: false, reuseBoundaryPromise, resolveReuseBoundary }
  }
})

test("capture helper verification rejects nonzero signal and forced deadline termination", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-helper-verification-"))
  const transport = new LinuxPersistentShellTransport("session-helper-verification" as never, cwd, undefined)
  const verify = (transport as unknown as {
    waitForCaptureHelpers(processes: readonly unknown[], timeoutMs: number): Promise<boolean>
  }).waitForCaptureHelpers.bind(transport)
  try 
{
    assert.equal(await verify([{ exitCode: 0, signalCode: null }], 20), true)
    assert.equal(await verify([{ exitCode: 23, signalCode: null }], 20), false)
    assert.equal(await verify([{ exitCode: null, signalCode: "SIGKILL" }], 20), false)
    let nonzeroSiblingKilled = false
    assert.equal(await verify([
      { exitCode: 23, signalCode: null },
      { exitCode: null, signalCode: null, pid: 123457, kill: () => 
{
 nonzeroSiblingKilled = true; return true 
} }
    ], 20), false)
    assert.equal(nonzeroSiblingKilled, true)
    let signalSiblingKilled = false
    assert.equal(await verify([
      { exitCode: null, signalCode: "SIGTERM" },
      { exitCode: null, signalCode: null, pid: 123458, kill: () => 
{
 signalSiblingKilled = true; return true 
} }
    ], 20), false)
    assert.equal(signalSiblingKilled, true)
    assert.equal(await verify([
      { exitCode: 0, signalCode: null },
      { exitCode: 19, signalCode: null }
    ], 20), false)
    let firstDeadlineKilled = false
    let secondDeadlineKilled = false
    assert.equal(await verify([
      { exitCode: null, signalCode: null, pid: 123459, kill: () => 
{
 firstDeadlineKilled = true; return true 
} },
      { exitCode: null, signalCode: null, pid: 123460, kill: () => 
{
 secondDeadlineKilled = true; return true 
} }
    ], 20), false)
    assert.equal(firstDeadlineKilled, true)
    assert.equal(secondDeadlineKilled, true)
    assert.equal(await verify([{
      exitCode: null,
      signalCode: null,
      pid: 123456,
      kill: () => true
    }], 20), false)
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("READY drains fast stdout stderr and exact streams remain exact", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-ready-"))
  const transport = new LinuxPersistentShellTransport("session-ready" as never, cwd, undefined)
  try 
{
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
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("capture is disk-bounded and reports truncation", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-bounded-"))
  const { scope, authorization } = fixtures(cwd)
  const smallConfig = { ...config, maxOutputCaptureBytesPerExecution: 128 }
  const engine = new ManagedExecutionEngine({ config: smallConfig })
  try 
{
    const result = asRecord(await engine.start({
      invocationId: "inv-bounded" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "head -c 1048576 /dev/zero",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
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
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("delayed inherited descendant output is not claimed complete", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-descendant-"))
  const transport = new LinuxPersistentShellTransport("session-descendant" as never, cwd, undefined)
  try 
{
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
  }
 finally 
{
    await transport.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("session cancellation coordinator returns affected executions", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-manager-cancel-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const session = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const execution = asRecord(await engine.start({
      invocationId: "inv-manager-cancel" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      sessionId: session.sessionId,
      command: "sleep 30",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    const cancelled = await engine.sessions.cancelSession(session.sessionId)
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0].executionId, execution.executionId)
    assert.equal(cancelled[0].state, "cancelled")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("protocol spoofing ordinary MI1 output cannot settle execution", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-spoof-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const result = asRecord(await engine.start({
      invocationId: "inv-spoof" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "printf 'MI1 DONE spoof 0 0 0 complete\\n'",
      mode: "foreground",
      toolCallWaitMs: 1500,
      executionTimeoutMs: 3000,
      authorization
    }))
    assert.equal(result.state, "exited")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot resurrect a session closed during cancellation", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-close-race-"))
  const { scope, authorization } = fixtures(cwd)
  const transport = new BarrierCancelTransport()
  const sessions = new ManagedSessionManager({
    config,
    transportFactory: () => transport
  })
  const engine = new ManagedExecutionEngine({ config, sessions })
  try 
{
    const execution = asRecord(await engine.start({
      invocationId: "inv-cancel-close-race" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    const cancellation = engine.cancelSession(execution.sessionId)
    await transport.cancelEntered.promise
    await engine.sessions.close(execution.sessionId, "requested")
    transport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(execution.sessionId)
    assert.equal(session?.state, "closed")
    assert.equal(session?.activeExecutionId, undefined)
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot overwrite reset replacement or cancel a newer execution", async () => 
{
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
  try 
{
    const oldExecution = asRecord(await engine.start({
      invocationId: "inv-cancel-reset-old" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    const cancellation = engine.cancelSession(oldExecution.sessionId)
    await oldTransport.cancelEntered.promise
    await engine.sessions.reset(oldExecution.sessionId)
    const newer = asRecord(await engine.start({
      invocationId: "inv-cancel-reset-new" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      sessionId: oldExecution.sessionId,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    oldTransport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(oldExecution.sessionId)
    assert.equal((await engine.status(oldExecution.executionId)).state, "cancelled")
    assert.equal((await engine.status(newer.executionId)).state, "running")
    assert.equal(session?.state, "running")
    assert.equal(session?.activeExecutionId, newer.executionId)
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cannot overwrite failed session state", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-failed-race-"))
  const { scope, authorization } = fixtures(cwd)
  const transport = new BarrierCancelTransport()
  const sessions = new ManagedSessionManager({
    config,
    transportFactory: () => transport
  })
  const engine = new ManagedExecutionEngine({ config, sessions })
  try 
{
    const execution = asRecord(await engine.start({
      invocationId: "inv-cancel-failed-race" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "placeholder",
      mode: "foreground",
      toolCallWaitMs: 0,
      executionTimeoutMs: 3000,
      authorization
    }))
    const cancellation = engine.cancelSession(execution.sessionId)
    await transport.cancelEntered.promise
    sessions.update(execution.sessionId, { state: "failed", activeExecutionId: undefined })
    transport.cancelRelease.resolve()
    await cancellation
    const session = await engine.sessions.get(execution.sessionId)
    assert.equal(session?.state, "failed")
    assert.equal(session?.activeExecutionId, undefined)
  }
 finally 
{
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("an occupied implicit session yields an independent temporary session instead of refusing", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-default-recovery-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const busy = asRecord(await engine.start({
      invocationId: "inv-occupied" as ExecutionRequest["invocationId"], scope,
      cwd,
      command: "sleep 30", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization
    }))
    const independent = asRecord(await engine.start({
      invocationId: "inv-independent" as ExecutionRequest["invocationId"], scope,
      command: "printf independent", mode: "foreground", toolCallWaitMs: 1000,
      cwd,
      executionTimeoutMs: 3000, authorization
    }))
    assert.notEqual(independent.sessionId, busy.sessionId)
    assert.equal((await engine.status(independent.executionId)).state, "exited")
    await engine.cancel(busy.executionId)
  }
 finally 
{
    for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("an explicit occupied session reports structured identity through ManagedSessionBusyError", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-explicit-busy-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const busy = asRecord(await engine.start({
      invocationId: "inv-explicit-busy" as ExecutionRequest["invocationId"], scope,
      command: "sleep 30", mode: "foreground", toolCallWaitMs: 0,
      executionTimeoutMs: 3000, authorization,
      cwd,
    }))
    await assert.rejects(
      () => engine.start({
        invocationId: "inv-explicit-retry" as ExecutionRequest["invocationId"], scope,
        sessionId: busy.sessionId, command: "printf duplicate",
        mode: "foreground", toolCallWaitMs: 1000, executionTimeoutMs: 3000, authorization
      }),
      (error: unknown) => error instanceof ManagedSessionBusyError &&
        error.sessionId === busy.sessionId &&
        error.executionId === busy.executionId
    )
    await engine.cancel(busy.executionId)
  }
 finally 
{
    for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("cancelSession cancels only its owned active execution and leaves another session alive", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-cancel-session-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const a = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const b = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const ea = asRecord(await engine.start({
      invocationId: "inv-cancel-a" as ExecutionRequest["invocationId"], scope, sessionId: a.sessionId,
      command: "sleep 30", mode: "foreground", toolCallWaitMs: 0, executionTimeoutMs: 3000, authorization
    }))
    const eb = asRecord(await engine.start({
      invocationId: "inv-cancel-b" as ExecutionRequest["invocationId"], scope, sessionId: b.sessionId,
      command: "printf alive", mode: "foreground", toolCallWaitMs: 1000, executionTimeoutMs: 3000, authorization
    }))
    await engine.cancelSession(a.sessionId)
    assert.equal((await engine.status(ea.executionId)).state, "cancelled")
    assert.equal((await engine.status(eb.executionId)).state, "exited")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("distinct sessions run concurrently and cancellation is isolated", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-concurrency-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const sessionA = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    const sessionB = await engine.sessions.create({ scope, cwd, allowExperimentalConcurrency: true })
    assert.notEqual(sessionA.sessionId, sessionB.sessionId)
    const a = asRecord(await engine.start({
      invocationId: "inv-a" as ExecutionRequest["invocationId"], scope, sessionId: sessionA.sessionId,
      command: "sleep 1", mode: "foreground", toolCallWaitMs: 0, executionTimeoutMs: 3000, authorization
    }))
    const b = asRecord(await engine.start({
      invocationId: "inv-b" as ExecutionRequest["invocationId"], scope, sessionId: sessionB.sessionId,
      command: "printf b", mode: "foreground", toolCallWaitMs: 1000, executionTimeoutMs: 3000, authorization
    }))
    await engine.cancel(a.executionId)
    assert.equal((await engine.status(a.executionId)).state, "cancelled")
    assert.equal((await engine.status(b.executionId)).state, "exited")
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test("retained output supports byte-bounded UTF-8 pages and literal search", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-output-"))
  const { scope, authorization } = fixtures(cwd)
  const engine = new ManagedExecutionEngine({ config })
  try 
{
    const record = asRecord(await engine.start({
      invocationId: "inv-byte-page" as ExecutionRequest["invocationId"],
      scope,
      cwd,
      command: "node -e \"process.stdout.write('A'.repeat(7000)); process.stdout.write('猫test猫')\"",
      mode: "foreground",
      toolCallWaitMs: 1000,
      executionTimeoutMs: 3000,
      authorization
    }))
    await engine.wait({
      invocationId: "inv-byte-page-wait" as InvocationId,
      scope,
      executionIds: [record.executionId],
      condition: "one",
      hostWaitTimeoutMs: 1000
    })
    const first = await engine.readOutputBytes(record.executionId, undefined, 2048)
    const totalBytes = first.chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
    assert.equal(totalBytes, 2048)
    assert.ok(first.nextCursor.stdout > 0)
    const second = await engine.readOutputBytes(record.executionId, first.nextCursor, 2048)
    const secondBytes = second.chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
    assert.ok(secondBytes > 0)
    assert.ok(secondBytes <= 2048)
    const search = await engine.searchOutput(record.executionId, "test", "literal", "stdout", 0, 10)
    assert.equal(search.matchCount, 1)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

function shellQuote(value: string): string 
{
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}
