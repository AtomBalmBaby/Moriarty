/**
 * Stage 0 frozen shared contract for the managed run_command subsystem.
 *
 * This module contains types and interfaces only. It deliberately separates
 * engine-owned process facts from evidence-adapter-owned persistence facts.
 * Neither implementation workstream may change this module independently.
 */

export type {
  CaptureCompleteness,
  CaptureMode,
  ExecutionState,
  ResultCapture,
  StorageCompleteness,
  TerminationReason
} from "./types"

export type StoredExecutionState =
  | import("./types").ExecutionState
  | "completed"
  | "refused"

export type ManagedSessionState =
  | "initializing"
  | "idle"
  | "running"
  | "resetting"
  | "closing"
  | "closed"
  | "failed"

export type OutputStream = "stdout" | "stderr" | "terminal"

export type NativeToolPreference =
  | "off"
  | "recommend"
  | "enforce"
  | "disabled"
  | "advisory"
  | "strict"

export type MutationConcurrency =
  | "serialize_mutating"
  | "refuse_mutating"

export type WaitCondition =
  | "one"
  | "any"
  | "all"

export type WaitResultState =
  | "satisfied"
  | "wait_timeout"
  | "cancelled"
  | "superseded"

export type HostEventDeliveryState =
  | "queued"
  | "offered"
  | "delivered"
  | "acknowledged"
  | "expired"

export type HostEventType =
  | "command.completed"
  | "command.output.available"

export type AgentLifecycleState =
  | "idle"
  | "active"
  | "paused"
  | "stopped"
  | "closed"

declare const sessionIdBrand: unique symbol
declare const executionIdBrand: unique symbol
declare const batchIdBrand: unique symbol
declare const invocationIdBrand: unique symbol
declare const hostEventIdBrand: unique symbol
declare const hostEventDeliveryIdBrand: unique symbol
declare const observationIdBrand: unique symbol

export type SessionId = string & { readonly [sessionIdBrand]: "SessionId" }
export type ExecutionId = string & { readonly [executionIdBrand]: "ExecutionId" }
export type BatchId = string & { readonly [batchIdBrand]: "BatchId" }
export type InvocationId = string & { readonly [invocationIdBrand]: "InvocationId" }
export type HostEventId = string & { readonly [hostEventIdBrand]: "HostEventId" }
export type HostEventDeliveryId =
  string & { readonly [hostEventDeliveryIdBrand]: "HostEventDeliveryId" }
export type ObservationId = string & { readonly [observationIdBrand]: "ObservationId" }

export interface ManagedCommandScope {
  projectId: string
  conversationId: string
  ownerId: string
  securityContextId: string
  workspaceRoots: readonly string[]
}

export interface ShellSessionSpec {
  scope: ManagedCommandScope
  cwd?: string
  env?: Readonly<Record<string, string>>
  shell?: string
  name?: string
  temporary?: boolean
  allowExperimentalConcurrency?: boolean
}

export interface ShellSessionRecord {
  sessionId: SessionId
  scope: ManagedCommandScope
  cwd: string
  state: ManagedSessionState
  shell?: string
  temporary?: boolean
  activeExecutionId?: ExecutionId
  createdAt: string
  updatedAt: string
  terminalRef?: string
}

export interface AuthorizationSnapshot {
  ticketId: string
  scope: ManagedCommandScope
  mode: "ask" | "allow"
  workspaceRoots: readonly string[]
  grantedAt: string
}

export interface ExecutionRequest {
  invocationId: InvocationId
  scope: ManagedCommandScope
  sessionId?: SessionId
  command: string
  cwd?: string
  env?: Readonly<Record<string, string>>
  temporary?: boolean
  mode: "foreground" | "background"
  executionTimeoutMs?: number
  toolCallWaitMs?: number
  batch?: {
    batchId: BatchId
    sequence: number
  }
  authorization: AuthorizationSnapshot
  /** The caller's cancellation for this request. It ends the bounded tool-call wait at once; it never extends executionTimeoutMs, and a command cancelled before it was dispatched is recorded as cancelled with no exit code. */
  signal?: AbortSignal
}

export interface EngineExecutionRecord {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  commandSequence?: number
  scope: ManagedCommandScope
  command: string
  cwd: string
  state: import("./types").ExecutionState
  startedAt?: string
  finishedAt?: string
  exitCode?: number
  signal?: string
  terminationReason?: import("./types").TerminationReason
  captureMode: import("./types").CaptureMode
  capturedComplete: import("./types").CaptureCompleteness
  captureLimitReached?: boolean
  cleanupState?: "verified" | "unresolved"
  capturedBytes: {
    stdout: number
    stderr: number
    terminal: number
  }
  liveOutputPreview?: {
    stdout: string
    stderr: string
    terminal?: string
  }
  processFacts?: {
    pid?: number
    processGroupId?: number
    platform: "linux" | "darwin" | "win32" | "other"
  }
}

export interface OutputChunk {
  executionId: ExecutionId
  sessionId: SessionId
  stream: OutputStream
  sequence: number
  byteOffset: number
  byteLength: number
  bytes: Uint8Array
  text?: string
  receivedAt: string
}

export interface EngineOutputPage {
  executionId: ExecutionId
  state: import("./types").ExecutionState
  chunks: readonly OutputChunk[]
  nextCursor: {
    stdout: number
    stderr: number
    terminal: number
  }
  capturedComplete: import("./types").CaptureCompleteness
  deliveredComplete?: boolean
  deliveredBytes?: number
  availableBytes?: number
}

export interface ExecutionLifecycleEvent {
  executionId: ExecutionId
  sessionId: SessionId
  scope: ManagedCommandScope
  sequence: number
  type:
    | "accepted"
    | "queued"
    | "starting"
    | "running"
    | "output"
    | "exited"
    | "cancelled"
    | "timed_out"
    | "failed_to_start"
    | "lost"
    | "unknown"
  at: string
  exitCode?: number
  signal?: string
  terminationReason?: import("./types").TerminationReason
  chunk?: OutputChunk
}

export interface EvidenceRef {
  kind: "observation" | "stdout" | "stderr" | "terminal" | "snapshot"
  id: string
}

export interface EvidenceExecutionRecord {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  observationId: ObservationId
  scope: ManagedCommandScope
  capture: import("./types").ResultCapture
  capturedComplete: import("./types").CaptureCompleteness
  storageComplete: import("./types").StorageCompleteness
  evidenceRefs: readonly EvidenceRef[]
  ownershipObservationIds: readonly ObservationId[]
  retentionState:
    | "recorded"
    | "partial"
    | "evicted"
    | "inaccessible"
    | "storage_error"
}

export interface BatchRequest {
  invocationId: InvocationId
  batchId: BatchId
  scope: ManagedCommandScope
  sessionId?: SessionId
  cwd?: string
  commands: readonly string[]
  stopOnFailure: boolean
  executionTimeoutMsPerCommand?: number
  toolCallWaitMs?: number
  authorization: AuthorizationSnapshot
}

export interface BatchResult {
  batchId: BatchId
  sessionId: SessionId
  state: "exited" | "cancelled" | "failed" | "timed_out"
  executions: readonly EngineExecutionRecord[]
  stoppedAtSequence?: number
}

export interface ExecutionWaitRequest {
  invocationId: InvocationId
  scope: ManagedCommandScope
  executionIds: readonly ExecutionId[]
  condition: WaitCondition
  hostWaitTimeoutMs?: number
}

export interface ExecutionWaitResult {
  condition: WaitCondition
  state: WaitResultState
  executions: readonly EngineExecutionRecord[]
}

export interface HostGeneratedCommandCompletedEvent {
  type: "command.completed"
  executionId: ExecutionId
  sessionId: SessionId
  scope: ManagedCommandScope
  state:
    | "exited"
    | "cancelled"
    | "timed_out"
    | "failed_to_start"
    | "lost"
    | "unknown"
  exitCode?: number
  signal?: string
  terminationReason?: import("./types").TerminationReason
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  evidenceRefs: readonly EvidenceRef[]
}

export interface HostGeneratedOutputAvailableEvent {
  type: "command.output.available"
  executionId: ExecutionId
  sessionId: SessionId
  scope: ManagedCommandScope
  evidenceRefs: readonly EvidenceRef[]
}

export type HostGeneratedEvent =
  | HostGeneratedCommandCompletedEvent
  | HostGeneratedOutputAvailableEvent

export type InterStepInput =
  | {
      kind: "user_steering"
      steeringId: string
      text: string
    }
  | {
      kind: "host_event"
      eventId: HostEventId
      deliveryId: HostEventDeliveryId
      event: HostGeneratedEvent
    }

export interface HostEventEnvelope {
  deliveryId: HostEventDeliveryId
  eventId: HostEventId
  scope: ManagedCommandScope
  operationId?: string
  event: HostGeneratedEvent
  state: HostEventDeliveryState
  queuedAt: string
  offeredAt?: string
  deliveredAt?: string
  acknowledgedAt?: string
}

export interface PollingBackoffConfig {
  initialMs: number
  multiplier: number
  maxMs: number
  enforced: boolean
}

export interface SynchronousWaitConfig {
  allowanceMs: number
  enforce: boolean
}

export interface ManagedCommandConfig {
  defaultSessionMode: "single"
  experimentalConcurrency: boolean
  maxSessionsPerProject: number
  maxSessionsPerConversation: number
  maxConcurrentSessions: number
  maxConcurrentExecutionsPerProject: number
  maxForegroundExecutionsPerSession: 1
  maxOutputCaptureBytesPerExecution: number
  maxOutputPreviewChars: number
  executionTimeoutMs: number
  toolCallWaitMs: number
  hostWaitTimeoutMs: number
  synchronousWait: SynchronousWaitConfig
  pollingBackoff: PollingBackoffConfig
  mutationConcurrency: MutationConcurrency
  nativeToolPreference: NativeToolPreference
  terminalPresentation: "tools_terminal" | "session_terminal" | "none"
  recovery: "host_restart_lost" | "session_reconnect"
  platformTarget: "linux"
}

export interface ManagedCommandDefaults {
  experimentalConcurrencyEnabled: false
  defaultSessionCount: 1
  experimentalMaxConcurrentSessions: 4
}

export interface CommandPolicyDecision {
  disposition: "allow" | "soft_refuse"
  reason?: string
  executed: false
  suggestedTool?: string
  suggestedArgs?: Record<string, unknown>
}

export interface GitOwnershipObservation {
  observationId: ObservationId
  executionId: ExecutionId
  scope: ManagedCommandScope
  repositoryRoot: string
  branchBefore?: string
  branchAfter?: string
  workspaceMutation: "none" | "verified" | "ambiguous" | "blocked"
  observations: readonly {
    path: string
    beforeDigest?: string
    afterDigest?: string
    classification: "agent" | "human" | "external" | "mixed" | "unknown"
    confidence: "verified" | "known" | "uncertain"
  }[]
}

export interface ExecutionEngine {
  start(request: ExecutionRequest): Promise<ExecutionStartOutcome>
  status(executionId: ExecutionId): Promise<EngineExecutionRecord>
  readOutput(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    limit?: number
  ): Promise<EngineOutputPage>
  wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult>
  cancel(executionId: ExecutionId): Promise<EngineExecutionRecord>
  cancelSession(sessionId: SessionId): Promise<readonly EngineExecutionRecord[]>
  subscribe(listener: (event: ExecutionLifecycleEvent) => void): () => void
}

export interface SessionManager {
  create(spec: ShellSessionSpec): Promise<ShellSessionRecord>
  get(sessionId: SessionId): Promise<ShellSessionRecord | undefined>
  list(scope: ManagedCommandScope): Promise<ShellSessionRecord[]>
  reset(sessionId: SessionId): Promise<ShellSessionRecord>
  close(sessionId: SessionId, reason: "requested" | "conversation_closed" | "host_shutdown"): Promise<void>
  cancelSession(sessionId: SessionId): Promise<readonly EngineExecutionRecord[]>
}

export interface EvidenceAdapter {
  recordStarted(execution: EngineExecutionRecord): Promise<ObservationId>
  appendChunk(executionId: ExecutionId, chunk: OutputChunk): Promise<void>
  recordLifecycle(event: ExecutionLifecycleEvent): Promise<void>
  finalize(
    executionId: ExecutionId,
    final: {
      execution: EngineExecutionRecord
      evidenceRefs: readonly EvidenceRef[]
      capture: import("./types").ResultCapture
      capturedComplete: import("./types").CaptureCompleteness
    }
  ): Promise<EvidenceExecutionRecord>
  reportFailure(
    executionId: ExecutionId,
    failure: {
      stage: "record_start" | "append_chunk" | "record_lifecycle" | "finalize"
      reason: string
      retryable: boolean
    }
  ): Promise<void>
  recordOwnership(
    executionId: ExecutionId,
    observations: readonly GitOwnershipObservation[]
  ): Promise<void>
  retrieve(executionId: ExecutionId): Promise<EvidenceExecutionRecord | undefined>
}

export interface HostEventDeliveryAdapter {
  notify(
    event: ExecutionLifecycleEvent,
    evidenceReady: EvidenceExecutionRecord
  ): Promise<HostEventEnvelope>
  offerAtStepBoundary(scope: ManagedCommandScope, operationId?: string): Promise<InterStepInput[]>
  acknowledge(scope: ManagedCommandScope, eventIds: readonly HostEventId[]): Promise<void>
  replay(scope: ManagedCommandScope): Promise<HostEventEnvelope[]>
  lifecycle(scope: ManagedCommandScope, state: AgentLifecycleState): Promise<void>
}

export interface PollingBackoffState {
  executionId: ExecutionId
  nextAllowedAtMs: number
  pollCount: number
}

export interface ClaimTicketDelivery {
  executionId: ExecutionId
  sessionId: SessionId
  command: string
  cwd: string
  startedAt: string
  status: "running"
  deliveryRegistered: true
  synchronousAllowanceExpired: true
}

export type ExecutionStartOutcome = EngineExecutionRecord | ClaimTicketDelivery

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false

type Expect<T extends true> = T
type ExpectFalse<T extends false> = T

type _SessionNotExecution = ExpectFalse<
  Equal<SessionId, ExecutionId>
>
type _ExecutionNotBatch = ExpectFalse<
  Equal<ExecutionId, BatchId>
>
type _InvocationNotExecution = ExpectFalse<
  Equal<InvocationId, ExecutionId>
>
type _EventNotDelivery = ExpectFalse<
  Equal<HostEventId, HostEventDeliveryId>
>
type _ObservationNotExecution = ExpectFalse<
  Equal<ObservationId, ExecutionId>
>
