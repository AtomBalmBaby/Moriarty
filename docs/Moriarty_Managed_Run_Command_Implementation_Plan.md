# Moriarty: Managed Run Command Implementation Plan

**Stage:** 0 architecture and implementation planning
**Branch:** `run-command`
**Authoritative baseline:** `week49` at `68daae7dce94424894c0f11b5215f6389f1bdd0e`
**Status:** Stage 0 contract freeze; no production implementation

**Authority:** Bash/managed execution implementation plan. Domain requirements are authoritative in
[Moriarty Managed Run Command Design](Moriarty_Managed_Run_Command_Design.md); public hierarchy,
vocabulary, discovery, composition and response conventions are authoritative in
[Moriarty Hierarchical Design](Moriarty_Hierarchical_Design.md), revision 3.3.
This plan retains Stage 1-7 numbering and workstream ownership; it does not define a second
framework contract.

This plan is the sole authority for Stage 1–7 numbering, workstream ownership and dependencies. The design document describes architecture and acceptance but no separate stage schedule.

## Companion documents

- [Managed Run Command Design](Moriarty_Managed_Run_Command_Design.md)
- [Context and Evidence Reuse Design](Moriarty_Context_Management_and_Evidence_Reuse_Design.md)
- [Context Management Implementation Plan](Moriarty_Context_Management_Implementation_Plan.md)
- [Unified Index Evidence Implementation Plan](Moriarty_Unified_Index_Evidence_Implementation_Plan.md)
- [Git Integration Implementation Plan](Moriarty_Git_Integration_Implementation_Plan.md)
- [Test Infrastructure Implementation Plan](Moriarty_Test_Infrastructure_Implementation_Plan.md)

Where this plan conflicts with the evidence design, the evidence design wins. This plan does not reset or migrate databases, change native tool behavior, or modify Git authorization as part of Stage 0.

## Revision 3.3 reconciliation

The framework reference does not replace or renumber this plan's Stage 1-7 work. Migration work
must use the existing stage and workstream ownership below. Outstanding public decisions are:

- Implement both approved execution selectors: `bash(sessionId).executions(executionId)` and
  `bash.execution(executionId)`, resolving both to one execution record.
- Use the approved opaque string continuation cursor and no public stream/byte offset cursor.
- Register mutually exclusive `regex` and `literal` parameters for resource `grep()`.
- Support both approved session-wide and execution-specific output views without duplicate capture.

## 1. Goal and established requirements

Implement a managed persistent-shell subsystem with:

1. one execution identity per actual command;
2. one persistent shell session identity per reuse container;
3. independent stdout and stderr capture;
4. authoritative exit code or termination reason;
5. one evidence adapter to the existing unified project database;
6. synchronous and asynchronous model-facing operations;
7. explicit session creation and reuse;
8. simultaneous foreground commands in independent sessions;
9. a simple single-session default and explicitly configured experimental concurrency;
10. pause, stop, cancel and timeout semantics that never confuse chat completion with command completion;
11. conservative authorization and filesystem/Git ownership handling;
12. integration with the existing unified live-operation status.

The implementation must preserve existing `run_command` compatibility at the native-tool boundary: `{"command":"..."}` remains valid. Long-running or multi-session behavior is opt-in or returned through explicit operations.

## 2. Current implementation findings

### 2.1 Reusable components

- `src/extension/tools/workspace.ts`: existing native `run_command` tool shape and `CommandSink` adaptation point.
- `src/extension/chat/tool-sinks.ts`: approval, stop/lifetime signals, snapshots, terminal/background fallback and result formatting.
- `src/extension/chat/command-snapshot.ts`: Git alternate-index tree snapshot and before/after change detection.
- `src/extension/git/ownership.ts`: host-derived ownership facts and conservative ambiguity handling.
- `src/extension/todos/evidence-store.ts`: capture fields, stream blobs, chunks, execution/session/batch IDs and storage completeness.
- `src/extension/todos/evidence-access.ts`: range/search/result retrieval.
- `src/extension/todos/repository.ts`: project-scoped evidence and replay-safe tool observations.
- `src/extension/terminal/history.ts`: live terminal presentation and recent integrated terminal runs.
- `src/common/types.ts`: existing execution, capture and live-operation lifecycle types.
- `src/webview/live-operation-status.tsx`: unified live status presentation.
- Existing project `.twinny` configuration infrastructure.

### 2.2 Components that require adaptation

- `runInBackground` must become a session-backed transport or be retained only as a compatibility isolated-execution fallback.
- `runInTerminal` must stop using its 300 ms post-end approximation as a completion authority.
- `toolsTerminal` must no longer act as an implicit sole shell with only a weak busy set.
- `MAX_CAPTURE_CHARS` and model-tail formatting must be separate from authoritative evidence capture.
- `TerminalHistory` must consume execution events rather than infer command identity from `TerminalRun`.
- `CommandOutcome` must be extended or replaced behind the native tool adapter; existing consumers must retain compatibility.
- Snapshot logic must take ownership and mutation locking semantics into account during concurrency.
- `LiveOperationStatusData` must carry command/session identity without changing historical reply data.

### 2.3 Components that should not be duplicated

- No second command database.
- No second evidence blob store.
- No second ownership index.
- No command-specific timer/status widget.
- No independent terminal output parser as the source of exit status.
- No shell prompt delimiter protocol as the execution-boundary authority.

## 3. Fundamental architecture

```text
native run_command / session / wait / read / cancel / batch tools
                              |
                   command dispatcher
                              |
        policy + authorization + invocation recorder
                              |
                     execution coordinator
                 /           |               \
          session A      session B       isolated
          shell host     shell host       fallback
                 \           |               /
                    execution registry
                              |
              evidence adapter -> unified project DB
                              |
            structured result + retrieval + UI events
```

The `execution registry` owns execution state. The `session manager` owns session state and foreground occupancy. The evidence store owns durable historical evidence. The Git ownership subsystem owns classification facts. The chat host owns agent turn/continuation lifecycle and notification delivery.

## 4. Transport decision

### 4.1 Persistent shell transport

The initial implementation should use a host-owned process tree when the platform and shell support it:

1. spawn one persistent user shell per session;
2. attach separate pipes for shell stdin, stdout and stderr where practical;
3. assign host control markers on a private stdin protocol;
4. require shell initialization that writes cwd/environment snapshots and exit status into a host-owned channel;
5. dispatch exactly one command by writing it to the shell's stdin;
6. wait for a host-generated completion record containing the command's exit status;
7. use the shell itself for stateful `cd`, exports and shell variables;
8. independently stream stdout/stderr and never derive one from the shell's rendered terminal transcript.

The shell protocol must include shell-specific initialization and marker escaping. Marker echoes and command text must not be interpreted as authoritative status. Shell reset is supported by reinvoking initialization or replacing the shell process.

### 4.2 Preferred implementation constraints

- Pipe transport is preferred for independent streams and exit capture.
- PTYs may be used for interactive/terminal presentation, but they merge or transform streams and must be labelled `pty` or `terminal_merged`.
- VS Code `TerminalShellIntegration` is a presentation and fallback integration, not the persistent shell boundary authority.
- Interactive commands are not guaranteed to behave as fully modeled TTY applications unless an explicit PTY session is provisioned.
- Pipes do not provide terminal-only features such as curses, terminal size, job control or prompt behavior unless separately supported.
- `exec`/shell replacement, `exit`, `reset`, terminal signals and shell crashes are explicit termination events.
- Commands that start detached background processes are not automatically assigned to the foreground execution. The host must document and conservatively close or classify them.

### 4.3 Command boundary protocol

The engine must send an execution wrapper that prints a machine-generated start/completion record around the command. Because wrapper output can be confused with command output, host control markers must be separated from stdout/stderr. The implementation may use shell functions and fd redirection internally, but must prove:

- marker collision resistance;
- no marker injection from command stdout;
- exact shell-state update;
- exact exit capture;
- shell liveness;
- no shell prompt dependence.

On protocol uncertainty, set `unknown`/`lost` and `capturedComplete` honestly. Never infer `0` from lack of output.

## 5. Lifecycle and identifier ownership

### 5.1 Lifecycle states

Use the existing `ExecutionState` frozen in `src/common/types.ts`:

```text
accepted -> queued -> starting -> running -> exited
                              -> cancelled
                              -> timed_out
                              -> failed_to_start
                              -> lost
                              -> unknown
```

`completed` and `refused` remain evidence-storage projection states, not live process states.

Valid transitions:

- `accepted -> queued | starting | refused`
- `queued -> starting | cancelled | lost`
- `starting -> running | failed_to_start | cancelled | timed_out | lost`
- `running -> exited | cancelled | timed_out | lost | unknown`
- terminal states are immutable.

### 5.2 Identifier ownership

| Identity | Owner | Required uniqueness |
|---|---|---|
| invocation ID | native tool dispatcher | provider/tool call replay boundary |
| execution ID | execution registry | each actual command |
| session ID | session manager | shell session lifetime |
| batch ID | batch coordinator | one ordered batch |
| observation ID | evidence repository | one durable tool/invocation outcome |
| authorization ticket | authorization adapter | one host answer to a request |
| conversation ID | chat host | conversation ownership scope |

A session must never be used as an execution ID, and an observation must never be used as a process handle.

### 5.3 Timestamp authority

- Execution `startedAt` is set only after confirmed shell dispatch.
- `finishedAt` is set at confirmed exit, timeout/cancel settlement or protocol-loss detection.
- Evidence capture timestamps come from the evidence adapter.
- UI elapsed time is a projection from the execution record.

## 6. Proposed shared TypeScript interfaces

The authoritative contract is `src/common/managed-command-contract.ts`. It is compile-checked on `run-command`, contains types/interfaces only, and is the sole shared implementation dependency. The inline examples below are historical/narrative only and must not be duplicated or allowed to conflict with the module.

```ts
import type {
  CaptureMode,
  ExecutionState,
  TerminationReason,
  ResultCapture
} from "../src/common/types"

export interface SessionId { readonly value: string }
export interface ExecutionId { readonly value: string }
export interface BatchId { readonly value: string }
export interface InvocationId { readonly value: string }

export interface ShellSessionSpec {
  projectId: string
  conversationId: string
  workspaceRoot: string
  cwd?: string
  env?: Readonly<Record<string, string>>
  shell?: string
  name?: string
  allowExperimentalConcurrency?: boolean
}

export interface ShellSessionRecord {
  sessionId: SessionId
  projectId: string
  conversationId: string
  ownerId: string
  workspaceRoot: string
  cwd: string
  state: "initializing" | "idle" | "running" | "resetting" | "closing" | "closed" | "failed"
  shell?: string
  activeExecutionId?: ExecutionId
  createdAt: string
  updatedAt: string
  terminalRef?: string
}

export interface ExecutionRequest {
  invocationId: InvocationId
  conversationId: string
  projectId: string
  sessionId?: SessionId
  command: string
  cwd?: string
  env?: Readonly<Record<string, string>>
  mode: "foreground" | "background"
  timeoutMs?: number
  batch?: {
    batchId: BatchId
    sequence: number
  }
  authorization: AuthorizationSnapshot
  snapshotBefore?: unknown
}

export interface AuthorizationSnapshot {
  ticketId: string
  mode: "ask" | "allow"
  conversationId: string
  projectId: string
  workspaceRoots: readonly string[]
  grantedAt: string
}

export interface ExecutionRecord {
  executionId: ExecutionId
  invocationId: InvocationId
  sessionId: SessionId
  batchId?: BatchId
  commandSequence?: number
  conversationId: string
  projectId: string
  command: string
  cwd: string
  state: ExecutionState
  startedAt?: string
  finishedAt?: string
  exitCode?: number
  signal?: string
  terminationReason?: TerminationReason
  captureMode: CaptureMode
  capture: ResultCapture
  evidenceRefs: readonly EvidenceRef[]
  outputPreview?: OutputPreview
  ownershipObservationIds: readonly string[]
}

export interface OutputPreview {
  stdout: string
  stderr: string
  terminal?: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

export interface EvidenceRef {
  kind: "observation" | "stdout" | "stderr" | "terminal" | "snapshot"
  id: string
}

export interface OutputChunk {
  executionId: ExecutionId
  stream: "stdout" | "stderr" | "terminal"
  sequence: number
  bytes: Uint8Array
  receivedAt: string
}

export interface ExecutionLifecycleEvent {
  executionId: ExecutionId
  sessionId: SessionId
  conversationId: string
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
  terminationReason?: TerminationReason
  chunk?: OutputChunk
}

export interface ExecutionEngine {
  start(request: ExecutionRequest): Promise<ExecutionRecord>
  status(executionId: ExecutionId): Promise<ExecutionRecord>
  readOutput(
    executionId: ExecutionId,
    cursor?: { stdout?: number; stderr?: number; terminal?: number },
    limit?: number
  ): Promise<OutputPage>
  wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult>
  cancel(executionId: ExecutionId): Promise<ExecutionRecord>
  subscribe(listener: (event: ExecutionLifecycleEvent) => void): () => void
}

export interface OutputPage {
  executionId: ExecutionId
  state: ExecutionState
  chunks: readonly OutputChunk[]
  nextCursor: { stdout: number; stderr: number; terminal: number }
  capturedComplete: "complete" | "partial" | "not_captured" | "excluded"
  storageComplete: "complete" | "partial" | "evicted" | "inaccessible" | "unknown"
}

export interface SessionManager {
  create(spec: ShellSessionSpec): Promise<ShellSessionRecord>
  get(sessionId: SessionId): Promise<ShellSessionRecord | undefined>
  list(projectId: string, conversationId?: string): Promise<ShellSessionRecord[]>
  reset(sessionId: SessionId): Promise<ShellSessionRecord>
  close(sessionId: SessionId, reason: "requested" | "conversation_closed" | "host_shutdown"): Promise<void>
  cancelSession(sessionId: SessionId): Promise<readonly ExecutionRecord[]>
}

export interface CommandDispatcher {
  run(request: ExecutionRequest): Promise<ExecutionRecord>
  runBatch(request: BatchRequest): Promise<BatchResult>
  createSession(spec: ShellSessionSpec): Promise<ShellSessionRecord>
  wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult>
  readOutput(executionId: ExecutionId, cursor?: unknown): Promise<OutputPage>
  cancel(executionId: ExecutionId): Promise<ExecutionRecord>
  cancelSession(sessionId: SessionId): Promise<readonly ExecutionRecord[]>
}

export interface BatchRequest {
  invocationId: InvocationId
  batchId: BatchId
  conversationId: string
  projectId: string
  sessionId?: SessionId
  commands: readonly string[]
  stopOnFailure: boolean
  timeoutMsPerCommand?: number
  authorization: AuthorizationSnapshot
}

export interface BatchResult {
  batchId: BatchId
  sessionId: SessionId
  state: "exited" | "cancelled" | "failed" | "timed_out"
  executions: readonly ExecutionRecord[]
  stoppedAtSequence?: number
}

export interface CommandPolicyDecision {
  disposition: "allow" | "soft_refuse"
  reason?: string
  executed: false
  suggestedTool?: string
  suggestedArgs?: Record<string, unknown>
}

export interface CommandPolicy {
  evaluate(command: string, context: {
    projectId: string
    conversationId: string
    enabledNativeTools: readonly string[]
    nativePreference: "off" | "recommend" | "enforce"
  }): Promise<CommandPolicyDecision | { disposition: "allow" }>
}

export interface AuthorizationAdapter {
  authorize(
    request: {
      kind: "run_command"
      command: string
      projectId: string
      conversationId: string
      sessionId?: SessionId
      cwd: string
    }
  ): Promise<AuthorizationSnapshot | { denied: true; reason: string }>
}

export interface EvidenceAdapter {
  recordStarted(execution: ExecutionRecord): Promise<string>
  appendChunk(executionId: ExecutionId, chunk: OutputChunk): Promise<void>
  recordLifecycle(event: ExecutionLifecycleEvent): Promise<void>
  recordOwnership(
    executionId: ExecutionId,
    observations: readonly GitOwnershipObservation[]
  ): Promise<void>
  retrieve(executionId: ExecutionId): Promise<ExecutionRecord | undefined>
}

export interface GitOwnershipObservation {
  observationId: string
  executionId: ExecutionId
  conversationId: string
  repositoryRoot: string
  branchBefore?: string
  branchAfter?: string
  workspaceMutation:
    | "none"
    | "verified"
    | "ambiguous"
    | "blocked"
  observations: readonly {
    path: string
    beforeDigest?: string
    afterDigest?: string
    classification: "agent" | "human" | "external" | "mixed" | "unknown"
    confidence: "verified" | "known" | "uncertain"
  }[]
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
  mutationConcurrency: "serialize_mutating" | "refuse_mutating"
  nativeToolPreference: "off" | "recommend" | "enforce"
  terminalPresentation: "tools_terminal" | "session_terminal" | "none"
  recovery: "host_restart_lost" | "session_reconnect"
}

export interface AgentCompletionDelivery {
  notify(event: ExecutionLifecycleEvent): Promise<HostEventDeliveryId>
  drain(conversationId: string): Promise<HostEventEnvelope[]>
  ack(conversationId: string, eventIds: readonly HostEventId[]): Promise<void>
  pause(conversationId: string): Promise<void>
  stop(conversationId: string): Promise<void>
  continue(conversationId: string): Promise<void>
  close(conversationId: string): Promise<void>
}
```

The existing queued-steering mechanism should be generalized with a single step-injection queue containing a discriminated union. User steering remains a separate producer and never enters the host-event producer path.

```ts
export interface HostEventId { readonly value: string }
export interface HostEventDeliveryId { readonly value: string }

export type InterStepInput =
  | {
      kind: "user_steering"
      steeringId: string
      text: string
    }
  | {
      kind: "host_event"
      eventId: HostEventId
      event: HostGeneratedEvent
    }

export type HostGeneratedEvent =
  | {
      type: "command.completed"
      executionId: ExecutionId
      sessionId: SessionId
      conversationId: string
      state: "exited" | "cancelled" | "timed_out" | "failed_to_start" | "lost" | "unknown"
      exitCode?: number
      signal?: string
      terminationReason?: TerminationReason
      startedAt: string
      finishedAt: string
      durationMs: number
      evidenceRefs: readonly EvidenceRef[]
    }
  | {
      type: "command.output.available"
      executionId: ExecutionId
      sessionId: SessionId
      conversationId: string
      evidenceRefs: readonly EvidenceRef[]
    }

export type HostEventDeliveryState =
  | "queued"
  | "offered"
  | "delivered"
  | "acknowledged"
  | "expired"

export interface HostEventEnvelope {
  deliveryId: HostEventDeliveryId
  eventId: HostEventId
  conversationId: string
  operationId?: string
  event: HostGeneratedEvent
  state: HostEventDeliveryState
  queuedAt: string
  deliveredAt?: string
  acknowledgedAt?: string
}

export interface ExecutionWaitRequest {
  invocationId: InvocationId
  conversationId: string
  executionIds: readonly ExecutionId[]
  condition: "one" | "any" | "all"
  hostWaitTimeoutMs?: number
}

export interface ExecutionWaitResult {
  condition: "one" | "any" | "all"
  state: "satisfied" | "wait_timeout" | "cancelled" | "superseded"
  executions: readonly ExecutionRecord[]
}

export interface ExecutionWaitService {
  wait(request: ExecutionWaitRequest): Promise<ExecutionWaitResult>
  cancelWait(invocationId: InvocationId): Promise<boolean>
  subscribe(
    conversationId: string,
    listener: (event: HostEventEnvelope) => void
  ): () => void
}
```

### 6.1 Interface authority rules

- `ExecutionEngine` is authoritative for live process state and exit/termination fields.
- `SessionManager` is authoritative for session state, cwd, environment and foreground occupancy.
- `EvidenceAdapter` is authoritative for historical retention, evidence refs and storage completeness.
- `CommandPolicy` is advisory unless `nativeToolPreference` is enforce/recommend with a host-approved rule; it never rewrites command text.
- `AuthorizationAdapter` is authoritative for authorization; authorization never grants authorship.
- `GitOwnershipObservation` is a conservative host fact. An unknown or ambiguous mutation is never converted to agent/human ownership.
- `AgentCompletionDelivery` owns chat turn effects. Command completion does not imply that the agent task is complete.

## 7. Result and notification contracts

### 7.1 Model-facing launch result

```json
{
  "execution_id": "exec-...",
  "session_id": "session-...",
  "state": "running"
}
```

### 7.2 Model-facing completed result

```json
{
  "execution_id": "exec-...",
  "session_id": "session-...",
  "state": "exited",
  "exit_code": 1,
  "output_preview": {
    "stdout": "...",
    "stderr": "...",
    "stdout_truncated": false,
    "stderr_truncated": true
  },
  "capture_complete": "partial",
  "evidence_refs": {
    "observation": "obs-...",
    "stdout": "blob-...",
    "stderr": "blob-..."
  },
  "actions": ["status", "read_output", "wait"]
}
```

The model-facing result omits a default field only when the contract gives it a fixed meaning. Unknown exit status is never omitted as success.

### 7.3 Completion delivery

- Completion events are retained independently of the current provider response.
- While a model turn is active, completion may update the unified status and queue a completion notification for the turn.
- If no turn is active, retain completion in a per-conversation durable queue.
- Continuation is explicit: a completion notification may add context and request the agent to continue only through the existing chat lifecycle.
- A background command completing does not mark TODO work or the agent task complete.
- Pause does not cancel a command unless policy specifies pause cancellation.
- Stop cancels executions owned by the stopped chat turn by default, but not unrelated sessions or conversations.
- Conversation closure cancels that conversation's executions according to policy and records terminal states.
- Window reload invalidates live process handles. Durably recorded executions become `lost` or `unknown`, not silently `exited`.

### 7.4 Typed inter-step delivery

Reuse the existing tool-loop `steering()` step boundary, but separate its input producers:

- `_steering` user-message entries and `_hostEvents` event envelopes remain separate arrays.
- `takeSteering()` or a generalized `takeInterStepInputs()` callback is called before provider requests after step 0.
- User entries are formatted with the existing attribution-bearing user-steering presentation.
- Host entries are formatted by a host-event formatter and marked with machine-readable source, event ID and delivery ID.
- Host event records are not passed as `role:"user"` text and must not masquerade as user instructions.
- Delivery acknowledgement occurs only after the provider request containing the event has been dispatched and started.
- A queued event is not acknowledged merely because it appeared in the webview or because a UI component received it.
- Duplicate event IDs are removed before offering to the model.
- Pending events are offered before provider step zero of a resumed turn, as well as before subsequent steps.
- Superseded UI steering remains its existing behavior: if not delivered before reply completion, it stays queued by the UI rather than being silently acknowledged.

### 7.5 Completion event identity and durability

A completion event includes:

- event and delivery identity;
- execution and session identity;
- project and conversation identity;
- terminal execution state;
- exit code or signal when available;
- termination reason;
- start and finish timestamps and duration;
- evidence reference IDs;
- capture/completeness metadata;
- output preview limit metadata, but not a large output payload.

The event store is durable while the execution record remains retrievable. UI-only notification is not acknowledgement. The host may coalesce repeated status updates for the same execution, but command completion itself is published once using its stable event ID.

### 7.6 Event timing and agent lifecycle

- **Inference in progress:** enqueue and display a live status update, but do not add an event to the in-flight request.
- **Tool call in progress:** enqueue and wait for tool-call completion; deliver at the next provider/tool-loop step boundary.
- **Next useful step:** deliver queued events before provider dispatch and include the latest execution facts.
- **Idle:** retain events. Do not create an inference continuation solely from event arrival.
- **Pause:** retain events and preserve wait conditions, but do not dispatch inference or new provider requests.
- **Stop:** mark wait continuations superseded, cancel active owned commands under existing policy and retain terminal command evidence.
- **Continue:** an explicit user continuation may consume pending events and resume the existing task.
- **Window reload:** replay retained event envelopes with their original event/delivery IDs and mark live command state as lost/unknown if no recovery transport proves it.

The host must not auto-resume a paused or stopped agent merely because a command completes.

### 7.7 Durable acknowledgement, replay and idempotency

- Event and delivery IDs are immutable.
- Events are persisted before notification.
- `queued` means retained; `offered` means included in a provider dispatch attempt; `delivered` means provider dispatch reached the model boundary; `acknowledged` means the host reconciled provider acceptance.
- A crash after dispatch may leave an event `offered` rather than inventing exactly-once proof.
- Replay uses the original event/delivery ID and must not enqueue a second envelope or completion continuation.
- Provider dispatch failure leaves the event eligible for replay; ambiguous provider dispatch failures leave delivery unacknowledged.
- Replays are at-least-delivery-idempotent at host level, not a guarantee of exactly-once model receipt across crashes or network ambiguity.

## 8. Session and command behavior

### 8.1 Session creation

- Default: one project/default session.
- Explicit: create/list/select/reset/close session operations.
- Session cwd and environment are initialized and persisted in the session manager.
- The model can select a session but authorization and workspace scopes are checked for every command.
- Sessions are project, host and conversation security scoped. Reuse never extends an authorization ticket.

### 8.2 Command dispatch

- Validate original command and length.
- Resolve session and cwd.
- Run command policy.
- Obtain/validate authorization.
- Take snapshot before the command only if the host can safely scope it.
- Create and persist the execution record before launch.
- Confirm dispatch before advertising `running`.
- Stream chunks to evidence and UI.
- Finalize exit/termination and ownership observations.

### 8.3 Shell state

`cd`, export, variable assignment and shell functions remain shell state. Session state must expose cwd and environment only to authorized host/model operations. A command such a `exit` closes the shell; the engine reports shell failure and resets or replaces it explicitly.

### 8.4 Output

- `stdout` and `stderr` are independent when pipe capture is available.
- Terminal presentation remains a separate merged view and is not evidence of stream separation.
- Cross-stream wall-clock order is not reconstructed as exact.
- Output arriving after shell end is drained with bounded settle time; late chunks remain late chunks, not reassigned to the next execution.

### 8.5 Interactive and background processes

- Interactive foreground commands may consume stdin only through an explicit implementation.
- Initial implementation may refuse curses/menu prompts and keep the process cancellable.
- Background processes are classified as `exited` for the shell command, not for the child. Detached child lifecycle is separately uncertain.
- Managed background mode may track only the direct process; descendants require process-group/session support and are platform-specific.

## 9. Structured batches

Proposed dispatch:

```json
{
  "session_id": "session-...",
  "commands": ["npm run build-tests", "npm run build"],
  "stop_on_failure": true
}
```

Rules:

- no shell expression is generated from the array;
- `stopOnFailure=true` is the default;
- continue-on-failure is explicit;
- each command gets its own execution ID and evidence record;
- batch status is derived, not a substitute for child status;
- canceling the batch cancels only the active execution and marks remaining commands as `cancelled`/not_started;
- canceling the session cancels all active/batch executions;
- independent sessions may execute separate batches concurrently.

## 10. Command policy

Policy has three classes:

1. enforceable security rules: destructive operations, outside-root access, shell escape, credential exposure and authorization bypass;
2. native-preference recommendations: clear `cat`/`sed`/`grep` source reads or retrieval operations;
3. ambiguous suggestions: pipelines, text processing and shell scripting that cannot deterministically prove native-tool equivalence.

A soft refusal must include `executed:false`, reason, suggested native tool and deterministic arguments. It must not silently translate or execute. Recommendations are configurable; blocking rules remain blocking.

## 11. Authorization and ownership

Approval is authorization, not authorship.

The dispatcher rechecks project, root and operation authorization for every command and batch item. The existing outside-workspace approval and write-operation mechanisms remain intact.

Each command snapshot should include:

- stable repository root;
- branch before and after;
- alternate-index tree before and after;
- changed paths and known digests;
- in-flight host mutations;
- concurrency/locking state.

Concurrent mutation rules:

- default experimental concurrent sessions may run read-only jobs simultaneously;
- mutation concurrency is `serialize_mutating` or `refuse_mutating`;
- the default is `serialize_mutating`;
- arbitrary shell commands cannot be reliably classified as read-only;
- model declarations and command-text heuristics are not security boundaries;
- unknown or ambiguous mutation may not be claimed as read-only;
- default to refusing or serializing workspace mutations when the host cannot establish a safe scope;
- snapshot changes are associated with the execution only when no overlapping mutation makes attribution ambiguous;
- overlapping overlapping mutations are retained as evidence and classified `ambiguous`/`unknown`;
- human saves and independent native tool writes remain separate host facts;
- branch changes invalidate command ownership baselines and require explicit conservative classification.

## 12. Cancellation and recovery

### 12.1 One execution

- Send cancellation to the direct process group or shell job identified by the execution engine.
- Do not use broad process-name/pattern kill.
- A cancel timeout escalates from shell/job cancellation to process-group termination only within the session's owned process tree.
- Unrelated sessions remain alive.

### 12.2 Session

- Stop the active foreground execution.
- Drain or reject pending commands in an ordered batch.
- Send shell close/reset signal.
- Mark the shell and all live children according to terminal protocol evidence.

### 12.3 Agent lifecycle

- Pause: command remains but notifications are queued.
- Stop: owned active commands are cancelled and conversation-owned sessions remain explicit.
- Continue: only a new explicit turn resumes agent work; command completion queue is consumed.
- Closure: cancel conversation-owned live executions and persist terminal/lost records.

### 12.4 Restart

Before host restart, live process state is not promised durable. At startup:

- mark active executions `lost` or `unknown`, not complete;
- retain command, session and partial evidence records;
- mark sessions closed/reset-required;
- do not resend the command;
- allow explicit session reset.

## 13. Shared files and parallel ownership

### 13.1 Workstream A: Local Copilot

Core execution architecture:

- new `src/extension/command/managed-execution.ts`
- new `src/extension/command/session-manager.ts`
- new `src/extension/command/shell-transport.ts`
- new `src/extension/command/child-process-transport.ts`
- new `src/extension/command/transport-protocol.ts`
- new `src/extension/command/execution-registry.ts`
- new `src/extension/command/batch-coordinator.ts`
- new `src/test/standalone/managed-command-engine.standalone.ts`
- new `src/test/standalone/managed-command-sessions.standalone.ts`
- new `src/test/standalone/managed-command-batches.standalone.ts`
- focused integration tests may use `src/test/suite/chat-edit.test.ts` only through integration ownership.

### 13.2 Workstream B: Moriarty

Supporting infrastructure:

- new `src/extension/command/evidence-adapter.ts`
- new `src/extension/command/command-policy.ts`
- new `src/extension/command/result-projector.ts`
- new `src/extension/command/config.ts`
- new `src/extension/command/completion-delivery.ts`
- new `src/test/standalone/managed-command-policy.standalone.ts`
- new `src/test/standalone/managed-command-evidence.standalone.ts`
- new `src/test/standalone/managed-command-results.standalone.ts`
- new `src/test/standalone/managed-command-config.standalone.ts`

Workstream B must consume deterministic mock `ExecutionLifecycleEvent` fixtures and must not require Workstream A to start.

### 13.3 Integration workstream

Shared files requiring integration ownership:

- `src/extension/tools/workspace.ts`
- `src/extension/chat/tool-sinks.ts`
- `src/extension/chat/index.ts`
- `src/extension/chat/tool-evidence.ts`
- `src/extension/chat/operation-lifecycle.ts`
- `src/extension/terminal/history.ts`
- `src/extension/chat/command-snapshot.ts`
- `src/extension/git/ownership.ts`
- `src/extension/todos/repository.ts`
- `src/extension/todos/evidence-store.ts`
- `src/extension/todos/evidence-access.ts`
- `src/common/types.ts`
- `src/common/messaging/protocol.ts`
- `src/webview/live-operation-status.tsx`
- `src/webview/typing-indicator.tsx`
- `resources/prompts/chat-base.default.md`
- `package.json`
- relevant test harness configured files under `.vscode-test.js`

No implementation branch should edit these shared files concurrently. Integration pulls both branches and is the only owner of the final shared-file batch.

## 14. Implementation stages

### Stage 1: core execution contracts

Dependencies: approved baseline and shared interfaces.
Owner: Workstream A.

1. Add the execution/session/batch interfaces in a shared definitions location.
2. Implement registry and lifecycle state transitions.
3. Implement deterministic mock-event tests.
4. Freeze no-output, nonzero exit and unknown-state behavior.

Acceptance:
- no live transition bypasses the registry;
- every record has a stable execution ID;
- terminal states are immutable.
- waiting and output reads do not return database/evidence state from the engine.

### Stage 2: persistent shell transport

Dependencies: Stage 1.
Owner: Workstream A.

1. Implement persistent shell spawn and initialization.
2. Implement private command boundary protocol.
3. Capture separate streams.
4. Capture cwd and shell termination.
5. Implement reset and close.

Acceptance:
- three consecutive commands have distinct IDs and streams;
- `cd` and export persist;
- exit codes differ correctly;
- shell crash is `lost`/`unknown`, never guessed success.

### Stage 3: cancellation, timeout and sessions

Dependencies: Stages 1–2.
Owner: Workstream A.

1. Implement per-execution cancellation.
2. Implement process-group termination.
3. Implement timeout and shell close.
4. Implement session registry limits and concurrent sessions.

Acceptance:
- canceling one session/execution leaves independent sessions running;
- no unrelated process can be killed;
- all owned descendants are reaped or marked unresolved.

### Stage 4: evidence and command results

Dependencies: Stage 1; existing evidence-store contract.
Owner: Workstream B.

1. Adapt execution events into existing evidence-store calls.
2. Preserve invocation, session, batch and execution identity.
3. Project sparse model-facing output.
4. Add output range/retrieval adapters.

Acceptance:
- complete output remains queryable without rerun;
- partial and evicted retention is explicit;
- mock events produce identical evidence records to the defined fixtures.

### Stage 5: policy and configuration

Dependencies: Stage 4.
Owner: Workstream B.

1. Implement native-tool preference rules.
2. Implement soft refusal output.
3. Implement project configuration and hot reload.
4. Implement session limits and concurrency mutation mode.

Acceptance:
- clear native operations are soft-refused only in enforce/recommend mode;
- legitimate shell pipelines are not silently rewritten;
- no policy result invents execution.

### Stage 6: notification and batch support

Dependencies: Stages 2–5.
Owner: Workstream B for delivery projection; Workstream A for batch transport.

1. Implement ordered batch execution.
2. Implement per-execution notification queue.
3. Integrate chat pause/stop/continue/close hooks.
4. Integrate unified live operation status.
5. Generalize the existing inter-step steering callback to drain typed user-steering and host-event inputs separately.
6. Implement event/delivery IDs, acknowledgement and duplicate suppression.
7. Implement event-driven `wait` for one, any or all execution IDs.
8. Distinguish wait timeout from command timeout and reject sleep/poll-loop guidance.

Acceptance:
- completion remains retained outside an active response;
- command completion does not complete chat task completion;
- stop cancels only conversation-owned executions.

### Stage 7: integration

Dependencies: Stages 1–6.
Owner: Integration workstream.

1. Rewire native `run_command` registration.
2. Preserve legacy foreground behavior.
3. Add session/status/native dispatch arguments.
4. Integrate authorization and snapshot/ownership hooks.
5. Add terminal presentation.
6. Execute compatibility and end-to-end gates.

Acceptance:
- legacy `{"command":"..."}` remains functional;
- new operations are testable and separate;
- no shared-file overlap was introduced during implementation.

## 15. Test strategy

Use the Moriarty harness, its isolated scratch roots and the smallest applicable target command.

### 15.1 Standalone tests

Add deterministic tests for:

- lifecycle state transitions;
- three persistent commands;
- separate stdout/stderr;
- exit zero, nonzero, signal and timeout;
- shell state;
- shell crash and reset;
- one-session serialization;
- concurrent sessions;
- cancellation isolation;
- batch stop/continue;
- evidence projection;
- mock completion notification;
- host-event ordering and duplicate suppression;
- wait for one/any/all executions;
- wait timeout versus command timeout;
- paused/stopped/closed completion behavior;
- user steering versus host event attribution;
- event acknowledgement and window-reload replay;
- policy soft refusal;
- authorization/denial;
- ownership ambiguity;
- conversation isolation;
- window reload lost-state records;
- result truncation and retrieval.

### 15.2 Real subprocess tests

Use temp directories and real processes for:

- `printf` stdout, stderr and mixed writes;
- invalid UTF-8/binary output;
- 1 MB output and configured truncation;
- `cd` and `export`;
- shell `exit`;
- signal and timeout;
- process spawning and child cleanup;
- detached background classification;
- large output arriving after completion;
- shell failure and reset;
- interactive timeout/cancel;
- platform-specific process-group behavior.

### 15.3 Temporary-repository tests

Use real Git repositories to verify:

- before/after snapshots;
- branch-change invalidation;
- overlapping mutation ambiguity;
- human save separation;
- separate conversation ownership;
- mutation concurrency restrictions;
- no cross-execution change attribution.

### 15.4 VS Code integration tests

Target relevant suites through:

- `npm test -- --file=<test-file>`;
- `npm test -- --grep=<pattern>`;
- standalone `npm run test:sqlite`;
- harness status `npm run test:status --`.

Cover native dispatch, terminal presentation, chat stop/pause/continuation, live status, evidence lookup and legacy compatibility.

Do not duplicate the independent comprehensive test repair assignment. Work only in the named run-command integration and focused command/evidence files.

## 16. Acceptance criteria

### 16.1 Functional minimum

- `run_command({"command":"..."})` remains a valid foreground call.
- A persistent session retains cwd and exported shell state.
- Each actual command has independent execution ID and evidence.
- Exit 0 and nonzero are exact.
- stdout and stderr do not get silently merged in pipe mode.
- large output remains retrievable without rerun.
- cancellation is execution/session scoped.
- host stop/pause/close behavior is explicit.
- command policy produces honest refusal or execution.
- completion events use typed host-event delivery and never masquerade as user steering;
- events arriving during inference/tool execution are delivered once at the next step boundary;
- an event-driven wait supports one, any or all executions;
- wait timeout is distinct from command timeout;
- paused/stopped/idle agents are not auto-resumed by command completion.
- pending host events are delivered before provider step zero of a resumed turn;
- late descendant writes and inherited descriptors cannot cross command-boundary ownership.
- cancellation/failure before process start produces a completion event without fabricated start or duration fields;
- output chunks include authoritative per-stream byte offsets;
- evidence storage completeness is never owned or inferred by the execution engine;
- notifications occur only after evidence finalization and evidence refs are available.

### 16.2 Experimental concurrency minimum

- at least two sessions can run foreground commands simultaneously;
- independent sessions have independent cwd/env and output;
- cancelling session A does not stop session B;
- separate session records survive reuse;
- session limits are enforced;
- mutating concurrent operations are serialized or refused by the default policy;
- default configuration permits one implicit session and enables four concurrent sessions when experimental concurrency is enabled;
- session limits are project/conversation/security-context scoped and configurable;
- Linux is the initial fully supported process-management platform;
- UI reports session/execution identity and elapsed state;
- no stream or ownership cross-attribution occurs.

## 17. Migration and compatibility

- Keep existing `CommandSink` and `CommandOutcome` as compatibility types during integration.
- Adapt existing tool formatting only after the managed result is available.
- Preserve `stoppedByUser`, terminal, stdout/stderr and timeout fields where existing consumers use them.
- Add managed fields as optional initially, but never allow an unknown exit code to present as success.
- Existing TerminalHistory remains live presentation data and is not elevated to evidence authority.
- Existing database schema already has the required execution fields; any additive command/session index or event belongs to the integration workstream and requires schema review.
- No project database migration is required by Stage 0.

## 18. Merge order and integration checkpoints

1. Review and approve this plan on `run-command`.
2. Create `run-command-engine` from `run-command` baseline.
3. Create `run-command-services` from the same `run-command` baseline.
4. Workstream A and B implement only their owned files.
5. Integration checkpoint 1: merge Workstream B first or share mock fixtures, then verify evidence interfaces with mock A events.
6. Integration checkpoint 2: merge Workstream A, preserving A's independent engine tests.
7. Integration checkpoint 3: integration workstream merges shared files once, rewires dispatch and chat lifecycle.
8. Run focused standalone, evidence and integration gates.
9. Run full accepted harness gate as conditions permit.
10. Merge integrated result into `run-command`; do not merge `run-command` into `week49` or `main` unless separately approved.

The integration branch is the only branch that owns shared-file conflict resolution.

## 19. Known risks

1. VS Code shell integration is not guaranteed by shell or setting.
2. Marker-based shell protocols can have spoofing and escaping failures.
3. Persistent shell state creates stale cwd/env and unexpected `exit` failures.
4. Pipes lose terminal semantics.
5. PTYs merge streams.
6. Interactive processes are poorly supported by pipes.
7. Linux is the initial fully supported process-management target. macOS/Windows have no full process-group/terminal guarantee in this implementation and require explicit platform adaptation.
8. Concurrent file snapshots cannot prove ownership for overlapping mutations.
9. Host restart cannot recover live process state.
10. Background children can outlive direct shell command completion.
11. Output buffering and storage limits can hide complete capture.
12. Secret-bearing output creates evidence/security/retention obligations.
13. Session sharing across conversation boundaries can leak state or approval.
14. Completion notification races can duplicate or lose continuation turns.
15. Existing terminal integration and evidence hooks are coupled to reply lifetime, requiring careful migration.

## 20. Deferred work

- sophisticated global scheduling;
- CPU/memory/I/O balancing;
- workload affinity optimization;
- terminal dashboard;
- dependency/workflow scheduler;
- fan-out/fan-in batch workflows;
- remote/container shell transports;
- SSH/Dev Container session semantics;
- full curses/interactive terminal protocol;
- persistent live processes across extension-host restarts;
- automatic policy translation.

## 21. Decision register

| Topic | Status | Decision or unresolved question |
|---|---|---|
| Persistent shell | established | required; host owns session, cwd, env and foreground occupancy |
| Separate stdout/stderr | established | required in pipe transport; PTY remains merged and explicit |
| Concurrent sessions | established | required initial implementation, experimental and configurable |
| Default operation | established | one implicit project session |
| Experimental session default | established | four sessions when concurrency is enabled; configurable |
| Session scope | established | project, conversation and security-context scoped |
| Transport | proposed | pipe-backed persistent shell with private machine protocol |
| VS Code shell integration | established | presentation/fallback only; not authoritative for separate streams |
| Command boundaries | established | never prompt text or stdout markers |
| Evidence database | established | existing unified project database only |
| Structured result | established | existing evidence capture/result contracts reused |
| Batch semantics | proposed | ordered, each command separate execution |
| Mutation concurrency | established | default serialize mutating jobs; arbitrary shell mutation is never inferred from model claims or static text alone |
| Interactive commands | proposed | conservative support/refusal; no full TTY promise initially |
| Restart recovery | established | no live process guarantee; mark lost/unknown |
| Native preference | established | configurable, soft refusal only when unambiguous |
| Shell protocol format | unresolved | review shell wrappers and marker design in implementation |
| Linux process management | established | initial fully supported target |
| macOS/Windows process management | established limitation | no full process-group or terminal guarantee unless separately implemented |
| Background child tracking | unresolved | direct process vs full descendant support |
| Conversation/session sharing | unresolved | default one session per conversation/project; cross-conversation reuse deferred |
| Session limits | unresolved | maintainer chooses exact project/host defaults |

## 22. Fresh-agent handoff checklist

A fresh agent should:

1. verify `run-command` and HEAD baseline;
2. read this plan and the companion design;
3. branch only for the assigned workstream;
4. implement only owned files;
5. use shared interface names exactly;
6. use mock execution events for independent service work;
7. run the smallest named harness test;
8. add focused real subprocess tests for engine work;
9. leave shared-file integration to the integration workstream;
10. stop at Stage 0/implementation branch checkpoint until reviewed.
