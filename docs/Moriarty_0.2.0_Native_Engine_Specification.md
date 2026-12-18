# Moriarty 0.2.0
## Native Engine Architectural Specification and Implementation Guide

**Revision:** 1.1 — consolidated maintainer design review, plus maintainer supplementary requirements of 16 December 2026 (§19)
**Date:** 2026-12-16
**Status:** Approved architectural baseline; Stage 0 accepted, staged implementation authorized
**Audience:** Maintainer, implementation agents, reviewers and future integration developers

> The database defines reality. The scheduler distributes opportunities. State machines manage their own progression. Drivers conceal implementation details. Moriarty supplies facts; the agent reasons about them.

This specification consolidates the design review of 16 December 2026. It supersedes earlier proposed architectures wherever they conflict with the decisions recorded here. It is not evidence that the new engine has already been implemented or tested. Normative language (shall, must, must not) identifies architectural requirements. Illustrative interfaces and schemas are not frozen APIs. Implementation choices not settled in the review are explicitly identified as such.

## Contents

1. Purpose and scope
2. Architecture and abstraction
3. Authoritative relational state and change propagation
4. State machines and workers
5. Scheduling and time
6. Concurrency and resource boundaries
7. Conversation, context, inference and NOW/WAS
8. Interruption, recovery and continuity
9. Subsystem composition and lifecycle
10. Native engine, hosting and transitional bridge
11. Native foundation and dependencies
12. Communications and control protocol
13. Database scopes, logical records and agent collaboration
14. Configuration, authentication and security
15. Staged implementation and migration
16. Verification and architectural acceptance
17. Consolidated invariant register
18. Reference evidence and unresolved implementation decisions
19. Operator supplementary requirements (2026-12-16)

# 1. Purpose and scope

Moriarty is a general-purpose asynchronous, state-driven agent execution and coordination system. It manages inference, capabilities, assignments, resources and durable operational information independently of a particular application domain, hosting application, user interface, inference provider or distribution mechanism.

Moriarty is not a coding agent with miscellaneous additions. It is an agent system with coding capabilities. Code editing, Git, Bash, browser automation, device control, external messaging and future domains are capabilities. VS Code and VSCodium constitute the first distribution and interaction vector, not the architectural container of Moriarty. Kate, a standalone application, a CLI, a service and other engines are equally legitimate future consumers.

The 0.2.0 reconstruction shall replace the inherited execution and conversation authority, not merely extend it with further recovery adapters. The existing 0.1.x extension remains available for normal development while the native engine is introduced as an experimental subproject. Functional code shall be reused where appropriate, especially through the transitional TypeScript bridge. This specification does not authorize publishing a release, migrating production databases, deleting legacy history, or rewriting all existing tools at once.

## 1.1 Architectural objectives

- **Integrity:** know what was requested, what has actually been recorded, and what remains outstanding.
- **Independence:** unrelated work progresses without waiting for another operation, a UI, or an expensive database task.
- **Continuity:** durable state survives routine restart; absence of an outcome is reported truthfully.
- **Extensibility:** a new capability does not require changes to the scheduler or agentic controller.
- **Portability:** implementation-specific details remain behind appropriate abstraction boundaries.
- **Simplicity:** use existing operating-system, database and library mechanisms; do not duplicate functioning infrastructure.

## 1.2 Why reconstruction is necessary

The read-only Moriarty architectural audit identifies the webview-owned transcript and JSON mirror, procedural ToolLoop and in-memory operation lifecycle, synchronous SQLite on the extension-host thread, identities embedded in transport text, fragmented completion authority and accumulation of controller responsibilities as foundational defects (audit §§1, 7–11, 15–17). The audit is a source assessment, not a live verification of today's branch. Its strongest reusable patterns are the relational evidence graph, durable completion-delivery records, managed command separation and pure projection decisions.

The core-8-daemon reference demonstrates SQL-owned reality, simple guard queries and isolated execution. Firefly demonstrates independent incremental state machines, local timing, task isolation and bounded work. Bart's Lib demonstrates minimal timing and generic infrastructure. These are design references, not mandates to copy their source or inherit their defects.

# 2. Architecture and abstraction

The application knows what it wants done; the driver knows how to do it. The SoundStuff example from the review is the governing analogy: a puzzle program uses the same media interface whether the hardware is a digital trigger board, multiplexed selector, polyphonic player or video player. An MQTT program similarly need not understand the Ethernet hardware underneath its network abstraction.

The same discipline applies recursively throughout Moriarty. Abstractions may consume other abstract services. There is no requirement for one universal monolithic abstraction layer.

```text
 Human UI / CLI / external service / another Moriarty
                       |
             Common engine control contract
                       |
       C++ engine: state machines and shared infrastructure
             |                        |
      SQL authority             Abstract services
                                      |
                            Selected implementations
                             /         |          \
                     native C++   remote TS    external driver
                                      |
                                TCP transport
```

The drawing describes logical relationships, not mandatory process boundaries. The engine core shall not import editor-specific APIs or depend on a particular UI. Editor-integrated services may legitimately use editor APIs within their own implementation. The host supplies services to Moriarty; the host does not define Moriarty.

A capability describes what is possible; a driver implements the mechanism. A tool is one model-facing exposure of a capability. Not every subsystem is a tool, and not every driver needs a model-facing identity. Preserve the established hierarchical public tool semantics; do not make the model choose between interchangeable implementation details.

Contracts shall describe the required inputs, outputs, lifecycle, errors and supported features. Optional capabilities shall be declared truthfully. Do not force all implementations down to the lowest common denominator or advertise unsupported features. Selection of implementation belongs outside the consumer. For a conforming replacement, neither consumers nor the agentic loop shall require implementation-specific modifications.

Examples include inference provider drivers, database scope/connection access, local or remote command execution, filesystem/editor integration, transport, codecs, notifications and host lifecycle. These are examples, not a required catalog of separately implemented layers.

# 3. Authoritative relational state and change propagation

## 3.1 SQL defines reality

SQL is the sole authority for durable operational state. A result arriving at the system shall immediately be submitted for persistence. The result becomes authoritative WAS only after its coherent record is successfully committed. Dependent progression must not assume an uncommitted outcome. A UI transcript, in-memory copy, stream buffer, queue, cache and model projection are not competing authorities.

A subsystem may own the responsibility for interpreting or writing particular records, but that does not make its private memory authoritative. Live handles, sockets and working buffers are runtime facts, not persistent ownership records. A database record describes what Moriarty knows, not omniscient knowledge of the external world.

SQLite is the initial database implementation. Use its transactions, constraints and native concurrency facilities. Do not implement a global lock manager above SQLite. The database abstraction must preserve relational semantics, not reduce everything to an opaque key/value bag.

## 3.2 Change notification: two patterns

After a successful transaction, affected consumers shall be notified of committed changes. The dispatcher shall not interpret application-specific business logic. A transaction rollback must not cause publication of a fictitious committed change.

**A. Simple table-level notification.** Where an affected subsystem merely needs to re-evaluate current records, mark refresh pending or notify it. The subsystem processes the refresh at its next available opportunity. Multiple changes may be coalesced only if no required distinct work is lost.

**B. Shared-table notification.** Notify the relevant registered consumers. Each independently determines whether the changed information concerns it, generally by a simple SQL relevance predicate, and enqueues the relevant record identity. The handler then returns immediately. Several subsystems may consume a common table; a subsystem can consume several tables.

Illustrative handler (not a prescribed C++ signature):

```cpp
void on_change(Change change) {
    if (is_for_me(change))
        pending.push(change.id);
}
```

The actual implementation must preserve non-blocking notification: if relevance requires potentially waiting SQL, arrange the query in an appropriate execution environment and enqueue on its result. No expensive analysis, tool execution, inference, recursive business callbacks or waiting inside the notification handler. Minimize execution time, not merely source line count.

## 3.3 Refresh analysis and transient queues

Refresh analysis means checking whether the authoritative conditions for a subsystem's work have changed. The subsystem owns its query and decision. A notification is a hint that reality changed, not the authority for the change itself. A transient queue contains identities or pending refresh information, not a second persistent transcript.

Revalidate work eligibility before dispatch. Duplicate notifications must not create duplicate unintended executions. Required work remains discoverable from authoritative records if a transient queue is lost. On initialization a subsystem analyzes the relevant database state. Notification catch-up and cross-connection observation must be addressed in the implementation; a connection-local SQLite update hook alone cannot guarantee detection of all commits by other connections or processes. Select the simplest mechanism that provides correct visibility for the chosen deployment. Do not assume that every direct external SQL mutation is automatically observable without such a contract.

A commit shall not wait on a UI consumer, and no consumer's processing speed shall determine the producer's ability to progress. If a persistence operation fails, do not publish it as WAS; report and handle the failure through the appropriate state machine.

# 4. State machines and workers

Every independently progressing stateful unit has an identity, its own state and a lifecycle. Persistent subsystem state machines manage their domain. Temporary workers handle individual operations and retire when finished. Multiple instances of the same worker may coexist at different internal states. A resource such as a Bash session may outlive the workers using it.

Initialization, operational work and shutdown are phases, not necessarily single states. The number and meaning of internal states are the responsibility of the implementation. An initialization may take two states or twenty. Shutdown may also require several incremental calls.

A scheduling invocation gives a state machine an opportunity to perform a little work. It may perform one or more inexpensive state transitions within a bounded opportunity. It need not complete, and it may make no transition when waiting. Its next invocation continues from its current state. Do not tie a state to an arbitrary number of scheduler passes. Do not keep a long-lived procedural stack as the authoritative representation of an operation.

Illustrative Bash worker sequence:

```text
init -> validate -> submit -> wait -> resolve -> persist -> shutdown -> finished
                        |       |
                        |       +--> timeout / failure -> settle -> shutdown
                        +--> return promptly after submission
```

A Bash worker may need many internal states simply to start execution. Another worker may complete in two calls. Five Bash workers can be alive at once; local serialization applies only when necessary, e.g. a shared shell stream.

A finished worker has settled its required responsibilities, accounted for its known outcomes, and released its owned runtime resources. Failure and cancellation are not synonymous with finished; cleanup still receives scheduling opportunities. A fatal runtime loss can prevent cleanup, in which case absence of an outcome must remain explicit rather than being fabricated on restart.

Temporary computational state need not be persisted on every trivial transition. Persist authoritative facts and checkpoints required for correctness. Runtime-only data must not be necessary to reconstruct historical truth.

# 5. Scheduling and time

The scheduler is deliberately simple. It maintains a collection of registered state machine instances, gives every unfinished instance a turn, admits new instances and retires finished ones. It does not interpret internal states, dependency semantics, priorities of individual domain states, or timeout policies.

```cpp
// Conceptual only; safe collection ownership and concurrent registration omitted.
for (auto& sm : active_state_machines) {
    if (!sm->is_finished())
        sm->advance();
}
```

Every unfinished state machine gets recurring opportunities, including waiting and shutting-down machines. A waiting machine checks its condition and returns if it cannot progress. There is no special per-worker suspend/resume scheduler, wake-up dependency graph or eligibility bureaucracy required. Actual collection management shall prevent concurrent advancement of the same non-reentrant instance and unsafe removal during traversal.

A state machine owns its own timeout, retries, progress measurement and timing. For example, a Bash worker checks whether a result exists and whether its wait has exceeded the timeout; it transitions itself to failure or result processing. A scheduler must never implement Bash-specific or inference-specific timeouts.

Elapsed time shall use a monotonic clock. Durable deadlines, when required, need a representation suitable across restarts; a process-local monotonic timestamp is not a durable wall-clock deadline. Do not count scheduler invocations as a clock. The 10 ms Firefly interval was an embedded FreeRTOS environment constraint, not a Moriarty requirement. The actual scheduling cadence is implementation-dependent, and the scheduler shall yield or otherwise avoid busy-spinning when appropriate. A state machine may self-throttle inexpensive polling where useful.

No synchronous blocking work may occupy the scheduling or notification path. Long I/O or computation shall be isolated in an appropriate worker or divided into bounded increments. Creating an async function, moving work into a queue on the same thread, or wrapping synchronous SQLite in a Promise is not genuine isolation. Blocking system APIs may execute in isolated work contexts when unavoidable, but must not block progression of the controller or unrelated work. This is the practical application of the maintainer's strict no-blocking rule.

# 6. Concurrency and resource boundaries

The host OS manages threads, processes, scheduling and limits. Hardware thread count, physical cores and processor affinity are irrelevant to the logical execution architecture. Moriarty distributes state machine progression opportunities; it is not a CPU scheduler. No mandatory thread-per-worker model, single global worker thread, fixed pool size or CPU-topology assumption is imposed.

SQLite handles transaction concurrency. With ordinary WAL-mode SQLite, concurrent readers and a writer can coexist; write transactions serialize per database. Separate execution contexts may use separate appropriately owned connections. Handle busy/error conditions and transaction boundaries correctly without stalling the scheduler. Do not assume that multiple writers can commit simultaneously to the same file. Use constraints/transactions for data correctness, not a second general-purpose resource arbitration system.

Inherently serialized services serialize their own operations. A persistent Bash session, for example, accepts requests and queues access to its serialized stream. A worker submits its request and continues through its own states. The stream provider, not the scheduler, manages ordering. Other sessions remain independently usable.

A universal resource claims table, global locking manager and generic arbitration subsystem are explicitly rejected. Where a domain needs exclusive access, implement it locally with established synchronization and explicit lifecycle rules. Prevent races, ensure thread-safe publication of readiness, and avoid unbounded waits. Do not hold a mutex across unrelated work or a remote round trip.

# 7. Conversation, context, inference and NOW/WAS

## 7.1 Independent representations

Authoritative history is a relational collection of typed, ordered records. Inference context is a selected representation for a particular request. Presentation is a consumer-specific view. Neither derived representation shall become the source of the other or of the authoritative history. The interface submits new instructions and control requests; it does not send the entire conversation back as the engine's source of truth.

Conversation is not the mandatory parent of all work. An assignment can arise from a user, scheduled activity, external trigger or another engine. An operation is the fundamental unit of independently managed work; conversations associate relevant activity with interaction history. Stable structured identities link requests, invocations, executions, observations and deliveries. Do not recover identity by parsing model-visible text or using array positions.

Context preparation is a subsystem/worker responsibility. It queries authoritative records, selects information, applies context policy and produces a coherent request projection. It does not rewrite history. Existing context budget and evidence projection algorithms are reuse candidates, not responsibilities of the new agentic loop. Compaction may represent an observation by selected lines, a reference, a summary or omission in a particular request; it must not pretend the underlying event did not occur. Retention and actual deletion are separate explicit policies. If evidence is no longer available, report that truthfully. Do not fabricate recoverability.

## 7.2 NOW and WAS

NOW is information currently being produced and assembled. WAS is resolved information committed as a coherent record. The incoming inference stream is itself handled by a state machine. It assembles transport fragments into logical objects; live consumers see evolving data, whereas the agentic loop sees wholes.

| Producer | NOW | WAS |
|---|---|---|
| Inference | Thinking, tool-writing, text fragments, progress | Resolved reasoning, tool invocation, response block or completion event |
| Bash | Live stdout/stderr and progress | Resolved execution outcome and associated evidence |
| Context | Preparation progress | Prepared projection |
| Indexing | Active scan progress | Committed index facts |
| Deployment | Current progress | Settled outcome |

```text
provider stream -> inference SM -> NOW -> widgets / monitors / detectors
                         |
                 coherent resolution
                         |
                    SQL commit -> WAS -> agentic SM / context / history
```

Live consumers shall not govern production speed or require synchronous delivery. Their state can be refreshed from a snapshot and subsequent updates as appropriate. The transport must handle slow consumers without unbounded buffers or blocking the producer. The producer defines logical completion by the actual provider protocol, not merely a temporarily parseable JSON prefix. A partially assembled tool invocation must never execute. Interrupted content may be committed as an explicitly interrupted record; it is not a valid complete invocation. Implementation details of chunking, optional partial persistence, live buffer limits and snapshot sequencing remain to be specified. Do not require a SQL transaction per token or assume uncommitted NOW survives a crash.

## 7.3 Agentic state machine

The main agentic loop is a persistent C++ state machine. Receive a relevant coherent object, examine what it means, dispatch appropriate work, return to waiting. It never assembles fragmented JSON, runs a tool implementation, manipulates a provider transport, builds HTML, performs context selection, manages DB eviction, or implements provider-specific retry logic. It does not need to terminate when a response or assignment ends. It waits for the next event, including a new user message.

An illustrative normal cycle:

1. A user instruction is committed and becomes eligible.
2. The agentic SM requests a context/inference operation through the relevant contract.
3. The inference SM produces NOW; completed logical objects become WAS.
4. A complete invocation is dispatched through the appropriate capability; authorization policy, if configured, applies before execution.
5. The execution result is committed; the agentic SM processes the relevant whole and requests further inference as appropriate.
6. The final response and completion facts are committed; the agentic SM returns to waiting.

Dependencies, ordering and delivery eligibility must be explicit; a tool result cannot be delivered before its coherent record exists. Multiple calls may coexist, and the inference driver handles provider-specific requirements for when/how results can be supplied. Do not make the agentic controller aware of those implementation details. Do not revive recursive continuation functions, nested stack-driven tool loops, or synthetic user messages to force progress.

# 8. Interruption, recovery and continuity

## 8.1 Pause is a delivery gate

Pause inhibits automatic presentation of the next thing to the model, i.e. automatic submission of subsequent inference. Other workers continue independently. Results are committed normally. A running inference or command is not implicitly cancelled by pause. If the user wants to interrupt a running producer, use its separate cancellation control.

An explicit user message can initiate inference while paused. When a result already awaits delivery, offer the user the choice at message submission:

| Choice | Effect |
|---|---|
| Send | Include the eligible pending result with the user's message. |
| Withhold | Keep the result pending but do not deliver it with this message. |
| Delete | Discard the pending delivery obligation, not the fact that the operation happened. |

These decisions shall be durable where necessary. Do not silently consume pending results. If several results await delivery, the selection contract must express which are affected; provider compatibility belongs behind the inference adapter. Explicit user steering does not inherently reopen the automatic gate. Resume opens the gate and ordinary state analysis continues eligible delivery. No synthetic Continue prompt is required.

## 8.2 Initialization is ordinary continuity

A fresh runtime queries its relevant database records. It determines pending work, completed work and work without an outcome. It does not reconstruct call stacks or use the model's recollection as operational authority. A previously recorded but never dispatched request is distinct from one whose dispatch may already have occurred. Only explicitly eligible pending work may proceed automatically; do not blindly repeat an ambiguous external action.

## 8.3 Truthful absence

If an external action has no recorded outcome, report exactly that: **No outcome record exists.** Do not assume success, assume failure, reconstruct a fictitious result or introduce mandatory external reconciliation machinery. The absence is a fact about the database, not proof about what the external action did. The agent or operator can request a new explicitly identified investigation or repetition under the normal capability policy.

Example logical response (illustrative, not a frozen wire schema):

```json
{"execution":"exec-abc123","status":"outcome_unrecorded","message":"No outcome record exists for this execution."}
```

Use truthful known partial, failed or successful outcomes where actually recorded. Report unknown state when known information is insufficient. A lost connection does not itself prove an operation failed externally.

## 8.4 Shutdown, restart and upgrades

Closing a dashboard or chat panel is a consumer disconnection. A host-managed engine exits with its designated host; an independent engine does not exit merely because a client disconnects. Controlled engine shutdown requests state machines to settle their responsibilities, persists known facts and releases runtime resources. The scheduler continues advancing them until finished or an explicitly handled forced termination condition. Shutdown must not require infinite waiting for a failed dependency.

Bootstrap should become ordinary shutdown, replacement and initialization. Schema compatibility is a separate migration concern. No synthetic continuation, conversation retransmission or model-memory-based recovery. Keep the 0.1.x Bootstrap path separate until the native replacement is proven.

# 9. Subsystem composition and lifecycle

Each subsystem supplies only the services, workers, registration and persistent data definitions it actually needs. Common infrastructure provides registration, generic containers, scheduling and notification facilities. Domain implementations provide their own state transitions and relevance criteria. Adding MQTT, a provider, or a new tool must not require adding a dedicated table merely because a new component exists.

Subsystems initialize independently. Start registered subsystem machines and permit each to advance through its own initialization phase. A dependency not yet ready is an ordinary condition: check, return, check again next turn. Do not create a central startup dependency resolver. The minimal bootstrap necessary to construct the scheduling environment is not a domain-specific startup sequence.

Readiness shall be explicit and safely published. Never expose a partially initialized service as ready. A consumer checks availability before use and handles initialization failure, timeout and shutdown through its own states. Database schema readiness must include any required migrations; consumers must not race migrations or access incompatible schemas. Runtime shutdown shall prevent new work from entering a service that can no longer accept it, while allowing outstanding obligations to settle where possible.

The common externally visible lifecycle vocabulary is initializing, operational, shutting down and finished, with failure/readiness status as appropriate. These are observable phases, not a mandatory internal enum. A subsystem may contain many independent temporary state machines. It may have its own execution contexts as appropriate; the OS manages the threads.

# 10. Native engine, hosting and transitional bridge

## 10.1 Implementation decision

The new main agentic loop and engine foundation shall be implemented in C++. The existing Moriarty extension remains TypeScript. The two communicate bidirectionally over TCP/IP through a common language-independent control and service contract. Do not require a complete C++ rewrite of existing functionality before exercising the native engine.

The engine is an independently buildable subproject within the Moriarty repository. Spin it off only when appropriate and separately approved. The same core executable should support host-managed and independently managed operation. The initial experimental deployment is host-managed, with the VS Code extension acting as host, UI and provider of existing functional services.

| Mode | Lifecycle owner | Effect of closing interface |
|---|---|---|
| Host-managed subprocess | Hosting application | Closing a panel does not stop the engine; host termination requests engine shutdown |
| Independent process/service | Its designated launcher or service manager | Client disconnection does not stop engine |

A host-managed subprocess should detect loss of its owning host where feasible and enter controlled shutdown. The actual mechanism is a hosting implementation detail; do not equate every socket loss with host death. Editor reload policy and forced termination deadlines require an explicit contract. Kate support can use a native client that either launches an engine or connects to one, without embedding the engine's language runtime.

## 10.2 Universal TypeScript wrapper

Use the existing JSON-based functional entry points wherever possible. The bridge is a generic dispatcher, not a collection of one-off adapters for each tool. C++ issues a structured request to existing JSON-accepting TypeScript code; TypeScript resolves the intended exposed method, calls it and returns the structured result with the original correlation identity. Existing common tool dispatch and inventory are preferred reuse points.

For functions that are not already exposed through a common dispatcher, investigate generic method resolution over explicitly exposed service objects. Avoid individually handwritten wrappers where one common invocation mechanism suffices. Do not expose arbitrary reflection over process internals, arbitrary code evaluation, or unvalidated method access. The boundary should be narrow without requiring per-tool glue.

The following are conceptual, not confirmed existing method names or request shapes:

```json
{"type":"invoke","id":"inv-001","method":"tools.invoke","payload":{"name":"read_file","arguments":{"path":"README.md"}}}
```

```json
{"type":"result","id":"inv-001","result":{"content":"..."}}
```

The actual payload must preserve the current hierarchical tool contract and structured result semantics, including existing sparse Bash and mutation response policies where integrated. The wrapper must not decode and re-encode model-visible data unnecessarily. Transport correlation identity and authoritative invocation/execution identities shall have an explicit relationship; do not conflate them or extract them from text.

The initial bridge investigation shall establish the real common JSON dispatch entry points, method discovery, serializable arguments/results, cancellation and streaming interfaces, editor dependencies, and legacy lifecycle/evidence hooks. The exact callable surface is not yet verified. Reuse functional behavior, not the old Chat/ToolLoop execution authority. The bridge shall not accidentally start a second agentic loop or inject experimental work into production conversation/evidence state.

## 10.3 Migration by driver replacement

Initially, a C++ abstract service can use a remote TypeScript implementation via TCP. Later, selected implementations can become native C++ without altering their callers. Some editor-specific or third-party implementations may remain remote permanently. The bridge is a permanent extensibility mechanism, not necessarily temporary scaffolding. Compatible services could eventually be implemented in any language.

For one experimental agent operation, exactly one agentic controller is authoritative. C++ governs its progression; TypeScript executes the requested functional services. Define which endpoint records each authoritative fact before shared writes are enabled. The experimental engine uses separate operational databases, identities and runtime configuration. Do not permit old and new orchestration to govern the same work or competing persistence paths to record the same authoritative outcome.

## 10.4 Development environment and self-hosting

Jarvis continues hosting the normal Moriarty development agents and the experimental native engine/bridge. The existing **Intent** provider configuration is assigned to **Skynet** for experimental inference. The native engine initially invokes existing inference functionality via the TypeScript bridge using Intent; it must not route experimental inference through the development agent's primary provider or invoke an old intent-to-agent execution loop. Verify the actual provider-selection entry point. Skynet assignment is a planned operator configuration, not a claim that it has already been configured or is reachable.

Moriarty can build, run, observe and test the experimental Moriarty using its current functionality. Start with an echo or trivial function, then real inference, then a read-only tool, then Bash/multiple outstanding workers, steering and restart. The experimental agent may eventually inspect its own implementation. Independent development agents and the operator should be able to verify behavior through the database, protocol logs and dashboard. Do not mistake self-reported success for external evidence.

# 11. Native foundation and dependencies

Use modern standard C++ infrastructure rather than porting Bart's Lib verbatim. Bart's Lib is a conceptual reference, not a source dependency. Its LSM/HSM timing gates, UNBLOC timeout helper, generic list template, lightweight process registry and profiling are useful examples of minimal interfaces. Retain the philosophy, not the custom list or legacy timing implementation.

The agreed initial technical direction is C++20, CMake, SQLite, TCP/IP and standard-library containers, timing, ownership and concurrency mechanisms. Use established libraries for functionality that the standard library does not adequately provide. GLib 2.0 is a possible portable dependency if it brings meaningful benefits; it is distinct from glibc and is not a mandatory dependency. Selection of JSON, socket, TLS, logging and other libraries requires a small implementation decision, not an architectural redesign.

| Need | Preferred starting point |
|---|---|
| Containers / queues | Standard containers with suitable synchronization where needed |
| Generic reuse | Templates and typed contracts |
| State identifiers | Typed enums or equivalent clear representation |
| Elapsed timing | `std::chrono::steady_clock` |
| Lifetime | RAII and explicit ownership |
| Threads | Standard C++ threads or established host-backed abstraction |
| Profiling | Simple monotonic elapsed-time instrumentation |

Generic infrastructure must be easy to use. A common state-machine base may expose generic advancement/finished semantics, with templated internal state types where useful. A heterogeneous scheduler can consume a common base contract. Do not invent template layers purely to wrap standard containers without adding behavior. The actual class hierarchy, signatures and allocation/ownership model remain to be designed.

The foundation shall be independently testable without inference, SQLite, VS Code or agent functionality. A minimal program can instantiate persistent machines, spawn temporary workers, progress through multi-state initialization and shutdown, wait, time out, and safely retire. The foundation does not need a bespoke thread manager, linked-list implementation or operating-system scheduler.

# 12. Communications and control protocol

## 12.1 Custom logical protocol with JSON encoding

Use our own minimal structured protocol over TCP/IP. JSON is the initial codec, not the architectural definition of the message. A future binary encoding must be possible without changing consumers' functional contracts. Do not adopt JSON-RPC as a mandatory protocol. Both endpoints can originate requests, responses and notifications. The engine has authority for its control operations; protocol symmetry does not imply unrestricted mutual control.

```text
Logical service/control contract
            |
      message structure
            |
      JSON codec (initial) / future binary codec
            |
         framing
            |
       TCP connection
```

The TCP connection is itself a state machine or a service implemented by state machines. It handles partial reads, partial writes, connection establishment, failure, shutdown and reinitialization independently of the agentic controller. TCP is an ordered byte stream, not a message transport; do not assume one read contains one JSON object.

A length-prefixed frame is the proposed initial framing, with room for protocol/codec identification. The exact header fields, byte order, length interpretation, supported versions, maximum frame size and negotiation strategy are not yet frozen. Define them in the Stage 0 interface contract before parallel implementation. A future binary codec must not require a rewrite of the invocation/control API.

## 12.2 Logical message categories

| Category | Required meaning |
|---|---|
| Invocation | Request an exposed function or engine control operation |
| Result/error | Correlated coherent response or explicit failure |
| Notification/event | Indicate an occurrence without demanding a synchronous reply |
| Stream/snapshot | Represent evolving NOW data, with appropriate sequencing and identity |
| Discovery | Identify exposed functionality and compatible contracts |
| Control | Request lifecycle or operation controls through ordinary invocation semantics |

Register, Invoke, Respond and Notify are useful minimal conceptual operations. Do not create a new wire command for every capability. Multiple outstanding invocations are distinguished by identity. Late, duplicated, invalid and uncorrelated responses shall not be mistaken for a different execution. Receiving a transport acknowledgment is not equivalent to a committed operational result or a delivered model observation.

The protocol shall have bounded queues/frame sizes and explicit failure handling. A slow subscriber must not stall a producing subsystem. Define how reconnect, snapshots, missing live data and committed-history queries work; do not promise exactly-once remote side effects merely because TCP is reliable while connected. Do not automatically repeat an ambiguous external action on reconnection.

## 12.3 Common engine control interface

The VS Code interface and another Moriarty must use the same engine control mechanism. Human UI, native editor clients, automated peers and external services are all consumers of exposed functions. Typical functions include submitting instructions, reading status/results, assignment management, pause/resume, pending-result disposition, cancellation, event subscription and configured approvals. Define these once. No separate inter-agent RPC protocol, special overseer mode or supervisory engine is required.

# 13. Database scopes, logical records and agent collaboration

## 13.1 Both engine and project databases

A single authoritative record does not imply one physical database file. Support engine-wide and project-scoped databases, and do not hardcode those as the only permissible scopes. Each logical authoritative record has exactly one defined authoritative location. The database abstraction resolves named scopes into appropriate connections. Projects are persistent scopes of related activity and information, not necessarily editor workspaces or repositories.

Illustrative placement (not a frozen schema):

| Engine scope | Project scope |
|---|---|
| Engine settings and provider configuration | Project configuration and knowledge |
| Engine/agent identity and project registry | Project-associated assignments and conversations |
| Unscoped work and global conversations | Project invocations, outcomes and evidence |
| Engine-wide scheduling configuration | Project history and delivery obligations |

The placement of cross-project conversations, identities, deliveries and references needs an explicit contract. Avoid duplicating facts in both scopes. Cross-scope identifiers must be resolvable, including when a portable project is opened in another engine. If a reference is unavailable, report that. Physical location is not the record's logical identity.

SQLite permits multiple database files and attached-database queries. Do not assume cross-file WAL transactions are jointly crash-atomic or cross-file foreign keys enforce relationships. Data requiring an atomic invariant should be colocated or have an explicit consistency contract. Project portability requires a consistent export/backup mechanism, not copying a live database file while ignoring its WAL. Shared project access requires compatible schema, connection and filesystem arrangements; do not assume arbitrary network filesystem sharing of SQLite is safe. Remote engines can instead exchange information through their common interface.

## 13.2 Logical data contracts before DDL

The following logical entities are design candidates, not a requirement for one table per entity or a complete physical schema. Normalize around data and relationships. Reuse common invocation, execution and observation structures across Bash, Git, MQTT, inference and future capabilities where semantics genuinely coincide.

| Entity | Meaning / required relationships |
|---|---|
| Principal / agent | Stable identity and configuration association; authentication identity is separate from operational identity |
| Project / scope | Durable scope identity and association to storage |
| Conversation | Interaction scope with ordered typed history; not mandatory for all activity |
| Assignment | Objective entrusted to an agent; may originate from another engine or trigger |
| Operation | Independently managed work with identity, lifecycle and explicit associations |
| Invocation | Requested capability and structured parameters; belongs to relevant operation |
| Execution | Actual attempt associated with invocation; attempt identity and known dispatch facts |
| Observation | Resolved information/outcome, associated with its actual producer or execution |
| Event | Recorded occurrence or transition with structured identity and ordering |
| Projection | Derived representation for a specific inference or presentation purpose; not history authority |
| Delivery | Obligation/disposition to present specified information to a consumer |
| Evidence | Retained data and metadata with structured links, availability and integrity information |

Resources need not have a universal persisted claims table. Represent domain-specific durable resource information only where the data warrants it. A subsystem may use zero new tables. A new table is justified by a genuinely distinct relational data category, not by a new code directory or driver.

Record ordering, typed references, idempotency and lifecycle transitions explicitly. Preserve distinctions among requested, dispatched, executing (where known), outcome recorded, pending delivery, delivered and acknowledged/discarded. A single completed boolean is insufficient for all of those facts. Use database constraints and transactional mutations to protect invariants; avoid speculative advancement or duplicate execution caused by racing consumers. A runtime handle is never the sole durable reference to an execution. Actual schemas, primary keys, indexing, retention and migration rules must be approved through the contract stage.

## 13.3 Schema reuse assessment

Design the needed logical semantics first and map them onto the existing schema. Do not blindly retain every table and do not discard a sound structure merely because it predates C++.

| Existing area | Direction |
|---|---|
| Project SQLite schema, evidence graph, TODO and host-event records | Prefer reuse of sound relational structures and semantics; verify current schema and migration compatibility |
| CompletedDelivery | Preserve durable delivery concepts; integrate steering dispositions |
| Context projector and budget planning | Reuse functional algorithms behind service contract; remove transport-array authority |
| Inference adapters and streaming/progress tracking | Initially reuse via bridge; later replace independently if beneficial |
| Managed command engine and tool registry | Reuse functionality; preserve submit/settlement distinction and local stream serialization |
| Chat orchestration and reconciliation | Extract useful services; replace legacy lifecycle ownership |
| Conversation JSON mirror and webview transcript authority | Replace with SQL-owned typed history |
| Procedural ToolLoop | Replace as execution authority; do not port it line by line to C++ |
| Legacy notes/replay and synthetic continuation | Retire from authoritative progression once replacement is proven |
| P2P/team, ChatGPT-plan, installer, UI internals, indexing placement | Inspect current implementation before making detailed reuse decisions |

The architectural audit is the source of this initial disposition (§16). It does not establish that every existing module is ready for direct reuse today. Audit details, actual current entry points, and migration data shall be checked against the implementation branch. No automatic migration or deletion of production history is authorized by this document.

## 13.4 Moriarty controlling Moriarty

An overseer is simply a Moriarty instance with an assignment to coordinate other Moriarty instances and access to their ordinary engine control interface. The interface required for native VS Code already provides the mechanism. Do not implement a separate overseer engine, privileged execution mode or distinct control protocol.

```text
Moriarty with coordination assignment
       | same engine-control contract over TCP/IP
       +-- Moriarty One
       +-- Moriarty Two
       +-- Moriarty Three
```

The topology need not be hierarchical. Agents can collaborate or delegate as configured. Each engine retains its own authoritative operational state; project information may be shared or transferred through appropriate contracts. An agent-facing capability can expose the same controls used by the human interface, without changing the receiving engine. Permission and trust policies belong to the connection/operator configuration. Avoid uncontrolled recursive delegation and ambiguous ownership of assignments through ordinary explicit assignment identity and configured policies, not another supervisory architecture. Multi-engine orchestration is a future integration demonstration, not a prerequisite to the first native agentic cycle.

# 14. Configuration, authentication and security

Moriarty operates inside a security environment; it does not replace that environment. The host OS enforces process and filesystem permissions, external systems enforce their own access restrictions, database facilities enforce their own transaction semantics, network configuration determines reachability, and communication drivers establish trusted/protected connections. Do not invent a mandatory native security bureaucracy or home-grown cryptography.

Authentication is an interchangeable service. Human login is optional for local operation. Generic OpenID Connect (OIDC, the identity layer over OAuth 2.0) is a suitable initial external authentication direction, with the maintainer's Authentik deployment on vandebelt.org as the intended first test. Google, Apple and other compatible providers are future integrations. Public-key/SSH-compatible access and service credentials are desired alternatives; use established protocols/libraries and never transmit private keys. Exact support, login flows and authentication library choices are deferred. No credentials are included in this specification.

For native clients, prefer browser-mediated OIDC flows with PKCE when implemented, not collection of provider passwords. Optional account linking must be explicit; do not infer identity from email matches. A principal's authentication method and its operational identity are separate. Automated engines may use configured service credentials, public-key authentication, mutual TLS or an appropriately trusted tunnel as supported by the connection implementation.

Local host-managed testing should require no internet login or third-party account. Proposed secure default: loopback binding and a private ephemeral session credential established by the host through a suitably protected startup mechanism. Loopback alone is not authentication. Remote engine-control access is powerful because it can expose command execution and other capabilities; enable it deliberately only behind the configured trust/protection boundary. Do not expose a default unauthenticated network control listener. The application need not duplicate transport authentication, but must enforce the selected connection contract and any configured restrictions at the boundary.

Available tools, read-only modes, approvals and operator restrictions are optional configurable behavioral policies. The operator may choose unrestricted functionality within the trusted host environment. Existing restrictions should be retained as configurable features where useful, not made prerequisites to a general-purpose engine. Authentication does not inherently grant every function: the configured trust and capability policies determine access. No elaborate built-in RBAC hierarchy is mandated. Configuration shall be scoped and persisted appropriately; secrets should use the host/credential mechanism rather than being emitted into telemetry, source or model context. The wrapper only exposes the intended callable service surface even in an unrestricted capability configuration.

# 15. Staged implementation and migration

## 15.1 Repository and development isolation

Keep the engine as a subproject in the existing repository. Proposed layout (adjust to repository conventions after inspection):

```text
Moriarty/
  engine/
    CMakeLists.txt
    include/
    src/
    tests/
  protocol/
    specifications/
    schemas/
  src/extension/engine-bridge/
  docs/
  ... existing extension ...
```

The native project must build independently. Use dedicated branch/worktrees and isolated build/test/package output paths. No production VSIX replacement, publishing, production DB migration or automatic Bootstrap deployment during experimental foundation work. The current stable development environment must continue working. Record exact build provenance and verify the actual artifact used for each live demonstration, not merely that a source build passed.

The existing development agents can split foundation, persistence and communications work only after their shared contracts are agreed. Do not have three agents independently invent incompatible interface types. The maintainer has not yet assigned these workstreams to specific agents or selected a branch name. Workstream boundaries are suggestions, not authorization to create branches or perform builds now.

## 15.2 Dashboard from the beginning

**All new engine output goes straight into the new dashboard.** This changes the earlier idea of integrating UI after functional parity. The existing canvas/dashboard framework becomes the native engine development console from its first executable stage. Initially capture process output through an isolated, non-blocking adapter; once the protocol exists, consume structured engine telemetry and state snapshots through the common interface. Do not build a disposable separate GUI or make the dashboard necessary to run the engine.

Expose actual telemetry as available: engine identity/lifecycle, active and retired SM instances, current state and phase, progression/timeout events, DB commits and notifications, bridge traffic/correlation, provider status, NOW streams and WAS outcomes, pending deliveries and error records. Separate diagnostic display from model context. Provide event-console output and appropriate controls as they become supported. No invented live data; explicitly distinguish test fixtures and simulation from real runtime. Dashboard refresh, rendering and subscription must not pace the engine. A dashboard disconnect shall not stop a hosted engine while the host remains alive, nor an independent engine.

The dashboard simultaneously tests the canvas framework, process integration, communications, observability and the common engine-control API needed for eventual Moriarty-to-Moriarty operation. This is a permanent operational and diagnostic interface, not an independent authority.

## 15.3 Stage gates

Proceed in small, independently executable steps. The following sequence consolidates the review; dashboard integration is continuous rather than a late stage. Parallel work is acceptable where interface contracts and stage dependencies permit. Each stage records actual evidence, limitations and the remaining work. Passing unit tests alone is not closure.

| Stage | Deliverable | Required exit demonstration |
|---|---|---|
| 0 | Contract and inventory review | Approved architecture; actual existing tool/inference entry points; preliminary relational mapping; SM/notification/control/framing contracts; isolation plan |
| 1 | Native execution foundation | Standalone C++ program advances multiple persistent and temporary SMs, handles wait/timeout/init/shutdown/retirement; output visible in dashboard; no model or DB required |
| 2 | SQLite authority | Commit an input/result, notify relevant SMs, rebuild pending work after restart, demonstrate concurrent reads/writes and isolation of slow DB work |
| 3 | TCP and codec | Bidirectional JSON echo/invocation between C++ and TS, fragmented/coalesced frames, multiple correlation IDs, failure and clean shutdown; dashboard sees actual traffic |
| 4 | Universal TS wrapper | Invoke an existing functional method and common tool dispatcher without legacy loop; demonstrate explicit callable surface, structured outcomes and isolation |
| 5 | Intent inference | C++ requests a real inference via TS bridge, Intent routed to Skynet; verify selected provider and response identity; no development-provider contamination |
| 6 | NOW/WAS | Live thinking/tool-writing/response display; commit resolved logical blocks; incomplete tool call does not execute; live consumers may lag or disconnect |
| 7 | First complete agentic cycle | User instruction -> inference -> read-only tool -> recorded result -> further inference -> final response -> waiting; inspect database and dashboard |
| 8 | Controls and continuity | Pending-result send/withhold/delete, resume, cancellation, missing outcomes, controlled host shutdown, restart without fabricated continuation |
| 9 | Functional expansion | Existing context/evidence/TODO/Bash/Git/MCP and other services integrated progressively; actual end-to-end behavior and parity evaluated per capability |
| 10 | Native-interface operation | Dashboard and ordinary interaction interface operate through common control contract; hosted/independent modes and another client demonstrated; no presentation-owned transcript |
| 11 | Selective native service migration | Replace selected remote drivers individually where justified; validate interchangeability and retire legacy authority only after maintainer acceptance |

Stage 7 is the first functioning miniature Moriarty, not a release-readiness claim. Stage 10 does not mean that dashboard integration waits until then; it means usable broader interface integration is demonstrated. Stage 11 is not a mandate to port every TypeScript service. Additional provider, authentication, editor and multi-engine integrations can follow independently.

## 15.4 First implementation assignments (proposed)

### Contract review, before writing the foundation

Read this specification and the existing Moriarty architectural audit. Inspect the current worktree and locate the real common tool dispatch, provider invocation, Intent selection, database schema/transaction paths and dashboard integration contracts. Produce a concise design/compatibility note identifying the actual locations and any legacy ownership entanglement. Do not refactor unrelated code or change production behavior during inspection. Establish minimal shared types and an interface test strategy; flag a conflict with the governing invariants rather than work around it.

### Native foundation workstream

Implement the smallest independently buildable C++ foundation: generic SM advancement, collection registration and retirement, timing helpers, bounded execution discipline and lifecycle signal handling. Use standard containers and OS-backed threads where appropriate. Demonstrate dynamically added independent workers, self-managed timeout, multi-state init/shutdown and safe retirement. Report actual scheduler responsiveness under load, not just total work completed. No database or inference dependencies in the generic foundation.

### Persistence workstream

Design the minimal relational entities needed for the first agentic cycle and engine/project scope abstraction. Map existing reusable schema semantics before DDL. Provide transactions, committed-change notification and subsystem-owned relevance evaluation. Demonstrate notification correctness after commit/rollback, competing access, missing outcomes and restart. Select a simple visibility mechanism across the chosen connection model; do not introduce a global resource lock or universal event platform.

### Communications and bridge workstream

Specify logical envelopes and actual framing, JSON codec, correlation, control/discovery and stream semantics. Build the C++ and TS endpoints with common contract fixtures. Reuse existing JSON entry points instead of hand-writing a wrapper for every tool. Verify the bridge never invokes the legacy agentic loop for experimental work. Connect the dashboard continuously and test with Intent/Skynet only when the prerequisites are ready.

All workstreams shall preserve the standard development environment. Do not add a second authority, UI-driven execution, hidden retries, generic lock manager, bespoke startup dependency controller or blocking callback chain. Existing command-tool restrictions remain in force for development agents, including no `sleep` in `run_command`; this restriction is not a prohibition on an OS scheduler yielding or a native runtime using an appropriate timer mechanism.

## 15.5 Release and migration discipline

Maintain the existing 0.1.x reliability/release work independently of native reconstruction. No release date is implied. Native 0.2.0 shall not be declared ready merely because the engine builds or a demonstration works. Migrate existing data only with a separately approved mapping, compatibility check, rollback/export path and real historical continuity verification. Preserve unknown legacy associations as unknown; never fabricate observation IDs or silently drop historical records to make a context fit. Retire obsolete mechanisms only when their replacement has passed the relevant operational demonstrations. Do not rewrite Git history or delete legacy implementation before approved retirement.

# 16. Verification and architectural acceptance

Verification is stage-specific, evidence-driven and demonstrates architecture as a system. Use unit tests where they provide useful coverage, contract tests for the cross-language boundary and live representative behavior for architectural acceptance. Do not substitute a large test count for working progression or add redundant harnesses solely to increase counts. Initial numerical latency/throughput targets remain to be set from representative measurements rather than fabricated requirements.

| ID | Demonstration | Acceptance condition / evidence |
|---|---|---|
| V01 | Multiple SM instances | At least several simultaneous workers advance independently at distinct states; dynamic admission/retirement safe; actual state traces |
| V02 | Waiting and timing | Waiting SM checks and returns; still gets recurring turns; owns timeout/failure/shutdown; elapsed time independent of pass count |
| V03 | Slow work isolation | Deliberately slow DB/I/O/CPU work does not freeze unrelated scheduler, dashboard or cancellation path; measured progression gaps |
| V04 | Initialization races | Consumers never use partially ready dependencies; failed init handled by dependent SM; shutdown ordering safe |
| V05 | Transaction correctness | Readers/writers use SQLite concurrency; no duplicate conflicting mutation; committed facts visible; rollback not announced as committed |
| V06 | Notification discipline | Simple and shared-table notifications trigger correct relevance analysis; handler returns promptly; duplicate/lost hints do not lose pending work or repeat side effects |
| V07 | Scope isolation | Engine and distinct project data resolve correctly; no cross-project leakage or duplicate authoritative facts; consistent transfer/export design |
| V08 | TCP protocol | Partial/coalesced frames, simultaneous requests, malformed/oversized messages, disconnect and late responses handled; structured correlation trace |
| V09 | Bridge reuse | Existing JSON function/tool executes through generic dispatch without old loop; adding a conforming service does not change transport/controller |
| V10 | Intent inference | Real Skynet response via Intent; verify configured backend and request association independently |
| V11 | NOW/WAS | Live partial content visible, coherent record committed before dispatch; partial tool invocation never executes; slow/disconnected UI does not impede production |
| V12 | Agentic cycle | Actual model -> read-only tool -> result -> model sequence; database records and final response; agent returns to waiting; next user message proceeds |
| V13 | Parallel tools | Independent instances coexist; shared Bash stream serialized locally; no universal resource claim mechanism |
| V14 | Pause and steer | Existing work continues, automatic model delivery stops; all three dispositions work, history retained; resume normal, no synthetic Continue |
| V15 | Restart and absent outcome | Ordinary initialization resumes eligible work; recorded results remain accessible; missing outcome reported accurately; ambiguous action not blindly repeated |
| V16 | History and context | Rebuild model context from durable records; compaction does not erase facts; evidence references resolve or report actual absence |
| V17 | Consumer independence | Close/reopen dashboard during active work; engine remains responsive, display reconstructs from queries/snapshots; no UI transcript needed |
| V18 | Hosting lifecycle | Hosted process exits with owner through controlled shutdown; independent engine survives client exit; runtime resources accounted where possible |
| V19 | Driver substitution | Two conforming implementations of a service interchangeable without modifying consumer; codec/transport separation verified |
| V20 | Control and trust | Authorized second client uses same controls as VS Code; local defaults and configured connection trust enforced; optional restrictions honored |
| V21 | Extensibility | Add new capability without changes to agentic loop, scheduler or unrelated tables; demonstrate shared infrastructure |
| V22 | Self-hosted testing | Existing Moriarty invokes/observes experimental engine through development environment with separate data; actual DB/telemetry and build provenance |

For each gate report branch/commit, build command and artifact identity, isolated database/host configuration, test or demonstration procedure, expected/observed behavior, relevant timing/correlation evidence, failures and limitations. Distinguish source review, automated tests, synthetic fixtures, live inference and operator-observed UI results. Never claim that a live test was performed when only code or fixtures were inspected. Obtain maintainer review at consequential contract and migration boundaries.

The implementation is nonconforming if it reintroduces a procedural agentic call stack as state authority, blocking scheduler/dispatcher, UI-owned conversation, hidden historical truncation, unbounded automatic retries, controller-specific tool/provider cases, duplicate engine authority or invented external outcomes. Fix the boundary, not merely the symptom.

# 17. Consolidated invariant register

This is the governing register for implementation and review. A0–A18 retain the original audit vocabulary; A19–A57 incorporate the subsequent maintainer review. Wording is consolidated to reflect the latest decisions. The later meanings of A32–A35, A39, A52 and A54 supersede earlier proposals using those numbers. These are requirements, not a mandate to implement a separate class or subsystem per invariant.

| ID | Invariant | Requirement |
|---|---|---|
| A0 | Single authority | Each authoritative fact has exactly one authoritative representation/location; no competing owners. |
| A1 | Explicit state machines | Independently progressing stateful work has explicit states and transitions; no procedural stack as authority. |
| A2 | Controller/worker separation | Controllers coordinate; workers and drivers perform functional work. |
| A3 | Independent progress | Unrelated work must not be obstructed by a waiting or slow operation. |
| A4 | Distinct lifecycle facts | Submission, execution, settlement, persistence and delivery are distinguishable. |
| A5 | Structured identity | Stable structured identities and relationships survive transport and restart; no identity extraction from presentation text. |
| A6 | Durable reconstruction | Authoritative records are sufficient to reconstruct known facts and discover outstanding responsibilities. |
| A7 | Presentation is derived | UI and presentation state never define authoritative history or execution. |
| A8 | Bounded behavior | Work, waits, retries, queues and resource use have appropriate bounds; deliberate persistent idle waiting is allowed. |
| A9 | Terminal accounting | Known outcomes, owned resources and outstanding obligations are accounted for before ordinary retirement. |
| A10 | Model-independent continuity | Recovery does not depend on a model remembering previous procedural state. |
| A11 | Common behavior once | Equivalent functionality uses common implementation infrastructure where appropriate. |
| A12 | Explicit dependencies | Necessary ordering is explicit; independent work remains independent. |
| A13 | Serialization boundary | Serialized transport/presentation is not the internal authoritative working structure. |
| A14 | Capability extensibility | Adding capabilities shall not inflate the execution controller with domain-specific behavior. |
| A15 | Transactional mutation | Authoritative mutations enforce the required integrity/ownership constraints through defined transactions. |
| A16 | Isolate or yield long work | Expensive I/O and computation are isolated or bounded and incrementally progressed. |
| A17 | Authoritative completion | Completion derives from recorded outcomes and settled obligations, not function return or a UI event. |
| A18 | Non-blocking execution | No blocking scheduler, notification dispatcher or unrelated execution path. Isolate unavoidable synchronous APIs. |
| A19 | Consumer independence | Presentation, diagnostics and notification consumers cannot pace producers or compromise authoritative state; required deliveries remain discoverable. |
| A20 | Implementation independence | Consumers depend on abstract functional/lifecycle contracts; concrete drivers are selected outside the consumer. |
| A21 | Encapsulate complexity | Composable abstractions resolve implementation differences at the appropriate boundary. |
| A22 | Database supremacy | SQL is sole authority for durable operational information; all other copies are derived or provisional. |
| A23 | Database-driven progression | Committed changes initiate refresh analysis; consumers determine relevance and eligible work from authoritative records. |
| A24 | Minimal notification handling | Determine relevance, mark refresh or enqueue identity and return; no actual work execution or blocking. |
| A25 | Incremental progression | Each scheduling invocation permits bounded progress, not an obligation to finish. |
| A26 | Independent instances | Independently progressing work instances have individual identities, states and lifecycles; multiple instances can coexist. |
| A27 | Scheduler ignorance | Scheduler calls every unfinished registered instance without interpreting domain states or timing. |
| A28 | Universal opportunity | Waiting, initializing, operational and shutting-down unfinished SMs all receive recurring turns. |
| A29 | State-owned timing | Each SM owns elapsed-time checks, deadlines, retries and timeout transitions. |
| A30 | Explicit retirement | Remove a normally retiring SM only after its finished state and required shutdown settlement. |
| A31 | Cadence independence | Do not depend on fixed tick resolution, pass counts or hardware scheduling arrangements for state semantics. |
| A32 | Local concurrency management | Use native DB/OS/service mechanisms; a subsystem serializes only its inherently serialized resources. |
| A33 | Execution environment independence | Host OS manages threads/processes and limits; do not duplicate CPU scheduling or depend on hardware thread topology. |
| A34 | NOW/WAS separation | Live evolving data is distinct from coherent committed records; live observation does not govern production. |
| A35 | Semantic completeness | Consumers of resolved data receive coherent objects, not transport fragments; producers own assembly and validation. |
| A36 | Persistent agentic progression | Agentic SM remains available for events; a response or assignment ending is not inherently SM retirement. |
| A37 | Consumer disconnection independence | Disconnecting an interaction/presentation consumer does not inherently terminate engine work. |
| A38 | Initialization-driven continuity | Ordinary initialization discovers relevant pending facts and responsibilities; no restoration of procedural stacks. |
| A39 | Truthful absence | Report missing records as missing; no invented outcome or automatic repetition of ambiguous action. New investigation is new identified work. |
| A40 | Delivery-controlled progression | Pause gates automatic next inference; explicit steering supports send/withhold/delete delivery choices; resume reopens gate. |
| A41 | Common data semantics | Tables represent logical data categories and relationships, not arbitrary subsystem boundaries. |
| A42 | Independent lifecycle progression | Each subsystem manages initialization, operation and shutdown as phases of its own SM, with as many internal states as needed. |
| A43 | Dependency readiness | Concurrency-safe readiness and failure conditions prevent use of incomplete dependencies and lifecycle races. |
| A44 | Hosting independence | Same engine supports host-managed subprocess and independently managed operation. |
| A45 | Lifecycle ownership | Designated lifecycle owner governs engine lifetime; connecting as consumer does not confer ownership. |
| A46 | Language-independent communication | External services and clients use structured language-independent contracts. |
| A47 | Implementation locality independence | Consumers do not depend on native/local/remote placement of a conforming service. |
| A48 | Incremental migration | Existing functional code can be reused through remote drivers while native implementations develop independently. |
| A49 | Generic infrastructure | Reusable type-safe generic components implement common behavior; use standard infrastructure rather than bespoke duplication. |
| A50 | Serialization independence | Logical protocol is independent of codec, framing and transport implementations; initial encoding is custom JSON over TCP. |
| A51 | Scoped database authority | Multiple named relational DB scopes are supported; each fact has one authoritative location. |
| A52 | Operator independence | All clients, including other Moriarties, use the same engine-control contract; no special overseer architecture. |
| A53 | Authentication independence | Authentication uses interchangeable identity mechanisms, not one required provider. |
| A54 | Security responsibility separation | Rely on host, connection and external-system security; identity and configured permissions are distinct. |
| A55 | Local operational independence | No required external identity service, internet login or third-party account for local operation. |
| A56 | Configurable restrictions | Capability restrictions and approvals are operator policies, not mandatory constraints on the fundamental engine architecture. |
| A57 | Trusted communication boundary | Connection implementations establish deployment-appropriate trust/protection before exposing control functionality. |

## 17.1 Explicitly rejected designs

These are not deferred features; they were rejected during the review and shall not be quietly reintroduced under different names:

- A single global procedural execution loop or one blocking call chain per assignment.
- A scheduler with tool-specific states, timeouts, dependency eligibility logic or hardware-thread scheduling policy.
- A global resource claims table, universal acquisition/arbitration subsystem or SQLite lock manager.
- A central startup dependency resolver that orders every subsystem through sequential awaits.
- A mandatory external recovery investigator that guesses missing outcomes or automatically reruns ambiguous work.
- A webview transcript as durable history, model-context compaction as history deletion, and synthetic Continue messages as recovery.
- Mandatory subsystem-specific tables or arbitrary JSON blobs replacing proper relational design.
- A separate overseer engine or inter-agent protocol when the common control interface already provides the mechanism.
- A separate bespoke GUI testing application or mandatory external login for local engine development.
- Porting Bart's Lib wholesale, recreating standard linked lists, or porting inherited ToolLoop to C++ line by line.

# 18. Reference evidence and unresolved implementation decisions

## 18.1 Reference material

The following supplied material informs this specification. The maintainer's review is the source of the new architectural decisions, not the claim that the reference implementations satisfy every new invariant.

- **Architectural Audit Report – Moriarty**, 437 lines, supplied and saved to the ChatGPT Library as `Architectural Audit Report — Moriarty.txt`. Relevant sections: §1 executive summary, §§7–11 execution/coordination/context/recovery, §15 original conformance matrix, §16 reuse assessment, §17 foundational deficiencies, §18 limitations. Audit records inspected implementation and explicitly distinguishes observed, inferred and unverified issues. No new source audit or live run was performed in preparing this specification.
- **Architectural Audit Report – core-8-daemon**, supplied reference report (not proprietary original project). SQL guard queries, durable flags, process isolation and ordinary restart discovery inspire the authority/notification design. Do not copy untransactional external dispatch behavior, shell concatenation or manual list defects. The maintainer's design review supersedes assumptions about workload and any claim that guard idempotence proves exactly-once side effects.
- **Architectural Audit Report – firefly**, supplied reference report. Independent FreeRTOS tasks, stateful effect objects and partition-update state machine inspire incremental execution, local timing, bounded waiting and cleanup. Its 10 ms interval reflects its embedded environment. Do not prescribe this tick or assume its volatile state provides durable restart continuity.
- **Bart's Lib reference files**: `bartslib.cpp` (HSM and LSM implementation), `bartslib.h` (UNBLOC, LSM, HSM and uLSM), `README.md` (usage examples), `util.cpp`/`util.h` (Linux timing and generic list), `threadmanager.h` (PID registry specialization). These illustrate simplicity and template reuse. No original source inclusion or port is required.
- Existing Moriarty hierarchical tool design and runtime infrastructure remain functional-contract references. Inspect the latest repository version before freezing bridge method names, inventory and response shapes. The new specification governs orchestration, not an unapproved redesign of the public tool vocabulary.

## 18.2 Decisions still open at implementation-contract level

The architectural direction is settled, but these details have deliberately not been invented in this document. Stage 0 shall address those required for the next stage and defer the rest until relevant.

| Decision | Required before |
|---|---|
| Actual branch/worktree allocation, subproject paths, build/test output isolation | Stage 1 |
| Generic C++ class contracts, ownership and safe registration/retirement, thread arrangement and scheduling cadence | Stage 1 |
| Dashboard process output capture and fixture/real-telemetry distinction | Stage 1 |
| Logical record placement, schema version, ordering/identity keys, DDL and retention; existing schema reuse map | Stage 2 |
| Commit visibility across connections, notification mechanism and recovery of missed hints | Stage 2 |
| JSON/socket library, frame header/limits, version, correlation, reconnect/backpressure and logical message schemas | Stage 3 |
| Local host credential bootstrap and host-death detection | Stage 3/4 |
| Real TS callable entry points, generic method resolver, old-loop bypass and persistence ownership | Stage 4 |
| Intent configuration path, Skynet endpoint/model and inference invocation contract | Stage 5 |
| NOW chunk/snapshot ordering, interrupted data policy, bounds and logical resolution rules | Stage 6 |
| Agentic event order, projection contract and provider tool-result ordering | Stage 7 |
| Multi-result steering, shutdown deadlines, restart/missing-outcome semantics at each capability | Stage 8 |
| Legacy history/evidence migration, portability, archive/retention policy and current parity requirements | Before production migration |
| Remote connection/authentication mechanisms, external integration and multi-agent policies | Before corresponding exposure |
| Performance thresholds, platform support, packaging and release acceptance | Before production release |

Do not treat these open implementation details as permission to revisit the governing architecture without maintainer review. Conversely, do not claim that a proposed illustrative method or schema is an approved implementation contract.

## 18.3 Immediate next action

Present this document for maintainer acceptance, then authorize **Stage 0: contract and inventory review** as a bounded assignment. Establish the smallest common contracts needed for the first native foundation, database and communication milestones. Keep all existing production paths working. Begin dashboard integration with the first engine process. The first complete demonstration uses Intent/Skynet and an existing read-only TypeScript tool through the universal JSON bridge.

The goal is not another elaborate architecture. The goal is a small, functioning native engine whose behavior follows naturally from authoritative records, independent state machines and simple abstractions.

# 19. Operator supplementary requirements (2026-12-16)

The following requirements were issued by the maintainer after the Stage 0 contract review. They supplement this specification and take precedence where they refine an earlier proposal. They do not alter the architectural principles of §§1–18, the invariant register of §17, or the explicitly rejected designs of §17.1. Items still open are marked as such and remain governed by §18.2.

## 19.1 Repository integration

Integration of the current remote `week51` into the native engine development branch is authorized, with unrelated local modifications preserved. Incoming changes are reviewed before integration, and any genuine architectural conflict is reported rather than silently compensated. The integrated changes were confined to the sparse tool-result contract and its tests; no architectural conflict arose.

## 19.2 Native subproject organization

The approved layout places the native engine inside the repository as an independently buildable subproject:

```text
engine/
  CMakeLists.txt
  include/moriarty/engine/
  src/
  tests/
  protocol/
docs/native-engine/
```

Native protocol specifications belong within the engine subproject. The existing `src/protocol/` — the TypeScript gateway, P2P and remote-inference protocol — remains independent and untouched. The engine remains independently buildable without requiring the TypeScript extension build or VS Code.

## 19.3 State machine architecture

### 19.3.1 State representation

Each state machine owns its internal state. State identifiers are represented using namespaced enums. The first 256 state values, `0x0000` through `0x00FF`, are reserved for common system-defined states reused across state machine implementations. Subsystem-specific states begin at `0x0100`. A common vocabulary for system states — including initialization, reinitialization, error handling, shutdown and finished states — is established during the native foundation assignment. The reserved range must not be prematurely populated. Individual state machines may define additional internal initialization, operational, error-handling and shutdown states as required.

This refines §11's "typed enums or equivalent clear representation" and supersedes any proposal of an opaque numeric state identifier.

### 19.3.2 State progression

Each individual state is responsible for determining its own progression. A state may remain in its current state, advance to another operational state, enter an error-handling state, enter a reinitialization state, enter a shutdown state, or reach a finished state after settling its responsibilities. There is no prescribed universal progression sequence.

Ordinary C++ switch statements are used for state-specific execution. Handler registration, dispatch tables, transition maps and a centralized state transition controller are prohibited. Each scheduling opportunity allows the state machine to execute a bounded amount of work and return, consistent with A25.

### 19.3.3 Public state access

Every state machine's actual current state must be publicly readable through the common base interface. The common base also provides a public method for changing the state, because external state changes are legitimate operations: another subsystem or the operator may request reinitialization or shutdown by changing the state. Within its own implementation a state machine may assign its internal state variable directly and is not required to call the public setter for its own transitions.

The common infrastructure accounts for state-entry timing and safe state publication without imposing unnecessary complexity on individual implementations. External state changes occurring concurrently with state execution must be addressed so that no transition is accidentally lost and no data race arises. The base provides infrastructure, not execution policy.

### 19.3.4 Instance independence

Multiple instances of the same state machine implementation may coexist. Five independent Bash sessions may have five independent state machine objects, each with its own identity, current state, runtime resources, timing information and operational responsibilities. Independent state machine instances must not be replaced by a centralized subsystem maintaining an array of instance states. This reaffirms A26.

## 19.4 Mandatory native C++ coding conventions

The switch statement formatting convention below is mandatory throughout the native C++ project.

```cpp
switch (state)
{
    case bash::WAIT:
    {
        if (completed())
            state = bash::RESOLVE;
        else if (timedOut())
            state = system::ERROR;
    }

        break;

    case bash::RESOLVE:
    {
        resolve();
        state = bash::PERSIST;
    }

        break;

    default:
    {
        state = system::ERROR;
    }

        break;
}
```

Requirements:

- Every `case` and `default` body has an explicit scope block.
- Opening and closing braces occupy separate lines.
- The normal terminating `break;` lies outside the case's scope block.
- A blank line separates the closing brace from the terminating `break;`.
- Switch-exiting `break;` statements are not buried within state execution bodies without explicit justification.
- Implicit fallthrough is prohibited.
- Appropriate compiler warnings are enabled, including `-Wimplicit-fallthrough` where supported.

This is a correctness-oriented convention, not a cosmetic preference. It establishes a clear distinction between a state's execution body and the switch statement's control flow, reducing accidental skipped execution and unintended fallthrough. These conventions are recorded in durable native-engine coding instructions applicable to future implementation agents, without overwriting unrelated existing repository instructions.

## 19.5 State machine list processing

The operating system is responsible for scheduling actual thread and process execution. Moriarty's logical scheduler remains deliberately simple: it maintains and processes registered state machine instances.

A standard-library linked list, such as `std::list`, is used for the registered collection. A custom linked list must not be implemented. The list processor:

1. admits newly registered state machine instances;
2. traverses registered instances in order;
3. provides each unfinished instance an execution opportunity;
4. garbage-collects finished instances and releases their associated ownership.

A waiting state machine receives an execution opportunity, checks its conditions and returns promptly when it cannot progress. The list processor does not need to know why an instance is waiting.

The following must not be introduced: ready-state eligibility calculations, dependency scheduling graphs, domain-specific timeout policies, priority queues, centralized resource arbitration, mandatory per-instance reentrancy guards, full collection copies on every traversal, or hardware-specific execution topology.

Safe collection ownership and registration mechanisms are chosen appropriate to the actual implementation. The number of execution threads or processes is an implementation decision; no topology is prescribed without a demonstrated requirement. "Garbage collection" here means ordinary retirement and destruction of finished C++ objects, not a tracing garbage collector. This reaffirms A27, A28, A32 and A33, and §5's rejection of eligibility bureaucracy.

## 19.6 Diagnostic observation

A mandatory `TransitionObserver` callback is not accepted as a required state machine interface. Diagnostic observation is not part of execution control.

The current state of registered state machines is publicly readable, so diagnostic facilities can consume safely published state information and independent diagnostic records. Where historical state transitions are useful, an appropriate common diagnostic output mechanism is provided.

The producer must not synchronously execute arbitrary diagnostic consumers or depend on their responsiveness. Diagnostic consumers may include the Moriarty dashboard, logs, external monitoring clients and other Moriarty instances. The state machine must not need to know which consumers exist.

Mandatory observer registration and synchronous callbacks are not introduced merely to support dashboard observation. The detailed diagnostic implementation is deferred to the appropriate assignment. This reaffirms A19 and A37.

## 19.7 Dependency decisions

Approved technical direction:

- C++20.
- CMake.
- Standard C++ containers, ownership, timing and concurrency mechanisms.
- Independent CTest verification.
- System SQLite library for future persistence work.
- POSIX sockets for the initial Linux networking implementation.

GLib is not required unless a concrete need emerges. Bart's Lib remains an architectural reference rather than a source dependency.

### 19.7.1 JSON

Simpleson remains the preferred initial parser candidate. Its Unicode decoding deficiency must be investigated and corrected, or otherwise satisfactorily resolved, before adoption. Escaped Unicode, file contents and tool output must never be silently corrupted.

The following architectural decisions are retained: JSON is a communication encoding rather than the internal operational data model; parser-specific types remain inside the codec; known message structures are preferentially serialized directly using standard C++ facilities; a common, properly tested JSON string escaping mechanism is provided; and `nlohmann/json` is not selected as the default alternative. Parser implementation and dependency integration are deferred to the JSON codec assignment.

## 19.8 TypeScript bridge

The production-bound hierarchical registry singleton represents an instance-isolation problem. Reusable registry functionality must be separated from its bound service environment.

A manually maintained duplicate capability registry must not be created, and an unnecessary native security architecture must not be introduced. The bridge exposes explicitly registered functionality against the appropriate service instances and operational identities.

Experimental engine operations must not accidentally use the development agent's production conversations, evidence, TODOs or managed execution state. The existing TypeScript agentic loop must not become a second execution authority. Bridge implementation is deferred until its designated assignment. This reaffirms A0, A20 and §10.2.

## 19.9 Embedded reranker

The existing bundled reranker remains an intentionally retained functional asset and demonstrated performance baseline. The removal experiment is not to be repeated.

The reranking capability must remain independent of its particular model and implementation. Future implementations may evaluate alternative models or native inference runtimes without changing consumers of the capability. This reaffirms A20 and A47.

Model provenance and licensing require separate investigation before further redistribution decisions. This does not obstruct native engine foundation development.

## 19.10 Resolved and remaining decisions

The following §18.2 items are resolved by the maintainer:

| Decision | Resolution |
|---|---|
| Subproject paths and build/test output isolation | Resolved: `engine/` with `engine/protocol/`; `src/protocol/` independent (§19.2) |
| Dependency selections | Resolved: C++20, CMake, standard library, CTest, system SQLite, POSIX sockets (§19.7) |
| Generic state identifier representation | Resolved: namespaced enums with reserved system range (§19.3.1) |
| State progression mechanism | Resolved: per-state switch statements, no dispatch machinery (§19.3.2) |
| Public state access and concurrent external change | Resolved: public reader plus public setter, base handles timing and publication (§19.3.3) |
| Registered collection and traversal discipline | Resolved: `std::list`, no copies, no mandatory reentrancy guards (§19.5) |
| Diagnostic observation mechanism | Resolved in direction: published state plus common diagnostic output; detailed implementation deferred (§19.6) |
| Bridge registry entanglement | Resolved in direction: separate reusable registry from bound service environment (§19.8) |

The following §18.2 items remain open and are not decided here:

- Generic C++ class contracts, ownership model, thread arrangement and scheduling cadence (before the native foundation assignment).
- Commit visibility across connections, notification mechanism and recovery of missed hints (before the persistence assignment).
- JSON socket and codec specifics: frame header, limits, version, correlation, reconnect and backpressure (before the communications assignment).
- Local host credential bootstrap and host-death detection (before exposing engine control).
- Logical record placement, schema version, ordering and identity keys, DDL and retention; existing schema reuse map (before DDL).
- Intent configuration path, Skynet endpoint and model, and the inference invocation contract (before the first inference).
- NOW chunk and snapshot ordering, interrupted data policy, bounds and logical resolution rules (before NOW/WAS).
- Agentic event order, projection contract and provider tool-result ordering (before the first agentic cycle).
- Multi-result steering, shutdown deadlines and restart or missing-outcome semantics (before controls).
- Legacy history and evidence migration, portability, archive and retention policy (before production migration).
- Remote connection and authentication mechanisms, external integration and multi-agent policies (before corresponding exposure).
- Performance thresholds, platform support, packaging and release acceptance (before production release).
- Reranker model provenance and licensing (before further redistribution decisions).

Do not treat these open items as permission to revisit the governing architecture without maintainer review.

## 19.11 Documentation checkpoint

The Stage 0 implementation review, this specification and the native-engine coding conventions are committed as a documentation checkpoint distinct from the Assignment 1 implementation checkpoint. Architectural principles are preserved, and approved decisions are distinguished from remaining implementation questions throughout.

# 20. Operator-approved amendments (Assignment 6)

The amendments below were approved by the operator during Assignment 6. They are recorded here as governing architectural decisions. Nothing in §1–§19 is altered by them, and unrelated established requirements are unchanged.

## 20.1 Native TCP transport defaults

Moriarty's default native listening endpoint is loopback address `127.0.0.1` on port `1701`. Both are configurable through the existing configuration infrastructure; no second configuration mechanism exists.

- The default address is `127.0.0.1`.
- The default port is `1701`.
- Port `0` requests an operating-system-assigned ephemeral port for isolated testing and demonstration.
- A port that cannot be bound is reported explicitly. Another port is never selected silently.
- Binding to an interface other than loopback requires deliberate configuration of the listening address.

TCP is the transport. It is not the application protocol, the message representation, the invocation mechanism or the agentic execution architecture. An established network connection is not an authenticated or authorized application participant, and unencrypted TCP is unsuitable for transmitting credentials or sensitive information over untrusted networks. Transport security and application authorization remain open architectural boundaries.

## 20.2 Universal capability registration and language independence

Functional capabilities are registered, discovered and invoked through the language-independent control and service contract, independently of the language that implements them. A capability's implementation language is not part of its functional contract.

This preserves §10's transitional bridge as a permanent extensibility mechanism rather than temporary scaffolding: compatible services may be implemented in any language, and a C++ abstract service may be served remotely by a TypeScript implementation without altering its callers. It does not authorize a universal invocation protocol ahead of the communications assignment, and it does not imply that a TCP connection corresponds to an agent, a conversation or a provider.

## 20.3 Continuous context optimization

The following decisions govern the future context management subsystem. **None of them is implemented in Assignment 6**; they are documentation only.

### 20.3.1 Durable history and context projection

SQL remains the authoritative representation of durable conversation history, tool activity, evidence and task state. An inference context is a temporary, reconstructible projection of that information.

- Context reconstruction must not destroy or rewrite durable history.
- Model-generated summaries may be useful derived information, but must not be required for successful context reconstruction.

### 20.3.2 Mandatory context budget enforcement

Reconstructing an inference context to fit its configured budget is normal inference request preparation. This is **not** automatic compaction.

- The context builder must preserve appropriate headroom for generation and anticipated context growth.
- A user may effectively disable local budget enforcement by deliberately configuring a budget beyond the provider's actual capacity, accepting the possibility of provider rejection.

### 20.3.3 Independent active and candidate contexts

An active inference context and an independently constructed candidate context are maintained separately.

- The candidate may be simulated for cost evaluation or maintained as an actual usable context object.
- Candidate construction and evaluation operate continuously in the background through independent state machine execution.
- Committed database information and the existing change notification infrastructure are used where appropriate.
- Candidate preparation must not interrupt active inference and must not require a model-generated summarization operation.

### 20.3.4 Economic automatic compaction

Automatic compaction is an optional performance optimization, distinct from mandatory budget enforcement.

The projected cost of retaining the active context is evaluated against the cost and expected benefit of promoting a reconstructed candidate, considering relevant measurable factors:

- current and projected context occupancy;
- context growth rate;
- expected candidate size and available headroom;
- prefill throughput;
- existing prefix and KV cache reuse;
- reconstruction and cache replacement costs;
- inference performance as context grows;
- provider resource availability;
- expected remaining workload, where reasonably estimable.

Automatic compaction must not be defined solely as reaching a fixed context occupancy threshold, and candidates must not be promoted repeatedly without a meaningful projected benefit.

### 20.3.5 Context promotion

Before promotion, the candidate is reconciled with relevant information committed since its construction began. Required instructions, active task information, unresolved obligations, consistency and budget are validated.

- Promotion occurs at a safe inference request boundary.
- An in-flight inference request retains its original context object; subsequent requests may use the promoted object.
- Previously excluded durable information remains available for later retrieval.
- Provider-side preparation of candidate KV caches may be investigated subsequently where supported, but is not a universal requirement.

### 20.3.6 Observability

The future context management subsystem should make active and candidate sizes, projected growth, headroom, reconstruction cost, promotion decisions and relevant performance measurements observable.

The distinction between mandatory budget enforcement, manual reconstruction and economically motivated automatic promotion must remain explicit.

None of this context management functionality is implemented during Assignment 6.

# 21. Operator-approved amendments (Assignment 7)

The amendments below were approved by the operator during Assignment 7. They are recorded here
as governing architectural decisions. Nothing in §§1–20 is altered by them, and unrelated
established requirements are unchanged.

## 21.1 Universal communication protocol authority

The protocol specification under `engine/protocol/` is the shared authority for the native C++
implementation and its TypeScript counterpart. Transport, framing, encoding, logical semantics,
capability registration and discovery, model-facing invocation languages and capability
implementations remain explicitly independent, and none of them defines the capability
implementation. JSON network encoding is not JSON model tool calling, and JSON-RPC is not the
internal architectural authority merely because some existing providers or capabilities use it.

The architecture accommodates future model-specific tool channels, grammars, special tokens and
invocation languages through independently replaceable adapters. A local capability invocation
requires no TCP transmission and no unnecessary JSON serialization.

## 21.2 Future extension demobilization

The following is an operator-approved architectural direction recorded here as documentation
only. The purge is not begun in Assignment 7.

Following successful native inference integration, NOW/WAS processing, context management
sufficient for normal operation, and a verified complete native agentic execution cycle through
the existing extension, the extension's superseded execution infrastructure will be removed.

Retain:

- Existing chat interface.
- Dashboard and widget framework.
- Agent Bench.
- Existing functional tools.
- IDE-specific functionality.
- Provider configuration presentation and controls.
- The communication protocol counterpart.
- The capability registration and invocation bridge.

Existing functional capabilities must remain accessible to the native engine.

Remove, once their responsibilities have demonstrably transferred:

- Legacy inference execution infrastructure.
- Legacy agentic execution loop.
- Superseded context management.
- Superseded conversation and operation authority.
- Redundant tool orchestration.
- The existing reranker.
- Associated reranker models, tokenizer assets and worker infrastructure.
- Dependencies, packaging entries and tests belonging exclusively to removed functionality.

The reranker is to be removed, not simply disabled. Dependencies still genuinely required by
retained functionality are preserved. This refines §19.9's retention of the reranker as a
demonstrated performance baseline: that retention governs the present, and this amendment governs
the future purge assignment.

The extension is to become a lightweight interface and IDE capability host. The legacy execution
engine is not reproduced inside the capability bridge. The future purge assignment must establish
functional parity and measure the extension's footprint before and after removal. Future native
capability migrations should remain individually possible without changing how registered
capabilities are invoked.

## 21.3 Architectural design principle

An elegant design is effective, simple, and adaptable.

Implementation choices should satisfy actual requirements with the least necessary machinery
while preserving independence across boundaries where requirements can change.

Speculative abstractions are not introduced merely to demonstrate adaptability, and architectural
choices are not hard-coded in a way that unnecessarily prevents substitution of transports,
codecs, model invocation languages or capability implementations.

This principle governs the protocol, the state machine infrastructure and every subsequent
subsystem. It is a correctness and simplicity requirement, not a cosmetic preference.

## 21.4 Explicitly deferred functionality

The following are not implemented in Assignment 7 and belong to subsequent assignments:

- Production TypeScript functional capability bridge.
- Migration of the existing production tool inventory.
- Production model-facing invocation-language adapters.
- Native inference provider communication.
- NOW/WAS processing.
- Production context management.
- Agentic execution loop.
- Production conversation and invocation database schemas.
- Durable invocation recovery.
- Native filesystem or Bash capability migration.
- Legacy inference engine purge.
- Reranker purge.
- TLS or authentication platforms.
- Dashboard redesign.
- Native Git integration.
- Bootstrap integration.

The generic protocol counterpart and the demonstration capability registration required in
Assignment 7 are not authorization to begin production tool migration.

# 22. Operator-approved amendments (Assignment 8)

The amendments below were approved by the operator during Assignment 8. They are recorded here
as governing architectural decisions. Nothing in §§1–21 is altered by them, and unrelated
established requirements are unchanged.

## 22.1 Existing tool inventory availability

The existing Moriarty tool inventory is made available to the native engine through the
universal capability registration and invocation infrastructure. Its declarations are derived
from the contracts already registered in the existing hierarchical tool registry, so no second
capability catalog exists and no manual synchronization is required. There is no individual
protocol handler per existing tool: one generic dispatcher serves every operation, and adding a
conforming tool does not change the transport, the controller or the bridge.

Existing asynchronous execution capabilities are preserved. An invocation is awaited rather than
blocked inside a dispatch opportunity, so several invocations remain outstanding independently.

## 22.2 Deferred settlement

An invocation whose work cannot be bounded within one opportunity claims its correlation identity
and settles it later from whatever execution context the capability's own work runs in. This is
the mechanism that preserves existing asynchronous capabilities and keeps blocking work out of
the network dispatch path. A deferred invocation is not a refusal and is not evidence that
anything was executed. A repeated claim, an unmatched settlement and a claim beyond the bounded
capacity are each reported explicitly rather than accommodated.

A cancellation request reaches the capability's own execution and establishes nothing about the
outcome; the settlement reports what actually happened.

## 22.3 Native filesystem capabilities

`filesystem.read`, `filesystem.write`, `filesystem.delete`, `filesystem.list` and
`filesystem.stat` are implemented with standard C++ and operating-system facilities against the
filesystem of the machine hosting the engine. **No VS Code file-operation restriction is
reproduced in the native engine.** Every actual operating-system result is returned, including a
genuine failure and a nonexistent file.

Each execution is an ordinary independently registered state machine owning its own progression,
timing, timeout, result and cleanup. Blocking work is progressed in bounded increments across
ordinary scheduling opportunities, so it never obstructs unrelated state machines.

## 22.4 Capability hosting discoverability

Native capabilities act against the engine host's environment and extension-hosted capabilities
act against the environment of their own host. That distinction is discoverable through the
declaration's existing reporting field, which remains explicitly not part of the functional
contract. No consumer's behaviour depends on where a capability is implemented, hosted or
transmitted.

## 22.5 Explicitly deferred in Assignment 8

The following are not implemented in Assignment 8 and belong to subsequent assignments:

- Native inference provider communication.
- NOW/WAS processing.
- Production context management.
- The agentic execution loop.
- Production conversation and invocation database schemas and durable invocation recovery.
- Production model-facing invocation-language adapters.
- Inventory-change notification for bridged capabilities.
- Capability authorization and participant authentication.
- Native Bash capability migration and native Git integration.
- Legacy inference engine purge and reranker purge.
- TLS or authentication platforms.
- Dashboard redesign and Bootstrap integration.

The existing extension inference engine and reranker are retained. Their demobilization follows
§21.2 and is not begun here.

# 23. Operator-approved amendments (Native engine operational integration)

## 23.1 Session-preserving context handoff

The following concept is approved by the operator and recorded here as a governing architectural
decision. Implementation is deferred to the context-management mission; nothing here begins it.

Inference context may be replaced by a model-generated handoff while the existing session identity
is retained. The handoff is a summary of the inference context produced by the model itself; it
may stand in place of the original context for subsequent inference, but it never replaces the
durable state of the session:

- The session identity is retained unchanged.
- The durable conversation history remains authoritative and is never rewritten or discarded by
  a context replacement.
- TODOs, evidence and execution records are retained and remain the authoritative record of
  outstanding work and what actually happened.

A context replacement is therefore a presentation and inference-layer operation only. It grants no
authority over durable information, and no consumer's correctness depends on the original
inference context having been preserved verbatim. Discovery of relevant outstanding information
remains through ordinary database examination, exactly as the change notification contract
requires.

This does not authorize any implementation in the native engine, the extension or the context
subsystems before the context-management mission begins it.
