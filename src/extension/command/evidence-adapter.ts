/**
 * Stage 4's command evidence adapter: one execution, one invocation observation, one ordered set of
 * writes. It is the only path from a lifecycle event to the project's existing byte store; it owns no
 * database of its own and never re-runs a command to recover output that was already recorded.
 *
 * What it keeps separate is what the design freezes as separate:
 * - the invocation (what was asked for) from the execution (what actually ran);
 * - session identity from execution identity, and batch identity from either;
 * - the bytes that arrived from the bytes the store retained;
 * - a refusal or a denied approval from a process that failed to start: a call that never ran gets an
 *   observation with `executed:false` and no exit code it did not earn.
 *
 * Every write is measured, not claimed. A chunk whose declared byte range does not match the order the
 * bytes arrived in is refused and reported; a duplicate arrival is suppressed rather than written twice;
 * a write that could not happen is reported as `storage_error` with no ID invented for content the store
 * does not hold. Where a binding cannot write one event at a time, the adapter says so: the pending record
 * is still written first and the chunks commit at finalization. That gap is recorded in the workstream
 * progress report as an integration change, not hidden by pretending per-event durability exists.
 */
import type {
  BatchId, EngineExecutionRecord, EvidenceAdapter, EvidenceExecutionRecord, EvidenceRef,
ExecutionId, ExecutionLifecycleEvent,   InvocationId, ManagedCommandScope, ObservationId, OutputChunk, OutputStream, SessionId
} from "../../common/managed-command-contract"
import type { CaptureCompleteness, CaptureMode, ExecutionState, ResultCapture, TerminationReason } from "../../common/types"
import type { CapturedResult, CaptureScope, StoredOutcome, StoredStreamState } from "../todos/evidence-store"

/** One ordered write as the adapter hands it to the store: identity, sequence, exact byte range. */
export interface CommandEvidenceEvent {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  commandSequence?: number
  scope: ManagedCommandScope
  /** A control kind is never an output stream: input writes and recorded gaps are metadata, not bytes. */
  type: ExecutionLifecycleEvent["type"] | "stdin_write" | "stdin_close" | "storage_gap"
  sequence: number
  at: string
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  stream?: OutputStream | "payload"
  /** Half-open [start,end) for the bytes this event carries. */
  byteStart?: number
  byteEnd?: number
  bytes?: Buffer
}

/** A storage write that could not happen. The adapter never turns it into a recorded fact. */
export interface EvidenceFailure {
  executionId: ExecutionId
  stage: "record_start" | "append_chunk" | "record_lifecycle" | "finalize"
  reason: string
  retryable: boolean
  at: string
}

/** The persistence the adapter needs. What a binding can do is stated by it, not guessed by the adapter. */
export interface CommandEvidenceWriter {
  /** Whether this binding writes one event at a time or settles once at finalization. */
  readonly mode: "per_event" | "settle_at_finalize"
  /** The pending record, written before any byte arrives; this is what a crash leaves recoverable. */
  pending(captured: CapturedResult, scope: CaptureScope): Promise<StoredOutcome>
  /** One event, in arrival order. Called only when `mode` is `per_event`; a duplicate is not written twice. */
  event(event: CommandEvidenceEvent, captured: CapturedResult, scope: CaptureScope): Promise<void>
  /** Settles the terminal state from what the store measured for this execution. */
  settle(captured: CapturedResult, scope: CaptureScope): Promise<StoredOutcome>
  /** What the store holds for one invocation. Reading never runs a command again. */
  read(scope: CaptureScope, invocationId: string): Promise<StoredOutcome | undefined>
}

/** The evidence record as this adapter can prove it: the contract shape plus what was measured. */
export interface CommandEvidenceRecord extends EvidenceExecutionRecord {
  outcomeId: string
  executed: boolean
  status: string
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  startedAt: string
  finishedAt?: string
  streams: StoredStreamState[]
  events: CommandEvidenceEvent[]
  failures: EvidenceFailure[]
  persistenceMode: "per_event" | "settle_at_finalize"
  reason?: string
  originalCommand?: string
  effectiveCommand?: string
  normalization?: "native" | "normalized" | "rejected"
  normalizationDetails?: readonly string[]
}

/** What the adapter knows about one execution before the store measures anything. */
export interface CommandEvidenceInput {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  commandSequence?: number
  scope: ManagedCommandScope
  command: string
  originalCommand?: string
  effectiveCommand?: string
  normalization?: "native" | "normalized" | "rejected"
  normalizationDetails?: readonly string[]
  cwd: string
  captureMode: CaptureMode
  startedAt?: string
}

interface StreamView {
  /** Bytes that arrived on this stream, whether or not the store kept them. */
  arrived: number
  /** Bytes accepted under the configured capture limit. */
  accepted: number
  chunks: { seq: number; byteStart: number; byteEnd: number; at: string; bytes: Buffer }[]
}

interface Tracking {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  commandSequence?: number
  scope: ManagedCommandScope
  command: string
  originalCommand?: string
  effectiveCommand?: string
  normalization?: "native" | "normalized" | "rejected"
  normalizationDetails?: readonly string[]
  cwd: string
  captureMode: CaptureMode
  /** The state this execution is in as far as the adapter has been told; nothing here guesses a terminal state. */
  state: ExecutionState
  startedAt: string
  finishedAt?: string
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  /** Whether a process was actually launched; a refusal that never launched stays not executed. */
  launched: boolean
  events: CommandEvidenceEvent[]
  seenKeys: Set<string>
  streams: Map<OutputStream | "payload", StreamView>
  inputEvents: NonNullable<CapturedResult["inputEvents"]>
  failures: EvidenceFailure[]
  ownershipObservationIds: ObservationId[]
  finalized: boolean
  finalizedOutcome?: StoredOutcome
}

export interface CommandEvidenceOptions {
  writer: CommandEvidenceWriter
  /** The store scope these writes belong in; the caller supplies it, the adapter never guesses. */
  storeScope?: (scope: ManagedCommandScope) => CaptureScope
  toolName?: string
  /** The configured per-execution capture limit. Bytes past it arrived and are reported as not stored. */
  maxCaptureBytes?: number
  /** Timestamps come from the events; this only names when a write itself happened. */
  now?: () => string
}

const keyOf = (event: CommandEvidenceEvent): string => `${event.type}:${event.stream ?? "control"}:${event.sequence}`

const retentionOf = (outcome: StoredOutcome | undefined, failure: EvidenceFailure | undefined): EvidenceExecutionRecord["retentionState"] => {
  if (failure || outcome?.state === "storage_error") return "storage_error"
  if (!outcome) return "inaccessible"
  if (outcome.streams.some((stream) => stream.gapReason === "eviction")) return "evicted"
  if (outcome.streams.some((stream) => stream.storageComplete === "partial")) return "partial"
  if (outcome.streams.length === 0 || outcome.streams.every((stream) => stream.storedBytes === 0)) return "inaccessible"
  return "recorded"
}

export class CommandEvidenceAdapter implements EvidenceAdapter {
  private readonly writer: CommandEvidenceWriter
  private readonly storeScope: (scope: ManagedCommandScope) => CaptureScope
  private readonly toolName: string
  private readonly maxCaptureBytes: number
  private readonly now: () => string
  private readonly tracked = new Map<string, Tracking>()

  constructor(options: CommandEvidenceOptions) {
    this.writer = options.writer
    this.storeScope = options.storeScope ?? ((scope) => ({ projectId: scope.projectId }))
    this.toolName = options.toolName ?? "run_command"
    this.maxCaptureBytes = options.maxCaptureBytes ?? Number.MAX_SAFE_INTEGER
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /** Records one execution and writes the pending record before any byte arrives. */
  async recordStarted(execution: EngineExecutionRecord): Promise<ObservationId> {
    const tracked = this.track(execution)
    const outcome = await this.writer.pending(this.measured(tracked, "accepted", false), this.storeScope(tracked.scope))
    return outcome.observationId as ObservationId
  }

  /** One chunk, in arrival order, with the byte range the store can prove. */
  async appendChunk(executionId: ExecutionId, chunk: OutputChunk): Promise<void> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) return this.reportFailure(executionId, { stage: "append_chunk", reason: `the chunk names an execution this adapter never recorded (${executionId})`, retryable: false })
    tracked.launched = true
    const event: CommandEvidenceEvent = {
      executionId, invocationId: tracked.invocationId, sessionId: tracked.sessionId,
      ...(tracked.batchId === undefined ? {} : { batchId: tracked.batchId }),
      ...(tracked.commandSequence === undefined ? {} : { commandSequence: tracked.commandSequence }),
      scope: tracked.scope, type: "output", sequence: chunk.sequence, at: chunk.receivedAt,
      stream: chunk.stream, byteStart: chunk.byteOffset, byteEnd: chunk.byteOffset + chunk.byteLength, bytes: Buffer.from(chunk.bytes)
    }
    if (tracked.seenKeys.has(keyOf(event))) return undefined
    if (!Number.isInteger(chunk.byteLength) || chunk.byteLength < 0 || chunk.bytes.length !== chunk.byteLength)
      return this.reportFailure(executionId, { stage: "append_chunk", reason: `the chunk declares ${chunk.byteLength} bytes but carries ${chunk.bytes.length}`, retryable: false })
    const view = this.view(tracked, chunk.stream)
    // The declared range has to match the order the bytes actually arrived in; a mismatch is reported, not repaired.
    if (chunk.byteOffset !== view.arrived)
      return this.reportFailure(executionId, { stage: "append_chunk", reason: `the chunk declares [${chunk.byteOffset},${chunk.byteOffset + chunk.byteLength}) on ${chunk.stream} while ${view.arrived} bytes had arrived there in order`, retryable: false })
    view.arrived += chunk.byteLength
    // Retention limits belong to the store's policy; this adapter reports what arrived and hands it over.
    if (view.accepted + chunk.byteLength > this.maxCaptureBytes)
      await this.reportFailure(executionId, { stage: "append_chunk", reason: `stream ${chunk.stream} passed the configured capture limit ${this.maxCaptureBytes}; the store decides what is kept`, retryable: false })
    view.accepted += chunk.byteLength
    const written = { seq: chunk.sequence, byteStart: chunk.byteOffset, byteEnd: chunk.byteOffset + chunk.byteLength, at: chunk.receivedAt, bytes: Buffer.from(chunk.bytes) }
    view.chunks.push(written)
    tracked.events.push(event)
    tracked.seenKeys.add(keyOf(event))
    // A binding that cannot append per event keeps the ordered bytes until finalization; nothing is written twice.
    if (this.writer.mode === "per_event") {
      try {
        await this.writer.event(event, this.measured(tracked, tracked.state, true), this.storeScope(tracked.scope))
      } catch (error) {
        await this.reportFailure(executionId, { stage: "append_chunk", reason: error instanceof Error ? error.message : String(error), retryable: true })
      }
    }
    return undefined
  }

  /** One lifecycle transition, in order. A duplicate arrival is suppressed; a late sequence is reported. */
  async recordLifecycle(event: ExecutionLifecycleEvent): Promise<void> {
    const tracked = this.tracked.get(event.executionId)
    if (!tracked) return this.reportFailure(event.executionId, { stage: "record_lifecycle", reason: `the event names an execution this adapter never recorded (${event.executionId})`, retryable: false })
    if (!Number.isInteger(event.sequence) || event.sequence < 0)
      return this.reportFailure(event.executionId, { stage: "record_lifecycle", reason: `event sequence ${event.sequence} is not a nonnegative integer`, retryable: false })
    // An output event with its chunk goes through the same path as a direct append, so it is journaled once.
    if (event.type === "output" && event.chunk) return this.appendChunk(event.executionId, event.chunk)
    const recorded: CommandEvidenceEvent = {
      executionId: event.executionId, invocationId: tracked.invocationId, sessionId: tracked.sessionId,
      ...(tracked.batchId === undefined ? {} : { batchId: tracked.batchId }),
      ...(tracked.commandSequence === undefined ? {} : { commandSequence: tracked.commandSequence }),
      scope: tracked.scope, type: event.type, sequence: event.sequence, at: event.at,
      ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
      ...(event.signal === undefined ? {} : { signal: event.signal }),
      ...(event.terminationReason === undefined ? {} : { terminationReason: event.terminationReason })
    }
    if (tracked.seenKeys.has(keyOf(recorded))) return undefined
    tracked.seenKeys.add(keyOf(recorded))
    const highest = tracked.events.reduce((max, seen) => Math.max(max, seen.sequence), -1)
    if (highest > event.sequence)
      this.reportFailure(event.executionId, { stage: "record_lifecycle", reason: `event ${event.type} at sequence ${event.sequence} arrived after sequence ${highest}; the order received is reported as it happened`, retryable: false })
    tracked.events.push(recorded)
    // A terminal state is only what the engine said it is; nothing here turns a silence into an exit.
    if (event.type !== "output") { tracked.state = event.type; if (event.type !== "accepted" && event.type !== "queued") tracked.launched = true }
    if (event.exitCode !== undefined) tracked.exitCode = event.exitCode
    if (event.signal !== undefined) tracked.signal = event.signal
    if (event.terminationReason !== undefined) tracked.terminationReason = event.terminationReason
    if (event.exitCode === undefined && event.signal === undefined && event.terminationReason === undefined && tracked.streams.size > 0 && event.type === "exited")
      this.reportFailure(event.executionId, { stage: "record_lifecycle", reason: "an exited event carries no exit code, signal or termination reason; it is recorded as the state it is, never as success", retryable: false })
    if (event.chunk) return this.appendChunk(event.executionId, event.chunk)
    if (this.writer.mode === "per_event") {
      try {
        await this.writer.event(recorded, this.measured(tracked, tracked.state, true), this.storeScope(tracked.scope))
      } catch (error) {
        await this.reportFailure(event.executionId, { stage: "record_lifecycle", reason: error instanceof Error ? error.message : String(error), retryable: true })
      }
    }
    return undefined
  }

  /** A refusal or a denied approval is an attempt: recorded with no process and no exit code it did not earn. */
  async recordRefusal(input: CommandEvidenceInput & { at?: string }, reason: string): Promise<CommandEvidenceRecord> {
    const at = input.at ?? this.now()
    const tracked = this.track({ ...input, startedAt: at })
    const scope = this.storeScope(tracked.scope)
    await this.writer.pending(this.measured(tracked, "unknown", false), scope)
    tracked.finishedAt = at
    const settled = await this.writer.settle({ ...this.measured(tracked, "unknown", false), finishedAt: at, error: { code: "permission_denied", message: reason, executed: false } }, scope)
    return this.recordFrom(tracked, settled)
  }

  /** A host input write is control metadata, never output bytes. */
  async recordInputWrite(executionId: ExecutionId, write: { kind: "stdin_write" | "stdin_close"; byteCount: number; result: string; at: string }): Promise<void> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) return this.reportFailure(executionId, { stage: "record_lifecycle", reason: `the input write names an execution this adapter never recorded (${executionId})`, retryable: false })
    const seq = tracked.inputEvents.length
    tracked.inputEvents.push({ ...write, receivedAt: write.at })
    if (this.writer.mode === "per_event") await this.writer.event({ executionId, invocationId: tracked.invocationId, sessionId: tracked.sessionId, scope: tracked.scope, type: write.kind, sequence: seq, at: write.at }, this.measured(tracked, tracked.state, true), this.storeScope(tracked.scope))
    return undefined
  }

  async recordOwnership(executionId: ExecutionId, observations: readonly { observationId: string }[]): Promise<void> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) return this.reportFailure(executionId, { stage: "record_lifecycle", reason: `the ownership observation names an execution this adapter never recorded (${executionId})`, retryable: false })
    for (const observation of observations) tracked.ownershipObservationIds.push(observation.observationId as ObservationId)
    return undefined
  }

  /** The terminal write. Everything in it is what the store measured, including a write that failed. */
  async finalize(executionId: ExecutionId, final: {
    execution: EngineExecutionRecord
    evidenceRefs: readonly EvidenceRef[]
    capture: ResultCapture
    capturedComplete: CaptureCompleteness
  }): Promise<CommandEvidenceRecord> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) throw new Error(`cannot finalize ${executionId}: the adapter never recorded its invocation`)
    if (tracked.finalized) return this.recordFrom(tracked, tracked.finalizedOutcome)
    const scope = this.storeScope(tracked.scope)
    // A terminal state comes from the engine's own event; an unknown state is never rewritten as success.
    tracked.state = final.execution.state
    if (final.execution.finishedAt) tracked.finishedAt = final.execution.finishedAt
    if (final.execution.exitCode !== undefined) tracked.exitCode = final.execution.exitCode
    if (final.execution.signal !== undefined) tracked.signal = final.execution.signal
    if (final.execution.terminationReason !== undefined) tracked.terminationReason = final.execution.terminationReason
    let settled: StoredOutcome | undefined
    try {
      const measured = this.measured(tracked, tracked.state, tracked.launched)
      measured.capture = final.capture
      settled = await this.writer.settle(measured, scope)
    } catch (error) {
      const failure = { executionId, stage: "finalize" as const, reason: error instanceof Error ? error.message : String(error), retryable: true, at: this.now() }
      tracked.failures.push(failure)
      return this.recordFrom(tracked, undefined, failure)
    }
    if (!settled) throw new Error(`cannot finalize ${executionId}: the store returned no record`)
    tracked.finalized = true
    tracked.finalizedOutcome = settled
    return this.recordFrom(tracked, settled)
  }

  async reportFailure(executionId: ExecutionId, failure: { stage: "record_start" | "append_chunk" | "record_lifecycle" | "finalize"; reason: string; retryable: boolean }): Promise<void> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) throw new Error(`storage failure for ${executionId}: ${failure.reason}`)
    tracked.failures.push({ executionId, ...failure, at: this.now() })
    return undefined
  }

  /** Reads back what the store holds for one execution. This does not run the command again. */
  async retrieve(executionId: ExecutionId): Promise<CommandEvidenceRecord | undefined> {
    const tracked = this.tracked.get(executionId)
    if (!tracked) return undefined
    const outcome = await this.writer.read(this.storeScope(tracked.scope), tracked.invocationId)
    return this.recordFrom(tracked, outcome)
  }

  /** The events as the adapter received them, in arrival order. */
  events(executionId: ExecutionId): CommandEvidenceEvent[] {
    return (this.tracked.get(executionId)?.events ?? []).slice()
  }

  private track(input: CommandEvidenceInput): Tracking {
    const existing = this.tracked.get(input.executionId)
    if (existing) return existing
    const tracked: Tracking = {
      executionId: input.executionId, invocationId: input.invocationId, sessionId: input.sessionId,
      ...(input.batchId === undefined ? {} : { batchId: input.batchId }),
      ...(input.commandSequence === undefined ? {} : { commandSequence: input.commandSequence }),
      scope: input.scope, command: input.command,
      ...(input.originalCommand === undefined ? {} : { originalCommand: input.originalCommand }),
      ...(input.effectiveCommand === undefined ? {} : { effectiveCommand: input.effectiveCommand }),
      ...(input.normalization === undefined ? {} : { normalization: input.normalization }),
      ...(input.normalizationDetails === undefined ? {} : { normalizationDetails: input.normalizationDetails }),
      cwd: input.cwd, captureMode: input.captureMode,
      state: "accepted", launched: false, startedAt: input.startedAt ?? this.now(), events: [], seenKeys: new Set(), streams: new Map(),
      inputEvents: [], failures: [], ownershipObservationIds: [], finalized: false
    }
    this.tracked.set(input.executionId, tracked)
    return tracked
  }

  private view(tracked: Tracking, name: OutputStream | "payload"): StreamView {
    const seen = tracked.streams.get(name)
    if (seen) return seen
    const created: StreamView = { arrived: 0, accepted: 0, chunks: [] }
    tracked.streams.set(name, created)
    return created
  }

  /** What the adapter measured for one execution, in the shape the existing byte store accepts. */
  private measured(tracked: Tracking, status: ExecutionState, executed: boolean): CapturedResult {
    const arrived = [...tracked.streams.values()].reduce((sum, view) => sum + view.arrived, 0)
    const accepted = [...tracked.streams.values()].reduce((sum, view) => sum + view.accepted, 0)
    const buffers: Record<OutputStream, Buffer | undefined> = { stdout: undefined, stderr: undefined, terminal: undefined }
    for (const [name, view] of tracked.streams) if (name !== "payload") buffers[name] = view.accepted > 0 ? Buffer.concat(view.chunks.map((chunk) => chunk.bytes)) : undefined
    return {
      invocationId: tracked.invocationId,
      executionId: tracked.executionId,
      sessionId: tracked.sessionId,
      ...(tracked.batchId === undefined ? {} : { batchId: tracked.batchId }),
      ...(tracked.commandSequence === undefined ? {} : { commandSequence: tracked.commandSequence }),
      toolName: this.toolName,
      args: { command: tracked.command },
      executed,
      status,
      streams: buffers,
      captureMode: tracked.captureMode as CapturedResult["captureMode"],
      chunks: [...tracked.streams.entries()].flatMap(([stream, view]) => view.chunks.map((chunk) => ({ stream, seq: chunk.seq, bytes: chunk.bytes, receivedAt: chunk.at }))),
      inputEvents: tracked.inputEvents,
      ...(tracked.exitCode === undefined ? {} : { exitCode: tracked.exitCode }),
      ...(tracked.signal === undefined ? {} : { signal: tracked.signal }),
      ...(tracked.terminationReason === undefined ? {} : { terminationReason: tracked.terminationReason }),
      startedAt: tracked.startedAt,
      ...(tracked.finishedAt === undefined ? {} : { finishedAt: tracked.finishedAt }),
      capture: { originalBytes: arrived, capturedBytes: accepted, storedBytes: 0, redaction: "none", encoding: "bytes" }
    }
  }

  private recordFrom(tracked: Tracking, outcome: StoredOutcome | undefined, failure?: EvidenceFailure): CommandEvidenceRecord {
    const reported = failure ?? tracked.failures.at(-1)
    const refs: EvidenceRef[] = outcome ? [{ kind: "observation", id: outcome.observationId }] : []
    for (const stream of outcome?.streams ?? []) {
      // No reference is reported for content the store does not hold.
      if (stream.blobId) refs.push({ kind: stream.stream === "payload" ? "snapshot" : stream.stream, id: stream.blobId })
    }
    return {
      executionId: tracked.executionId,
      invocationId: tracked.invocationId,
      sessionId: tracked.sessionId,
      ...(tracked.batchId === undefined ? {} : { batchId: tracked.batchId }),
      ...(tracked.commandSequence === undefined ? {} : { commandSequence: tracked.commandSequence }),
      observationId: (outcome?.observationId ?? "") as ObservationId,
      scope: tracked.scope,
      capture: outcome
        ? {
          originalBytes: outcome.streams.reduce((sum, stream) => sum + stream.originalBytes, 0),
          capturedBytes: outcome.streams.reduce((sum, stream) => sum + stream.capturedBytes, 0),
          storedBytes: outcome.streams.reduce((sum, stream) => sum + stream.storedBytes, 0),
          redaction: outcome.streams.some((stream) => stream.redaction === "applied") ? "applied" : outcome.streams.some((stream) => stream.redaction === "excluded_by_policy") ? "excluded_by_policy" : "none",
          encoding: outcome.streams[0]?.encoding ?? "bytes"
        }
        : { originalBytes: 0, capturedBytes: 0, storedBytes: 0, redaction: "none", encoding: "bytes" },
      capturedComplete: outcome?.capturedComplete ?? (tracked.streams.size === 0 ? "not_captured" : "partial"),
      storageComplete: outcome?.storageComplete ?? "inaccessible",
      evidenceRefs: refs,
      ownershipObservationIds: tracked.ownershipObservationIds,
      retentionState: retentionOf(outcome, reported),
      outcomeId: outcome?.outcomeId ?? "",
      executed: outcome?.executed ?? false,
      status: outcome?.status ?? "refused",
      ...(tracked.originalCommand === undefined ? {} : { originalCommand: tracked.originalCommand }),
      ...(tracked.effectiveCommand === undefined ? {} : { effectiveCommand: tracked.effectiveCommand }),
      ...(tracked.normalization === undefined ? {} : { normalization: tracked.normalization }),
      ...(tracked.normalizationDetails === undefined ? {} : { normalizationDetails: tracked.normalizationDetails }),
      ...(tracked.exitCode === undefined ? {} : { exitCode: tracked.exitCode }),
      ...(tracked.signal === undefined ? {} : { signal: tracked.signal }),
      ...(tracked.terminationReason === undefined ? {} : { terminationReason: tracked.terminationReason }),
      startedAt: tracked.startedAt,
      ...(tracked.finishedAt === undefined ? {} : { finishedAt: tracked.finishedAt }),
      streams: outcome?.streams ?? [],
      events: tracked.events.slice(),
      failures: tracked.failures.slice(),
      persistenceMode: this.writer.mode,
      ...(reported === undefined && outcome?.reason === undefined ? {} : { reason: reported?.reason ?? outcome?.reason })
    }
  }
}
