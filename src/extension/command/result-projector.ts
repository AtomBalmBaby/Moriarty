/**
 * Stage 4's result projection: what the model is shown about one execution.
 *
 * The projection reports what happened and what the store holds, nothing more. A field is omitted only
 * when the contract gives it a fixed meaning; an unknown exit status is never presented as success, an
 * exit code is never attached to a call that did not run, and output is bounded for display without
 * claiming that the truncated copy is all there was. Retrieval reads what the store retained; it never
 * runs the command again to fill a gap in what it shows.
 */
import type { ExecutionId, ManagedCommandConfig, OutputStream } from "../../common/managed-command-contract"
import type { CaptureCompleteness, StorageCompleteness } from "../../common/types"

import type { PolicyOutcome } from "./command-policy"
import type { CommandEvidenceRecord } from "./evidence-adapter"

/** The compact model-facing result. Keys are as the design names them. */
export interface ModelFacingResult {
  execution_id: ExecutionId
  session_id: string
  invocation_id: string
  batch_id?: string
  /** A stored projection state: a process state, or `refused` for a call that never ran. */
  state: string
  executed: boolean
  exit_code?: number
  signal?: string
  termination_reason?: string
  output_preview?: { stdout?: string; stderr?: string; terminal?: string; stdout_truncated: boolean; stderr_truncated: boolean }
  /** Per stream: what arrived and what was kept. Empty and not captured are different facts. */
  streams: { stream: OutputStream | "payload"; arrived: number; retained: number; captured_complete: CaptureCompleteness; storage_complete: StorageCompleteness; gap_reason?: string }[]
  capture_complete: CaptureCompleteness
  storage_complete: StorageCompleteness
  /** Only IDs the store actually holds; nothing is invented for content it does not have. */
  evidence_refs: Record<string, string>
  actions: string[]
  reason?: string
}

/** Reads what the store retained for one stream. This is a read, not an execution. */
export type RetainedReader = (executionId: ExecutionId, stream: OutputStream | "payload") => Promise<Buffer | undefined>

export interface ProjectorPorts {
  config: ManagedCommandConfig
  retained: RetainedReader
  /** Applies the same presentation redaction the evidence reader uses; stored bytes are not changed. */
  redact?: (text: string) => string
}

export interface BoundedRange {
  executionId: ExecutionId
  stream: OutputStream | "payload"
  request: { startByte: number; endByte: number }
  /** Half-open [start,end) of what was actually served, from the recorded coverage. */
  coverage: { fromByte: number; toByte: number }[]
  text: string
  truncated: boolean
  state: "retained" | "missing" | "partial_prefix"
  reason?: string
}

const TERMINAL_EXIT = new Set(["exited", "completed"])
const NOT_EXECUTED = new Set(["refused", "unknown", "lost"])

export class CommandResultProjector 
{
  private readonly ports: ProjectorPorts

  constructor(ports: ProjectorPorts) 
{
    this.ports = ports
  }

  /** The result for one execution, from what the adapter measured and the store holds. */
  async project(record: CommandEvidenceRecord): Promise<ModelFacingResult> 
{
    const redact = this.ports.redact ?? ((text: string) => text)
    const previewChars = this.ports.config.maxOutputPreviewChars
    const streams = record.streams.map((stream) => ({
      stream: stream.stream,
      arrived: stream.originalBytes,
      retained: stream.storedBytes,
      captured_complete: stream.capturedComplete,
      storage_complete: stream.storageComplete,
      ...(stream.gapReason === undefined ? {} : { gap_reason: stream.gapReason })
    }))
    const output: ModelFacingResult = {
      execution_id: record.executionId,
      session_id: record.sessionId,
      invocation_id: record.invocationId,
      state: record.status,
      executed: record.executed,
      streams,
      capture_complete: record.capturedComplete,
      storage_complete: record.storageComplete,
      evidence_refs: Object.fromEntries(record.evidenceRefs.map((ref) => [ref.kind, ref.id])),
      actions: this.actionsFor(record)
    }
    if (record.batchId) output.batch_id = record.batchId
    // An exit code belongs to a process that reached a terminal exit; a refusal or an unknown state has none.
    if (TERMINAL_EXIT.has(record.status) && record.exitCode !== undefined) 
{
      output.exit_code = record.exitCode
      if (record.signal !== undefined) output.signal = record.signal
      if (record.terminationReason !== undefined) output.termination_reason = record.terminationReason
    }
 else if (record.signal !== undefined || record.terminationReason !== undefined) 
{
      if (record.signal !== undefined) output.signal = record.signal
      if (record.terminationReason !== undefined) output.termination_reason = record.terminationReason
      if (NOT_EXECUTED.has(record.status)) output.reason = `no exit code is reported: the call ended as ${record.status}`
    }
    const preview: NonNullable<ModelFacingResult["output_preview"]> = { stdout_truncated: false, stderr_truncated: false }
    for (const stream of record.streams) 
{
      if (stream.stream === "payload") continue
      const bytes = await this.ports.retained(record.executionId, stream.stream)
      if (!bytes || bytes.length === 0) continue
      const text = redact(bytes.toString("utf8"))
      if (text.length > previewChars) 
{
        preview[stream.stream] = text.slice(0, previewChars)
        preview[`${stream.stream}_truncated` as "stdout_truncated" | "stderr_truncated"] = true
      }
 else 
{
        preview[stream.stream] = text
      }
    }
    if (Object.keys(preview).length > 2) output.output_preview = preview
    if (!record.executed && record.reason) output.reason = record.reason
    return output
  }

  /** A soft refusal is reported as what it was: nothing ran, and a native tool could answer instead. */
  projectRefusal(outcome: PolicyOutcome): ModelFacingResult 
{
    return {
      execution_id: "" as ExecutionId,
      session_id: "",
      invocation_id: "",
      state: "refused",
      executed: false,
      streams: [],
      capture_complete: "not_captured",
      storage_complete: "inaccessible",
      evidence_refs: {},
      actions: ["read_evidence"],
      reason: outcome.reason ?? `The policy did not run this command (${outcome.patterns.map((pattern) => pattern.id).join(", ") || "no pattern matched"}).`,
      output_preview: undefined
    } as ModelFacingResult
  }

  /** A bounded read of retained bytes, from the coverage the store recorded. */
  async readRange(record: CommandEvidenceRecord, stream: OutputStream | "payload", startByte: number, endByte: number): Promise<BoundedRange> 
{
    const view = record.streams.find((entry) => entry.stream === stream)
    const request = { startByte, endByte }
    if (!view) return { executionId: record.executionId, stream, request, coverage: [], text: "", truncated: false, state: "missing", reason: `the store has no ${stream} record for this execution` }
    const bytes = await this.ports.retained(record.executionId, stream)
    if (!bytes || bytes.length === 0) return { executionId: record.executionId, stream, request, coverage: view.coverage, text: "", truncated: false, state: "missing", reason: `the ${stream} bytes arrived but nothing was retained (${view.gapReason ?? "no stored copy"})` }
    const served: { fromByte: number; toByte: number }[] = []
    const parts: string[] = []
    let retainedOffset = 0
    for (const range of view.coverage) 
{
      const rangeLength = range.toByte - range.fromByte
      const overlapFrom = Math.max(range.fromByte, startByte)
      const overlapTo = Math.min(range.toByte, endByte)
      if (overlapTo > overlapFrom) 
{
        const bufferFrom = retainedOffset + (overlapFrom - range.fromByte)
        const bufferTo = bufferFrom + (overlapTo - overlapFrom)
        served.push({ fromByte: overlapFrom, toByte: overlapTo })
        parts.push(bytes.subarray(bufferFrom, bufferTo).toString("utf8"))
      }
      retainedOffset += rangeLength
    }
    const text = parts.join("")
    const servedBytes = served.reduce((sum, range) => sum + (range.toByte - range.fromByte), 0)
    return {
      executionId: record.executionId,
      stream,
      request,
      coverage: served,
      text,
      truncated: servedBytes < endByte - startByte,
      state: served.length === 0 ? "missing" : servedBytes === endByte - startByte ? "retained" : "partial_prefix",
      ...(servedBytes < endByte - startByte ? { reason: `only ${servedBytes} retained bytes served out of the ${endByte - startByte} requested` } : {})
    }
  }

  private actionsFor(record: CommandEvidenceRecord): string[] 
{
    const actions = ["status"]
    if (record.executed) actions.push("read_output")
    if (record.evidenceRefs.some((ref) => ref.kind !== "observation")) actions.push("read_evidence")
    if (["accepted", "queued", "starting", "running"].includes(record.status)) actions.push("wait")
    return actions
  }
}
