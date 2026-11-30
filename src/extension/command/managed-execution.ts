import * as fs from "node:fs"
import * as path from "node:path"

import type {
  EngineExecutionRecord,
  EngineOutputPage,
  EvidenceAdapter,
  ExecutionEngine,
  ExecutionId,
  ExecutionLifecycleEvent,
  ExecutionRequest,
  ExecutionWaitRequest,
  ExecutionWaitResult,
  ManagedCommandConfig,
  ManagedCommandScope,
  OutputChunk,
  SessionId} from "../../common/managed-command-contract"
import type { ExecutionState, TerminationReason } from "../../common/types"

import { ExecutionRegistry } from "./execution-registry"
import { managedSessionCaptureDir,ManagedSessionManager } from "./session-manager"

export interface ManagedExecutionOptions {
  config: ManagedCommandConfig
  evidence?: EvidenceAdapter
  sessions?: ManagedSessionManager
}

export class ManagedExecutionEngine implements ExecutionEngine {
  readonly registry = new ExecutionRegistry
  readonly sessions: ManagedSessionManager
  private readonly evidence?: EvidenceAdapter
  private readonly config: ManagedCommandConfig
  private readonly waiters = new Set<{
    ids: ReadonlySet<ExecutionId>
    condition: "one" | "any" | "all"
    resolve: (result: ExecutionWaitResult) => void
    timeout: NodeJS.Timeout
    request: ExecutionWaitRequest
  }>()

  constructor(options: ManagedExecutionOptions) {
    this.config = options.config
    this.evidence = options.evidence
    this.sessions = options.sessions ?? new ManagedSessionManager({ config: options.config })
  }

  async start(request: ExecutionRequest): Promise<EngineExecutionRecord> {
    const acceptedAt = new Date()
    const session = await this.resolveSession(request)
    if (session.scope.projectId !== request.scope.projectId ||
        session.scope.conversationId !== request.scope.conversationId ||
        session.scope.ownerId !== request.scope.ownerId ||
        session.scope.securityContextId !== request.scope.securityContextId ||
        !session.scope.workspaceRoots.every(root => request.scope.workspaceRoots.includes(root))) {
      throw new Error("Execution scope does not match selected session")
    }
    const executionId = `execution-${cryptoId()}` as ExecutionId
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
    this.registry.accept(record)
    const sessionBefore = await this.sessions.get(session.sessionId)
    if (sessionBefore?.activeExecutionId) throw new Error(`Session ${session.sessionId} already has an active execution`)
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
    if (!transport) {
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

    const prefixedCommand = this.shellCommandForRequest(request)
    const startedAt = new Date().toISOString()
    this.registry.update(executionId, { state: "running", startedAt, cwd })
    const running = this.registry.get(executionId)!
    this.emitLifecycle(running, "running")

    const completionPromise = transport.dispatch({
      executionId,
      sessionId: session.sessionId,
      command: prefixedCommand,
      cwd,
      stdoutFile,
      stderrFile,
      timeoutMs,
      maxBytes: this.config.maxOutputCaptureBytesPerExecution,
      onOutput: (stream, bytes) => {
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
            terminal: 0
          }
        })
        this.emitOutputLifecycle(executionId, session.sessionId, request.scope, chunk)
      }
    })

    void completionPromise.then(async completion => {
      await new Promise(resolve => setImmediate(resolve))
      const recordBefore = this.registry.get(executionId)!
      const stdoutBytes = recordBefore.capturedBytes.stdout
      const stderrBytes = recordBefore.capturedBytes.stderr
      const state: ExecutionState =
        completion.terminationReason === "timeout" ? "timed_out" :
        completion.terminationReason === "cancel" ? "cancelled" :
        completion.terminationReason === "lost" ? "lost" :
        completion.terminationReason === "spawn_error" ? "failed_to_start" : "exited"
      const finishedAt = new Date().toISOString()
      const finalRecord = this.registry.update(executionId, {
        state,
        cwd: completion.cwd,
        finishedAt,
        exitCode: completion.exitCode,
        signal: completion.signal,
        terminationReason: completion.terminationReason as TerminationReason,
        capturedComplete: completion.capturedComplete,
        captureLimitReached: stdoutBytes >= this.config.maxOutputCaptureBytesPerExecution ||
          stderrBytes >= this.config.maxOutputCaptureBytesPerExecution,
        capturedBytes: {
          stdout: stdoutBytes,
          stderr: stderrBytes,
          terminal: 0
        }
      })
      this.sessions.update(session.sessionId, { activeExecutionId: undefined, state: "idle", cwd: completion.cwd })
      const lifecycleType =
        state === "timed_out" ? "timed_out" :
        state === "cancelled" ? "cancelled" :
        state === "lost" ? "lost" :
        state === "failed_to_start" ? "failed_to_start" : "exited"
      this.emitLifecycle(finalRecord, lifecycleType)
      this.resolveWaiters()
    }).catch(() => {
      const finalRecord = this.registry.update(executionId, {
        state: "lost",
        finishedAt: new Date().toISOString(),
        terminationReason: "lost",
        capturedComplete: "partial"
      })
      this.sessions.update(session.sessionId, { activeExecutionId: undefined, state: "failed" })
      this.emitLifecycle(finalRecord, "lost")
      this.resolveWaiters()
    })

    const waitMs = request.toolCallWaitMs ?? this.config.toolCallWaitMs
    if (waitMs > 0) {
      await this.waitUntil(executionId, waitMs)
      await new Promise(resolve => setImmediate(resolve))
    }
    return this.registry.get(executionId)!
  }

  private shellCommandForRequest(request: ExecutionRequest): string {
    const parts: string[] = []
    for (const [name, value] of Object.entries(request.env ?? {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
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
  }> {
    if (request.sessionId) {
      const record = await this.sessions.get(request.sessionId)
      if (!record) throw new Error(`Unknown session ${request.sessionId}`)
      if (record.scope.projectId !== request.scope.projectId ||
          record.scope.conversationId !== request.scope.conversationId ||
          record.scope.ownerId !== request.scope.ownerId ||
          record.scope.securityContextId !== request.scope.securityContextId) {
        throw new Error("Selected session is outside execution scope")
      }
      if (record.state === "closed" || record.state === "failed") throw new Error(`Session ${request.sessionId} is unavailable`)
      return record
    }
    const record = await this.sessions.create({
      scope: request.scope,
      cwd: request.cwd,
      env: request.env,
      allowExperimentalConcurrency: false
    })
    return record
  }

  async status(executionId: ExecutionId): Promise<EngineExecutionRecord> {
    const record = this.registry.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    return record
  }

  async readOutput(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    limit?: number
  ): Promise<EngineOutputPage> {
    await new Promise(resolve => setImmediate(resolve))
    return this.registry.read(executionId, cursor, limit)
  }

  async wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult> {
    const terminal = request.executionIds.every(id => this.isTerminal(this.registry.get(id)?.state))
    if (terminal) return this.waitSatisfied(request)
    if (request.condition === "one") {
      const ready = request.executionIds.find(id => this.isTerminal(this.registry.get(id)?.state))
      if (ready) return this.waitSatisfied(request)
    }
    if (request.condition === "any") {
      const ready = request.executionIds.some(id => this.isTerminal(this.registry.get(id)?.state))
      if (ready) return this.waitSatisfied(request)
    }
    const timeoutMs = request.hostWaitTimeoutMs ?? this.config.hostWaitTimeoutMs
    return new Promise(resolve => {
      const waiter = {
        ids: new Set(request.executionIds),
        condition: request.condition,
        resolve,
        request,
        timeout: setTimeout(() => {
          this.waiters.delete(waiter)
          resolve({
            condition: request.condition,
            state: "wait_timeout",
            executions: request.executionIds.map(id => this.registry.get(id)).filter((record): record is EngineExecutionRecord => !!record)
          })
        }, timeoutMs)
      }
      this.waiters.add(waiter)
    })
  }

  private waitSatisfied(request: ExecutionWaitRequest): ExecutionWaitResult {
    return {
      condition: request.condition,
      state: "satisfied",
      executions: request.executionIds.map(id => this.registry.get(id)).filter((record): record is EngineExecutionRecord => !!record)
    }
  }

  private async waitUntil(executionId: ExecutionId, timeoutMs: number): Promise<void> {
    const record = this.registry.get(executionId)
    if (!record || this.isTerminal(record.state)) return
    await this.wait({
      invocationId: record.invocationId,
      scope: record.scope,
      executionIds: [executionId],
      condition: "one",
      hostWaitTimeoutMs: timeoutMs
    })
  }

  private isTerminal(state: ExecutionState | undefined): boolean {
    return !!state && ["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(state)
  }

  private resolveWaiters(): void {
    for (const waiter of [...this.waiters]) {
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

  async cancel(executionId: ExecutionId): Promise<EngineExecutionRecord> {
    const record = this.registry.get(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    if (this.isTerminal(record.state)) return record
    const transport = this.sessions.transport(record.sessionId)
    await transport?.cancelActive("cancel")
    const finalRecord = this.registry.update(executionId, {
      state: "cancelled",
      finishedAt: new Date().toISOString(),
      terminationReason: "cancel",
      capturedComplete: "partial"
    })
    this.sessions.update(record.sessionId, { activeExecutionId: undefined, state: "idle" })
    this.emitLifecycle(finalRecord, "cancelled")
    this.resolveWaiters()
    return finalRecord
  }

  async cancelSession(sessionId: SessionId): Promise<readonly EngineExecutionRecord[]> {
    const transport = this.sessions.transport(sessionId)
    await transport?.cancelActive("cancel")
    const records = [...this.registryRecords()].filter(record => record.sessionId === sessionId &&
      !this.isTerminal(record.state))
    for (const record of records) {
      const finalRecord = this.registry.update(record.executionId, {
        state: "cancelled",
        finishedAt: new Date().toISOString(),
        terminationReason: "cancel",
        capturedComplete: "partial"
      })
      this.emitLifecycle(finalRecord, "cancelled")
      this.resolveWaiters()
    }
    this.sessions.update(sessionId, { activeExecutionId: undefined, state: "idle" })
    return records.map(record => this.registry.get(record.executionId)!)
  }

  subscribe(listener: (event: ExecutionLifecycleEvent) => void): () => void {
    return this.registry.subscribe(listener)
  }

  private registryRecords(): readonly EngineExecutionRecord[] {
    const all = (this.registry as unknown as { records: Map<ExecutionId, EngineExecutionRecord> }).records
    return [...all.values()]
  }

  registryRecordsForBatch(batchId: import("../../common/managed-command-contract").BatchId): readonly EngineExecutionRecord[] {
    return this.registryRecords().filter(record => record.batchId === batchId)
  }

  private emitOutputLifecycle(
    executionId: ExecutionId,
    sessionId: SessionId,
    scope: ManagedCommandScope,
    chunk: OutputChunk
  ): void {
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
  }

  private emitLifecycle(record: EngineExecutionRecord, type: ExecutionLifecycleEvent["type"]): void {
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
    if (this.evidence) void this.evidence.recordLifecycle(event)
  }

  private emitCapturedChunks(record: EngineExecutionRecord, stream: "stdout" | "stderr", bytes: Buffer, file: string): void {
    void file
    const limit = this.config.maxOutputCaptureBytesPerExecution
    const captured = bytes.subarray(0, limit)
    const chunk: OutputChunk = {
      executionId: record.executionId,
      sessionId: record.sessionId,
      stream,
      sequence: this.nextChunkSequence(record.executionId, stream),
      byteOffset: 0,
      byteLength: captured.length,
      bytes: new Uint8Array(captured),
      receivedAt: new Date().toISOString()
    }
    this.registry.appendChunk(chunk)
    if (this.evidence) void this.evidence.appendChunk(record.executionId, chunk)
  }

  private readCapturedFile(file: string): Buffer {
    try { return fs.readFileSync(file) } catch { return Buffer.alloc(0) }
  }

  private readCapturedFileAfterFlush(file: string): Buffer {
    for (let attempt = 0; attempt < 5; attempt++) {
      const bytes = this.readCapturedFile(file)
      if (bytes.length > 0) return bytes
    }
    return this.readCapturedFile(file)
  }

  private readonly chunkSequences = new Map<string, number>()

  private nextChunkSequence(executionId: ExecutionId, stream: "stdout" | "stderr"): number {
    const key = `${executionId}:${stream}`
    const next = (this.chunkSequences.get(key) ?? 0) + 1
    this.chunkSequences.set(key, next)
    return next
  }
}

function cryptoId(): string {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}
