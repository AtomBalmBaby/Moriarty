# Moriarty UI Framework Design Specification

**Status:** Draft for maintainer review
**Date:** 2026-12-06
**Target branch:** `interface-overhaul`
**Audience:** Moriarty maintainers and implementation agents

## 0. Purpose and authority

This specification describes the intended UI architecture agreed during the design discussions following Stage 3 of the interface overhaul. It is the architectural basis for a subsequent staged implementation plan. It is not a claim that the new framework has already been implemented.

Preserve the completed UI Lab / Agent Bench work, including live observation, historical conversation access, recording and replay, synthetic workloads, and alternate editor/panel placement. Preserve the existing production Classic interface and its mechanisms until the replacement is explicitly accepted by the maintainer. Do not interpret this specification as authorization to retire the existing interface, rewrite the agent loop, change project database contracts, or start implementation before the corresponding plan is approved.

The existing interface-overhaul plan and `docs/Moriarty_UI_Framework_Event_Infrastructure_Discovery.md` provide historical implementation context. The discovery report identifies the current producers and infrastructure to reuse. The present specification captures the agreed target architecture; it is not a fresh source-code audit. Exact source locations, APIs, settings names and current branch state must be checked during implementation.

### 0.1 Design goals

- Make the UI a consumer of Moriarty's activity, never the governor of that activity.
- Capture and expose the complete relevant internal activity stream, not only the events that happen to reach the current chat webview.
- Make adding an event category or a specialized widget a routine extension of the system, not a framework redesign.
- Support multiple independent widgets and presentation surfaces observing a single active work session.
- Retain detailed session history through view changes, reloads and unexpected application termination, with bounded RAM consumption.
- Provide one shared framework for live operation, historical inspection, recording, replay and synthetic testing.
- Preserve the familiar Classic layout while enabling a flexible Dashboard and reusable Agent Bench.
- Keep the host-independent concepts portable to the future Alice workbench, without requiring a C++ rewrite now.

### 0.2 Non-negotiable architectural rules

1. New widgets communicate exclusively through the common bidirectional event pipeline. They do not depend directly on individual agent services or other widgets.
2. Existing producers and consumers remain operational during the incremental migration. Publishing to the new pipeline must not require the old loop to be replaced first.
3. Widget Zero exists independently of visible UI and processes session activity even with no attached representation widgets.
4. The session journal owns the historical event payloads. Blobs index and consolidate those events; representation widgets do not each own a copy of the session.
5. The canonical representation is chronological. Trees and other visual groupings are projections, not a mandatory hierarchy imposed on the stored data.
6. Event categories are extensible and defined by actual functionality. The generic framework must not require knowledge of each category's business semantics.
7. Widget subscriptions are reactive queries. Unchanged results do not cause unnecessary widget updates.
8. A display port, slow subscriber, hidden widget or disposed webview must not control or interrupt execution.
9. Replay, historical inspection and synthetic data must not be capable of dispatching live mutations merely because they use the same representation machinery.
10. A failure or incomplete recovery must be represented truthfully. Do not invent completed operations, recovered payloads or successful requests.

## 1. Architecture overview

```mermaid
flowchart TD
    S[Existing Moriarty producers and services] --> P[Common bidirectional pipeline]
    FB[Provider functional backends] --> P
    P --> FB
    P --> S
    S --> L[Existing Classic mechanisms retained]
    P --> Z[Widget Zero: session journal and blob registry]
    Z --> P
    Z <--> DB[(Disposable session SQLite journal)]
    P <--> W[Registered representation widget instances]
    W <--> I[Presentation interaction and layout state via pipeline]
    W --> C[Display canvases]
    C --- A[Primary sidebar]
    C --- B[Secondary sidebar]
    C --- D[Lower panel]
    C --- E[Editor]
    C -. feasibility .- F[Floating desktop windows]
```

The diagram describes logical responsibilities, not prescribed classes or threads. The pipeline is an independent core service. Widget Zero is a logical processing component, not a webview. The canvas is a host for widgets, not the owner of their data or execution.

## 2. Common bidirectional event pipeline

### 2.1 Scope

All relevant internal producers publish activity to a shared pipeline. New widgets use this same pipeline for subscriptions, information retrieval, tool calls, responses and presentation coordination.

The current infrastructure includes several independent callbacks, trackers, registries and presentation messages. The discovery report identifies useful starting points such as OperationLifecycle, GenerationTracker, InferenceProgressTracker, ChatGeneration, ToolSteps, ExecutionRegistry, CompletionDelivery, the evidence and TODO repositories, context budgeting, Git operations, and the existing observation and webview bridges.

Reuse existing typed messages, operation identifiers, tool contracts and producer facts. Introduce adapters where necessary. Do not make the current presentation bridge or its ten-event observation allowlist the definition of what exists internally. Instrument upstream sources where presentation messages omit information, including tool-call composition.

The new pipeline supplements the old mechanisms initially. Legacy consumers continue receiving their existing messages. Do not route a legacy action through both paths in a way that executes it twice.

### 2.2 Message roles

The pipeline supports notifications of facts or state changes, incremental stream fragments, requests and correlated responses. These roles describe routing and lifecycle, not an exhaustive event-category enumeration.

A widget may request a native tool operation or a framework service operation. The request reaches the appropriate existing authoritative handler, with the same operation semantics applicable to that request. A response is correlated with its requester; resulting state changes are independently published for all interested subscribers.

A request is not evidence of successful execution. Cancellation, refusal, error and completion must remain distinguishable. Reconnection or duplicate delivery must not replay a mutation accidentally. Use existing invocation and operation identities wherever they provide the required semantics.

Widget-originated requests should be as capable as appropriate model-originated tool requests. The framework is not intended to introduce new approval friction for actions the user has explicitly requested. Reuse the actual authorization and scope rules rather than duplicating them in presentation code.

### 2.3 Distribution and isolation

Producer-facing publishing must be lightweight and independent of renderer responsiveness. Do not perform unbounded serialization, database scans or synchronous renderer delivery inside inference callbacks. The journal and subscription processing must support batching, bounded queues, ordered delivery and recovery from subscriber lag.

Preserve a session sequence for deterministic observation and replay, while retaining producer timestamps and available producer-local ordering. Sequence order is the order accepted by the session journal, not a claim about exact causal ordering across asynchronous producers.

A subscriber that misses changes must be able to obtain a fresh result and resume from a known revision. A failed subscriber must not prevent other subscribers from functioning. If the journal cannot retain activity, report the failure or gap explicitly; do not silently imply complete capture. Execution should not be held hostage by a presentation failure.

Exact dispatch mechanism, queue boundaries, batch sizes and overload strategy are implementation decisions to validate in Agent Bench. No arbitrary lossless-at-unlimited-rate guarantee is assumed.

## 3. Event contracts and category extension

### 3.1 Common envelope

Define a small versioned envelope around existing typed payloads. It should support, where applicable:

| Information | Purpose |
|---|---|
| Event identity | Stable identity within its source/session |
| Work session and source identity | Routing and isolation |
| Session sequence and timestamp | Chronological history and replay |
| Event category and message role | Generic representation and dispatch |
| Activity/blob association | Consolidation of related fragments |
| Operation, request or invocation correlation | Association with existing internal activities and responses |
| Descriptive metadata | Generic title and evolving description |
| Payload | Original typed data or appropriate retained reference |
| Lifecycle/update semantics | Creation, accumulation, state change, completion or correction |

Not every event requires every optional field. Preserve distinctions between missing, empty and explicitly supplied values. Exact names and TypeScript interfaces are to be derived from existing contracts, not imposed by this illustrative table.

### 3.2 Categories are self-defining through functionality

Do not predefine an exhaustive vocabulary. Existing internal event types establish the initial catalogue. As development exposes additional activities, their producers register additional categories and descriptive metadata. A category may describe consolidation or update semantics using generic framework capabilities.

The producer knows what its payload means and supplies the metadata needed for generic representation. A specialized widget extends the presentation of that type because understanding the type is fundamental to the widget's purpose. The pipeline transports it, Widget Zero records and organizes it, and the generic representation can show it without learning its domain semantics.

Multiple widgets may represent the same type differently, and one widget may consume multiple related types. For example, a command widget can present stdout/stderr, while a command performance widget presents duration and throughput. Neither requires the core to acquire command-specific presentation logic.

An unknown category must remain retainable and inspectable. Provide a generic fallback using the available metadata and payload. Category additions alone must not demand a database schema migration, central switch statement expansion or modification of unrelated widgets.

### 3.3 Initial coverage and discovery

The initial inventory follows actual producers rather than a speculative enumeration. Verify coverage of inference connection, prefill, reasoning, tool-call creation, response generation, tool execution/results, command output and lifecycle, approvals, edit activity, TODO changes, evidence and context activity, Git operations, errors, pause/resume/cancellation and relevant diagnostics. Distinguish activity transitions, incremental fragments, state changes and metric samples.

The list is a discovery aid, not an allowlist. Additional types found during instrumentation are expected. Preserve original facts before presentation throttling or fitting wherever relevant, rather than treating truncated webview messages as complete upstream records. Credential material is not useful presentation telemetry; preserve existing credential-redaction requirements for live capture and exported recordings.

## 4. Widget Zero and the chronological blob registry

Widget Zero is the invisible, always-active foundational processing component for the active work session. It consumes the complete relevant stream from the pipeline, maintains its historical journal and indexes related fragments into coherent activities (blobs). It exposes results through the pipeline. It is not responsible for displaying widgets, interpreting domain content, authorizing tools or deciding how the agent should proceed.

### 4.1 Blob semantics

A blob represents a coherent activity: thinking, creating a tool call, running a command, a tool response, an edit or another actual category. It has an identity, category, title, description, start timestamp and chronological position, lifecycle state, optional completion timestamp, references to constituent events and optional correlation identifiers.

Every blob belongs to the work session. There is no mandatory parent blob. Existing operation, request, invocation or execution relationships may be retained to support presentation grouping or correlation. A tree widget may visually group tool-call creation, execution and result without changing the canonical chronological records.

### 4.2 Association and lifecycle

Reuse the association mechanisms that already exist in the inference and tool infrastructure. Determine which identifiers and phase transitions can reliably bind fragments to their activity. Do not rely exclusively on a tool name or on whichever event arrived most recently when concurrent or delayed events are possible.

A new event not belonging to an existing activity creates a blob. Events belonging to a blob extend or update it. In a sequential foreground stream, a meaningful transition to a new activity completes the preceding activity. For example, reasoning fragments accumulate until the model starts composing a tool call; composition fragments accumulate until the next activity.

A metric sample or an unrelated background event is not necessarily a foreground transition. Background command output continues to belong to its original command activity after inference resumes. Explicit completion, failure and cancellation must be supported for asynchronous work and terminal conditions. Replacement or correction is supported where the actual producer contract requires it; ordinary stream accumulation does not need destructive replacement of history.

The title follows the category (e.g. Creating tool call); the description extends it with producer-provided facts (e.g. edit_lines, target filename). The description can evolve during activity. Widget Zero should not have to interpret arbitrary tool arguments to discover a filename.

### 4.3 Foreground activity and representation state

Maintain a current foreground activity reference independent of chronological arrival order. A late background command event must not steal the status line merely because it has the highest sequence. Preserve enough information to represent other simultaneously active activities without introducing a multi-session manager.

Widget Zero's generic registry must make activity queries and reconstruction possible. A consolidated representation may be cached for performance; the original retained session event stream remains the historical source. Store indexes or references, not redundant full copies for each subscriber.

## 5. Session journal, persistence and recovery

### 5.1 Work session scope

Initially there is one active live work session per extension host. Concurrent development agents currently run in separate IDE instances and worktrees. Include session identity from the start, but defer a same-host multi-agent session manager until that functionality is required.

Maintain one authoritative live Widget Zero instance per host, with separate processing instances for replay and synthetic sessions as needed. Multiple canvases and widgets do not create multiple live journals or agent loops.

### 5.2 Storage

Use a disposable, recoverable SQLite database as the backing store for each detailed session journal. Reuse the existing SQLite dependency and database experience; do not add a second unrelated database technology. Keep this database separate from the permanent project database. Existing conversation history, project evidence, indexes, TODO and Git records retain their current authoritative ownership.

The session database stores chronological events and payloads, blob indexes, relevant request/response and lifecycle records, and the metadata necessary to recover or reconstruct the session presentation. Large payloads may use retained references where retrieval, scope and completeness are explicit. Do not treat a reference to an evicted or inaccessible object as available content.

Choose a configurable directory. `/tmp` is permitted; a disk-backed extension storage directory is the proposed default because a RAM-backed temporary filesystem defeats the memory goal and may not survive reboot. Support a user-specified path. Namespace storage by host/workspace/session as appropriate so independent IDE instances cannot overwrite each other's journals.

Use indexed queries, prepared statements, a bounded cache and efficient transactional writes. WAL mode and asynchronous or isolated batched journal writing are proposed implementation techniques, subject to measurement. Avoid blocking inference callbacks with synchronous database work. Bound uncommitted queues and expose the amount of data not yet durable. A sudden termination may lose uncommitted events; the framework must not promise zero loss absent measured durability guarantees.

### 5.3 Retention and lifecycle

| Situation | Required behaviour |
|---|---|
| Close, hide, move or clone widget | Keep journal and live processing |
| Reload webview | Reattach and query current state |
| Reload IDE/extension host | Reopen recoverable journal for the active session |
| Unexpected termination | Preserve journal for recovery; do not interpret crash as discard |
| Intentionally start or switch session | Release previous detailed journal unless explicitly retained/exported; normal conversation history remains |
| Save/export | Retain a recording or selected export according to the requested format |
| Explicit discard | Remove only the identified disposable journal and its own associated files |

Use controlled lifecycle cleanup, not age-based deletion of active journals. Do not delete the permanent project database, conversation records or unrelated temporary files. The precise retention controls, disk budgets and recovery policy for abandoned journals remain implementation details to propose and test.

### 5.4 Recovery

Recover committed event records and rebuild derived indexes if necessary. Restore layout and presentation settings independently. Reopening a journal does not mean a prior inference request, command or approval is still live. Reconcile any recoverable operation against the authoritative service; mark interrupted or unknown state honestly if it cannot be recovered.

The goal includes reducing the loss of conversation history when Code abruptly exits. Determine how the existing durable conversation store and journal cooperate to recover the visible conversation, without silently replacing the permanent history contract or fabricating a successful turn. Test actual abrupt termination, not only graceful window closure.

## 6. Reactive widget registration and subscriptions

### 6.1 Model

A widget instance registers with the common pipeline. Its interest in session data is described by one or more read-only queries over the journal and derived registry. A subscription is conceptually reevaluated for every relevant event. No change in the result means no need to feed or poke the widget.

The subscription engine provides an initial result and subsequent changed results or deltas. Empty results are meaningful: if a pending approval disappears, the widget must be notified that its result is now empty. Query parameter changes, including selection changes, trigger reevaluation even when no new producer event arrives.

Queries may select active foreground activity, current prefill metrics, a specific blob's events, a chronological range or a projection of the blob registry. Example conceptual queries (not final schema):

```sql
SELECT id, category, title, description, state
FROM blobs WHERE foreground = 1;

SELECT sequence, payload FROM events
WHERE blob_id = :selected_blob AND sequence > :cursor
ORDER BY sequence;
```

The second example illustrates incremental retrieval, not a requirement that every widget manage its own cursor.

### 6.2 Efficient evaluation

Preserve reactive semantics without requiring a full scan or full result transmission per token. Consider table/category dependencies, prepared statements, shared identical queries, revision tracking, cursor-based incremental retrieval, transaction batching and bounded result pages. Optimize centrally where possible. Validate that skipped evaluations cannot miss relevant changes, including derived registry changes.

Use read-only query contracts with bound parameters and scoped journal access. Widgets do not mutate the journal or permanent project database through subscription SQL. They send explicit requests through the pipeline. SQL and payload decoding errors should be isolated to the relevant subscription and surfaced diagnostically.

### 6.3 Registration contracts

Separate widget type registration from widget instance registration.

A type supplies its constructor/factory, human-readable identity, configuration, relevant presentation capabilities and any specialized type support. An instance supplies a unique identity, its subscription definitions and parameters, source/session binding, configuration, placement and independent presentation state.

Capabilities may include supported canvases, minimum dimensions, multiplicity/cloneability, follow/inspect/hot behaviour, detailed inspection and configuration. Do not impose a large mandatory capability matrix on simple widgets. Define only what actual implementations need, with extensible optional capabilities.

Widget Zero is the foundational nonvisual processor. Widget One is the foundational generic tree representation. Establish reusable representation contracts and base behaviour; specialized widgets extend the relevant type presentation and share the framework rather than inheriting unnecessary tree-specific rendering. Exact class inheritance is not frozen by this document.

### 6.4 Functional widgets and provider widgets

Widgets are not exclusively visual components. A widget type may include a
headless functional backend, an optional visual representation and multiple
visual representations that share the same backend.

Provider widgets are the primary example of this architecture. Group providers
by common protocol, SDK or implementation requirements rather than by provider
brand alone. Initial reusable families may include OpenAI-compatible providers,
GitHub Copilot, ChatGPT Plan, Anthropic and Ollama-style providers, while
compatible services reuse common types wherever practical.

Provider-specific extensions use capability discovery and extensible metadata.
They must not require a closed provider catalogue or a unique pipeline category
for every provider.

The provider functional backend is independently lifecycle-managed. It remains
operational without an associated visual instance and is governed by configured
provider usage and operational requirements rather than widget mount state.

Multiple visual instances of one configured provider share the appropriate
functional backend. Opening another representation must not unnecessarily create
another SDK client, authentication session, network connection or polling loop.
Closing the last representation must not interrupt active inference,
authentication or required telemetry.

Heavy optional SDKs and runtimes are not eagerly loaded for unused providers.
Provider widget initialization and retirement are evidence-driven and
capability-driven.

### 6.5 Provider functional responsibilities

Depending on available capabilities, a provider functional backend may integrate:

- provider-specific SDK or LM transport implementation;
- authentication and credential lifecycle;
- connection establishment and diagnostics;
- optional runtime dependency detection and management;
- model discovery, selection and capability discovery;
- context window and input/output limit discovery;
- reasoning configuration;
- inference request/response translation;
- streaming and cancellation;
- provider-specific progress and usage telemetry;
- token consumption and context utilization;
- pricing and consumption reporting;
- subscription allowances and quotas;
- provider-specific operational errors and status.

These responsibilities are progressive encapsulation of existing provider
infrastructure. Moriarty's common engine remains authoritative over agent
operations, context management, tools, authorization and evidence.

Provider backends produce facts and consume requests through the common
bidirectional pipeline. They do not require other widgets to access SDKs,
credentials or transport internals. A provider backend may remain active for
authentication, active inference or required telemetry without visible
representations.

## 7. Presentation interactions

### 7.0 Provider visual representations

Provider widgets are capability-driven visual representations of provider
functional backends. They may expose connection and authentication status,
runtime installation, model discovery and selection, model capabilities,
context limits, reasoning configuration, pricing and consumption, subscription
allowance and provider diagnostics.

A provider representation must not require identical controls or data for every
provider. It renders only capabilities and values that the backend reports or
derives from authoritative configuration.

### 7.1 Independent references

Keep active activity, hovered object and deliberately selected object distinct. These references are presentation inputs, not changes to agent execution. Cross-canvas coordination occurs via the pipeline and shared presentation state, not direct widget dependencies.

### 7.2 Follow, Inspect and Hot preview

- **Follow:** the tree and configured follow widgets track the latest foreground activity, with an appropriate current-item highlight and automatic scrolling.
- **Inspect:** the user can examine an earlier object without losing their viewing position. The tree continues receiving new items. Live status widgets continue to reflect current execution.
- **Hot preview:** hovering an item highlights it and temporarily updates opted-in widgets. On leaving, restore the prior binding. Hot behaviour is a configurable capability, not a separate widget type.
- **Double click:** enter Inspect mode and open a more detailed inspector for the chosen item.
- **Return to Follow:** hot-switch without restarting the session or reconstructing all widgets.

Single-click selection, Escape returning from inspection and optional hover delay are proposed interaction defaults. Validate them in the UI Lab rather than imposing them on every widget. A widget may follow the foreground, a selection, the hover target or a fixed object independently of other widgets. A permanently live status line should not be redirected by historical inspection.

### 7.3 Flex Widget and detailed inspector

The Flex Widget is a host for interchangeable specialized representations. Resolve the appropriate widget for the bound object/category via registration, with a generic inspector fallback. Examples include command output, edit diff, tool arguments, reasoning, prefill progress and context details.

Multiple Flex instances may exist with different bindings. Moving between types or selecting an older object must not discard the underlying event history. The detailed inspector may expose raw, decoded/normalized, effective and delivered tool data where those forms actually exist, including malformed JSON, and must distinguish them accurately. Large payloads are retrieved lazily and can be copied without forcing all widgets to load them.

Provider backends may also use Flex or specialized representations for model
diagnostics, usage, pricing, context and subscription data. The Flex widget
binds to backend facts through normal pipeline subscriptions; it never reads
provider SDK internals directly.

## 8. Canvases and Widget Manager

### 8.1 Host model

Support Moriarty tabs or appropriate contributed surfaces in any or all of the four IDE canvases: primary sidebar, secondary sidebar, lower panel and editor area. The user can constrain permitted canvases. Widgets are independently placed within canvases; canvas ownership is separate from the logical widget and from session execution.

VS Code/VSCodium API restrictions must be checked in the installed host, including view contributions, movement across webviews and editor placement. The architecture expresses the desired capability, not a guarantee that every arbitrary docking operation is exposed by the current API.

### 8.2 Placement operations

Support dragging widgets within a canvas and across canvases, resizing where supported, and choosing whether a cross-canvas drag moves or clones the instance. Move preserves the logical instance and its configuration. Clone creates a distinct instance initially copying the source configuration and binding; it subsequently has independent presentation state. Neither operation duplicates the agent loop or journal payloads.

Transfers should preserve selection and relevant playback/inspection state where applicable. Avoid duplicate subscriptions, timers and execution requests during mount/unmount or transfer. Recover from a failed move without losing the original instance.

### 8.3 Widget Manager

Provide a widget that manages widgets: discover registered types, create/remove/move/clone instances, configure their behaviour, manage permitted canvases and arrange them. Support saved layouts and restoration across reloads. Layout import/export, reset to presets and a layout lock are proposed useful controls.

### 8.4 Optional fifth canvas: desktop

Plan for undocked/floating widgets in independent desktop windows. Investigate whether VS Code's supported auxiliary/floating-window APIs can host the required webviews and whether movement, copying, lifecycle and shared state work in VSCodium. Do not claim feasibility before demonstrating it. Do not require an unsupported Electron patch or separate desktop process as part of the first framework milestone. The abstract display-port contract should allow a future native Alice implementation to provide this capability even if VS Code cannot.

## 9. Layouts and widget inventory

Classic, Dashboard and Agent Bench are layout compositions over one shared library, not three independent implementations.

### 9.1 Classic

Preserve the familiar TODO widget at the top, conversation widget in the middle, and composer at the bottom. Maintain the traditional chat flow. The existing production interface stays available until explicit acceptance of the replacement.

Retain earlier interaction requirements: natural downward growth until available space is filled, predictable bottom anchoring, manual scrolling that does not jump back to live output, scroll-lock control, collapsible operation groups, one reusable status line and an expandable composer including editor-tab composition. Pin files/selections with immutable send-time references and show actual context incorporation separately from pinning, favouriting or retention. Reuse existing evidence infrastructure rather than inventing a new context store.

### 9.2 Dashboard

Provide configurable placement of tree, Flex, status, metrics, inspector, TODO and composer widgets. The lower panel is particularly useful because the user can observe agent activity while editing files. Follow/Inspect modes, hot previews and simultaneous views of different objects are central behaviours.

The visual direction is a themeable Starfleet-inspired console, not a fixed hardcoded skin. Keep normal interaction usable and accessible. Replay uses a clearly distinct yellow/black hazard-tape border; synthetic mode uses a noticeable Matrix-inspired border. Maintain persistent source labels as well as visual distinctions. Visual warnings supplement, never replace, actual source isolation.

### 9.3 Agent Bench

Reconstruct Agent Bench from the new framework before replacing the production interface. Preserve its existing live observation, history, recording/replay, import/export, synthetic generator, alternate hosting and diagnostic functionality. Maximum-throughput playback must exercise actual delivery/rendering without artificial delay or skipping to the final state; recorded-timing playback remains available. Replay and synthetic activity must remain visibly and operationally distinct from live execution.

### 9.4 Initial library

The inventory is a starting point, not an exhaustive commitment. Add widgets when their purpose arises.

| Family | Initial components |
|---|---|
| Foundations | Widget Zero, Widget One, Flex Widget, Widget Manager, Generic Inspector |
| Operational | Status line, conversation, composer, TODO, reasoning, tool call, command, edit, approval |
| Metrics | Prefill, throughput/token generation, context utilization and pruning |
| Diagnostics | Event Journal, Resource Monitor, Pipeline Monitor, Recording Manager, Playback Controller, Synthetic Generator |
| Providers | Common protocol providers, provider-specific visual representations, model/context/pricing/usage/diagnostic widgets |

Extract and reuse existing representations where practical. One widget can offer several representations of related types, and multiple widgets can represent one type. New widgets must not necessitate changes to the generic pipeline or Widget Zero merely because they consume new domain data.

## 10. Performance and resource management

### 10.1 Provider telemetry semantics

Provider facts distinguish measured, provider-reported, estimated, configured,
advertised, effective and unavailable values. An unavailable value is not
represented as zero. Original units and provider-reported values remain alongside
normalized representations.

For pricing and consumption, distinguish published rates, estimated costs,
reported credit consumption, included subscription allowance and actual
additional monetary charges. Provider, model, transport, request, operation and
session identities are retained where available.

Keep retained history on disk; keep active data, pending writes and bounded caches in RAM. Avoid repeated full-stream reconstruction, duplicate payload copies, unbounded subscriptions and DOM growth. Use lazy expansion/payload retrieval, incremental tree updates, viewport virtualization where measurements justify it, and rendering cadence independent of ingestion rate. A hidden widget may suspend expensive rendering without suspending journal ingestion; when visible it obtains current data.

Provide diagnostic widgets for journal size, event/blob counts, event rate, pending write queue, journal write latency, query evaluation cost, subscriber lag, cache size, render latency and memory consumption. Clearly distinguish measured process memory, estimated widget/cache allocations and disk usage; do not invent precise per-widget RAM numbers if the runtime cannot measure them. Diagnostics themselves must not cause recursive unlimited telemetry or excessive overhead.

Use the existing synthetic workload machinery to measure sustained ingestion, high-rate fragments, large payloads, long histories, slow/no subscribers, multiple canvases, clones, query fan-out, playback and recovery. Compare against the existing baseline. Record actual measurements and limits; do not choose a rendering library, queue implementation or arbitrary target solely on intuition. Exact budgets and acceptance thresholds are to be established in the implementation plan from measured workloads.

## 11. Source isolation, recordings and exports

Use the same generic processing and representation machinery for live, history, replay and synthetic sources, with isolated session identities, registries, subscriptions and journal state. A replay event must never masquerade as a live approval or tool request. Enforce dispatch restrictions at the host/service boundary, not only by hiding buttons. Synthetic actions affect only the synthetic source.

Recordings preserve ordered retained events, category metadata/version, timing, source identity and explicit completeness or gaps. Replay reconstructs blob state from the recorded stream; it does not rerun tools. Retain source identity and synthetic seed/configuration when available. Imported data is data, not an instruction to execute an action.

Support exports appropriate to the user task: ordinary conversation Markdown, structured session history, timed replay recording and selected object/payload. Existing export functionality should be reused. Preserve credential redaction and distinguish retained history from reconstructed or unavailable content. Avoid silently treating bounded legacy recordings as complete upstream captures.

Provider credentials, SDK secrets and sensitive authentication state are not
ordinary journal, evidence or recording payloads. Historical and synthetic
provider telemetry must never initiate authentication, inference, runtime
installation or provider-side billing operations. Provider control requests
use the existing authorization and execution boundaries and remain separate
from ordinary telemetry subscriptions.

## 12. Implementation direction and migration boundaries

The following is dependency order, not a replacement numbered plan. Three's completed Stages 0–3 are preserved. The detailed plan must reconcile the remaining original stages with this architecture and specify their gates.

1. Audit current producer types, correlation and tool interfaces against the discovery report. Establish the common bidirectional pipeline, additive producer adapters and source isolation while the existing interface remains operational.
2. Establish the session SQLite journal, lifecycle/recovery and Widget Zero generic consolidation. Validate chronological reconstruction and capture without attached views.
3. Establish reactive query subscriptions, widget registration, instance lifecycle, generic tree and inspector, live status and Flex hosting. Validate independent bindings and hot-switching.
4. Establish canvas placement, Widget Manager, drag/move/clone and layout persistence. Investigate floating-window feasibility as a separate demonstration.
5. Reconstruct Agent Bench using the framework and validate realistic live/replay/synthetic workloads, memory consumption, recovery and query behaviour. Use findings to choose rendering and optimization techniques.
6. Extract operational widgets and assemble the new Classic and Dashboard presets while retaining the current production Classic interface.
7. Verify cross-interface behaviour, tool requests, evidence/context presentation and host portability. Defer retirement of legacy mechanisms to an explicit maintainer decision.

8. Provider functional widgets should be integrated as a coordinated dependency
   after the common pipeline and provider capability contract exist. GitHub
   Copilot IDE-independent SDK/LM transport work may proceed independently,
   but its adapter should reuse the common provider backend contract rather than
   creating a separate provider event or execution bus.

The ordering may be subdivided for testable increments. Do not require all future event types or widgets to be implemented before proving the foundations. ACP integration and future Alice/C++ portability are architectural considerations, not authorization to expand this implementation into a host rewrite.

## 13. Verification and acceptance principles

The staged plan should specify actual commands, test cases, measured outcomes and acceptance gates. At minimum, the framework must demonstrate:

- Producer activity is recorded without an attached UI, including previously omitted tool-call composition; legacy interface behaviour remains intact.
- A new category can be published, retained, queried and displayed generically without changing the pipeline or Widget Zero. A new specialized widget can present it without modifying unrelated widgets.
- Sequential phase transitions form correct blobs; interleaved metrics and background output remain associated correctly; cancellation/error/completion are truthful.
- Queries provide initial results and notify only on relevant result changes, including transitions to empty results and parameter changes. Reattachment repairs missed updates.
- Live status remains live during hover and historical inspection. Follow/Inspect transitions, Flex resolution and independent cloned widgets work across canvases.
- Moving, cloning, closing or reloading a widget does not duplicate subscriptions or interrupt inference/playback.
- Requests and responses correlate correctly and use existing tool semantics. Replay/synthetic imports cannot dispatch live mutations; no accidental duplicate execution on retry/reconnect.
- Journal recovery after actual abrupt host termination preserves committed history; incomplete operations remain interrupted/unknown where appropriate. Cleanup cannot touch unrelated or permanent project data.
- Provider functional backends remain active independently of visual representations.
- Provider visual widgets share functional backend state and do not duplicate SDK,
  authentication or polling state.
- Provider replay/synthetic data cannot authenticate, infer or install dependencies.
- Long histories and large payloads remain inspectable with bounded RAM and responsive UI. Measure database growth, queue/backlog, subscription and renderer costs rather than asserting efficiency without evidence.
- Agent Bench functionality is preserved and recreated on the shared framework before production replacement. Classic and Dashboard are demonstrably compositions of reusable components.

Use standalone tests for pure contracts and storage, scratch databases for recovery and failure cases, real host/webview tests for lifecycle and cross-canvas interactions, and manual acceptance for visual behaviour. Preserve actual exit codes and pass/fail/pending counts. An interrupted test run is not a pass. Report observed limitations and avoid weakening existing regression assertions merely to obtain green results.

## 14. Decisions deferred to implementation evidence

The architecture is settled at the conceptual level. The following details are deliberately not frozen:

- Exact TypeScript envelope, category-registration API and reusable widget class hierarchy.
- Exact journal DDL, indexing, transaction durability settings, cache and queue budgets, storage directory setting names and recovery/cleanup details.
- Subscription optimization, invalidation strategy, worker boundaries and result-delta protocol.
- Rendering library and virtualization strategy, based on Agent Bench measurements.
- Actual host-supported placement and cross-webview dragging mechanism; fifth-canvas feasibility.
- Detailed widget inventory beyond the initial library and exact layout interaction defaults.
- Detailed numerical performance targets and remaining stage numbering.

These are implementation discoveries or proposed defaults, not missing architectural authorization. Where implementation reveals a contradiction with a governing rule, report it and propose a resolution rather than silently changing the design.

## 15. Governing summary

The pipeline transports facts and requests. Widget Zero maintains the recoverable chronological session journal and coherent activity index. Widgets are reactive representations of queries against that journal, and may issue requests through the same pipeline. The Widget Manager and canvases determine placement, not execution. Producers extend the event vocabulary; specialized widgets extend its presentation. Generic infrastructure remains independent of both.
