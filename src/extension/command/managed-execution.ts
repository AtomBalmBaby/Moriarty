import * as fs from "node:fs"
import * as path from "node:path"

import type {
  ClaimTicketDelivery,
  EngineExecutionRecord,
  EngineOutputPage,
  ExecutionEngine,
  ExecutionId,
  ExecutionLifecycleEvent,
  ExecutionRequest,
  ExecutionWaitRequest,
  ExecutionWaitResult,
  ManagedCommandConfig,
  ManagedCommandScope,
  OutputChunk,
  PollingBackoffState,
  SessionId,
  ShellSessionRecord} from "../../common/managed-command-contract"
import type { ExecutionState, TerminationReason } from "../../common/types"

import { CommandPolicy } from "./command-policy"
import { ExecutionRegistry } from "./execution-registry"
import { managedSessionCaptureDir,ManagedSessionManager } from "./session-manager"
import type { TransportCompletion } from "./transport-protocol"
import { uiFrameworkPipeline } from "../ui-framework/pipeline-hub"

export class ManagedCommandPolicyRejection extends Error 
{
  constructor(public readonly outcome: import("./command-policy").PolicyOutcome) 
{
    super(outcome.reason ?? "The managed command policy rejected this invocation.")
    this.name = "ManagedCommandPolicyRejection"
  }
}

export class ManagedSessionBusyError extends Error 
{
  constructor(
    readonly sessionId: SessionId,
    readonly executionId: ExecutionId
  ) 
{
    super(`Session ${sessionId} already has active execution ${executionId}`)
    this.name = "ManagedSessionBusyError"
  }
}

export class ManagedExecutionLimitError extends Error 
{
  constructor(
    readonly limitKey: string,
    readonly limit: number,
    readonly active: number,
    readonly occupyingExecutionIds: readonly ExecutionId[]
  ) 
{
    super(`Project concurrent execution limit reached: ${limitKey}=${limit}; ${active} active executions occupy capacity (${occupyingExecutionIds.join(", ") || "none"})`)
    this.name = "ManagedExecutionLimitError"
  }
}

export interface ManagedExecutionOptions {
  config: ManagedCommandConfig
  sessions?: ManagedSessionManager
}

export interface SessionRetirementReport {
  closed: SessionId[]
  cancelled: readonly ExecutionId[]
  failures: Array<{ sessionId: SessionId; reason: string }>
}

export class ManagedExecutionEngine implements ExecutionEngine 
{
  readonly registry = new ExecutionRegistry
  readonly sessions: ManagedSessionManager
  private config: ManagedCommandConfig
  private readonly settledExecutions = new Set<ExecutionId>()
  private readonly pollingBackoff = new Map<ExecutionId, PollingBackoffState>()
  private readonly sessionPositions = new Map<string, number>()
  private readonly waiters = new Set<{
    ids: ReadonlySet<ExecutionId>
    condition: "one" | "any" | "all"
    resolve: (result: ExecutionWaitResult) => void
    timeout: NodeJS.Timeout
    request: ExecutionWaitRequest | null
  }>()

  constructor(options: ManagedExecutionOptions) 
{
    this.config = options.config
    this.sessions = options.sessions ?? new ManagedSessionManager({ config: options.config })
    this.sessions.setEngineCancelCoordinator(sessionId => this.cancelSession(sessionId))
  }

  /** The running engine consumes the resolved operator configuration; every later admission decision reads it. */
  applyConfig(config: ManagedCommandConfig): void 
{
    this.config = config
    this.sessions.applyConfig(config)
  }

  async start(request: ExecutionRequest): Promise<EngineExecutionRecord | ClaimTicketDelivery> 
{
    if (!request.sessionId && (!request.cwd || !request.cwd.trim())) 
{
      throw new Error("A working directory is required when starting a new session. Provide a non-empty cwd.")
    }
    const requestedCwd = request.cwd ? path.resolve(request.cwd) : undefined
    if (requestedCwd) 
{
      let stat: fs.Stats
      try 
{
        stat = fs.statSync(requestedCwd)
      }
 catch 
{
        throw new Error(`Requested working directory does not exist: ${requestedCwd}`)
      }
      if (!stat.isDirectory()) throw new Error(`Requested working directory is not a directory: ${requestedCwd}`)
      const realCwd = fs.realpathSync(requestedCwd)
      const authorizedRoots = [...new Set([...request.scope.workspaceRoots, ...request.authorization.workspaceRoots])]
      const authorized = authorizedRoots.some((root) => 
{
        const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root)
        const relative = path.relative(realRoot, realCwd)
        return relative === "" || (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== "..")
      })
      if (!authorized) throw new Error(`Requested working directory is outside authorized roots: ${requestedCwd}`)
    }
    const policy = new CommandPolicy({
      config: this.config,
      enabledTools: new Set(["read_file", "grep"]),
      roots: [...request.scope.workspaceRoots]
    })
    const policyOutcome = await policy.evaluate(request)
    if (policyOutcome.disposition === "soft_refuse") throw new ManagedCommandPolicyRejection(policyOutcome)
    const acceptedAt = new Date()
    const session = await this.resolveSession(request)
    if (session.scope.projectId !== request.scope.projectId ||
        session.scope.conversationId !== request.scope.conversationId ||
        session.scope.ownerId !== request.scope.ownerId ||
        session.scope.securityContextId !== request.scope.securityContextId ||
        !session.scope.workspaceRoots.every(root => request.scope.workspaceRoots.includes(root))) 
{
      throw new Error("Execution scope does not match selected session")
    }
    const activeProjectExecutions = this.registryRecords().filter(record =>
      record.scope.projectId === request.scope.projectId &&
      !this.isTerminal(record.state))
    // Zero means unlimited: only an explicitly configured positive limit can refuse admission.
    if (this.config.maxConcurrentExecutionsPerProject > 0 &&
        activeProjectExecutions.length >= this.config.maxConcurrentExecutionsPerProject) 
{
      throw new ManagedExecutionLimitError("maxConcurrentExecutionsPerProject", this.config.maxConcurrentExecutionsPerProject, activeProjectExecutions.length, activeProjectExecutions.map(record => record.executionId))
    }
    const executionId = `exec-${cryptoId()}` as ExecutionId
    const cwd = request.cwd ? path.resolve(request.cwd) : session.cwd
    const record: EngineExecutionRecord = {
      executionId,
      invocationId: request.invocationId,
      sessionId: session.sessionId,
      batchId: request.batch?.batchId,
      commandSequence: request.batch?.sequence,
      scope: request.scope,
      command: request.command,
      cwd,
      state: "accepted",
      captureMode: "pipes",
      capturedComplete: "not_captured",
      capturedBytes: { stdout: 0, stderr: 0, terminal: 0 }
    }
    const sessionBefore = await this.sessions.get(session.sessionId)
    if (sessionBefore?.activeExecutionId) 
{
      throw new ManagedSessionBusyError(session.sessionId, sessionBefore.activeExecutionId)
    }
    this.registry.accept(record)
    this.sessions.update(session.sessionId, { activeExecutionId: executionId, state: "running" })
    this.emitLifecycle(record, "accepted")
    this.emitLifecycle(record, "queued")
    this.emitLifecycle(record, "starting")

    const captureDir = managedSessionCaptureDir(session.sessionId)
    fs.mkdirSync(captureDir, { recursive: true })
    const stdoutFile = path.join(captureDir, `${executionId}.stdout`)
    const stderrFile = path.join(captureDir, `${executionId}.stderr`)
    const timeoutMs = request.executionTimeoutMs ?? this.config.executionTimeoutMs
    const transport = this.sessions.transport(session.sessionId)
    if (!transport) 
{
      const failed = this.registry.update(executionId, {
        state: "failed_to_start",
        finishedAt: acceptedAt.toISOString(),
        terminationReason: "spawn_error",
        capturedComplete: "not_captured"
      })
      this.emitLifecycle(failed, "failed_to_start")
      this.resolveWaiters()
      return failed
    }
    // The bounded tool-call wait has to end when the caller cancels it; this is the signal the user's
    // stop on the running step raises. A command that was never dispatched does not run: it is
    // recorded as cancelled, with no exit code.
    let dispatched = false
    const cancelFromSignal = () => 
{
      const current = this.registry.get(executionId)
      if (!current || this.isTerminal(current.state)) return
      if (!dispatched) 
{
        this.settleBeforeDispatch(executionId, session.sessionId)
        return
      }
      void this.cancel(executionId)
    }
    if (request.signal?.aborted) return this.settleBeforeDispatch(executionId, session.sessionId)
    request.signal?.addEventListener("abort", cancelFromSignal, { once: true })

    const prefixedCommand = this.shellCommandForRequest(request)
    const startedAt = new Date().toISOString()
    this.registry.update(executionId, { state: "running", startedAt, cwd })
    const running = this.registry.get(executionId)!
    this.emitLifecycle(running, "running")

    dispatched = true
    const completionPromise = transport.dispatch({
      executionId,
      sessionId: session.sessionId,
      command: prefixedCommand,
      cwd,
      stdoutFile,
      stderrFile,
      timeoutMs,
      maxBytes: this.config.maxOutputCaptureBytesPerExecution,
      onOutput: (stream, bytes) => 
{
        const offset = stream === "stdout"
          ? this.registry.get(executionId)?.capturedBytes.stdout ?? 0
          : this.registry.get(executionId)?.capturedBytes.stderr ?? 0
        const chunk: OutputChunk = {
          executionId,
          sessionId: session.sessionId,
          stream,
          sequence: this.nextChunkSequence(executionId, stream),
          byteOffset: offset,
          byteLength: bytes.length,
          bytes,
          receivedAt: new Date().toISOString()
        }
        this.registry.appendChunk(chunk)
        this.registry.update(executionId, {
          capturedBytes: {
            stdout: stream === "stdout" ? offset + bytes.length : this.registry.get(executionId)?.capturedBytes.stdout ?? 0,
            stderr: stream === "stderr" ? offset + bytes.length : this.registry.get(executionId)?.capturedBytes.stderr ?? 0,
            terminal: (this.registry.get(executionId)?.capturedBytes.terminal ?? 0) + bytes.length
          }
        })
        this.emitOutputLifecycle(executionId, session.sessionId, request.scope, chunk)
      }
    })

    void completionPromise.then(completion => 
{
      this.settleExecution(executionId, session.sessionId, transport, completion)
    }).catch(() => 
{
      this.settleExecution(executionId, session.sessionId, transport, {
        terminationReason: "lost",
        cwd,
        exportedShellState: "",
        capturedComplete: "partial",
        stdoutFile,
        stderrFile,
        stdoutBytes: 0,
        stderrBytes: 0
      })
    })
    const allowanceMs = this.config.synchronousWait.allowanceMs
    if (this.config.synchronousWait.enforce) 
{
      await this.waitUntil(executionId, allowanceMs)
    }
 else 
{
      const waitMs = request.toolCallWaitMs ?? this.config.toolCallWaitMs
      if (waitMs > 0) await this.waitUntil(executionId, waitMs)
    }
    const currentRecord = this.registry.get(executionId)!
    if (!this.isTerminal(currentRecord.state)) 
{
      return this.claimTicketIfStillRunning(executionId, session.sessionId, request.command, cwd, startedAt)
    }
    return currentRecord
  }

  private settleExecution(
    executionId: ExecutionId,
    sessionId: SessionId,
    transport: import("./child-process-transport").ChildProcessTransport,
    completion: TransportCompletion
  ): void 
{
    if (this.settledExecutions.has(executionId)) return
    this.settledExecutions.add(executionId)
    const recordBefore = this.registry.get(executionId)
    if (!recordBefore) return
    const stdoutBytes = recordBefore.capturedBytes.stdout
    const stderrBytes = recordBefore.capturedBytes.stderr
    const state: ExecutionState =
      completion.terminationReason === "timeout" ? "timed_out" :
      completion.terminationReason === "cancel" ? "cancelled" :
      completion.terminationReason === "lost" ? "lost" :
      completion.terminationReason === "spawn_error" ? "failed_to_start" : "exited"
    const finalRecord = this.registry.update(executionId, {
      state,
      cwd: completion.cwd,
      finishedAt: new Date().toISOString(),
      exitCode: completion.exitCode,
      signal: completion.signal,
      terminationReason: completion.terminationReason as TerminationReason,
      capturedComplete: completion.capturedComplete,
      cleanupState: completion.cleanupState ?? "unresolved",
      captureLimitReached: !!completion.stdoutTruncated || !!completion.stderrTruncated,
      capturedBytes: {
        stdout: stdoutBytes,
        stderr: stderrBytes,
        terminal: 0
      }
    })
    const currentSession = this.sessions.get(sessionId)
    void currentSession.then(current => 
{
      if (!current ||
          current.activeExecutionId !== executionId ||
          current.state === "closed" ||
          current.state === "failed" ||
          current.state === "resetting" ||
          current.state === "closing" ||
          this.sessions.transport(sessionId) !== transport) return
      if (state === "lost" || state === "failed_to_start" || completion.reuseEstablished === false) 
{
        void this.sessions.close(sessionId, "host_shutdown")
      }
 else if (current?.temporary) 
{
        void this.sessions.close(sessionId, "host_shutdown")
      }
 else 
{
        this.sessions.update(sessionId, { activeExecutionId: undefined, state: "idle", cwd: completion.cwd })
      }
    })
    const lifecycleType =
      state === "timed_out" ? "timed_out" :
      state === "cancelled" ? "cancelled" :
      state === "lost" ? "lost" :
      state === "failed_to_start" ? "failed_to_start" : "exited"
    this.emitLifecycle(finalRecord, lifecycleType)
    this.resolveWaiters()
  }

  /** A command cancelled before it was dispatched never ran, so it is recorded as cancelled with no capture. */
  private settleBeforeDispatch(executionId: ExecutionId, sessionId: SessionId): EngineExecutionRecord 
{
    const cancelled = this.registry.update(executionId, {
      state: "cancelled",
      finishedAt: new Date().toISOString(),
      terminationReason: "cancel",
      capturedComplete: "not_captured"
    })
    this.sessions.update(sessionId, { activeExecutionId: undefined, state: "idle" })
    this.emitLifecycle(cancelled, "cancelled")
    this.resolveWaiters()
    return cancelled
  }

  private claimTicketIfStillRunning(
    executionId: ExecutionId,
    sessionId: SessionId,
    command: string,
    cwd: string,
    startedAt: string
  ): ClaimTicketDelivery 
{
    return {
      executionId,
      sessionId,
      command,
      cwd,
      startedAt,
      status: "running",
      deliveryRegistered: true,
      synchronousAllowanceExpired: true
    }
  }

  private shellCommandForRequest(request: ExecutionRequest): string 
{
    const parts: string[] = []
    for (const [name, value] of Object.entries(request.env ?? {})) 
{
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) 
{
        parts.push(`export ${name}=${shellQuote(value)}`)
      }
    }
    parts.push(request.command)
    return parts.join("; ")
  }

  private async resolveSession(request: ExecutionRequest): Promise<{
    sessionId: SessionId
    cwd: string
    scope: ManagedCommandScope
  }> 
{
    if (request.sessionId) 
{
      const record = await this.sessions.get(request.sessionId)
      if (!record) throw new Error(`Unknown session ${request.sessionId}`)
      if (record.scope.projectId !== request.scope.projectId ||
          record.scope.conversationId !== request.scope.conversationId ||
          record.scope.ownerId !== request.scope.ownerId ||
          record.scope.securityContextId !== request.scope.securityContextId) 
{
        throw new Error("Selected session is outside execution scope")
      }
      if (record.state === "closed" || record.state === "failed" ||
          record.state === "closing" || record.state === "resetting") 
{
        throw new Error(`Session ${request.sessionId} is unavailable`)
      }
      return record
    }
    if (!request.temporary) 
{
      const matching = await this.sessions.list(request.scope)
      const idle = matching.find(record =>
        record.state === "idle" &&
        record.temporary !== true &&
        record.scope.projectId === request.scope.projectId &&
        record.scope.conversationId === request.scope.conversationId &&
        record.scope.ownerId === request.scope.ownerId &&
        record.scope.securityContextId === request.scope.securityContextId)
      if (idle) 
{
        return idle
      }
      const occupied = matching.find(record =>
        record.state === "running" &&
        record.temporary !== true &&
        record.activeExecutionId)
      if (occupied) 
{
        return this.sessions.create({
          scope: request.scope,
          cwd: request.cwd,
          env: request.env,
          temporary: true,
          allowExperimentalConcurrency: true
        })
      }
    }
    const record = await this.sessions.create({
      scope: request.scope,
      cwd: request.cwd,
      env: request.env,
      temporary: request.temporary,
      allowExperimentalConcurrency: request.temporary ? true : false
    })
    return record
  }

  async status(executionId: ExecutionId): Promise<EngineExecutionRecord> 
{
    const record = this.registry.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    return record
  }

  async readOutput(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    limit?: number
  ): Promise<EngineOutputPage> 
{
    await new Promise(resolve => setImmediate(resolve))
    return this.registry.read(executionId, cursor, limit)
  }

seekOutput(executionId: ExecutionId, stream: "stdout" | "stderr" | "terminal", offset: number, origin: "SEEK_SET" | "SEEK_CUR" | "SEEK_END", readerId = "default"): number {
  return this.registry.seek(executionId, stream, offset, origin, readerId)
}

tellOutput(executionId: ExecutionId, stream: "stdout" | "stderr" | "terminal", readerId = "default"): number {
  return this.registry.tell(executionId, stream, readerId)
}

readOutputPosition(executionId: ExecutionId, stream: "stdout" | "stderr" | "terminal", byteLimit: number, readerId = "default") {
  return this.registry.readPosition(executionId, stream, byteLimit, readerId)
}

  async readOutputBytes(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    byteLimit = 5000
  ): Promise<EngineOutputPage> 
{
    await new Promise(resolve => setImmediate(resolve))
    return this.registry.readBytes(executionId, cursor, byteLimit)
  }

  async readSessionOutput(
    sessionId: import("../../common/managed-command-contract").SessionId,
    stream: "stdout" | "stderr" | "terminal" = "stdout",
    byteLimit = 5000,
    readerId = "default"
  ): Promise<{ executionId: ExecutionId; state: EngineExecutionRecord["state"]; chunks: EngineOutputPage["chunks"]; nextCursor: string; capturedComplete: EngineOutputPage["capturedComplete"]; deliveredComplete: boolean }> {
    const records = this.registryRecords().filter(record => record.sessionId === sessionId)
    const chunks: OutputChunk[] = []
    let capturedComplete: EngineOutputPage["capturedComplete"] = "complete"
    let state: EngineExecutionRecord["state"] = records[0]?.state ?? "failed_to_start"
    let deliveredComplete = true
    const positionKey = `${sessionId}:${stream}:${readerId}`
    let sessionPosition = this.sessionPositions.get(positionKey) ?? 0
    let cumulative = 0
    let remaining = byteLimit
    for (const record of records) {
      const recordSize = record.capturedBytes[stream]
      const localPosition = Math.max(0, sessionPosition - cumulative)
      const withinRecord = localPosition < recordSize
      this.registry.seek(record.executionId, stream, localPosition, "SEEK_SET", `${sessionId}:${readerId}`)
      const read = withinRecord
        ? this.registry.readPosition(record.executionId, stream, Math.min(remaining, recordSize - localPosition), `${sessionId}:${readerId}`)
        : this.registry.readPosition(record.executionId, stream, 0, `${sessionId}:${readerId}`)
      if (read.bytesRead > 0) {
        const chunk = {
          executionId: record.executionId,
          sessionId: record.sessionId,
          stream,
          sequence: 0,
          byteOffset: read.position - read.bytesRead,
          byteLength: read.bytesRead,
          bytes: Buffer.from(read.text, "utf8"),
          text: read.text,
          receivedAt: new Date().toISOString()
        }
        chunks.push(chunk)
      }
      if (!read.deliveredComplete) deliveredComplete = false
      if (record.state === "running") state = "running"
      if (read.captureComplete !== "complete") capturedComplete = read.captureComplete
      sessionPosition += read.bytesRead
      remaining -= read.bytesRead
      cumulative += recordSize
      if (remaining <= 0) break
    }
    this.sessionPositions.set(positionKey, sessionPosition)
    return {
      executionId: records[0]?.executionId ?? ("" as ExecutionId),
      state,
      chunks,
      nextCursor: "",
      capturedComplete,
      deliveredComplete
    }
  }

  seekSessionOutput(sessionId: import("../../common/managed-command-contract").SessionId, stream: "stdout" | "stderr" | "terminal", offset: number, origin: "SEEK_SET" | "SEEK_CUR" | "SEEK_END", readerId = "default"): number {
    const key = `${sessionId}:${stream}:${readerId}`
    const records = this.registryRecords().filter(record => record.sessionId === sessionId)
    const size = records.reduce((sum, record) => sum + record.capturedBytes[stream], 0)
    if (!Number.isInteger(offset)) throw new Error("SEEK offset must be a signed integer byte offset")
    const current = this.sessionPositions.get(key) ?? 0
    const next = origin === "SEEK_SET" ? offset
      : origin === "SEEK_CUR" ? current + offset
      : size + offset
    if (next < 0) throw new Error("SEEK position must not be negative")
    this.sessionPositions.set(key, next)
    return next
  }

  tellSessionOutput(sessionId: import("../../common/managed-command-contract").SessionId, stream: "stdout" | "stderr" | "terminal", readerId = "default"): number {
    return this.sessionPositions.get(`${sessionId}:${stream}:${readerId}`) ?? 0
  }

  async searchOutput(
    executionId: ExecutionId,
    query: string,
    mode: "literal" | "regex" = "literal",
    stream: "stdout" | "stderr" | "terminal" = "stdout",
    limit = 100
  ): Promise<{
    executionId: ExecutionId
    state: EngineExecutionRecord["state"]
    matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }>
    matchCount: number
    deliveredComplete: boolean
    hasMore: boolean
  }> 
{
    await new Promise(resolve => setImmediate(resolve))
    return this.registry.searchOutput(executionId, query, mode, stream, limit)
  }

  async searchSessionOutput(
    sessionId: import("../../common/managed-command-contract").SessionId,
    query: string,
    mode: "literal" | "regex",
    stream: "stdout" | "stderr" | "terminal",
    limit: number
  ): Promise<{ executionId: ExecutionId; state: EngineExecutionRecord["state"]; matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }>; matchCount: number; deliveredComplete: boolean; hasMore: boolean }> {
    const records = this.registryRecords().filter(record => record.sessionId === sessionId)
    const matches: Array<{ stream: "stdout" | "stderr" | "terminal"; byteOffset: number; byteLength: number; text: string; line?: number }> = []
    let lineOffset = 0
    for (const record of records) {
      if (matches.length >= limit) break
      const result = await this.registry.searchOutput(record.executionId, query, mode, stream, limit - matches.length)
      matches.push(...result.matches.map((match) => ({ ...match, line: (match.line ?? 1) + lineOffset })))
      const chunks = (this.registry as unknown as { chunks: Map<ExecutionId, Map<string, readonly { bytes: Uint8Array }[]>> }).chunks
      const recordChunks = chunks.get(record.executionId)?.get(stream) ?? []
      const recordBytes = recordChunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0)
      lineOffset += recordBytes ? (Buffer.concat(recordChunks.map((chunk) => Buffer.from(chunk.bytes))).toString("utf8").match(/\n/g)?.length ?? 0) + 1 : 0
    }
    const totalMatches = matches.length
    const deliveredComplete = totalMatches <= limit
    const hasMore = !deliveredComplete
    return {
      executionId: records[0]?.executionId ?? ("" as ExecutionId),
      state: records.find(record => record.state === "running")?.state ?? records[0]?.state ?? "failed_to_start",
      matches,
      matchCount: matches.length,
      deliveredComplete,
      hasMore
    }
  }

  async wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult> 
{
    const terminal = request.executionIds.every(id => this.isTerminal(this.registry.get(id)?.state))
    if (terminal) return this.waitSatisfied(request)
    if (request.condition === "one") 
{
      const ready = request.executionIds.find(id => this.isTerminal(this.registry.get(id)?.state))
      if (ready) return this.waitSatisfied(request)
    }
    if (request.condition === "any") 
{
      const ready = request.executionIds.some(id => this.isTerminal(this.registry.get(id)?.state))
      if (ready) return this.waitSatisfied(request)
    }
    const backoffDelayMs = this.recordPollAndComputeBackoff(request.executionIds)
    const timeoutMs = request.hostWaitTimeoutMs ?? this.config.hostWaitTimeoutMs
    const effectiveTimeoutMs = Math.max(timeoutMs, backoffDelayMs)
    return new Promise(resolve => 
{
      const waiter = {
        ids: new Set(request.executionIds),
        condition: request.condition,
        resolve,
        request,
        timeout: setTimeout(() => 
{
          this.waiters.delete(waiter)
          resolve({
            condition: request.condition,
            state: "wait_timeout",
            executions: request.executionIds.map(id => this.registry.get(id)).filter((record): record is EngineExecutionRecord => !!record)
          })
        }, effectiveTimeoutMs)
      }
      this.waiters.add(waiter)
    })
  }

  private recordPollAndComputeBackoff(executionIds: readonly ExecutionId[]): number 
{
    if (!this.config.pollingBackoff.enforced) return 0
    const now = Date.now()
    let maxRemainingDelayMs = 0
    for (const id of executionIds) 
{
      let state = this.pollingBackoff.get(id)
      if (!state) 
{
        state = { executionId: id, nextAllowedAtMs: 0, pollCount: 0 }
        this.pollingBackoff.set(id, state)
      }
      const intervalMs = Math.min(
        this.config.pollingBackoff.maxMs,
        this.config.pollingBackoff.initialMs * Math.pow(this.config.pollingBackoff.multiplier, state.pollCount)
      )
      if (state.pollCount > 0 && now < state.nextAllowedAtMs) 
{
        const remaining = state.nextAllowedAtMs - now
        maxRemainingDelayMs = Math.max(maxRemainingDelayMs, remaining)
      }
      state.pollCount++
      state.nextAllowedAtMs = now + intervalMs
    }
    return maxRemainingDelayMs
  }

  private waitSatisfied(request: ExecutionWaitRequest): ExecutionWaitResult 
{
    return {
      condition: request.condition,
      state: "satisfied",
      executions: request.executionIds.map(id => this.registry.get(id)).filter((record): record is EngineExecutionRecord => !!record)
    }
  }

  private async waitUntil(executionId: ExecutionId, timeoutMs: number): Promise<void> 
{
    const record = this.registry.get(executionId)
    if (!record || this.isTerminal(record.state)) return
    // Engine's own synchronous wait must not record polling backoff — it is not a poll.
    await new Promise<void>(outerResolve => 
{
      const waiter = {
        ids: new Set([executionId]),
        condition: "one" as const,
        resolve: (_result: ExecutionWaitResult) => outerResolve(),
        request: null,
        timeout: setTimeout(() => 
{
 this.waiters.delete(waiter); outerResolve() 
}, timeoutMs)
      }
      this.waiters.add(waiter)
    })
  }

  private isTerminal(state: ExecutionState | undefined): boolean 
{
    return !!state && ["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(state)
  }

  private resolveWaiters(): void 
{
    for (const waiter of [...this.waiters]) 
{
      const terminalCount = waiter.ids.size
      const terminal = [...waiter.ids].filter(id => this.isTerminal(this.registry.get(id)?.state)).length
      const satisfied =
        (waiter.condition === "one" || waiter.condition === "any") && terminal > 0 ||
        waiter.condition === "all" && terminal === terminalCount
      if (!satisfied) continue
      clearTimeout(waiter.timeout)
      this.waiters.delete(waiter)
      waiter.resolve({
        condition: waiter.condition,
        state: "satisfied",
        executions: [...waiter.ids].map(id => this.registry.get(id)).filter((record): record is EngineExecutionRecord => !!record)
      })
    }
  }

  async cancel(executionId: ExecutionId): Promise<EngineExecutionRecord> 
{
    const record = this.registry.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    if (this.isTerminal(record.state)) return record
    const transport = this.sessions.transport(record.sessionId)
    const completion = await transport?.cancelActive("cancel")
    if (completion) this.settleExecution(executionId, record.sessionId, transport!, completion)
    else this.settleExecution(executionId, record.sessionId, transport!, {
      terminationReason: "cancel",
      cwd: record.cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: "",
      stderrFile: "",
      stdoutBytes: 0,
      stderrBytes: 0
    })
    return this.registry.get(executionId)!
  }

  async cancelSession(sessionId: SessionId): Promise<readonly EngineExecutionRecord[]> 
{
    const transport = this.sessions.transport(sessionId)
    const records = [...this.registryRecords()].filter(record =>
      record.sessionId === sessionId && !this.isTerminal(record.state))
    const affectedIds = new Set(records.map(record => record.executionId))
    const completion = await transport?.cancelActive("cancel")
    for (const record of records) 
{
      if (completion) this.settleExecution(record.executionId, sessionId, transport!, completion)
      else this.settleExecution(record.executionId, sessionId, transport!, {
        terminationReason: "cancel",
        cwd: record.cwd,
        exportedShellState: "",
        capturedComplete: "partial",
        stdoutFile: "",
        stderrFile: "",
        stdoutBytes: 0,
        stderrBytes: 0
      })
    }
    const current = await this.sessions.get(sessionId)
    if (current &&
        this.sessions.transport(sessionId) === transport &&
        !!current.activeExecutionId &&
        affectedIds.has(current.activeExecutionId) &&
        (current.state === "running" || current.state === "idle")) 
{
      this.sessions.update(sessionId, { activeExecutionId: undefined, state: "idle" })
    }
    return records.map(record => this.registry.get(record.executionId)!)
  }

  /** Close one session, settling its active execution explicitly so the termination is recorded with evidence rather than dropped silently. */
  async closeSession(sessionId: SessionId, reason: "requested" | "conversation_closed" | "host_shutdown"): Promise<ShellSessionRecord | undefined> 
{
    const record = await this.sessions.get(sessionId)
    if (!record) return undefined
    await this.settleActiveExecution(sessionId)
    await this.sessions.close(sessionId, reason)
    return this.sessions.get(sessionId)
  }

  /** Close every session that no longer belongs to the conversation in progress, settling its active executions first. */
  async closeRetiredSessions(activeConversationId: string, reason: "conversation_closed" | "host_shutdown"): Promise<SessionRetirementReport> 
{
    return this.retireSessions(this.sessions.listLive().filter(session => session.scope.conversationId !== activeConversationId), reason)
  }

  /** Extension shutdown: settle every active execution and close every retained session. */
  async shutdown(): Promise<SessionRetirementReport> 
{
    return this.retireSessions(this.sessions.listLive(), "host_shutdown")
  }

  private async settleActiveExecution(sessionId: SessionId): Promise<readonly ExecutionId[]> 
{
    const record = await this.sessions.get(sessionId)
    const active = record?.activeExecutionId
    if (!active || this.isTerminal(this.registry.get(active)?.state)) return []
    try 
{
      const settled = await this.cancelSession(sessionId)
      return settled.map(settlement => settlement.executionId)
    } 
catch 
{
      // The transport's own settlement records the termination through its completion promise; a cancellation
      // failure here must not block retirement, and nothing ends without a recorded settlement.
      return []
    }
  }

  private async retireSessions(sessions: readonly ShellSessionRecord[], reason: "conversation_closed" | "host_shutdown"): Promise<SessionRetirementReport> 
{
    const closed: SessionId[] = []
    const cancelled: ExecutionId[] = []
    const failures: SessionRetirementReport["failures"] = []
    for (const session of sessions) 
{
      const current = await this.sessions.get(session.sessionId)
      if (!current || current.state === "closed") continue
      try 
{
        cancelled.push(...await this.settleActiveExecution(session.sessionId))
        await this.sessions.close(session.sessionId, reason)
        closed.push(session.sessionId)
      } 
catch (error) 
{
        failures.push({ sessionId: session.sessionId, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return { closed, cancelled, failures }
  }

  subscribe(listener: (event: ExecutionLifecycleEvent) => void): () => void 
{
    return this.registry.subscribe(listener)
  }

  private registryRecords(): readonly EngineExecutionRecord[] 
{
    const all = (this.registry as unknown as { records: Map<ExecutionId, EngineExecutionRecord> }).records
    return [...all.values()]
  }

  registryRecordsForBatch(batchId: import("../../common/managed-command-contract").BatchId): readonly EngineExecutionRecord[] 
{
    return this.registryRecords().filter(record => record.batchId === batchId)
  }

  private emitOutputLifecycle(
    executionId: ExecutionId,
    sessionId: SessionId,
    scope: ManagedCommandScope,
    chunk: OutputChunk
  ): void 
{
    const event: ExecutionLifecycleEvent = {
      executionId,
      sessionId,
      scope,
      sequence: this.registry.nextEventSequence(executionId),
      type: "output",
      at: new Date().toISOString(),
      chunk
    }
    this.registry.emit(event)
    uiFrameworkPipeline.publish({
      source: "live",
      producerId: `managed-output:${executionId}:${chunk.sequence}`,
      category: "managed-command.output",
      role: "fragment",
      lifecycle: "updated",
      operationId: scope.conversationId,
      invocationId: executionId,
      executionId,
      title: "Managed command output",
      payload: {
        executionId,
        sessionId,
        stream: chunk.stream,
        sequence: chunk.sequence,
        byteOffset: chunk.byteOffset,
        byteLength: chunk.byteLength,
        receivedAt: chunk.receivedAt
      }
    })
  }

  private emitLifecycle(record: EngineExecutionRecord, type: ExecutionLifecycleEvent["type"]): void 
{
    const event: ExecutionLifecycleEvent = {
      executionId: record.executionId,
      sessionId: record.sessionId,
      scope: record.scope,
      sequence: this.registry.nextEventSequence(record.executionId),
      type,
      at: new Date().toISOString(),
      exitCode: record.exitCode,
      signal: record.signal,
      terminationReason: record.terminationReason
    }
    this.registry.emit(event)
    const lifecycle =
      type === "accepted" || type === "queued" || type === "starting" || type === "running"
        ? "created"
        : type === "exited"
          ? "completed"
          : type === "cancelled"
            ? "cancelled"
            : type === "timed_out" || type === "lost" || type === "failed_to_start"
              ? "failed"
              : "updated"
    uiFrameworkPipeline.publish({
      source: "live",
      producerId: `managed-lifecycle:${record.executionId}:${type}:${event.sequence}`,
      category: "managed-command.lifecycle",
      role: "lifecycle",
      lifecycle,
      operationId: record.scope.conversationId,
      invocationId: record.invocationId,
      executionId: record.executionId,
      title: "Managed command",
      description: type,
      payload: {
        executionId: record.executionId,
        sessionId: record.sessionId,
        state: record.state,
        type,
        exitCode: record.exitCode,
        signal: record.signal,
        terminationReason: record.terminationReason
      }
    })
  }

  private readonly chunkSequences = new Map<string, number>()

  private nextChunkSequence(executionId: ExecutionId, stream: "stdout" | "stderr"): number 
{
    const key = `${executionId}:${stream}`
    const next = (this.chunkSequences.get(key) ?? 0) + 1
    this.chunkSequences.set(key, next)
    return next
  }
}

function cryptoId(): string 
{
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function shellQuote(value: string): string 
{
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}
