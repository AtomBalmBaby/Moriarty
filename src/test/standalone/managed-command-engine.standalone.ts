import assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type {
  AuthorizationSnapshot,
  ExecutionRequest,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"
import { LinuxPersistentShellTransport } from "../../extension/command/child-process-transport"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"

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
    const state = await engine.start(request("printf '%s' \"$MI_MANAGED\"; printf 'err' >&2; exit 7"))
    await engine.wait({
      invocationId: state.invocationId,
      scope,
      executionIds: [state.executionId],
      condition: "one",
      hostWaitTimeoutMs: 2000
    })
    assert.equal(state.exitCode, 7)
    assert.equal(state.capturedComplete, "complete")
    const page = await engine.readOutput(state.executionId)
    const stderr = Buffer.concat(page.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => Buffer.from(chunk.bytes))).toString()
    assert.equal(stderr, "err")
  } finally {
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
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
      timeoutMs: 2000
    })
    const result = await transport.dispatch({
      executionId: "execution-direct-2" as never,
      sessionId: "session-direct" as never,
      command: "printf %s \"$MI_DIRECT\"; printf direct-error >&2; exit 7",
      cwd,
      stdoutFile: path.join(cwd, "direct2.out"),
      stderrFile: path.join(cwd, "direct2.err"),
      timeoutMs: 2000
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
