/**
 * Native engine diagnostic record contract and consumption model.
 *
 * This module is the diagnostic data contract shared by the native engine's
 * interim transport consumers. It deliberately depends on neither React,
 * VS Code nor the canvas implementation: the model and subscription interface
 * remain valid when the canvas renderer is replaced or the dashboard is hosted
 * outside VS Code. The interim transport (framed standard output) is isolated
 * here as a line-framing convention only; replacing the transport with the
 * future engine transport does not change these records.
 *
 * The parser is incremental and bounded: it consumes chunks as they arrive,
 * retains only the latest valid record, keeps a bounded tail of ordinary
 * output, counts malformed and oversized lines, and never accumulates
 * without bound. A slow or absent consumer does not affect production.
 */

/** Framing prefix that distinguishes diagnostic records from ordinary output. */
export const NATIVE_DIAGNOSTIC_LINE_PREFIX = "MORIARTY-DIAG "

export interface NativeDiagnosticEngineIdentity {
  id: string
  build: string
  pid: number
  uptimeMs: number
  syntheticWorkload: boolean
}

export interface NativeDiagnosticInstance {
  id: number
  implementation: string
  state: number
  stateName: string
  elapsedMs: number
  finished: boolean
}

export interface NativeDiagnosticTransition {
  id: number
  implementation: string
  from: string
  to: string
}

export interface NativeDiagnosticRecord {
  type: "moriarty-diagnostic"
  version: number
  sequence: number
  engine: NativeDiagnosticEngineIdentity
  counts: { registered: number; active: number; retired: number }
  instances: NativeDiagnosticInstance[]
  transitions: NativeDiagnosticTransition[]
  transitionHistory: { recorded: number; dropped: number }
}

export type NativeEngineConnection = "not-started" | "connected" | "disconnected" | "spawn-failed"

export interface NativeEngineDiagnosticView {
  connection: NativeEngineConnection
  /** The latest valid diagnostic record; retained after disconnection as stale data. */
  lastRecord: NativeDiagnosticRecord | null
  /** Wall-clock milliseconds when the latest record was consumed; 0 when none. */
  receivedAtMs: number
  /** Wall-clock milliseconds when the connection was lost; 0 while connected. */
  disconnectedAtMs: number
  parsedRecordCount: number
  malformedRecordCount: number
  oversizedLineCount: number
  /** Bounded tail of ordinary (non-diagnostic) executable output. */
  recentOutput: string[]
}
/**
 * The operational view of the native engine integration, assembled by the
 * extension host. Every field is an observed fact about the real hosting mode,
 * process, connection or capability registration. Nothing synthetic is
 * presented here as operational data.
 */
export interface NativeEngineOperationalView {
  /** Whether this extension instance owns the engine subprocess. */
  hostingMode: "managed" | "external"
  /** The configured connection endpoint, as host:port. */
  endpoint: string
  /** This participant's protocol identity, unique across extension instances. */
  participant: string
  /** True when a managed engine subprocess is running. */
  processRunning: boolean
  /** The pid of the managed engine process; null when none is owned. */
  processPid: number | null
  /** Wall-clock milliseconds when the managed process was spawned; 0 when none. */
  processStartedAtMs: number
  /** Derived lifecycle state for operator presentation. */
  lifecycle: "stopped" | "starting" | "connecting" | "connected" | "failure" | "disconnected"
  /** The current connection state, shared vocabulary with the diagnostic view. */
  connection: NativeEngineConnection
  /** Reported startup, termination, bind or connection error facts. Empty when none. */
  lastError: string
  /** Capabilities this extension participant registered through the universal contract. */
  bridgedCapabilityCount: number
  /** Capabilities the engine discovered through the protocol catalog. */
  nativeCapabilityCount: number
  /** True when this participant established the diagnostic subscription. */
  diagnosticSubscribed: boolean
  /**
   * The capability registration outcome of this participant, distinct from the connection
   * state: an established connection is not a registered capability inventory. A rejected
   * registration carries the reason actually reported and its capabilities are not
   * presented as available. Absent when nothing has been reported.
   */
  capabilityRegistration?: {
    state: string
    failure: { code: string; message: string } | null
  }
  /**
   * The explicitly configured remote execution authorization state: the policy, whether it
   * authorizes engine-originated bridged execution, and the recorded ticket identity when
   * one exists. Capability availability is distinct from execution authorization.
   */
  remoteExecutionAuthorization?: {
    policy: string
    authorized: boolean
    ticketId: string | null
    grantedAt: string | null
  }
}

export type NativeEngineControlAction = "start" | "stop" | "restart" | "connect" | "disconnect" | "settings"


/** Validation of the diagnostic view: every field must carry the record shape. */
export const isNativeEngineDiagnosticView = (value: unknown): value is NativeEngineDiagnosticView => 
{
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeEngineDiagnosticView>
  if (!["not-started", "connected", "disconnected", "spawn-failed"].includes(view.connection ?? "")) return false
  if (view.lastRecord !== null && view.lastRecord !== undefined) 
  {
    const record = view.lastRecord as Partial<NativeDiagnosticRecord>
    if (
      record.type !== "moriarty-diagnostic" ||
      typeof record.version !== "number" ||
      typeof record.sequence !== "number" ||
      !Array.isArray(record.instances) ||
      !record.engine || typeof record.engine !== "object" ||
      typeof record.engine.id !== "string" ||
      typeof record.engine.build !== "string" ||
      typeof record.engine.pid !== "number" ||
      typeof record.engine.uptimeMs !== "number" ||
      typeof record.engine.syntheticWorkload !== "boolean" ||
      !record.counts || typeof record.counts !== "object" ||
      typeof record.counts.registered !== "number" ||
      typeof record.counts.active !== "number" ||
      typeof record.counts.retired !== "number"
    ) return false
    if (!record.instances.every((instance) =>
      !!instance && typeof instance === "object" &&
      typeof instance.id === "number" &&
      typeof instance.implementation === "string" &&
      typeof instance.state === "number" &&
      typeof instance.stateName === "string" &&
      typeof instance.elapsedMs === "number" &&
      typeof instance.finished === "boolean"
    )) return false
  }
  return typeof view.receivedAtMs === "number" &&
    typeof view.disconnectedAtMs === "number" &&
    typeof view.parsedRecordCount === "number" &&
    typeof view.malformedRecordCount === "number" &&
    typeof view.oversizedLineCount === "number" &&
    Array.isArray(view.recentOutput)
}

/** Validation of the operational view: every field must be an observed fact shape. */
export const isNativeEngineOperationalView = (value: unknown): value is NativeEngineOperationalView => 
{
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeEngineOperationalView>
  if (!["managed", "external"].includes(view.hostingMode ?? "")) return false
  if (typeof view.endpoint !== "string" || typeof view.participant !== "string") return false
  if (typeof view.processRunning !== "boolean") return false
  if (view.processPid !== null && typeof view.processPid !== "number") return false
  if (typeof view.processStartedAtMs !== "number") return false
  if (!["stopped", "starting", "connecting", "connected", "failure", "disconnected"].includes(view.lifecycle ?? "")) return false
  if (!["not-started", "connected", "disconnected", "spawn-failed"].includes(view.connection ?? "")) return false
  if (typeof view.lastError !== "string") return false
  if (typeof view.bridgedCapabilityCount !== "number" || typeof view.nativeCapabilityCount !== "number") return false
  return typeof view.diagnosticSubscribed === "boolean"
}

export interface NativeDiagnosticParserOptions {
  maxPartialLineBytes?: number
  maxRecentOutput?: number
}

const DEFAULT_MAX_PARTIAL_LINE_BYTES = 65_536
const DEFAULT_MAX_RECENT_OUTPUT = 64

const isRecord = (value: unknown): value is NativeDiagnosticRecord => {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<NativeDiagnosticRecord>
  if (
    candidate.type !== "moriarty-diagnostic" ||
    typeof candidate.version !== "number" ||
    typeof candidate.sequence !== "number" ||
    !candidate.engine || typeof candidate.engine !== "object" ||
    typeof candidate.engine.id !== "string" ||
    typeof candidate.engine.build !== "string" ||
    typeof candidate.engine.pid !== "number" ||
    typeof candidate.engine.uptimeMs !== "number" ||
    typeof candidate.engine.syntheticWorkload !== "boolean" ||
    !candidate.counts || typeof candidate.counts !== "object" ||
    typeof candidate.counts.registered !== "number" ||
    typeof candidate.counts.active !== "number" ||
    typeof candidate.counts.retired !== "number" ||
    !Array.isArray(candidate.instances)
  ) return false
  return candidate.instances.every((instance) =>
    !!instance && typeof instance === "object" &&
    typeof instance.id === "number" &&
    typeof instance.implementation === "string" &&
    typeof instance.state === "number" &&
    typeof instance.stateName === "string" &&
    typeof instance.elapsedMs === "number" &&
    typeof instance.finished === "boolean"
  )
}

/**
 * Incremental consumer of the interim framed diagnostic stream.
 *
 * feed() accepts arbitrary chunks; complete lines are classified as diagnostic
 * records (prefixed) or ordinary output, malformed JSON is counted rather than
 * thrown, and an incomplete trailing line is retained until completed. The
 * partial buffer is bounded: an oversized line is discarded and counted.
 */
export class NativeDiagnosticStreamParser {
  private partial = ""
  private lastRecord: NativeDiagnosticRecord | null = null
  private receivedAtMs = 0
  private parsedRecordCount = 0
  private malformedRecordCount = 0
  private oversizedLineCount = 0
  private recentOutput: string[] = []

  private readonly maxPartialLineBytes: number
  private readonly maxRecentOutput: number

  public constructor(options: NativeDiagnosticParserOptions = {}) {
    this.maxPartialLineBytes = options.maxPartialLineBytes ?? DEFAULT_MAX_PARTIAL_LINE_BYTES
    this.maxRecentOutput = options.maxRecentOutput ?? DEFAULT_MAX_RECENT_OUTPUT
  }

  public feed(chunk: string): void {
    if (!chunk) return

    this.partial += chunk

    if (this.partial.length > this.maxPartialLineBytes) {
      // An oversized incomplete line is discarded and counted, never buffered.
      this.oversizedLineCount += 1
      this.partial = ""
      return
    }

    let newline = this.partial.indexOf("\n")
    while (newline !== -1) {
      const line = this.partial.slice(0, newline)
      this.partial = this.partial.slice(newline + 1)
      this.consumeLine(line)
      newline = this.partial.indexOf("\n")
    }
  }

  private consumeLine(line: string): void {
    if (line.startsWith(NATIVE_DIAGNOSTIC_LINE_PREFIX)) {
      this.consumeDiagnostic(line.slice(NATIVE_DIAGNOSTIC_LINE_PREFIX.length))
      return
    }

    if (line.trim().length === 0) return

    // Ordinary executable output: bounded tail only.
    this.recentOutput.push(line)
    if (this.recentOutput.length > this.maxRecentOutput) this.recentOutput.shift()
  }

  private consumeDiagnostic(payload: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      this.malformedRecordCount += 1
      return
    }

    if (!isRecord(parsed)) {
      this.malformedRecordCount += 1
      return
    }

    this.lastRecord = parsed
    this.receivedAtMs = Date.now()
    this.parsedRecordCount += 1
  }

  public view(): NativeEngineDiagnosticView {
    return {
      connection: "not-started",
      lastRecord: this.lastRecord,
      receivedAtMs: this.receivedAtMs,
      disconnectedAtMs: 0,
      parsedRecordCount: this.parsedRecordCount,
      malformedRecordCount: this.malformedRecordCount,
      oversizedLineCount: this.oversizedLineCount,
      recentOutput: [...this.recentOutput]
    }
  }
}

/**
 * The diagnostic data model and subscription interface.
 *
 * Subscribers receive the current view whenever the connection state or the
 * latest record changes. Subscription is bounded and removable; consumers may
 * be absent, slow or several, and none of them affects engine production.
 */
export class NativeEngineDiagnosticModel {
  private readonly parser = new NativeDiagnosticStreamParser()
  private readonly listeners = new Set<(view: NativeEngineDiagnosticView) => void>()
  private connection: NativeEngineConnection = "not-started"
  private disconnectedAtMs = 0

  /** Notify subscribers of the current view without changing state, after an asynchronous observation. */
  public publish(): void {
    this.notify()
  }

  public feed(chunk: string): void {
    this.parser.feed(chunk)
    this.notify()
  }

  public setConnection(connection: NativeEngineConnection): void {
    this.connection = connection
    if (connection === "disconnected" && this.disconnectedAtMs === 0) this.disconnectedAtMs = Date.now()
    if (connection === "connected") this.disconnectedAtMs = 0
    this.notify()
  }

  public connectionState(): NativeEngineConnection {
    return this.connection
  }

  public view(): NativeEngineDiagnosticView {
    const parsed = this.parser.view()
    return {
      ...parsed,
      connection: this.connection,
      disconnectedAtMs: this.disconnectedAtMs
    }
  }

  public subscribe(listener: (view: NativeEngineDiagnosticView) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    const view = this.view()
    for (const listener of [...this.listeners]) listener(view)
  }
}