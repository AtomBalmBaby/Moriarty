/**
 * Stage 10's command evidence contract, and the capture plumbing the ordinary one-shot path runs through.
 *
 * One command is launched once, and every fact about it comes from that launch: bytes are recorded per
 * stream in the order they arrived, control events (an input write, an exit, a cancellation, a timeout)
 * are kept apart from output bytes, and what the transport never gave is never written as if it had. A
 * pipe mode records independent `stdout` and `stderr`; a shell-integration or PTY transcript is one
 * honestly labelled `terminal` stream, never split into streams it cannot prove (Rule 6).
 *
 * Identities stay separate (§4.1): the recorder knows the execution it was attached to, the caller supplies
 * the invocation id when the record is written, and a session or batch reference never stands in for either.
 * Reading output back answers through Stage 2's read-only service from what Stage 1 stored; it never runs
 * the command again, and nothing here grants access (Rule 7).
 */
import type { CaptureCompleteness, CaptureMode, ExecutionState, ResultCapture, ResultGap, TerminationReason } from "../../common/types"
import type { CapturedResult } from "../todos/evidence-store"
import type { EvidenceAccess, RangeRequest, RetrievedSpan } from "../todos/types"

export type CommandStream = "stdout" | "stderr" | "terminal"

/** §4.8 as the plan freezes it. The managed-command stages consume this shape; their session and batch semantics stay with them. */
export interface CommandEvidence {
  invocationId: string
  executionId?: string
  sessionId?: string
  batchId?: string
  children?: string[]
  cwd?: string
  hostKey?: string
  state: ExecutionState
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  /** References to the bytes this capture actually received. A stream that never attached has none. */
  streams?: { stdout?: string; stderr?: string; terminal?: string }
  captureMode: CaptureMode
  inputEventRefs?: string[]
  chunkOrder?: { stream: CommandStream; seq: number; byteStart: number; byteEnd: number }[]
  capturedComplete?: CaptureCompleteness
}

/** One stream as the transport gave it. "Nothing arrived on an attached stream" and "no such stream" are different facts. */
export interface CapturedStream {
  stream: CommandStream
  /** Whether this mode can give an independent stream at all; a merged transcript gives only `terminal`. */
  attached: boolean
  arrivedBytes: number
  /** Bytes inside this capture's own bound, in arrival order. What the store keeps is the store's answer. */
  acceptedBytes: number
  chunks: { seq: number; byteStart: number; byteEnd: number; receivedAt: string; bytes: Buffer }[]
  /** Accepted coverage, in arrival order, half-open `[start,end)`. */
  coverage: { fromByte: number; toByte: number }[]
  /** What the bound lost, reported as what it is. */
  lost: { fromByte: number; toByte: number }[]
  capturedComplete: CaptureCompleteness
}

export interface CapturedInputEvent {
  kind: "stdin_write" | "stdin_close"
  byteCount: number
  result: string
  occurredAt: string
}

/** A capture that could not be made as claimed; reported, never quietly fixed. */
export interface CaptureProblem {
  stream?: CommandStream
  kind: "bound" | "rejected"
  reason: string
}

export interface CommandCaptureOptions {
  command: string
  cwd?: string
  sessionId?: string
  batchId?: string
  hostKey?: string
  /** What the transport actually is, recorded as what it was, not as what would be convenient. */
  captureMode: CaptureMode
  /** The capture bound. Bytes past it are reported as lost, never silently dropped. */
  maxCaptureBytes?: number
  /** The identity this call is recorded under, whether or not anything ran. */
  executionId?: string
  startedAt?: string
}

export interface CommandCaptureFacts {
  command: string
  cwd?: string
  sessionId?: string
  batchId?: string
  hostKey?: string
  executionId?: string
  captureMode: CaptureMode
  state: ExecutionState
  /** A refusal before launch is an attempt, not an execution. */
  executed: boolean
  startedAt: string
  finishedAt?: string
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  streams: CapturedStream[]
  inputEvents: CapturedInputEvent[]
  problems: CaptureProblem[]
  gaps: ResultGap[]
  capturedComplete: CaptureCompleteness
}

const TERMINAL_STATES: readonly ExecutionState[] = ["exited", "failed_to_start", "cancelled", "timed_out", "lost", "unknown"]
/** A merged transcript can only ever be labelled as what it is. */
const MERGED_MODES: readonly CaptureMode[] = ["pty", "terminal_merged"]

const bytesOf = (stream: CapturedStream): Buffer => Buffer.concat(stream.chunks.map((chunk) => chunk.bytes))

const encodingOf = (bytes: Buffer): ResultCapture["encoding"] => 
{
  if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) return "bytes"
  return bytes.includes(0) ? "mixed" : "utf8"
}

/** Whether this transport can give this stream on its own. */

/** Only states with no default get a line: a plain complete capture stays plain text (Rule 4), and coverage is never claimed that the capture does not have. */
export const captureNotes = (facts: CommandCaptureFacts): string[] => 
{
  const lost = facts.gaps.map((gap) => `capture ${gap.stream} partial: ${gap.fromByte}-${gap.toByte} reported lost past the bound`)
  return [...lost, ...facts.problems.filter((problem) => problem.kind === "rejected").map((problem) => `capture refused: ${problem.reason}`)]
}
const canGive = (mode: CaptureMode, stream: CommandStream): boolean =>
  MERGED_MODES.includes(mode) ? stream === "terminal" : mode === "pipes"

export class CommandCapture 
{
  private readonly options: CommandCaptureOptions
  private readonly bound: number
  private executionId?: string
  private transport: CaptureMode
  private state: ExecutionState = "accepted"
  private executed = false
  private startedAt: string
  private finishedAt?: string
  private exitCode?: number
  private signal?: string
  private terminationReason?: TerminationReason
  private readonly recorded = new Map<CommandStream, CapturedStream>()
  private readonly inputEvents: CapturedInputEvent[] = []
  private readonly problems: CaptureProblem[] = []

  constructor(options: CommandCaptureOptions) 
{
    this.options = options
    this.bound = options.maxCaptureBytes ?? Number.MAX_SAFE_INTEGER
    this.transport = options.captureMode
    this.executionId = options.executionId
    this.startedAt = options.startedAt ?? new Date().toISOString()
  }

  /** The point where a process really started. A second run on the same call is refused, not recorded as another execution. */
  launch(executionId?: string): void 
{
    if (executionId !== undefined && this.executionId === undefined) this.executionId = executionId
    if (this.executed) 
{
      this.problems.push({ kind: "rejected", reason: `this call already ran as execution ${this.executionId}; one command is one process, so a second run is not recorded` })
      return
    }
    this.executed = true
    if (!TERMINAL_STATES.includes(this.state)) this.state = "starting"
  }

  /** One arrival on one stream, in the order it came. */
  record(stream: CommandStream, bytes: Buffer, at?: string): void 
{
    const recorded = this.streamOf(stream)
    if (!recorded.attached) 
{
      this.problems.push({ stream, kind: "rejected", reason: `${stream} cannot be recorded for a ${this.transport} transport; those bytes belong to the merged transcript` })
      return
    }
    const arrivedAt = at ?? new Date().toISOString()
    const fromByte = recorded.arrivedBytes
    recorded.arrivedBytes += bytes.length
    if (bytes.length === 0) return
    if (recorded.acceptedBytes + bytes.length > this.bound) 
{
      recorded.lost.push({ fromByte, toByte: recorded.arrivedBytes })
      this.problems.push({ stream, kind: "bound", reason: `${stream} passed the capture bound of ${this.bound} bytes: ${bytes.length} arrived and are reported as lost` })
      return
    }
    recorded.chunks.push({ seq: recorded.chunks.length, byteStart: fromByte, byteEnd: fromByte + bytes.length, receivedAt: arrivedAt, bytes })
    recorded.coverage.push({ fromByte, toByte: fromByte + bytes.length })
    recorded.acceptedBytes += bytes.length
    if (!this.executed) 
{
      this.problems.push({ stream, kind: "rejected", reason: `bytes arrived on ${stream} before anything was launched for this call` })
      return
    }
    if (TERMINAL_STATES.includes(this.state)) 
{
      this.problems.push({ stream, kind: "rejected", reason: `bytes arrived on ${stream} after the capture had already settled as ${this.state}` })
      return
    }
    this.state = "running"
  }

  /** An input write is metadata about the call, never output bytes. */
  input(kind: CapturedInputEvent["kind"], byteCount: number, result: string, at?: string): void 
{
    if (!Number.isInteger(byteCount) || byteCount < 0) 
{
      this.problems.push({ kind: "rejected", reason: `an input event cannot carry ${byteCount} bytes` })
      return
    }
    this.inputEvents.push({ kind, byteCount, result, occurredAt: at ?? new Date().toISOString() })
  }

  /** A lifecycle move. A capture that has settled stays settled; no later silence reopens it. */
  transition(next: ExecutionState, at?: string): void 
{
    if (TERMINAL_STATES.includes(this.state) && next !== this.state) 
{
      this.problems.push({ kind: "rejected", reason: `the capture had already settled as ${this.state}; ${next} cannot replace a terminal state` })
      return
    }
    this.state = next
    if (TERMINAL_STATES.includes(next)) this.finishedAt = at ?? new Date().toISOString()
  }

  /** Nothing ran: the attempt is recorded as what it was, with no exit code it did not earn. */
  notExecuted(state: ExecutionState, terminationReason?: TerminationReason): void 
{
    this.executed = false
    this.state = state
    if (terminationReason !== undefined) this.terminationReason = terminationReason
    this.finishedAt = new Date().toISOString()
  }

  /** The transport is recorded as what actually delivered the bytes, not as what was asked for. */
  setTransport(mode: CaptureMode): void 
{
    this.transport = mode
  }

  /** What the process actually ended with. Nothing is inferred: no code, no signal and no reason is `lost`, never success. */
  settle(end: { exitCode?: number; signal?: string; terminationReason?: TerminationReason; at?: string }): void 
{
    if (!this.executed) return
    if (TERMINAL_STATES.includes(this.state)) 
{
      // A claim that lands after the run settled cannot rewrite it: the state it reached is what is recorded.
      if (end.exitCode !== undefined && this.exitCode === undefined) 
{
        this.problems.push({ kind: "rejected", reason: `a ${this.state} run reported exit ${end.exitCode} after it had settled; the terminal state stands and no exit code is claimed for it` })
      }
      return
    }
    if (end.exitCode !== undefined) this.exitCode = end.exitCode
    if (end.signal !== undefined) this.signal = end.signal
    if (end.terminationReason !== undefined) this.terminationReason = end.terminationReason
    const reason = this.terminationReason
    if (reason === "timeout") 
{
      this.state = "timed_out"
      this.finishedAt = end.at ?? new Date().toISOString()
      return
    }
    if (reason === "cancel") 
{
      this.state = "cancelled"
      this.finishedAt = end.at ?? new Date().toISOString()
      return
    }
    if (reason === "spawn_error") 
{
      this.state = "failed_to_start"
      this.finishedAt = end.at ?? new Date().toISOString()
      return
    }
    if (this.exitCode === undefined && this.signal === undefined && reason === undefined) 
{
      this.problems.push({ kind: "rejected", reason: "the run ended with no exit code, no signal and no termination reason; it is recorded as lost, never as success" })
      this.state = "lost"
      return
    }
    this.state = "exited"
    if (this.terminationReason === undefined) this.terminationReason = "exit"
    this.finishedAt = end.at ?? new Date().toISOString()
  }

  /** The streams this capture can name, in order, as measured. */
  streams(): CapturedStream[] 
{
    return [...this.recorded.values()].filter((stream) => stream.attached).map((stream) => ({
      ...stream,
      chunks: stream.chunks.slice(),
      coverage: stream.coverage.slice(),
      lost: stream.lost.slice(),
      capturedComplete: stream.arrivedBytes > 0 && stream.acceptedBytes >= stream.arrivedBytes
        ? "complete"
        : stream.arrivedBytes > 0
          ? "partial"
          : "not_captured"
    }))
  }

  gaps(): ResultGap[] 
{
    return this.streams().flatMap((stream) => stream.lost.map((range) => ({
      stream: stream.stream,
      reason: "capture_limit",
      fromByte: range.fromByte,
      toByte: range.toByte
    })))
  }

  facts(): CommandCaptureFacts 
{
    const streams = this.streams()
    const facts: CommandCaptureFacts = {
      command: this.options.command,
      captureMode: this.transport,
      state: this.state,
      executed: this.executed,
      startedAt: this.startedAt,
      streams,
      inputEvents: this.inputEvents.slice(),
      problems: this.problems.slice(),
      gaps: this.gaps(),
      capturedComplete: streams.some((stream) => stream.capturedComplete === "partial")
        ? "partial"
        : streams.some((stream) => stream.capturedComplete === "complete")
          ? "complete"
          : "not_captured"
    }
    if (this.options.cwd !== undefined) facts.cwd = this.options.cwd
    if (this.options.sessionId !== undefined) facts.sessionId = this.options.sessionId
    if (this.options.batchId !== undefined) facts.batchId = this.options.batchId
    if (this.options.hostKey !== undefined) facts.hostKey = this.options.hostKey
    if (this.executionId !== undefined) facts.executionId = this.executionId
    if (this.exitCode !== undefined) facts.exitCode = this.exitCode
    if (this.signal !== undefined) facts.signal = this.signal
    if (this.terminationReason !== undefined) facts.terminationReason = this.terminationReason
    if (this.finishedAt !== undefined) facts.finishedAt = this.finishedAt
    return facts
  }

  /** The §4.8 record for one call. The invocation id comes from the caller; nothing here invents one. */
  evidence(invocationId: string): CommandEvidence 
{
    const facts = this.facts()
    const record: CommandEvidence = { invocationId, state: facts.state, captureMode: facts.captureMode, capturedComplete: facts.capturedComplete }
    if (facts.executionId !== undefined) record.executionId = facts.executionId
    if (facts.sessionId !== undefined) record.sessionId = facts.sessionId
    if (facts.batchId !== undefined) record.batchId = facts.batchId
    if (facts.cwd !== undefined) record.cwd = facts.cwd
    if (facts.hostKey !== undefined) record.hostKey = facts.hostKey
    if (facts.exitCode !== undefined) record.exitCode = facts.exitCode
    if (facts.signal !== undefined) record.signal = facts.signal
    if (facts.terminationReason !== undefined) record.terminationReason = facts.terminationReason
    const streams: { stdout?: string; stderr?: string; terminal?: string } = {}
    const chunkOrder: NonNullable<CommandEvidence["chunkOrder"]> = []
    for (const stream of facts.streams) 
{
      if (stream.arrivedBytes === 0) continue
      streams[stream.stream] = `bytes:${stream.arrivedBytes}`
      for (const chunk of stream.chunks) chunkOrder.push({ stream: stream.stream, seq: chunk.seq, byteStart: chunk.byteStart, byteEnd: chunk.byteEnd })
    }
    if (Object.keys(streams).length > 0) record.streams = streams
    if (chunkOrder.length > 0) record.chunkOrder = chunkOrder
    if (facts.inputEvents.length > 0) record.inputEventRefs = facts.inputEvents.map((event) => `${event.kind}:${event.byteCount}`)
    return record
  }

  /** What Stage 1 stores: typed arguments, the identities this call named, and bytes in arrival order. */
  capturedResult(invocationId: string, toolName = "run_command"): CapturedResult 
{
    const facts = this.facts()
    const buffers: Record<CommandStream, Buffer | undefined> = { stdout: undefined, stderr: undefined, terminal: undefined }
    for (const stream of facts.streams) if (stream.arrivedBytes > 0) buffers[stream.stream] = bytesOf(stream)
    return {
      invocationId,
      ...(facts.executionId === undefined ? {} : { executionId: facts.executionId }),
      ...(facts.sessionId === undefined ? {} : { sessionId: facts.sessionId }),
      ...(facts.batchId === undefined ? {} : { batchId: facts.batchId }),
      toolName,
      args: { command: facts.command },
      executed: facts.executed,
      status: facts.executed ? facts.state : "unknown",
      streams: buffers,
      captureMode: facts.captureMode,
      chunks: facts.streams.flatMap((stream) => stream.chunks.map((chunk) => ({ stream: stream.stream, seq: chunk.seq, bytes: chunk.bytes, receivedAt: chunk.receivedAt }))),
      ...(facts.inputEvents.length > 0 ? { inputEvents: facts.inputEvents.map((event) => ({ kind: event.kind, byteCount: event.byteCount, result: event.result, receivedAt: event.occurredAt })) } : {}),
      ...(facts.exitCode === undefined ? {} : { exitCode: facts.exitCode }),
      ...(facts.signal === undefined ? {} : { signal: facts.signal }),
      ...(facts.terminationReason === undefined ? {} : { terminationReason: facts.terminationReason }),
      startedAt: facts.startedAt,
      ...(facts.finishedAt === undefined ? {} : { finishedAt: facts.finishedAt }),
      capture: {
        originalBytes: facts.streams.reduce((sum, stream) => sum + stream.arrivedBytes, 0),
        capturedBytes: facts.streams.reduce((sum, stream) => sum + stream.acceptedBytes, 0),
        storedBytes: 0,
        redaction: "none",
        encoding: encodingOf(Buffer.concat(facts.streams.map(bytesOf)))
      }
    }
  }

  /** What the model copy should say about this capture beyond the plain result. */
  notes(): string[] 
{
    return captureNotes(this.facts())
  }

  private streamOf(stream: CommandStream): CapturedStream 
{
    const seen = this.recorded.get(stream)
    if (seen) return seen
    const created: CapturedStream = {
      stream,
      attached: canGive(this.transport, stream),
      arrivedBytes: 0,
      acceptedBytes: 0,
      chunks: [],
      coverage: [],
      lost: [],
      capturedComplete: "not_captured"
    }
    this.recorded.set(stream, created)
    return created
  }
}

/**
 * Retrieval by execution id answers through Stage 2's read-only service from what was stored. It never
 * re-runs the command, and the scope the service enforces is the caller's: an execution id conveys no
 * permission (Rule 7), and nothing here names content a denied lookup cannot see.
 */
export const readCommandOutput = async (access: EvidenceAccess, executionId: string, request: RangeRequest = { stream: "stdout" }): Promise<RetrievedSpan | undefined> => 
{
  const matches = await access.find({ executionId, limit: 1 })
  if (matches.length === 0) return undefined
  return access.range(matches[0].observationId, request)
}
