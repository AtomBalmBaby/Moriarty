/**
 * The two shapes Stage 4's adapter can be bound to.
 *
 * `memoryEvidenceWriter` is the deterministic fixture: it measures bytes, retention and completeness the
 * same way the project's own byte store does, so a test can prove what the adapter claims without a
 * database. `storeEvidenceWriter` binds the same port to `ProjectEvidenceStore` through its public API
 * only: the pending record is written first, the terminal state commits at finalization, and retrieval
 * reads what the store holds rather than running anything again.
 *
 * The existing store has no per-event append, so a binding that cannot do it says so. That is recorded as
 * integration change #1 in the workstream progress report; nothing here invents a second database.
 */
import { createHash } from "node:crypto"

import type { CaptureCompleteness, CaptureMode, TerminationReason } from "../../common/types"
import { redactEvidence } from "../todos/evidence"
import type { EvidenceStoragePolicy } from "../todos/evidence-config"
import type { CaptureScope, EvidenceStream, ProjectEvidenceStore, StorageGapReason, StoredOutcome, StoredStreamState } from "../todos/evidence-store"

import type { CommandEvidenceEvent, CommandEvidenceWriter } from "./evidence-adapter"

const PENDING_STATES = ["accepted", "queued", "starting", "running"]

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

const encodingOf = (bytes: Buffer): "utf8" | "bytes" | "mixed" => {
  if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) return "bytes"
  return bytes.includes(0) ? "mixed" : "utf8"
}

interface Range { fromByte: number; toByte: number }

interface MemoryStream {
  name: EvidenceStream
  arrived: number
  retained: number
  /** The bytes the fixture still holds, so a retrieval can be answered from what it measured. */
  bytes: Buffer
  coverage: Range[]
  chunks: number
  gapReason?: StorageGapReason
  redaction: "none" | "applied" | "excluded_by_policy"
}

interface MemoryOutcome {
  outcomeId: string
  observationId: string
  projectId: string
  status: string
  executed: boolean
  pending: boolean
  exitCode?: number
  signal?: string
  terminationReason?: string
  captureMode: string
  capturedComplete: CaptureCompleteness
  gapReason?: StorageGapReason
  reason?: string
  startedAt: string
  finishedAt?: string
  streams: Map<EvidenceStream, MemoryStream>
}

export interface MemoryWriterOptions {
  /** The retention policy the fixture applies, the same shape the project file reads. */
  policy?: EvidenceStoragePolicy
  /** Fault injection: a stage that cannot write is reported as it happened. */
  failOn?: (stage: "pending" | "event" | "settle") => Error | undefined
}

export interface MemoryEvidenceWriter extends CommandEvidenceWriter {
  outcomes: Map<string, MemoryOutcome>
  events: CommandEvidenceEvent[]
  /** What the fixture holds for one stream, for a test that reads bytes back. */
  bytesOf(invocationId: string, stream: EvidenceStream): Buffer
}

/** The deterministic fixture writer; every number it reports is one it measured itself. */
export const memoryEvidenceWriter = (options: MemoryWriterOptions = {}): MemoryEvidenceWriter => {
  const policy = options.policy ?? { maxProjectBytes: 64_000_000, maxBlobBytes: 2_000_000, evictionOrder: "oldest_unfavourited_first", redactionMode: "presentation_only", enabled: true }
  const outcomes = new Map<string, MemoryOutcome>()
  const events: CommandEvidenceEvent[] = []
  let counter = 0

  const streamOf = (outcome: MemoryOutcome, name: EvidenceStream): MemoryStream => {
    const seen = outcome.streams.get(name)
    if (seen) return seen
    const created: MemoryStream = { name, arrived: 0, retained: 0, bytes: Buffer.alloc(0), coverage: [], chunks: 0, redaction: "none" }
    outcome.streams.set(name, created)
    return created
  }

  const storedBytesOf = (outcome: MemoryOutcome): number => [...outcome.streams.values()].reduce((sum, entry) => sum + entry.retained, 0)

  /** One stream's receipt, measured in arrival order: what arrived and what was kept are separate facts. */
  const receive = (outcome: MemoryOutcome, name: EvidenceStream, bytes: Buffer, seq: number, at: string): void => {
    const stream = streamOf(outcome, name)
    const start = stream.arrived
    stream.arrived += bytes.length
    stream.chunks += 1
    if (!policy.enabled) {
      stream.gapReason = "storage_limit"
      return
    }
    if (policy.redactionMode === "exclude_raw_secrets" && redactEvidence(bytes.toString("utf8")) !== bytes.toString("utf8")) {
      stream.gapReason = "redaction"
      stream.redaction = "excluded_by_policy"
      return
    }
    // The same arithmetic the project store applies: the cap bounds what is kept, it does not discard the chunk.
    const room = Math.min(Math.max(policy.maxProjectBytes - storedBytesOf(outcome), 0), policy.maxBlobBytes - stream.retained)
    const retained = Math.min(bytes.length, Math.max(room, 0))
    if (retained <= 0) {
      stream.gapReason = "storage_limit"
      return
    }
    stream.bytes = Buffer.concat([stream.bytes, bytes.subarray(0, retained)])
    stream.coverage.push({ fromByte: start, toByte: start + retained })
    stream.retained += retained
    if (retained < bytes.length) stream.gapReason = "storage_limit"
    void seq
    void at
  }

  const viewOf = (outcome: MemoryOutcome): StoredStreamState[] => [...outcome.streams.values()].map((entry) => {
    const state: StoredStreamState = {
      stream: entry.name,
      storageKind: "inline",
      originalBytes: entry.arrived,
      capturedBytes: entry.arrived,
      storedBytes: entry.retained,
      encoding: encodingOf(entry.bytes),
      bytePreservation: entry.retained > 0 ? "lossless" : "excluded",
      redaction: entry.redaction,
      capturedComplete: entry.arrived > 0 ? outcome.capturedComplete : "not_captured",
      storageComplete: entry.arrived > 0 && entry.retained >= entry.arrived ? "complete" : entry.retained > 0 ? "partial" : "inaccessible",
      coverage: entry.coverage,
      chunks: entry.chunks
    }
    // No ID is reported for content the fixture does not hold, exactly as the store reports it.
    if (entry.retained > 0) state.blobId = `blob-${digestOf(entry.bytes)}`
    if (entry.gapReason !== undefined) state.gapReason = entry.gapReason
    return state
  })

  const shapeOf = (outcome: MemoryOutcome): StoredOutcome => {
    const arrived = [...outcome.streams.values()].reduce((sum, entry) => sum + entry.arrived, 0)
    const retained = storedBytesOf(outcome)
    const state: StoredOutcome = {
      outcomeId: outcome.outcomeId,
      observationId: outcome.observationId,
      projectId: outcome.projectId,
      status: outcome.status,
      executed: outcome.executed,
      pending: outcome.pending,
      captureMode: outcome.captureMode as CaptureMode,
      capturedComplete: outcome.capturedComplete,
      storageComplete: retained > 0 && retained >= arrived ? "complete" : retained > 0 ? "partial" : "inaccessible",
      startedAt: outcome.startedAt,
      state: outcome.reason ? "storage_error" : outcome.pending ? "pending" : "recorded",
      streams: viewOf(outcome),
      lineIndex: { lines: 0, bounded: false }
    }
    if (outcome.exitCode !== undefined) state.exitCode = outcome.exitCode
    if (outcome.signal !== undefined) state.signal = outcome.signal
    if (outcome.terminationReason !== undefined) state.terminationReason = outcome.terminationReason as TerminationReason
    if (outcome.gapReason !== undefined) state.gapReason = outcome.gapReason
    if (outcome.reason !== undefined) state.reason = outcome.reason
    if (outcome.finishedAt !== undefined) state.finishedAt = outcome.finishedAt
    return state
  }

  const open = (captured: CaptureLike, scope: CaptureScope): MemoryOutcome => {
    const key = captured.invocationId
    const existing = outcomes.get(key)
    if (existing) return existing
    counter += 1
    const outcome: MemoryOutcome = {
      outcomeId: `outcome-${counter}`, observationId: `observation-${counter}`, projectId: scope.projectId,
      status: captured.status, executed: captured.executed, pending: PENDING_STATES.includes(captured.status),
      captureMode: captured.captureMode,
      capturedComplete: captured.capture
        ? captured.capture.capturedBytes === 0 ? "not_captured"
          : captured.capture.originalBytes > captured.capture.capturedBytes ? "partial" : "complete"
        : "not_captured",
      startedAt: captured.startedAt, streams: new Map()
    }
    outcomes.set(key, outcome)
    return outcome
  }

  const writer: MemoryEvidenceWriter = {
    mode: "per_event",
    outcomes,
    events,
    bytesOf: (invocationId, stream) => outcomes.get(invocationId)?.streams.get(stream)?.bytes ?? Buffer.alloc(0),
    async pending(captured, scope) {
      const failure = options.failOn?.("pending")
      if (failure) throw failure
      return shapeOf(open(captured, scope))
    },
    async event(event, captured, scope) {
      const failure = options.failOn?.("event")
      if (failure) throw failure
      const outcome = open(captured, scope)
      const seen = events.some((entry) => entry.executionId === event.executionId && entry.type === event.type && entry.stream === event.stream && entry.sequence === event.sequence)
      if (!seen) events.push(event)
      if (event.bytes && event.bytes.length > 0) receive(outcome, event.stream ?? "payload", event.bytes, event.sequence, event.at)
    },
    async settle(captured, scope) {
      const failure = options.failOn?.("settle")
      if (failure) throw failure
      const outcome = open(captured, scope)
      outcome.status = captured.executed ? captured.status : "refused"
      outcome.executed = captured.executed
      outcome.pending = false
      outcome.capturedComplete = captured.capture.originalBytes === 0
        ? "not_captured"
        : captured.capture.capturedBytes < captured.capture.originalBytes
          ? "partial"
          : "complete"
      outcome.finishedAt = captured.finishedAt
      if (captured.exitCode !== undefined) outcome.exitCode = captured.exitCode
      if (captured.signal !== undefined) outcome.signal = captured.signal
      if (captured.terminationReason !== undefined) outcome.terminationReason = captured.terminationReason
      // A refusal is an attempt the store can still record: the reason is kept, no exit code is invented.
      if (captured.error) outcome.reason = captured.error.message
      if ([...outcome.streams.values()].some((entry) => entry.gapReason === "storage_error")) outcome.reason = "a write could not happen"
      return shapeOf(outcome)
    },
    async read(_scope, invocationId) {
      const outcome = outcomes.get(invocationId)
      return outcome ? shapeOf(outcome) : undefined
    }
  }
  return writer
}

type CaptureLike = {
  invocationId: string
  status: string
  executed: boolean
  captureMode: string
  startedAt: string
  capture?: { originalBytes: number; capturedBytes: number }
}

/**
 * The binding to the project's own byte store, using only what it already exposes. It cannot write one
 * event at a time, so the adapter commits the ordered chunks at finalization; the pending record is still
 * written first, and retrieval reads the row the store holds.
 */
export const storeEvidenceWriter = (store: ProjectEvidenceStore): CommandEvidenceWriter => ({
  mode: "settle_at_finalize",
  async pending(captured, scope) {
    return store.beginPending({ ...captured, chunks: [] }, scope)
  },
  async event(event, captured, scope) {
    throw new Error(`the project byte store has no per-event append (${event.type} at ${event.sequence}); the adapter commits at finalization for this binding (integration change #1), invocation ${captured.invocationId}, scope ${scope.projectId}`)
  },
  async settle(captured, scope) {
    return store.record(captured, scope)
  },
  async read(scope, invocationId) {
    return store.pending(invocationId, scope)
  }
})
