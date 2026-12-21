# Moriarty Mission 11.8 — Project-Aware Capability Routing

**Mission:** deterministic, project-aware capability discovery, registration and invocation
routing for the native engine, so a session associated with one project never accidentally
executes an IDE-dependent operation through another project's connected application.
**Branch:** `feature/native-engine` (base: the Mission 11.7 accepted checkpoint).
**Status:** implemented, regression-covered, built and committed. Remaining work is operator
acceptance.

This record lets a fresh chat resume the mission without re-deriving the architecture. Read
`docs/native-engine/Native_Coding_Conventions.md` for the governing conventions and
`docs/native-engine/Mission_11.7_Engine_Configuration_Storage_Project_Identity.md` for the
project identity and workspace resolution foundation this mission builds on.

## 1. What the mission required

Establish project-aware capability routing over the **existing** capability registry and
protocol infrastructure: explicit participant identity and declared workspace scope resolved
against the established project registry; engine-wide versus project-bound capability scopes;
model-facing catalogs constructed from the originating session's established project identity;
invocation routing selected by the originating session's project; participant lifecycle
handling for disconnection and reconnection; minimal operator observability of participants
and execution origin; and focused regression coverage exercising the real AgentLoop and
protocol invocation paths.

Explicitly out of scope: native source-editing tools, full managed Bash parity, native
evidence storage, hierarchical model-facing tool conversion, additional specialized FlexTool
widgets and unrelated legacy TypeScript repairs. TypeScript changes are limited to the
native-engine participant bridge and associated verification.

## 2. What is implemented (all committed)

### Participant identity and declared scope — `engine/include/moriarty/engine/protocol.h`, `engine/src/protocol.cpp`, `src/native-protocol/messages.ts`, `src/native-protocol/client.ts`, `src/native-protocol/capabilities.ts`

The universal message contract carries one new optional field, `workspace`, on Hello and
Register messages, and one new optional declaration field, `participantRequired`, on
capability declarations. Both are absent on the wire when unset, so every existing message
and golden vector is unchanged:

- `workspace` is the canonical workspace root a participant declares when it connects. The
  engine canonicalizes it through the established `projects::canonicalWorkspacePath` mechanism
  and resolves it against the project registry at selection time. Identity is never inferred
  from connection order, the listening port, the process working directory or the display
  name. Absence stays absence: a participant that declares no workspace holds the engine-wide
  scope.
- `participantRequired` states explicitly that a capability requires a project-bound
  participant implementation rather than a native engine-wide implementation. The distinction
  belongs to registration and routing, never to the model.

The TypeScript protocol client carries a `workspaceRoot` option; its hello and registration
messages declare it when supplied. The extension tool bridge marks its derived declarations
`participantRequired: true`, because bridged operations execute in the extension host against
the participant's own workspace. `NativeEngineDiagnosticHost` passes the host's `workspaceRoot`
to the client, and the production wiring in `src/index.ts` declares the actual VS Code workspace
folder root (`vscode.workspace.workspaceFolders?.[0]?.uri.fsPath`).

Separate identities remain distinct and are never conflated:

- **Project** — the stable engine-registered project identifier (`project-<hex>` over the
  canonical workspace root).
- **Worktree** — a distinct canonical workspace root yields a distinct project identity.
- **Agent session** — the persisted session identity and its project association.
- **Connected participant** — the participant identity announced on its connection
  (`moriarty-extension-<pid>-<n>` for the VS Code extension).
- **Individual connection** — the protocol session's connection identity.

A participant may disconnect and reconnect with the same identity and workspace without its
associated project changing; re-registration replaces the declarations and re-establishes the
scope for the established project.

### Capability scopes and the registry — `engine/include/moriarty/engine/protocol_capabilities.h`, `engine/src/protocol_capabilities.cpp`

The existing `CapabilityRegistry` gained project awareness; no parallel registry or routing
mechanism exists:

- `RemoteRegistration` carries the participant's canonical `workspaceRoot`. The scope is
  resolved at selection time against the single established project registry
  (`ProjectRegistry::findByWorkspace`), so a project registered after a participant connected
  becomes eligible without a reconnect.
- Two scopes: **engine-wide** (a participant that declared no workspace, or any locally
  implemented capability) and **project-bound** (a participant whose declared workspace
  resolves to a registered project). A declared workspace that is not a registered project is
  reported explicitly through `unregisteredWorkspaceParticipants()`; its capabilities belong
  to no catalog and are never implicitly associated with another project.
- `setProjectAuthority()` / `setWorkspaceResolver()` bind the registry to the established
  authorities; production startup binds both (`engine/src/production_startup.cpp`). When they
  are absent, project-bound routing is reported unavailable rather than invented.

### Project-aware catalog construction — `catalogFor(sessionId)`

`CapabilityRegistry::catalogFor(sessionId)` builds the model-facing catalog from the
originating session's established project identity through the one authoritative
`WorkspaceResolver`:

- Engine-wide native capabilities are always included.
- Remote capabilities of the session's project are included; remote capabilities of unrelated
  projects are never exposed; an unassociated session receives engine-wide capabilities only
  and never acquires an arbitrary remote project association.
- Overlapping providers are resolved deterministically and explicitly: the native
  implementation is preferred unless the remote declaration explicitly carries
  `participantRequired` and an eligible participant exists for the session's project. The
  winning provider's operations are the only ones offered for that address, so no duplicate
  model-facing function name exists and incompatible semantics are never silently substituted.
- Candidate ordering is by sorted participant identity, never unordered container iteration.

The three catalog consumers now agree on one catalog:

- Inference request assembly — `engine/src/provider_connection.cpp` encodes
  `catalogFor(sessionId_)`.
- Model-tool translation — `engine/src/inference_capabilities.cpp` encodes
  `catalogFor(sessionId_)`; the adapter's name-to-operation mapping is built from that same
  encoding, so translation resolves against the offered catalog.
- Context token accounting — `engine/src/session_context.cpp` accounts
  `catalogFor(sessionId)`, the same catalog the request carries.

### Invocation routing — `selectParticipant`, `hasOperationForSession`, `invoke`

Every invocation carries the engine-established context needed to resolve its route:

- `InvocationRequest.sessionId` — the originating session (provided by the serving tool
  worker), through which the registry resolves the associated project and canonical workspace
  root via `WorkspaceResolver`.
- `InvocationRequest.targetParticipant` — the participant the registry selected from the
  originating session's project identity. The model never supplies it and never selects a VS
  Code instance.
- `InvocationOutcome.executionOrigin` / `executionProject` — the identity that actually
  executed and the project it acted against.

`selectParticipant(operation, sessionId)` chooses deterministically:

1. A session-less invocation (peer-to-peer routing) chooses the lexicographically first
   provider; nothing is inferred.
2. A session whose workspace resolves: the project-bound participant associated with the
   session's project is chosen; engine-wide remote capabilities remain eligible. When no
   eligible participant exists, the selection reports explicit unavailability
   (`unavailableElsewhere`) and the invocation is refused — it is **never** routed through an
   unrelated project merely because the correct participant is unavailable.
3. A project-associated session whose workspace cannot be resolved fails explicitly with the
   resolution's own reason; the engine's process working directory is never a fallback.
4. An unassociated legacy session may use engine-wide capabilities only.

`ToolWorker::INITIALISE` now resolves eligibility through `hasOperationForSession`, so a
project-bound operation whose correct participant is unavailable is refused truthfully before
execution rather than dispatched. `CapabilityRegistry::invoke` sets the execution provenance
for both local and remote outcomes.

The production remote router (`engine/src/production_startup.cpp`) uses the registry's
established `targetParticipant`, falling back to its own deterministic selection for
sessionless peer invocations. `ProtocolSession::handleInvoke`'s peer routing likewise uses the
registry's deterministic `participantForOperation`.

### Participant lifecycle — `engine/src/protocol_session.cpp`

- **Registration:** `handleRegister` passes the registration's declared workspace root (or the
  hello declaration when the register message carries none) to `registerRemote`. A root that
  cannot be canonicalized is refused explicitly.
- **Disconnection:** `settleResources` retires the participant's remote registrations and
  detaches it from routing, exactly as before. The new `settleRoutedRequests()` settles every
  routed invocation outstanding on the closing connection truthfully to the requester that
  originated it (`ParticipantGone`, executed false, no outcome invented). An in-flight
  invocation is never silently redirected to another project; a `ToolWorker` awaiting
  settlement receives a truthful settlement instead of hanging.
- **Reconnection:** re-registration restores eligibility for the established project without
  restarting the engine or recreating the agent session. Session history and project
  association are preserved.
- Multiple participants for the same project providing an equivalent capability are resolved
  by sorted participant identity — deterministic and observable, never unordered iteration.

### Execution provenance in committed records — `engine/src/tool_workers.cpp`

`ToolWorker` captures the registry-established `executionOrigin` / `executionProject` at
dispatch and records them through the existing result metadata: `recordToolResult` merges the
payload as `{"status":…,"data":{"executionOrigin":…,"executionProject":…}}`. The existing
FlexTool fallback presents the committed record unchanged, so the operator can establish
whether an operation ran natively or through a particular connected participant. The
persistent Bash worker records its native origin and the project its working directory belongs
to. Absence stays absence; nothing is fabricated.

### Operator observability — `engine/include/moriarty/engine/diagnostic.h`, `engine/src/diagnostic.cpp`, `engine/include/moriarty/engine/protocol_session.h`, `engine/src/protocol_session.cpp`

The existing diagnostic record contract is extended, not redesigned:

- `ParticipantDiagnosticRecord` — participant identity, participant type (declaration origin),
  associated project and workspace, scope state, connection state, and the registered
  capability namespaces and operations.
- `DiagnosticRecord.participants` is serialized into every record when an observer is supplied;
  an absent observer records absence.
- `ProtocolContext::participantObservations()` assembles the observations deterministically
  from the single registry: locally implemented participants (engine state) and connected
  remote participants with their declared scope and resolved project.
- Production startup wires the observer into `EngineDiagnostics`, so the existing diagnostics
  publication reaches every subscriber unchanged.

### Authorization boundaries

Project association establishes routing, not permission. The existing validation, concurrency
bounds and refusal semantics of the registry are unchanged; a refused registration or an
unavailable selection is reported with its real reason.

## 3. Routing rules and capability precedence (summary)

1. A locally implemented (native) capability is engine-wide and always available to any
   session; its execution may still resolve the session's project workspace.
2. A remote participant that declared no workspace is engine-wide: eligible for any session,
   including unassociated legacy sessions.
3. A remote participant whose declared workspace resolves to a registered project is
   project-bound: eligible only for sessions whose established project is that project.
4. A remote participant whose declared workspace is not a registered project belongs to no
   catalog; its operations are explicitly unavailable and never implicitly associated.
5. For one operation address, the native implementation is preferred unless the remote
   declaration explicitly requires a project-bound participant and such a participant is
   eligible for the session's project.
6. Among multiple eligible participants for one project, the lexicographically first participant
   identity is chosen — deterministic and observable.
7. A project-associated session whose workspace cannot be resolved fails explicitly.
8. An unassociated legacy session uses engine-wide capabilities only.
9. Nothing is ever routed through an unrelated project; explicit unavailability is reported.

## 4. Verification results (actual)

- Engine build exit 0 with `-Werror`.
- Full native CTest: **256/256 passed, exit 0** — the 254 pre-existing entries unchanged, plus
  `agent-loop-project-capability-routing` and `agent-loop-legacy-session-routing`.
- Web tests (`npm run test:web`): **54/54 passed, exit 0**.
- TypeScript compilation (`npm run build-tests`): exit 0.
- TypeScript standalone suites (relevant native-engine bridge verification), each an isolated
  run with exit code 0 unless stated:
  - `native-protocol.standalone.ts`: **9/9 passed** (including the new Mission 11.8
    workspace-declaration and capability-precedence codec verification).
  - `native-capability-bridge.standalone.ts`: **6/6 passed**.
  - `native-engine-diagnostics.standalone.ts`: **14/14 passed**.
  - `native-engine-inference.standalone.ts`: **9/9 passed**.
  - `native-session-context.standalone.ts`: **9/9 passed**.
  - `native-browser.standalone.ts`: **70/70 passed** (standalone browser operation, no VS Code
    instance connected).
  - `native-engine-production.standalone.ts`: **8/9 passed, 1 failed**. The single failure is a
    pre-existing stale test — "invalid engine configuration is reported and the engine keeps
    operating" — which asserts the engine keeps operating on invalid configuration. Mission
    11.7 established that invalid configuration is rejected with an actionable diagnostic and
    the engine exits with failure; that rejection lives in `engine_settings.cpp` and in the
    production_startup path that executes before every Mission 11.8 change, so this failure is
    unchanged by Mission 11.8 and is a stale legacy test contradicting accepted 11.7 behavior.
    It is an unrelated legacy item explicitly outside this mission (§11) and is reported here
    rather than repaired; the operator may address it separately.
- All Mission 11.8 tests use isolated temporary directories and databases; the operator's real
  configuration, projects and databases are never touched.

The regression checks exercise the real AgentLoop and the real protocol invocation path:
`agent-loop-project-capability-routing` runs two registered projects with distinct worktrees,
two connected participants advertising the same capability over real TCP protocol sessions,
identical invocations from two sessions through the real AgentLoop reaching the correct
participants, project-specific catalogs with deterministic native/remote overlap resolution,
catalog/translation/request agreement, disconnection of one participant without affecting the
other project, explicit unavailability rather than wrong-project fallback, reconnection
restoring eligibility, and execution provenance in the committed records.
`agent-loop-legacy-session-routing` covers standalone operation without any connected
participant, native workspace-relative filesystem operations through the real AgentLoop, and
unassociated legacy sessions remaining accessible with engine-wide capabilities only.

## 5. Manual acceptance instructions

1. Launch the engine with no VS Code instance connected:
   `engine/build/moriarty-engine` (no arguments). Open the browser at the engine's endpoint.
2. Register a project by its workspace path through the Projects panel. Create a session
   selecting that project.
3. Submit a mission whose model creates a temporary file in the project workspace and reads it
   back by a relative path. Verify the filesystem effect, the committed session records and
   the diagnostic records' participants section (the native participant, engine-wide).
4. Verify the committed tool result's metadata carries `executionOrigin` `native-engine` and
   the project identity, observable through FlexTool's selected record.
5. Restart the engine and verify the project registration and the session association are
   restored, and the session still operates with engine-wide capabilities.

With a VS Code instance connected (Mission 11.8 bridge):

6. Start the extension's native engine host with the workspace root declared. Verify the
   diagnostics' participants section reports the participant identity, type, associated
   project and workspace, connection state and its registered capability namespaces and
   operations.
7. Create a session associated with that project; verify the model-facing catalog carries the
   participant's capabilities for that project and never those of an unrelated project.
8. Disconnect the participant; verify its capabilities leave future catalogs and a
   project-bound operation is reported explicitly unavailable rather than routed elsewhere.
   Reconnect; verify eligibility is restored without restarting the engine.

## 6. Out of scope (preserved as future work)

Native source-editing tools, full managed Bash feature parity, native evidence storage,
hierarchical model-facing tool conversion, additional specialized FlexTool widgets, and
unrelated legacy TypeScript repairs remain future work. Mission 11.9 is not begun.

## 7. How to resume in a fresh chat

1. Confirm the branch: `git status` on `feature/native-engine`; the Mission 11.8 commit is
   the head.
2. Rebuild and run the suites: `cmake -S engine -B engine/build && cmake --build engine/build -j4`
   then `ctest --test-dir engine/build` (expect 256/256), `npm run test:web` (expect 54/54),
   and the relevant TypeScript standalone suites.
3. Read this record and `docs/native-engine/Native_Coding_Conventions.md`.
4. The remaining work is operator-level acceptance — not further implementation. Do not tag,
   push or begin Mission 11.9 without authorization.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment variables for that
invocation only; do not modify persistent Git identity configuration. Do not force-push or
rewrite history.

## 8. Completion — production capability-provider initialization (committed)

The registration-timing correction at `dedcc9c5` identified the second architectural
defect: the extension's capability inventory depended on the legacy chat toolset's
initialization. This completion removes that dependency. The native engine can use a
connected VS Code instance as a capability provider without that instance ever opening,
initializing or submitting a prompt through the legacy chat interface.

- **Declarations independent of the legacy chat lifecycle:** production activation calls
  the capability-provider initialization (`src/extension/native-engine/capability-provider.ts`)
  when the engine integration exposes extension tools. The bash, git, bootstrap and
  browser namespaces are declared into the one authoritative hierarchical registry at
  activation, so the declarations are available when the participant connects. Bootstrap
  and browser are declared only when the host holds them, so an absent capability stays
  absent, exactly as the legacy offering rule states.
- **One authoritative inventory:** each tool module exposes its namespace contract once
  (`declare*Capabilities` establishes the declaration; `bind*Handlers` binds the
  implementation). `register*Hierarchy` remains declaration plus binding, so existing
  consumers keep their own binding exactly as before and the registry's contract
  conflict rules keep the two paths from disagreeing. No duplicate tool implementations
  and no parallel registry exist.
- **Event-driven registration:** the registry announces its own inventory changes
  (`onChange`); the bridge subscribes to them and the engine host re-registers when the
  inventory changes. The periodic re-sync interval of the `dedcc9c5` correction is
  removed: registration is event-driven, not polled.
- **Removal and change accounted:** synchronization registers additions, retires
  removals and replaces changed declarations (`CapabilityInventorySync`). An emptied
  inventory retracts the participant's registrations
  (`NativeProtocolClient.retractCapabilities`) so nothing stale remains answerable.
  `unregisterNamespace` removes a namespace and everything under it.
- **Lazy implementations:** a declared capability binds its implementation once upon
  invocation (`registerImplementationInitializer`); a declared capability with no
  initializer reports its own absence rather than guessing. The chat-independent bash
  implementation is a managed execution engine with the documented defaults scoped and
  authorized to the participant's own workspace roots, with the participant identity as
  the execution provenance — never fabricated as a chat conversation. Git bindings read
  the participant's own repository; mutations without host authorization are refused
  truthfully. Browser mutations without approval wiring are refused truthfully; reads
  need none.
- **Operator observability:** the engine diagnostics widget presents connected
  participants with their identity, type, scope and connection state, workspace
  association and project, registered namespaces and operation count. Absence states
  absence; nothing is invented.
- **Verification:** production capability-provider initialization, engine connection
  and participant registration were exercised without any legacy chat session:
  the real engine's diagnostic records report the connected participant's bash and git
  namespaces and its declared workspace, and the lazily initialized bash and git
  capabilities answer real TCP invocations. build-tests exit 0; native-capability-bridge
  standalone 9/9 exit 0 (including the bidirectional inventory accounting and the
  lazy-initialization checks); hierarchical-tools 25/25 exit 0; native protocol,
  diagnostics, inference and session-context 41/41 exit 0; git suites 205 pass with
  three failures verified pre-existing on the committed head; tool suites 145 pass with
  two failures verified pre-existing on the committed head; chat-tools five failures
  verified pre-existing on the committed head; the browser/production/bootstrap batch
  passes 113 with the documented pre-existing stale configuration failure; web tests
  58/58 exit 0 including four new participant widget checks. Engine code is unchanged,
  so the native CTest suite is unaffected. All verification ran against isolated
  temporary directories and databases; the operator's real configuration and databases
  were never touched.

The head of `feature/native-engine` after this completion is the capability-provider
initialization commit; the remaining work is operator-level acceptance. Mission 11.9
is not begun.