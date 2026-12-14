# Moriarty UI Framework - Event Infrastructure Discovery

Status: read-only architectural discovery
Scope: existing synchronized `interface-overhaul` baseline
Implementation status: no production source changes made for this discovery

## 1. Executive summary

Moriarty does not currently have one centralized internal event bus. It has several partially centralized mechanisms with different responsibilities:

- **Presentation messaging:** `ExtensionBridge` and `WebviewBridge` provide a named, correlated extension-host/webview channel.
- **Live observation:** the singleton `LiveObservationHub` receives selected presentation events through `ExtensionBridge.emit()`, coalesces journals and records replay data.
- **Execution lifecycle:** `ExecutionRegistry` and `ManagedExecutionEngine` maintain managed-command state, chunks and lifecycle listeners.
- **Operation lifecycle:** `OperationLifecycle` uses `AsyncLocalStorage`, an `AbortController` and nested-run depth to correlate agent work.
- **Generation lifecycle:** `GenerationTracker` centrally tracks active model runs and stop broadcasts.
- **Inference progress:** `InferenceProgressTracker` consolidates provider-independent phase, prompt, reasoning, output and tool-call progress.
- **Tool timeline:** `ToolSteps` consolidates preparation, execution, approval, output, failure and completion into presentation rows.
- **Persistent facts:** TODO, evidence, edit operations, Git transactions and conversations use SQLite, files or VS Code/extension state as authoritative stores.
- **Diagnostic infrastructure:** inference trace JSON, diagnostic JSONL, the Twinny output channel and metrics are parallel observability systems.
- **Transport events:** provider HTTP/SSE, MCP stdio, subprocess/FIFO I/O and VS Code source events use callbacks or async iterables rather than a shared domain bus.

The existing Agent Bench tap is downstream of presentation emission. It does not process upstream model/tool facts and does not observe every event in the system. It is therefore useful as a recording and replay mechanism, but not sufficient to become Widget Zero.

The best likely migration is incremental:

1. Introduce canonical internal facts in or above the existing execution services.
2. Keep `ExtensionBridge.emit()` as a compatibility presentation adapter.
3. Generalize `LiveObservationHub` or replace it behind a presentation-independent processing contract.
4. Make the Agent Bench consume the generalized stream while retaining its current replay/synthetic data separation.
5. Add specialized widgets later without moving execution control into display ports.

## 2. Existing infrastructure inventory

### 2.1 Extension-host and webview messaging

**`ExtensionBridge`**

- Path: `src/extension/messaging/bridge.ts:43-163`
- One handler map and one `onDidReceiveMessage` subscription per webview.
- `emit()` publishes data to `LiveObservationHub` and then posts it to the webview.
- `emitObserved()` delivers to a webview without publishing back into the journal.
- Request replies are correlated by message ID.
- The bridge also has payload trace diagnostics.

**`WebviewBridge`**

- Path: `src/webview/messaging/bridge.ts:34-127`
- One module singleton and one `window.addEventListener("message")`.
- Named listener sets replace per-component global listeners.
- `request()` provides timeout and correlation IDs.
- It is presentation-side, not a shared host execution bus.

**Protocol**

- Path: `src/common/messaging/protocol.ts`
- Event names are centralized in `src/common/constants/events.ts:8-108`.
- Server and client payload types are compile-time checked in `protocol.ts`.
- This protocol is presentation-oriented: chat messages, tool step views, TODO snapshots, search reports and UI Lab fixtures.

### 2.2 Live observation and replay

**Singleton**

- Path: `src/extension/live-observation-hub.ts:1-3`
- `liveObservationHub` is one process-wide singleton.

**`LiveObservationHub`**

- Path: `src/extension/live-observation.ts:212-860`
- Retains three separate views:
  - filtered journal;
  - unfiltered journal;
  - replay event list.
- Filters:
  - filtered journal default 200 entries;
  - unfiltered journal default 2,000 entries;
  - replay default 2,000 events.
- Replay persistence uses `twinny.uiLabReplayV1` in VS Code global state.
- Replay deduplication uses complete-payload equality.
- Replay text streams become `delta`, `event` or periodic `checkpoint` every 25 sequences.
- Stream identity is synthesized from event type plus operation/request/round/id fields.
- Lifecycle is inferred from event name: loading is start, stop is end, completion/tool/TODO are boundary, all others update.

**Observation coverage**

The allowlist is at `src/extension/live-observation.ts:44-55`:

- `twinny-add-message`
- `twinny-on-completion`
- `twinny-on-loading`
- `twinny-inference-progress`
- `twinny-on-reasoning`
- `twinny-stop-generation`
- `twinny-tool-steps`
- `twinny-reply-steps`
- `twinny.todo.changed`
- `twinny-notification`

### 2.3 Generation and operation lifecycle

**`GenerationTracker`**

- Path: `src/extension/generations.ts:36-107`
- Tracks all active model runs and stop subscriptions.
- Uses direct listener sets rather than an event bus.
- Stop broadcasts abort active runs and inform chat/inline-edit owners.

**`OperationLifecycle`**

- Path: `src/extension/chat/operation-lifecycle.ts:23-119`
- Uses `AsyncLocalStorage<Operation>` to correlate nested work.
- Assigns `op-*` IDs.
- Supports cancellation and terminal completed/failed/cancelled announcements.
- Reannounces active operations to newly connected webviews.

**`ChatGeneration`**

- Path: `src/extension/chat/generation.ts:114-453`
- Owns one chat request, provider trace, progress tracker, reasoning and completion emission.
- Uses direct `_bridge.emit()` calls for loading, reasoning, completion and add-message events.
- Reasoning emits are throttled to 50 ms; forced emission occurs at stream end.
- Completion emits are similarly throttled and held back in evidence-gated replies.

**`InferenceProgressTracker`**

- Path: `src/extension/inference/progress.ts:91-300`
- Maintains phase, elapsed/confirmed progress, prompt counters, reasoning/output/tool-call counters and stall/telemetry state.
- Validates and normalizes prompt progress before reporting it.
- Maintains tool-call preparations and provider communication time.

### 2.4 Inference adapters and streaming

**Inference provider boundary**

- Path: `src/extension/inference/types.ts:237`
- `InferenceClient.chat()` returns `AsyncIterable<ChatChunk>`.
- The registry wraps provider adapters and inference trace creation:
  - `src/extension/inference/registry.ts:178-195`

**JSON/HTTP stream**

- Path: `src/extension/inference/adapters/json-stream.ts`
- Parses JSON lines/SSE, yields parsed objects, applies abortable reads and records HTTP attempt metadata.
- Uses `fetch()`, `ReadableStream`, async iteration and `AbortController`.

**Responses/SSE stream**

- Path: `src/extension/inference/adapters/responses-stream.ts:24-58`
- Parses OpenAI Responses API SSE blocks and yields typed events.

**Inference trace**

- Path: `src/extension/inference/trace.ts:36-220`
- Creates operation, request and attempt IDs.
- Writes structured inference events to the logger.
- Tracks HTTP headers/task IDs, first response, terminal state and retry decisions.

No separate domain event bus subscribes to these streams. Consumers receive async iterator values directly.

### 2.5 Tool calls

**Tool loop**

- Path: `src/extension/tools/loop.ts`
- Handles native/text tool calling, argument parsing, context budgeting, retries and execution.
- `ToolStep` has stable invocation ID, step index, mode, name, args, parse error, output, integrity, observation ID and failure state:
  - `src/extension/tools/loop.ts:228-251`
- Direct callbacks include:
  - `onToolStart`
  - `onStep`
  - `onToolResult`
  - `onRequestCounted`
  - `onContext`
  - `onBudget`
  - `onProgress`
  - request/retry/fallback hooks.

**Tool argument boundary**

- Path: `src/extension/tools/arguments.ts`
- Preserves JSON types and distinguishes absent, null and false/zero/empty values.
- Refuses malformed arguments rather than coercing them.
- Records raw and normalized representations in diagnostic data.

**Tool timeline**

- Path: `src/extension/chat/tool-steps.ts:33-335`
- Stores prepared/running/waiting/done/failed/skipped/stopped states.
- Caps displayed args at 2,000 characters and outputs at 100,000 characters.
- Live command tail updates are capped and throttled every 250 ms.
- Emits the whole step array to the chat bridge on every meaningful signature change.

**Authorizations**

- Path: `src/extension/tools/operation-authorization.ts:145-218`
- `OperationAuthorization` is an in-process WeakSet-backed capability tied to host, exact targets and call/operation IDs.
- Claims are spent before mutation/execution.
- Git operations have separate authorization request types.

### 2.6 Managed commands

**Execution engine**

- Path: `src/extension/command/managed-execution.ts:46-193`
- Applies command policy, resolves the session, creates execution IDs and dispatches the process.
- Retains state, captured byte counts and lifecycle records.

**Execution registry**

- Path: `src/extension/command/execution-registry.ts:11-119`
- Holds execution records and stdout/stderr/terminal chunks.
- Supports terminal-state immutability and a listener set.
- Assigns lifecycle and chunk sequences.

**Persistent shell transport**

- Path: `src/extension/command/child-process-transport.ts:80-180`
- Owns persistent shell stdin/stdout/stderr, control protocol, FIFOs, capture files and process identity verification.
- Incremental stdout/stderr arrives through transport callbacks.

**Evidence adapter**

- Path: `src/extension/command/evidence-adapter.ts:224-255`
- Converts lifecycle/output events into command evidence records.
- Checks out-of-order lifecycle sequences and storage state.

**Completion delivery**

- Path: `src/extension/command/completion-delivery.ts:63-182`
- Persists host events, separates host/user queues and supports queued/offered/delivered/acknowledged/expired states.
- Acknowledge occurs only after provider delivery, not webview receipt.

### 2.7 File operations and edits

**Line edit**

- Path: `src/extension/edit/line-edit.ts`
- Uses VS Code `WorkspaceEdit`, document versions, content hashes, save verification and one undoable transaction.
- Captures buffer/disk state and save-time transformations.

**Inline edit**

- Path: `src/extension/edit/service.ts:170-220`
- Uses a VS Code `EventEmitter<void>` for pending-edit state.
- Applies streamed model diffs and tracks accept/reject/undo behavior.

**Chat tool sinks**

- Path: `src/extension/chat/tool-sinks.ts`
- Dispatches native file, command, search, edit and language-server operations.
- Captures preconditions, postconditions, save outcomes, changed spans and edit recovery.

**Workspace index**

- Path: `src/workspace-index` and `src/extension/workspace-index/index.ts:219-275`
- Uses VS Code document save/change/close/rename events.
- Has its own source-event listeners, emitter and SQLite/index state.

### 2.8 Evidence, TODO and context

**Evidence store**

- Path: `src/extension/todos/evidence-store.ts:38-160`
- Content-addressed byte objects and invocation/outcome/stream records.
- Preserves raw args, execution facts, stdout/stderr, terminal and payload bytes before fitting.
- Reports complete, partial, evicted, unknown and storage-error states.

**TODO repository**

- Path: `src/extension/todos/repository.ts`
- SQLite-backed hierarchical TODO state, revisions, status transitions and source/evidence links.
- Produces `TodoListSnapshot` and emits it through `twinny.todo.changed`.

**Context**

- Path: `src/extension/tools/budget.ts:34-112`
- Plans context capacity, reserved output, margin, prompt limit and per-result character budget.
- `ContextDiagnostics` records estimated usage, trim/omit/cut counts and exhaustion.
- `src/extension/chat/index.ts:1926-1934` retains live and provider-confirmed usage in memory.

**Workspace context search**

- Path: `src/extension/chat/context.ts:131-218`
- Reports search stage, query, threshold, hits and near misses through `twinny-workspace-search`.

### 2.9 Git

**Git service**

- Path: `src/extension/git/service.ts`
- Directly executes `git` with argument arrays, pinned environment/formatting and bounded reads.
- Owns typed prepare/commit/push/recover/create/switch operations and transaction reconciliation.
- Authorization and task/workflow policy are checked before mutation.

**Git policy and transactions**

- Paths: `src/extension/git/policy.ts`, `src/extension/git/transaction.ts`
- Persisted state includes expected refs, staged state, commit/push records and reconciliation facts.

### 2.10 Other service mechanisms

- VS Code `onDidChangeConfiguration`, `onDidSaveTextDocument`, `onDidChangeTextDocument`, `onDidRenameFiles`, selection and visible-editor events.
- Provider credential `SecretStorage.onDidChange`.
- MCP stdio JSON-RPC request/pending maps and notifications:
  - `src/extension/tools/mcp/stdio.ts:66-145`.
- Gateway peer registry extends Node `EventEmitter`:
  - `src/gateway/peers.ts:147-515`.
- P2P runtime exposes device/host change callbacks.
- Team/embedding/search providers expose direct callback or request/reply boundaries.

## 3. Available information inventory

### 3.1 Internally available, not necessarily visible

| Category | Internal availability | Where | Current exposure |
|---|---|---|---|
| Request preparation | Full prompt/messages, tool definitions, provider/model, context, flags | `ChatGeneration`, `ToolLoop`, prompt compiler, context builder | Partial/full trace; chat only sees presentation |
| Prefill | Prompt processed/total/cached/time/provider telemetry | `InferenceProgressTracker` | Inference progress event |
| Reasoning | Incremental text and round ID | `ChatChunk.reasoning`, `ChatGeneration.emitReasoning()` | Reasoning presentation event |
| Ordinary response | Incremental content | `ChatChunk.content`, `ChatGeneration.emitCompletion()` | Completion presentation event |
| Tool-call writing | Name, argument text, call ID, token/processing estimates | `ChatChunk.toolCallPreparations/toolCalls`, progress tracker | Preparing tool steps |
| Raw/parsed arguments | Raw native/text arguments, strict/lenient/ABE parse, normalized values | Tool loop diagnostic and call objects | Raw is diagnostic/presentation-truncated, not exported by Bench |
| Tool validation | Typed argument/error details | `tools/arguments.ts`, tool handlers | Tool step summary/output |
| Authorization | Exact path/git operation grants, access choices, destructive grants | authorization/preflight/destructive stores | Waiting approval presentation |
| Execution progress | Managed lifecycle, stdout/stderr chunks, process facts | ExecutionRegistry/transport/evidence | Not in Bench allowlist |
| Tool results | Raw result, integrity, observation ID, model-visible result | Tool loop/evidence | Truncated tool-step presentation |
| Managed command I/O | stdin writes, stdout/stderr bytes, terminal, process termination | transport, registry, evidence store | Not in ordinary presentation allowlist |
| File operations | Pre/post hashes, buffer/disk state, save outcome, undo/recovery | edit service/ledger/checkpoints | Tool step/change records |
| Evidence | Observations, byte blobs, validity, gaps, refs | evidence store/TODO repository | Some tool/evidence presentation |
| Context | Capacity, estimated count, server count, trimming/omission | budget/context usage | Composer bar/progress/log |
| Agent lifecycle | Nested operation, pause/resume/cancel, terminal | OperationLifecycle | Stop/loading presentation |
| Host events | Completion/output available/queued/delivered/acknowledged | CompletionDelivery/SQLite | Primarily model continuation |
| Git | Read/write/commit/push/reconcile facts and ownership | Git service/transaction/ownership | Git status/tool summaries |
| TODO | Hierarchy, status, verification, evidence, revisions | TODO repository | TODO snapshot event |
| Workspace index | File discovery, dirty state, index state, source events | WorkspaceIndex | Status/context |
| Notifications | Operation approval/terminal desktop/external notifications | OperationNotifier | Desktop/external side effects |
| Logging | Inference trace, diagnostic JSONL, output channel | inference trace/diagnostics/logger | Trace settings/VS Code log |

### 3.2 Requiring new instrumentation

- A canonical upstream event stream independent of presentation events.
- Complete raw tool argument provenance across text/native/ABE stages in one stable lifecycle object.
- One correlation key joining HTTP attempt, model request, tool call, execution, evidence and host event.
- Browser/frame/long-task/layout measurements are not present.
- A view-independent queue with retained ordering and backpressure.
- Consumer timing/slow-consumer telemetry.
- Unified evidence for provider handoff/compaction context transitions.
- Cumulative versus incremental stream measurements at the UI boundary.

## 4. Representative operation traces

### 4.1 Inference request: prefill, reasoning and response

```text
ChatIndex/tool loop
  -> provider resolution
  -> createInferenceTrace(operation/request/attempt)
  -> InferenceClient.chat(..., AbortSignal)
  -> HTTP/SSE async iterable
  -> ChatChunk promptProgress/reasoning/toolCalls/content/usage
  -> InferenceProgressTracker
  -> ChatGeneration or ToolLoop callback
  -> ChatGeneration throttled _bridge.emit()
  -> ExtensionBridge.emit()
       |-> LiveObservationHub.publish()
       |-> webview.postMessage()
  -> Chat webview state
  -> conversation storage at final add/present
```

Evidence:

- Operation/request IDs: `src/extension/inference/trace.ts:36-57`
- Progress model: `src/extension/inference/progress.ts:35-79`
- Async stream consumption: `src/extension/chat/generation.ts:288-376`
- Presentation emission: `src/extension/chat/generation.ts:264-285`
- Bridge tap: `src/extension/messaging/bridge.ts:85-131`

Transformations:

- Preflight counters become signed, validated progress snapshots.
- Reasoning chunks are accumulated in pending text and emitted at 50 ms or final force.
- Completion content is accumulated and emitted in 50 ms windows or at final force.
- Text is ultimately presented and persisted as a completed assistant message.
- Progress payload signatures suppress duplicate presentation updates.

### 4.2 Streamed tool call

```text
Provider ChatChunk
 -> native toolCalls or text/ABE parser
 -> raw arguments + parsed arguments
 -> diagnostic tool call start
 -> onToolStart
 -> ToolSteps: preparing/running
 -> authorization/preflight
 -> WorkspaceTools/managed engine/edit/git/MCP sink
 -> raw ToolResult
 -> evidence/onToolResult
 -> per-result and context fitting
 -> model-visible sent result
 -> onStep
 -> ToolSteps done/failed/waiting
 -> twinnyToolSteps bridge event
 -> LiveObservationHub
 -> next model request
```

Evidence:

- Parsing and call construction: `src/extension/tools/loop.ts:1340-1450`
- Execution and result delivery: `src/extension/tools/loop.ts:1531-1595`
- Tool timeline emission: `src/extension/chat/tool-steps.ts:124-173`
- Diagnostic raw/parsed arguments: `src/extension/tools/loop.ts:1393-1419`
- Context fitting: `src/extension/tools/budget.ts:144-216`

Correlations:

- Tool invocation ID is `${step}.${callIndex}`.
- Tool call provider ID is separate.
- Operation ID comes from `OperationLifecycle`.
- Request ID comes from `InferenceTraceContext`.
- Evidence adds observation ID after result recording.
- These identities are not guaranteed to be present together in Agent Bench records.

### 4.3 Managed command with stdout/stderr

```text
Tool sink
 -> ManagedExecutionEngine.start
 -> policy/session/execution registry
 -> persistent shell transport
 -> stdout/stderr FIFO capture helpers
 -> onOutput
 -> OutputChunk(sequence, stream, byteOffset, bytes)
 -> ExecutionRegistry
 -> ExecutionLifecycleEvent
 -> EvidenceAdapter
 -> ProjectEvidenceStore
 -> CompletionDelivery host event
 -> inter-step provider input
 -> tool result/step completion
 -> chat/tool presentation
 -> LiveObservationHub only if ToolSteps or reply steps are emitted
```

Evidence:

- Engine start/I/O: `src/extension/command/managed-execution.ts:65-193`
- Lifecycle and chunks: `src/extension/command/execution-registry.ts:42-111`
- Transport: `src/extension/command/child-process-transport.ts:80-180`
- Delivery: `src/extension/command/completion-delivery.ts:93-162`

Incremental stdout/stderr exist internally, but the current Agent Bench allowlist does not include a managed-command lifecycle event. It only sees presentation tool-step updates where the chat sink emits them.

### 4.4 File editing

```text
Tool call
 -> argument and path validation
 -> access/precondition checks
 -> OperationAuthorization claim
 -> WorkspaceEdit or line-edit transaction
 -> document save
 -> content hash/readback
 -> edit ledger/recovery/evidence
 -> changed-span/result
 -> ToolStep finish
 -> model-visible result
 -> reply changes/undo state
```

Evidence:

- Authorization: `src/extension/tools/operation-authorization.ts:145-218`
- Workspace transaction/save: `src/extension/edit/line-edit.ts:141-180`
- Edit outcome types: `src/extension/edit/service.ts:58-82`
- Tool sinks: `src/extension/chat/tool-sinks.ts`

Raw pre/post document text is available in edit service state, but usually only hashes, bounded text and presentation summaries reach the conversation/tool view.

### 4.5 Context projection and pruning

```text
ChatContextBuilder / workspace search
 -> relevant context entries
 -> prompt compiler/context instructions
 -> ToolLoop context estimate
 -> context capacity and plan
 -> older/fresh result trimming
 -> onContext/onRequestCounted
 -> context usage store
 -> context bar and trace
 -> model request
```

Evidence:

- Capacity and plan: `src/extension/tools/budget.ts:34-112`
- Diagnostics and trimming: `src/extension/tools/loop.ts:1770-1805`
- Live usage: `src/extension/chat/index.ts:1926-1934`
- Workspace search report: `src/extension/chat/context.ts:196-218`

Context management is split across context acquisition, prompt compilation and tool-result budgeting. Ongoing context development will affect Widget Zero only if it publishes facts upstream of chat presentation.

### 4.6 Approval request and continuation/rejection

```text
Tool call reaches approval
 -> ToolSteps.approve()
 -> status changed to waiting
 -> TwinnyToolSteps emitted
 -> OperationNotifier emits approval-required
 -> webview user presses Run/Skip
 -> twinny-tool-approval
 -> ToolSteps resolves waiting promise
 -> command/edit proceeds or is skipped
 -> ToolStep finish
 -> terminal/continuation state
```

Evidence:

- Waiting promise and UI state: `src/extension/chat/tool-steps.ts:251-288`
- Approval notification: `src/extension/chat/index.ts:586-595`
- Protocol request: `src/common/messaging/protocol.ts:721-727`

Other approval mechanisms include outside-workspace access QuickPick, destructive-operation grants and Git policy/authorization. They are not one shared approval object.

## 5. Agent Bench observation and export coverage

### 5.1 Data path

```text
Producer calls ExtensionBridge.emit()
 -> LiveObservationHub.publish()
 -> redaction
 -> unfiltered journal
 -> replay recorder/delta/checkpoint
 -> filtered coalescing journal
 -> notify LiveObservationHub subscribers
 -> bridge.emitObserved()
 -> webview.postMessage()
```

Observation depends on producers using `ExtensionBridge.emit()`. It does not depend on an Agent Bench view remaining active. The singleton still receives events as long as a chat bridge emits them. Removing or recreating the Lab webview only changes delivery subscriptions.

### 5.2 Exact observable payloads

| Event | Payload | Meaning |
|---|---|---|
| `twinny-add-message` | `ChatCompletionMessage` | Added assistant/user message |
| `twinny-on-completion` | completion content, role, operation ID | Incremental assistant stream |
| `twinny-on-loading` | continuation count, operation ID | Operation/model turn start |
| `twinny-inference-progress` | operation/request ID plus progress snapshot | Phase, counters, stall/telemetry state |
| `twinny-on-reasoning` | round, text, operation ID | Incremental reasoning text |
| `twinny-stop-generation` | operation/outcome/cancel/pause fields | Terminal or paused lifecycle |
| `twinny-tool-steps` | complete bounded `ToolStepView[]` | Preparation/execution/approval/result |
| `twinny-reply-steps` | late/reply tool steps | Late review or reply-side tool rows |
| `twinny.todo.changed` | complete TODO snapshot | Hierarchy/status snapshot |
| `twinny-notification` | presentation string | Visible warning/error notice |

Payload contracts:

- Server event definitions: `src/common/messaging/protocol.ts:835-874`
- Live observation entry/update types: `src/common/messaging/protocol.ts:133-171`

### 5.3 Missing or indirect events

The following bypass the Bench allowlist even though they are meaningful:

- Inference HTTP attempt headers, task IDs, retries and first-byte timing.
- Raw provider streams and malformed stream lines.
- Native tool argument repair raw/parsed details.
- Managed command lifecycle and stdout/stderr chunks.
- Evidence byte captures, storage gaps and finalization.
- Context trim/omission details unless they reach a separately emitted presentation event.
- Git transaction, ownership and reconciliation facts.
- File edit pre/post digests and recovery operations, unless summarized in tool presentation.
- Workspace index source validity changes.
- Approval decisions beyond the tool step snapshot.
- Desktop/external notification execution.
- Diagnostic JSONL and Twinny output channel records.
- P2P, provider configuration, team and gateway state.

### 5.4 Journals

**Filtered journal**

- Default limit 200.
- Coalesces exact duplicates within 1,000 ms.
- Coalesces cumulative reasoning/completion/progress within 250 ms.
- Preserves bounded text-change/patch update metadata.
- Priority is reserved for lifecycle/tool/warning observations; reasoning/progress are evictable first.

**Unfiltered journal**

- Default limit 2,000.
- Stores one entry per presentation event.
- Also receives redacted payloads.

**Replay**

- Default 2,000 events.
- Uses 25-event full checkpoints.
- Uses text changes and object patches to reconstruct cumulative presentation.
- Persisted to global state after a 500 ms debounce.
- Import/export redacts credentials again.

### 5.5 Export coverage

Live export:

- Path: `src/extension/live-observation.ts:357-392`
- Includes metadata, retention counts, counts by event type and replay events.
- Excludes filtered/unfiltered journal update metadata.
- Excludes host service facts not represented in replay events.
- Excludes raw ToolLoop arguments/results and managed command chunks.
- Includes redacted replay payloads and replay patches.

Synthetic export:

- Path: `src/extension/synthetic-workload.ts:257-314`
- Includes seed, profile and complete synthetic configuration.
- Includes event count, generated payload and synthetic source identity.
- Preserves 10,000 events and 2 MB payload scenarios.

Imported synthetic recordings remain synthetic through `UiLabReplayFixture.source` and `syntheticGeneration`; ordinary replay imports synthetic fixtures into the synthetic interface.

### 5.6 Lost or transformed information

- `ToolSteps` truncates arguments at 2,000 characters and results at 100,000 characters before Live Observation receives them.
- Live snapshots can reconstruct complete text but cannot restore removed raw provider fields.
- Deduplication removes exact repeated presentation events.
- Journal eviction removes old entries.
- Replay evicts old events after 2,000.
- Credential and secret redaction removes sensitive values.
- Replay object patches preserve only changed keys, not all intermediate states.
- Stream identity can be inferred but is not an upstream stable event identity.
- Managed command I/O is not represented unless it was copied into a tool result/presentation step.
- Replay timing is based on host `Date.now()` observation time, not browser frame or consumer processing time.

## 6. Reusable components

| Component | Reusable contribution | Dependencies/limitations | Suitability |
|---|---|---|---|
| `OperationLifecycle` | Stable outer operation ID, cancellation, nesting, terminal state | Chat callbacks and operation-notifier integration | Good, extract generic run scope |
| `InferenceTraceContext` | Operation/request/attempt IDs | Direct logger and provider transport | Good identity seed |
| `InferenceProgressTracker` | Phase and throughput/stall snapshots | Pure provider-independent state | High |
| `GenerationTracker` | Active-run set and stop fan-out | Chat/edit model runs | Moderate |
| `ToolLoop` | Canonical tool-call preparation/execution/result facts | Chat context and presentation callbacks | High after adding upstream facts |
| `ToolSteps` | User-facing tool lifecycle consolidation | Presentation-truncated view | Reuse presentation projection only |
| `ExecutionRegistry` | Execution records, chunks, lifecycle, ordering | Managed-command domain | High for command object source |
| `ExecutionLifecycleEvent` | Typed lifecycle/sequence facts | Managed command contract | High |
| `CompletedDelivery` | Typed host events and durable delivery semantics | SQLite evidence/TODO system | High for host event objects |
| `EvidenceStore` | Immutable bytes and validity/gaps | SQLite/file storage | High |
| `TodoRepository` | Hierarchical durable object state | TODO SQL schema | High for widget zero TODO objects |
| `ContextUsageStore`/budget | Context capacity/pruning facts | Tool loop/chat | High |
| `LiveObservationHub` | Redaction, coalescing, replay, synthetic separation | Presentation allowlist and event names | Reuse recording/replay, not upstream state |
| `ExtensionBridge` | Correlation and webview transport | VS Code webview | Compatibility adapter |
| `diagnosticEvent` | Ordered JSONL diagnostic data | Settings and file queue | Parallel trace, not live authority |
| `WorkspaceIndex` | Source validity/change events | VS Code document/file watchers | High source-domain subscriber |
| `OperationAuthorization` | Capability/lifecycle identity | In-process WeakSet | Reusable authorization fact but process-specific |
| Synthetic workload generator | Seeded deterministic fixtures | Replay event contract | Direct benchmark source |

## 7. Performance and isolation findings

### 7.1 Execution/display isolation

- `ExtensionBridge.emit()` calls `liveObservationHub.publish()` synchronously before `postMessage()`.
- `LiveObservationHub.publish()` performs JSON serialization, redaction, replay updates and observer delivery synchronously.
- `postMessage()` is asynchronous delivery, but `publish()` work occurs on the producer/execution call path.
- `LiveObservationHub` publishing does not await webview listeners or DOM work.
- DOM/render cost is outside the host execution path but repeated `ToolSteps.send()` whole-array serialization can be expensive.
- Agent Bench maximum throughput and replay timers are webview timers only; they do not dispatch host execution.

Display ports therefore cannot directly delay model/tool execution through a promise, but synchronous host-side observation/copy/redaction work can still influence latency.

### 7.2 Copying and serialization

- `completePayloadFor()` copies object state and stores prior payloads.
- Replay stores full/patch/delta representations.
- Filtered/unfiltered journals duplicate retained payloads.
- Tool steps send a whole array on signature changes.
- `ToolSteps` summary and output are bounded but `ToolSteps` state itself retains the bounded presentation copy.
- Evidence and TODO stores duplicate facts in presentation and authoritative records.
- Provider and chat traces log/redact separately.

### 7.3 Cumulative stream amplification

- Reasoning/completion text may be accumulated into a pending/complete string.
- `completePayloadFor()` combines prefixes or appends reasoning suffixes.
- Replay reconstructors maintain cumulative maps.
- Repetitive inference progress payloads are correlated and recorded.
- 10,000-event synthetic/replay work can multiply DOM and reconstruction work even though source event counts are bounded.

### 7.4 Ordering and concurrency

- `OperationLifecycle` and inference trace have stable request IDs.
- Managed execution events have per-execution sequences.
- Live Agent Bench replay sequences share one `_sequence` across both journal and replay.
- The host bridge listener iteration is synchronous for each observer.
- Unordered async providers/evidence writes are reconciled through completion and delivery contracts, not a global event order.
- Webview request correlation prevents response ambiguity but does not provide missed-event gap semantics for unsolicited events.

### 7.5 Reconnection

- `OperationLifecycle.reannounce()` reannounces active operations.
- `LiveObservationHub.subscribe()` replays the filtered journal snapshot to a newly subscribed bridge.
- Replay persists independently.
- Synthetic fixtures and presentation state are retained in host/local state.
- Full conversation restoration remains a separate conversation store/hydration path.

### 7.6 Sensitive data

- `LiveObservationHub` applies `redactLiveObservationPayload`.
- Export reapplies redaction.
- Credential-bearing tool arguments can still exist in diagnostics and evidence stores according to category/redaction settings.
- `diagnosticEvent` has category redaction settings and an explicit unredacted debug mode.
- Synthetic payloads must remain isolated and never enter live recording or execution state.

### 7.7 Isolation

- Live, replay, imported and synthetic fixtures have source identities.
- Synthetic generation is separate from `LiveObservationHub._replayEvents`.
- Synthetic no-dispatch boundaries are enforced in host/UI Lab integration.
- Alternate host placement disposes one bridge and attaches the other, preventing duplicate Lab subscriptions.

## 8. Architectural options

### Option A: Generalize `LiveObservationHub`

Convert the allowlist into a registered source adapter and add canonical object identities.

Advantages:

- Small migration surface.
- Reuses replay/filter/synthetic/placement work.
- Existing Bench remains compatible.

Disadvantages:

- Starts from presentation event names.
- Continues to miss upstream managed/evidence/Git/context facts.
- Retains current coalescing/redaction/truncation assumptions.

### Option B: Add an upstream internal event distribution layer

Add an internal domain event stream consumed by Live Observation, diagnostics and widgets.

Advantages:

- Makes display consumers independent of execution.
- Allows Widget Zero to receive canonical facts.
- Preserves authoritative state and source domains.
- Enables incremental producer migration.

Disadvantages:

- Requires producer inventory and stable identity contracts.
- Adds migration risk and duplicate diagnostics temporarily.
- Requires explicit queue/backpressure/replay policy decisions.

### Option C: Adopt execution-registry/evidence as the foundation

Use managed execution, evidence and TODO repositories as authoritative object sources.

Advantages:

- Strong durability and lifecycle facts.
- Raw stdout/stderr/evidence already exist.
- Avoids presentation reconstruction.

Disadvantages:

- Not all operation kinds use managed execution.
- Ordinary chat/inference/provider facts remain outside it.
- Too narrow for Widget Zero before broader producers are included.

### Option D: Hybrid compatibility migration

Introduce canonical internal envelopes for operation/inference/tool/command/source/evidence objects, retain existing presentation bridges as projection adapters and let Live Observation remain a consumer/export adapter.

Advantages:

- Most likely to preserve production behavior.
- Supports live/historical/replay/synthetic through common object projection.
- Allows existing chat to migrate incrementally.

Disadvantages:

- Several systems must agree on identity and lifecycle semantics.
- Temporary duplicated processing is possible.
- Requires explicit ownership of the authoritative object state.

## 9. Coverage matrix

`Internal` means the host already possesses data. `Chat`, `Bench` and `Export` mean current reachability.

| Category | Original producer | Existing transport | Internal | Chat | Bench | Export | Widget Zero suitability |
|---|---|---|---|---|---|---|---|
| Operation lifecycle | `OperationLifecycle` | Direct callbacks, bridge stop/loading | Yes | Loading/terminal/paused | Loading/stop only | Partial | High |
| Inference request | `ChatGeneration`/ToolLoop | Async provider stream + bridge | Yes | Partial | Loading/progress/completion | Partial | High |
| Prefill | Provider/`InferenceProgressTracker` | Chunk callback/bridge | Yes | Progress status | Progress event | Progress snapshot | High |
| Reasoning | Provider chunk | Async iterable/direct bridge | Yes | Reasoning UI | Reasoning event | Delta/checkpoint | High |
| Response | Provider chunk | Async iterable/direct bridge | Yes | Completion/message | Completion event | Delta/checkpoint | High |
| Tool preparation | Provider/tool loop | Direct callbacks/bridge | Yes | Preparing row | Tool-step event | Truncated step snapshot | High |
| Raw tool arguments | Provider/tool loop | Local object/diagnostic | Yes | Presentation args | Not raw | Not raw | High after canonical transport |
| Parsed/ABE args | Tool loop parser | Local object/diagnostic | Yes | Bounded args | No raw parse stage | No | High after canonical transport |
| Tool validation | Tool/argument modules | Tool result/direct callback | Yes | Step failure | Tool-step snapshot | Presentation only | High |
| Authorization | Access/operation/destructive/Git stores | Direct promise/QuickPick | Yes | Waiting approval | No dedicated event | No | High |
| Tool execution | Workspace/MCP/Git/edit sinks | Direct callback | Yes | Running/done | Bounded step | Bounded step | High |
| Managed command I/O | Persistent shell transport | Registry/evidence callbacks | Yes | Tail/result | No | Managed evidence, not Live | High |
| Managed lifecycle | `ManagedExecutionEngine` | ExecutionRegistry listeners | Yes | Terminal step/host event | No | Evidence/host store | High |
| Raw tool result | Tool sink/evidence store | Direct result/evidence | Yes | Bounded | Bounded presentation | No raw replay | High |
| Model-delivered result | ToolLoop budget fitting | Next provider request | Yes | Tool step | No | Context trace possible | High |
| File edit | Edit/line-edit service | WorkspaceEdit/direct sink | Yes | Change/step | Tool presentation | Conversation/evidence | High |
| Save/undo | VS Code document/service | Direct VS Code callbacks | Yes | Change UI | No | Change/evidence | High |
| Evidence | EvidenceStore/repository | SQLite/file | Yes | Some evidence UI | Tool snapshot only | Evidence storage separate | High |
| Context capacity | Context window/budget | Direct callback/bridge | Yes | Composer/context bar | No | Diagnostics/trace | High |
| Context pruning | ToolLoop budget | Direct callback/diagnostic | Yes | Some context notices | No | Diagnostic/trace | High |
| TODO | TODO repository/planner | SQLite/direct TODO event | Yes | TODO UI | TODO snapshot | TODO storage separate | High |
| Git | Git service/transaction | Direct exec/SQLite | Yes | Git/tool status | Tool snapshot only | Git storage separate | High |
| Workspace index | WorkspaceIndex | VS Code events/source listeners | Yes | Search/status | No | Index separate | High |
| Desktop notifications | OperationNotifier | VS Code process/child process | Yes | None | No | No | Medium |
| Logs | Logger/inference/diagnostics | Output channel/files | Yes | Output channel only | No | Diagnostic JSONL | Medium |
| Provider state | Provider manager/config | Bridge/direct store | Yes | Provider UI | No | Provider storage | Medium |
| P2P/team gateway | P2P/team runtimes | Callback/bridge/HTTP | Yes | UI | No | Service storage | Medium |
| Synthetic data | SyntheticWorkloadGenerator | In-memory fixture/package | Yes | Synthetic replay | Synthetic package | Synthetic export/import | High, source-compatible |

## 10. Actual information-flow diagrams

### 10.1 Production chat

```text
Chat/Agent host
  ├─ OperationLifecycle
  ├─ GenerationTracker
  ├─ ChatGeneration
  │    └─ InferenceClient async stream
  ├─ ToolLoop
  │    ├─ argument parser
  │    ├─ authorization/preflight
  │    ├─ tool sinks
  │    ├─ evidence store
  │    └─ context budget
  └─ bridge.emit(...)
       └─ ExtensionBridge
            ├─ LiveObservationHub.publish()
            │    ├─ filtered/unfiltered/replay
            │    └─ observer postMessages
            └─ webview.postMessage()
                 └─ Chat webview
```

### 10.2 Managed command

```text
ToolLoop
 -> ManagedExecutionEngine
 -> PersistentShellTransport
 -> ExecutionRegistry
     ├─ lifecycle/output subscriber
     │    └─ CommandEvidenceAdapter
     │         └─ EvidenceStore
     ├─ completion subscriber
     │    └─ CompletedDelivery
     │         └─ SQLite host event queue
     └─ Tool result/step presentation
          └─ chat bridge
               └─ LiveObservationHub downstream
```

### 10.3 Evidence/TODO/index

```text
VS Code file events
 ├─ WorkspaceIndex
 ├─ InlineEdit/File edit recovery
 └─ TODO/evidence repositories
      ├─ SQLite authoritative facts
      ├─ external byte objects
      └─ TodoListSnapshot bridge events
           └─ LiveObservationHub
```

### 10.4 Potential Widget Zero intervention points

```text
Provider adapters
ToolLoop
ManagedExecutionEngine
WorkspaceIndex
Edit services
Evidence/TODO/Git services
      |
      v
Canonical internal fact sources / future Widget Zero
      |
      +-- Live/historical/replay/synthetic domain adapters
      +-- snapshot/delta/object consolidation
      +-- stable identity/lifecycle correlation
      +-- authoritative state
      |
      v
Display ports (Chat, Agent Bench, Widget One, specialized widgets)
```

No display port should write back upstream except explicit control channels. Any approval, pause, stop or steering control must remain a control-plane boundary and must not alter data ownership.

## 11. Open questions for maintainer decisions

1. Should Widget Zero own an in-memory object store, or should it project from authoritative repositories each time?
2. What is the canonical operation identity when chat operation IDs, inference request IDs and managed execution IDs coexist?
3. Should provider attempts be child objects of requests, or separate objects with parent IDs?
4. Are stream deltas authoritative facts or presentation conveniences?
5. How much raw tool argument/result data may Widget Zero retain, and what is the retention policy?
6. How should evidence validity changes invalidate or supersede existing objects?
7. Should context pruning produce a new object revision or mutate the current context object?
8. How should overlapping/concurrent agent operations correlate at the project/conversation/host level?
9. Which diagnostic records belong in Widget Zero and which remain separate forensic logs?
10. Should historical and replay sources create the same object identities, or source-prefixed identities?
11. What backpressure policy is acceptable if a display port is slow?
12. Should Widget Zero be process-host isolated, or available to gateway/headless runtimes as well?
13. Which source modes are retained across reload and which are reconstructed?
14. What is the required at-least-once/ordering guarantee for internal facts?
15. Should synthetic objects be generated at the upstream fact layer rather than from presentation event fixtures?

## 12. Conclusion

Moriarty already has several strong reusable primitives, but no existing mechanism is correctly positioned to become Widget Zero alone:

- `LiveObservationHub` is downstream, presentation-shaped and allowlist-limited.
- `ExecutionRegistry` is strong for managed commands but narrow to that domain.
- `OperationLifecycle`, `GenerationTracker` and `InferenceProgressTracker` cover cross-turn and provider state but do not join every subsystem.
- Evidence/TODO/Git stores provide durable facts but are domain-specific.
- `ExtensionBridge` is transport, not authoritative processing.
- The proposed architecture should therefore start as a compatibility-preserving internal facts/distribution layer, with a thin Live Observation adapter and Widget Zero projection/consolidation above it.
