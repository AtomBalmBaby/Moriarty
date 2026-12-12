# Moriarty: Interface Overhaul — Implementation Plan

**Audience:** any coding agent or maintainer continuing this work in a fresh conversation.
**Repository:** establish the current authorized Moriarty checkout from the active workspace at assignment start
**Work branch:** establish and confirm the assigned development branch at assignment start
**Planning baseline:** record the current HEAD when implementation begins
**Status:** implementation plan. No interface implementation is assigned or started by this document.
**Authoritative design input:** `docs/Moriarty_UI_Framework_Design_Specification.md`
**Historical implementation context:** `docs/Moriarty_Interface_Design_and_Exploration_Guide.md`
**Infrastructure evidence:** `docs/Moriarty_UI_Framework_Event_Infrastructure_Discovery.md`
**Reference implementation discipline:** `docs/Moriarty_Context_Management_Implementation_Plan.md`
**Context-management branch boundary:** `context-management`

---

## 0. How to use this plan

### 0.1 Fresh-conversation rule

One stage may be implemented and verified in one conversation. Do not start the next stage unless its dependency criteria are recorded as satisfied.

At the start of a stage:

1. Establish the repository root, assigned branch and clean worktree from the active assignment. Record them in the Progress Log.
2. Do not inspect or operate in another checkout.
3. Read this plan and the stage's referenced design sections.
4. Record the stage start in the Progress Log.
5. Inspect only the files named by the stage and their direct dependencies.
6. Implement one coherent slice.
7. Run the smallest relevant test command, then the stage's full verification gate.
8. Update the Progress Log and leave the worktree in a resumable state.

### 0.2 Hard rules

- Preserve the original design notes; this plan supplements rather than replaces them.
- Do not implement context projection, evidence retention, attachment incorporation, pruning, token budgeting or pin policies in the webview or in a replacement presentation service.
- The host may expose context-management facts and commands, but the interface consumes them through existing or explicitly introduced contracts.
- Context pruning changes what the model receives, never the historical truth of a conversation.
- The host owns operation truth, authorization, execution and model context.
- The webview owns transient presentation state and derived rendering state.
- Durable conversation facts must not be reconstructed from human-facing presentation strings.
- Stable identities are mandatory for messages, reasoning rounds, tool calls, activities, executions and operations.
- One Classic viewport has one authoritative programmatic scroll mechanism. Inner reasoning scroll is independent.
- Replay and synthetic execution are isolated from live command and storage paths.
- Do not broadcast or serialize an entire large conversation for every streaming token.
- The UI Lab follows baseline investigation and preserves the existing production interface.
- The existing interface, Classic and Dashboard may coexist indefinitely.
- Independent Classic and Dashboard acceptance gates do not authorize retirement of any interface.
- Retirement requires a separate explicit maintainer decision and assignment.
- All tests and builds execute through repository-local scripts in the assigned working tree.
- Never switch repositories or checkouts to run or modify tests.
- At assignment start, establish the repository root and assigned branch from the current workspace; never encode those locations in this plan.
- Completed stages may be committed and pushed to the assigned development branch only after review and authorization.
- Unsolicited merges and cross-branch synchronization are forbidden.
- No stage in this plan may alter provider JSON fixtures or live provider credentials.

### 0.3 Verification discipline

A stage is complete only when all of the following are true:

- The stage's acceptance criteria pass.
- Relevant deterministic tests pass.
- Relevant browser/VS Code integration tests pass or their visual limitation is explicitly recorded.
- No unrelated implementation is changed.
- The Progress Log contains measurements or `not measured` with a concrete blocker.
- Outstanding decisions are recorded rather than silently resolved.

Use repository-local test/build scripts and the repository's configured test harness from the assigned working tree. Ordinary standalone tests use `npm run test:sqlite`; ordinary VS Code integration tests use `npm test` or `npm run test:vscode`. Use harness scratch/report locations only when the assigned repository configures them.

Do not execute tests in another development checkout. Do not modify provider JSON fixtures or inspect provider credentials.

### 0.4 Final report format

At the end of each stage record:

```text
Stage:
Status:
Files changed:
Architecture decisions:
Acceptance results:
Test evidence:
Measured limits or unresolved measurements:
Deferred issues:
Next stage:
```

---

## 1. Scope and design requirements

### 1.1 Established presentation modes

- **Classic:** a restored flowing conversation with natural downward growth.
- **Dashboard:** a configurable agent workbench with tree, inspector, telemetry and shared composer.
- **Moriarty UI Lab:** an independent, visually isolated experimental canvas for live observation, historical replay and synthetic scenarios.

Classic is the first production restoration target. Dashboard and Lab mature without delaying Classic stabilization.

### 1.2 Complete design requirement inventory

| ID | Requirement | Source | Planned stage |
|---|---|---|---|
| R01 | Existing content remains stationary while viewport space permits incoming growth | UI Framework Specification §§9.1, 13 | 11 |
| R02 | Live status follows in natural document flow, not as a floating docked footer | UI Framework Specification §9.1 | 11 |
| R03 | Page-like viewport advancement with bounded trigger policy and useful bottom growth space | UI Framework Specification §9.1 | 11 |
| R04 | Live status fully visible during automatic following wherever physically possible | UI Framework Specification §§9.1, 13 | 11 |
| R05 | Manual scrolling suspends following and displays Jump to latest | UI Framework Specification §§7.2, 9.1 | 11 |
| R06 | Programmatic scrolling must not be confused with user scrolling | UI Framework Specification §§7.1-7.2 | 11 |
| R07 | Conversation restore, reload and switching have predictable scroll and presentation state | UI Framework Specification §§5.4, 12 | 5, 11 |
| R08 | Reasoning is inline and active reasoning is bounded by an independent inner viewport | UI Framework Specification §9.1 | 11 |
| R09 | Active reasoning follows internally, and upward manual scrolling suspends inner following | UI Framework Specification §7.2 | 11 |
| R10 | Completed reasoning collapses to concise timing summary without overriding user expansion | UI Framework Specification §9.1 | 11 |
| R11 | Automatic collapse preserves upper anchor and preceding geometry | UI Framework Specification §9.1 | 11 |
| R12 | One unified live operation status covers all phases | UI Framework Specification §§4.3, 9.4 | 7, 11 |
| R13 | Operation phases derive from lifecycle events, not answer absence or presentation text | UI Framework Specification §§2.2, 4.2 | 4-7 |
| R14 | Prefill and reasoning present real measurements only and respect reduced motion | UI Framework Specification §§3.3, 9.4 | 4, 10, 11 |
| R15 | Tool activity is chronological and groups preparation, arguments, execution, outcome and recovery | UI Framework Specification §§4.1-4.3, 9.4 | 4-7 |
| R16 | Raw, decoded, effective and delivered tool data remain distinguishable | UI Framework Specification §§3.1, 7.3 | 7, 13 |
| R17 | Invalid/incomplete JSON remains inspectable and is never silently rewritten | UI Framework Specification §§3.3, 7.3 | 7, 8 |
| R18 | Large results are bounded and lazily accessible | UI Framework Specification §§5.3, 10 | 5, 7, 10 |
| R19 | Copy, undo, keep and keep-all reflect genuinely available host state | UI Framework Specification §§2.2, 9.4 | 11, 13 |
| R20 | Pause, Continue and Stop are distinct and state persists across reload/switch | UI Framework Specification §§2.2, 4.2 | 4-5, 11 |
| R21 | Managed invocation completion differs from underlying command completion | UI Framework Specification §§3.1, 4.2 | 4-7 |
| R22 | Composer is resizable and independent of transcript scrolling | UI Framework Specification §§9.1-9.2 | 11, 12 |
| R23 | Shared context and attachment semantics are authoritative and not owned by the renderer | UI Framework Specification §§2.1, 13 | 13 |
| R24 | Context status is explicitly categorized as draft, retained, incorporated or stale/evicted | UI Framework Specification §§9.1, 13 | 13 |
| R25 | Dashboard tree and inspector provide stable live/history switching and keyboard navigation | UI Framework Specification §§7.1-7.3, 9.2 | 12 |
| R26 | Search uses existing conversation, index and evidence services rather than a competing store | UI Framework Specification §§2.1, 12-13 | 13 |
| R27 | Host events and durable facts feed shared state, presentation projection, rendering and layout boundaries | UI Framework Specification §§1-2 | 4-7 |
| R28 | Incremental/lazy loading avoids whole-conversation serialization per token | UI Framework Specification §§2.3, 5.2-5.3 | 4-7 |
| R29 | Persisted facts are distinct from transient presentation state | UI Framework Specification §§4-5, 7.1 | 5, 7, 11-12 |
| R30 | Lab replay is based on real past sessions or explicit replay records | UI Framework Specification §§11-12 | 8 |
| R31 | Replay/synthetic/live boundaries prohibit accidental live side effects | UI Framework Specification §§0.2, 11 | 4-5, 8 |
| R32 | Lab mode identity is visible, text-labelled and independent of theme | UI Framework Specification §§9.3, 11 | 8 |
| R33 | Synthetic catalogue covers reasoning, tools, managed execution, resize, failures, compaction and stress | UI Framework Specification §§11, 13 | 8 |
| R34 | Telemetry comes from authoritative inference/context subsystems and never invents measurements | UI Framework Specification §10 | 10, 13 |
| R35 | Browser geometry is verified at intermediate frames, not only after settlement | UI Framework Specification §13 | 10-11 |
| R36 | Keyboard access, focus, contrast, reduced motion and narrow/wide layouts are preserved | UI Framework Specification §§7.2, 13 | 7-12 |
| R37 | Long sessions remain bounded in DOM count, memory, layout work and update frequency | UI Framework Specification §§5.2, 10 | 5, 7, 10-12 |
| R38 | Existing interface, Classic and Dashboard may coexist indefinitely without an acceptance gate authorizing retirement | UI Framework Specification §§12-15 | 14-15 |
| R39 | Public SDK/theme/widget compatibility is deferred unless a separate stage proves a direct need | UI Framework Specification §§14-15 | Deferred |
| R40 | Deferred future work remains separate: context, Overseer, worktrees, notifications and ALICE | UI Framework Specification §§12.4, 14 | 13, 15 |
| R41 | UI Lab opens immediately after baseline investigation and preserves the existing production interface | Completed Stage 1 and UI Framework Specification §12 | 1 |
| R42 | Interface regions are resizable with maximize and restore controls | UI Framework Specification §§8.1-8.3, 9.1 | 9, 11-12 |
| R43 | One authoritative draft is preserved across presentation and placement changes | UI Framework Specification §§9.1, 12 | 11 |
| R44 | Native IDE editor drafting remains optional, not mandatory | UI Framework Specification §§14-15 | Deferred |
| R45 | Initial Dashboard themes are Dark and Light only | UI Framework Specification §§9.2, 14 | 12 |
| R46 | Themes separate semantic appearance from functionality, layout and execution semantics | UI Framework Specification §§9.2, 14 | 12 |
| R47 | SiC and previous LCARS work inform later experiments but are not initial dependencies | UI Framework Specification §14 | Deferred |
| R48 | Missing mandatory visual verification prevents visual acceptance | UI Framework Specification §13 | 10-12 |
| R49 | Repository portability and assigned-worktree isolation apply to all implementation and validation | Plan Hard Rules | All stages |
| R50 | Completed stages require authorization before commit/push; merges and cross-checkout synchronization are prohibited | Plan Hard Rules | All stages |
| R51 | Provider widgets are protocol/SDK families with extensible capability metadata, not a closed per-service catalogue | UI Framework Specification §§6.4, 9.4 | 7, 13 |
| R52 | A provider widget may include a headless functional backend with optional visual representations | UI Framework Specification §6.4 | 7, 9, 13 |
| R53 | Configured provider visual instances share one appropriate functional backend and avoid duplicate SDK/auth/polling state | UI Framework Specification §6.4 | 7, 9 |
| R54 | Removing provider visuals must not interrupt active inference, authentication or required telemetry | UI Framework Specification §6.4 | 7, 13 |
| R55 | Provider telemetry distinguishes measured, reported, estimated, configured, advertised, effective and unavailable values | UI Framework Specification §10.1 | 13 |
| R56 | Provider credentials and sensitive SDK state remain outside ordinary journals, evidence and recordings | UI Framework Specification §11 | 4, 13 |
| R57 | Historical/synthetic provider telemetry cannot authenticate, infer, install runtimes or initiate charges | UI Framework Specification §§11, 13 | 8, 13 |
| R58 | GitHub Copilot SDK/LM/runtime work coordinates with provider widgets without duplicate implementations or separate provider buses | UI Framework Specification §12, provider feature-branch dependency | 13 and later provider gate |

### 1.3.1 Stage-number reconciliation

The Stage 4-12 labels in earlier requirement rows are superseded by the
authoritative stage progression in the revised remaining-stage architecture.
Use the following remapping when interpreting older notes:

| Old plan | Revised framework architecture |
|---|---|
| Old Stage 4 framework/virtualization gate | Stage 10 resource and rendering feasibility evidence |
| Old Stage 5 canonical state/transport | Stage 4 pipeline foundation; Stage 5 journal/Widget Zero |
| Old Stage 6 operation/tool/payload | Stage 4-7 pipeline, blobs and widget runtime |
| Old Stage 7 composer/draft controls | Stage 11 Classic composition; Stage 12 Dashboard composition |
| Old Stage 8 Classic gate | Stage 11 Classic composition |
| Old Stage 9 Dashboard gate | Stage 12 Dashboard composition |
| Old Stage 10 context/service integration | Stage 13 context/evidence/service integration |
| Old Stage 11 cross-interface acceptance | Stage 14 cross-interface acceptance |
| Old Stage 12 retirement boundary | Stage 15 retirement decision only |

### 1.3 Existing functionality to preserve

The replacement must preserve:

- Sidebar and full-screen webviews.
- Conversation creation, selection, renaming, clearing and removal.
- Conversation export.
- Markdown/Tiptap composer editing and prompt history.
- Agent selection and agent settings.
- Provider/model selection and provider setup.
- Workspace, selection, mention and suggestion attachments.
- Pasted Markdown, images and context items.
- Prompt compilation and cancellation.
- Composer steering and queued follow-up behavior.
- Reasoning, answer, tool, result and managed-command presentation.
- Pause, Continue, Stop and tool approvals.
- Undo, Keep and Keep All for applicable change sets.
- Search and navigation to files/changes.
- TODO list and project TODO integration.
- Git status and review/change integration.
- Workspace search and embeddings status.
- Team/P2P/provider administration surfaces.
- Theme, locale, shortcuts and notification integration.
- Debugging, copy actions and raw tool inspection.

Functionality not named in the design but currently in production is not automatically retired; each migration stage must compare the replacement inventory with host protocol coverage.

---

## 2. Current architecture assessment

### 2.1 Repository structure

- The webview is React 18-era TypeScript, with Tiptap 2, React Virtuoso, VS Code webview UI toolkit and `react-i18next`.
- The host is a VS Code extension built in TypeScript.
- Shared types and typed message names live under `src/common/`.
- The sidebar and full-screen entry points both render `src/webview/main.tsx`.
- `src/extension/webview/base.ts` owns registration and shared host services.
- `src/extension/messaging/bridge.ts` and `src/webview/messaging/bridge.ts` provide one-subscription-per-document typed request/emit dispatch.
- `src/common/messaging/protocol.ts` and `src/common/constants/events.ts` are the principal protocol inventory.
- Conversation, tool, reason, evidence and context behavior is largely in extension services and shared types.

### 2.2 Existing webview architecture

`src/webview/chat.tsx` is currently a monolithic application component. It combines:

- Conversation and completion state.
- Draft and prompt-history state.
- Provider and agent state.
- Workspace/selection/mention state.
- Reasoning and tool-step state.
- Operation lifecycle and pause/continue/stop state.
- Transcript projection.
- Virtuoso rendering.
- Composer rendering.
- Attachment rendering.
- Context controls.
- Change review controls.

Additional hooks split some of these concerns, but presentation state, conversation state and application services remain interleaved.

The existing row projection is `src/common/reply-parts.ts` and `buildChatRows`. It provides stable keys and chronological placement of text, reasoning rounds and tool runs, which should be retained as a proven concept or migrated explicitly, not discarded accidentally.

The existing viewport authority is `src/webview/hooks/useViewportAnchor.ts` plus `src/webview/viewport-anchor.ts` and scroll geometry helpers. It already centralizes programmatic outer scrolling, but is coupled to Virtuoso measurements and has demonstrated that helper correctness does not guarantee browser geometry correctness.

### 2.3 Existing host architecture

Important host services include:

- `src/extension/chat/`: generation, turn assembly, operation lifecycle, tools, conversation history and prompt compilation.
- `src/extension/inference/`: streaming, provider registry/adapters and context-window handling.
- `src/extension/tools/`: workspace, edit, MCP and command tool contracts.
- `src/extension/todos/`: project-scoped evidence, source validity and TODO persistence.
- `src/extension/command/`: managed command sessions, transport, evidence and reconciliation.
- `src/extension/review/` and `src/extension/edit/`: change capture and keep/undo behavior.
- `src/extension/embeddings/`: workspace index and search.
- `src/extension/conversation-history.ts` and project storage services: durable conversation facts.

The host exposes much of the needed truth already. The main architectural problem is not missing rendering data alone; it is insufficient separation of service truth, projection and presentation.

### 2.4 Protocol and lifecycle assessment

The typed protocol currently covers chat, inference progress, reasoning, tool steps, conversation history, provider state, workspace context, TODO, review changes, agents and common host operations.

Strengths:

- One typed protocol inventory.
- Compile-time request/event classification.
- Correlated request replies.
- One browser message listener.
- One handler table for each host bridge.
- Diagnostics for large webview payloads.

Constraints and gaps:

- Host dispatch is still coupled to whichever webview is registered.
- Snapshot and incremental semantics are not uniformly modeled.
- Several event payloads contain presentation or derived state rather than one explicit durable fact model.
- Large retained tool and evidence values need lazy access rather than list-wide broadcasts.
- Replay and synthetic sources need an adapter boundary that cannot accidentally dispatch to live handlers.
- Conversation restoration still depends on webview hooks and host global state in a coupled flow.

### 2.5 Dependencies to retain, replace or adapt

| Area | Current | Classification | Plan |
|---|---|---|---|
| React | Existing UI framework | Retain for at least first production stage | Split and extract, but do not widen framework churn until evidence |
| Tiptap | Composer | Retain/adapt | Keep native draft ownership and decouple from transcript |
| Virtuoso | Transcript virtualizer | Evaluate, not automatically retain | Stage 10 resource/rendering evidence; replace only with measured defect and fallback |
| VS Code toolkit | Native controls | Retain | Continue where Native; test custom Dashboard controls |
| `buildChatRows` | Chronological row projection | Retain concept | Adapt stable identity model and separate presentation projection |
| `useViewportAnchor` | Outer scroll authority | Replace/adapt | Make one explicit viewport controller; remove competing mechanisms |
| Host `Chat` service | Inference and lifecycle | Retain backend | Add snapshot/delta contracts only where required |
| Protocol bridge | Webview/host transport | Adapt | Make sources, correlation, ordering and replay mode explicit |
| Evidence/context services | Independent backend | Retain | Interface consumes read-only facts/status only |
| Conversation storage | Host durable history | Retain/adapt | Add incremental loading only when acceptance evidence requires |

### 2.6 Baseline defects and unresolved behavior

The design guide identifies defects in outer scrolling, nested reasoning scrolling, lifecycle synchronization and incidental status derivation. This plan does not assume every existing defect has a known root cause. The Stage 0 baseline must reproduce and quantify observed defects before implementation decisions.

---

## 3. Proposed architecture

### 3.1 Responsibility layers

```text
VS Code host
  durable facts and services
  operation truth and authorization
  provider/inference
  conversation/evidence/tool/managed execution services

Communication boundary
  typed snapshot, delta and command contracts
  stable identities and sequence numbers
  correlated replies and explicit errors

Provider functional backends
  authentication, runtime, model discovery and provider telemetry
  independent of visual widget mount lifetime

Application state
  active conversation
  operation state
  message and activity state
  application service adapters

Presentation state
  follow/manual-history state
  expansion/collapse
  inspector selection
  dashboard layout
  draft UI state
  replay/synthetic mode

Projection
  host facts -> conversation items
  conversation items -> transcript rows
  transcript rows -> Classic or Dashboard views

Rendering
  React components
  virtualized/bounded surfaces
  Markdown and payload inspectors

Viewport/layout
  actual geometry measurement
  one outer Classic controller
  independent inner panel controllers
```

### 3.2 State ownership

| State | Owner | Lifetime |
|---|---|---|
| User/assistant/reasoning/tool facts | Host conversation and operation services | Durable or host session lifetime |
| Operation and tool lifecycle truth | Host Chat/tool/managed-execution services | Host session; persisted where already durable |
| Context inclusion and eviction facts | Context-management service | Backend-authoritative |
| Evidence validity and source identity | Evidence/validity service | Durable backend |
| Provider functional backend state | Provider functional backend with existing provider services as authority | Backend/host session lifetime; visual instances do not own it |
| Active conversation selection | Host plus conversation adapter | Persisted host state |
| Prompt draft | Webview draft/editor service | Explicitly persisted/recovered by UI policy |
| Scroll/follow state | Viewport controller | View transient, with optional restore policy |
| Reasoning/tool expansion | Presentation store | View transient unless a user/persistence requirement is added |
| Dashboard layout/widgets | Presentation store | Persisted separately |
| Replay/synthetic state | Lab adapter/store | Memory only unless a diagnostic export is created |

### 3.3 Component hierarchy

```text
ApplicationShell
  HostModeBoundary
  ConversationWorkspace
    ConversationHeader
    ClassicViewport
      ConversationRow
        UserMessageRow
        AssistantReplyRow
          ReasoningPanel
          ToolTimeline
            ToolCallPreparation
            ToolPayloadInspector
            ToolResultInspector
          AnswerTextRow
          ChangeReviewRow
        LiveOperationStatus
    DashboardViewport
      ConversationTree
      ActivityInspector
      TelemetryRail
      WidgetHost
    ComposerRegion
      DraftEditor
      AttachmentBar
      ComposerControls
      PromptCompilerStatus
  ConversationHistoryView
  History/Replay Inspector
  UILabShell
```

Responsibilities:

- `ApplicationShell`: placement, host view, mode and theme only.
- `ConversationWorkspace`: active conversation and operation adapter coordination.
- `ClassicViewport`: rendering, geometry and sole outer scroll authority.
- `DashboardViewport`: tree/inspector layout and navigation.
- `ConversationRow` implementations: presentation of one stable fact row.
- `ToolTimeline`: lifecycle grouping and stage-specific payload access.
- `ComposerRegion`: draft and send/continue/stop user intents; no context policy.
- `HostModeBoundary`: live/history/replay/synthetic execution isolation.
- `WidgetHost`: third-party or experimental widgets only after Stage 7 runtime contracts and Stage 9 canvas placement are tested.

### 3.4 Projection model

Retain the existing `ChatRow` concept but migrate it toward explicit row kinds and stable keys:

- `message`
- `reasoning`
- `tool-group`
- `answer-text`
- `live-status`
- `change-review`
- `historical-status`

Projection must receive:

- A durable conversation snapshot or a sequence of deltas.
- Host operation facts.
- Presentation preferences.

Projection must not receive enough ambient UI context to guess authorization, validity or execution truth.

### 3.5 Rendering approach

Initial implementation should retain React provisionally and use Stage 10 to evaluate React Virtuoso against ordinary DOM or a purpose-built benchmark. This minimizes unrelated churn until real geometry evidence exists and after the pipeline/journal/widget foundations are available.

The replacement is allowed to:

- Retain Virtuoso if geometry tests show the architecture can be made authoritative and stable.
- Use ordinary DOM with incremental history rendering if a measured advantage exists.
- Replace Virtuoso with a purpose-built virtualizer if dynamic rows and nested scrolling cannot satisfy budgets.

The framework decision is an evidence gate, not a preference.

### 3.6 Inference and update policy

- Stream text and reasoning through batched webview updates.
- Keep stable row keys and avoid replacement of completed row components.
- Batch reasoning at 100-250ms only for UI rendering, while preserving the host event in its durable lifecycle.
- Refresh tool data by delta or stable list replacement, not by serializing unrelated history.
- Lazy-load full payload/evidence content only when an inspector requests it.
- Reuse existing payload diagnostics and add stage/sequence metrics where needed.

---

## 4. State ownership and lifecycle

### 4.1 Host conversation state

The host remains the source of truth for:

- Conversation and message identity.
- Operation IDs and lifecycle.
- Tool call and execution IDs.
- Checkpoints and file change availability.
- Authorization and approval state.
- Prompt and tool transcripts.
- Context usage and context-management contracts.
- Provider capability, model, authentication status, runtime, usage, pricing,
  quota and effective-limit facts owned by provider functional backends.

The webview must not mutate these facts to make UI behavior appear successful.

### 4.2 Webview application state

Recommended state modules:

1. `ConversationStore`: active snapshot/deltas and connection recovery.
2. `OperationStore`: lifecycle, pause/continue/stop and current operation IDs.
3. `ComposerStore`: draft, attachment identities, history, selection and send state.
4. `PresentationStore`: expansions, scroll/follow state and inspector selection.
5. `DashboardStore`: mode, layout, docking and widget instances.
6. `SourceModeStore`: live/history/replay/synthetic identity and allowed commands.

Use a small explicit store rather than React context for unrelated global state if Stage 1 evidence shows it improves reliability. Do not introduce a second conversation truth store.

### 4.3 Lifecycle rules

- Switching conversations cancels only derived presentation state, not live host operation.
- Reopening a view rehydrates through snapshots and does not start inference.
- A view may observe but not command another operation unless mode and authorization permit it.
- Reconnect logic requests the host snapshot for the active conversation and operation.
- Deltas carry a sequence or revision and are applied in order.
- A gap requires snapshot rehydration rather than silent best-effort merging.
- Duplicate events are deduplicated by stable IDs and revisions.
- Stale operation events are ignored for UI state and reported in diagnostics.

### 4.4 Persistence

Persist only:

- Existing conversation facts.
- Explicitly approved layout preferences.
- Draft recovery state according to existing UX.
- Optional presentation preferences when a stable policy is approved.

Do not persist:

- Replay state as live conversation state.
- Synthetic operations.
- `sent` as proof of context incorporation.
- Scroll state unless a measured user requirement and restoration policy justify it.

---

## 5. Rendering and scrolling architecture

### 5.1 Classic viewport

The outer viewport controller owns:

- Following vs. manual-history state.
- Programmatic scroll targets.
- Jump to latest.
- Collapse anchors.
- Resize handling.
- Anchor target selection for the active response.

Browser native scroll anchoring must be disabled for the controlled transcript region. Only the viewport controller may call outer `scrollTop`.

Collapse handling must be a geometry transaction:

1. Measure upper edge and preceding content.
2. Update collapsed row geometry.
3. Anchor preceding content.
4. Measure settled rows.
5. Move the viewport only if required by the outer-follow policy.

No second settlement loop or observer may call competing scroll code.

### 5.2 Active reasoning

Reasoning uses an independent bounded inner scroller.

- Grow to configured maximum height.
- At maximum, follow internally while user remains at inner tail.
- User upward movement suspends internal following.
- Returning to the inner tail resumes internal following.
- Completion collapses only if the user has not explicitly pinned the panel open.

Reasoning collapse must not programmatically move the outer viewport to consume newly freed space.

### 5.3 Tool activity

Tool rows use stable keys and lazy payload inspection.

Collapsed geometry must:

- Preserve upper edge.
- Preserve preceding content.
- Let subsequent content rise into released space only by normal document flow.
- Not trigger outer following merely because a panel collapsed.

### 5.4 Markdown and payload rendering

- Cache/keep completed Markdown row content stable.
- Render streaming Markdown incrementally, but avoid reparsing completed prefixes.
- Limit code/highlight work for large response fragments.
- Preserve raw payload text separately from formatted presentation.
- Large payload inspectors are bounded and lazy.
- Syntax highlighter and JSON folding must never mutate source argument values.

### 5.5 Resize, zoom and theme

Every measured geometry policy must handle:

- Narrow sidebar.
- Wide editor.
- Shallow bottom panel.
- Font scaling.
- Browser zoom.
- Native, SiC and custom themes.
- Reduced motion.
- Detached panel recreation.

Test actual frames after each transition, not only settled geometry.

---

## 6. Extension-host communication contracts

### 6.1 Existing bridge

Retain `src/common/messaging/protocol.ts`, `ExtensionBridge` and `WebviewBridge` initially. Improve, rather than replace, the bridge if contracts are sufficient.

Required additions or adapters:

| Contract | Semantics |
|---|---|
| Conversation snapshot | Current durable conversation facts and revision |
| Conversation delta | Ordered additions/replacements with stable identities and revision |
| Operation snapshot | Current phase, operation ID, continuation state and terminal state |
| Operation delta | One lifecycle transition or progress update |
| Activity snapshot/delta | Stable reasoning/tool/activity IDs and lifecycle |
| Payload detail request | Lazy full payload/evidence detail with integrity metadata |
| Source mode | Live/history/replay/synthetic and execution authorization |
| UI command | Authorization-bearing send/pause/continue/stop/approval/keep/undo request |

No contract may expose UI-only text as proof of host truth.

### 6.2 Ordering and correlation

- Snapshot and delta contracts include conversation or operation revision.
- Responses include correlation IDs.
- The webview rejects stale source or operation IDs for live state.
- Host-emitted events remain ordered where the source lifecycle is sequential.
- Cross-channel events without a shared sequence use stable entity revisions.
- Reconnect must rehydrate, not merge by assumption.

### 6.3 Live and host-disposed behavior

- Reopening or recreating a webview does not emit a send or restart a turn.
- Host services survive webview disposal where their lifecycle is host-owned.
- Lab source mode is included in the adapter boundary, not only in button appearance.
- Replay/synthetic adapters dispatch only to their isolated stores.
- Live promotion requires an explicit user action and host-verified source transition.

### 6.4 Search and detail contracts

Search may remain in existing workspace/evidence/history services.

The interface should request:

- Stable search results.
- Stable activity/evidence associations.
- Lazy detail.
- A truthful missing-data result.

The interface must not implement a parallel index or reconstruct missing content.

---

## 7. Context management and existing service integration

### 7.1 Non-negotiable boundary

The interface is a consumer of context-management facts. It must not implement:

- Context projection.
- Token budgets.
- Context pruning or compaction policy.
- Evidence inclusion/deduplication.
- Attachment fingerprint or validity policy.
- Pin lifetime or retention priority.
- Source freshness calculation.
- Automatic reinjection.

### 7.2 Required backend contract

The context-management branch must expose or be independently integrated through a read/write service contract containing, as applicable:

- Effective context window and provider-confirmed capacity.
- Actual prompt utilization and cached context where known.
- Evidence residency/incorporation state.
- Freshness and validity state.
- Compaction/summarization state.
- Partial inclusion and unavailable detail.
- Exact attachment/version identity at Send.
- Changes caused by eviction or compaction.

The interface may display and request this data but must not infer it from context item colors or text labels.

### 7.3 Attachments

The composer captures attachments at Send. The host remains responsible for freezing identity and incorporation.

UI requirements:

- Draft vs. retained vs. incorporated vs. stale are visually and textually distinct.
- An incorporated checkmark means the exact version was incorporated, according to backend facts.
- Eviction or compaction updates status through authoritative events.
- Explicit attachment and incidental selection remain distinguishable.
- No duplicate logical attachment is presented as a second injection.

### 7.4 Other existing integrations

The replacement reuses:

- Conversation history service.
- Evidence access and validity service.
- TODO service.
- Workspace and embeddings search.
- Managed command service.
- Review, edit and checkpoint services.
- Provider/inference and notification services.
- Agent registry and prompt instructions.

No service is to be copied into webview state or adapted as a replacement just to simplify rendering.

---

## 8. Existing functionality and migration matrix

| Capability | Reuse target | Migration action |
|---|---|---|
| Chat generation | `Chat`, generation trackers, inference adapters | Reuse host events; adapt UI adapters |
| Conversation | `ConversationHistory` | Reuse; add snapshot/delta and lazy detail |
| Reasoning | `useReasoningRounds`, reasoning types | Reuse fact types; extract presentation store |
| Tool activity | `useToolSteps`, tool sinks/types | Reuse lifecycle; build grouped presentation |
| Managed command | command services | Reuse without premature terminal completion |
| Composer | Tiptap implementation | Preserve draft behavior; separate store |
| Context items | workspace context hooks/services | Reuse host facts; remove UI policy |
| TODO | TODO bridge/repository | Reuse; Dashboard and Classic adapter |
| Review | review service/change types | Reuse Keep/Undo truth; no UI-only availability |
| Search | workspace search/embeddings | Reuse; add stable navigation |
| Provider | provider manager/hooks, SDK/LM adapters and provider feature branch | Reuse existing provider services; add capability adapters and shared functional provider backends; do not duplicate provider buses or SDK state |
| Team/P2P | existing bridges/services | Retain outside replacement core |
| Notifications | existing notification service | Integrate, do not duplicate |

No migration may silently remove provider, agent, attachment or approval controls.

---

## 9. Incremental implementation stages

### Revised authoritative stage progression

The maintainer-reviewed progression is:

| Stage | Goal | Independent gate | Dependencies |
|---|---|---|---|
| 0 | Baseline investigation, traceability and visual reproductions | Baseline | None |
| 1 | Independent UI Lab shell and live observation | Lab isolation/live observation | 0 |
| 2 | Lab history and real-session replay | Replay/history | 1 |
| 3 | Lab synthetic scenarios and adversarial isolation | Synthetic isolation | 2 |
| 4 | Framework and virtualization evidence gate | Retain React/Virtuoso or choose a replacement | 0-3 |
| 5 | Canonical state, incremental application core and host contracts | State/transport | 4 |
| 6 | Operation lifecycle, tool timeline and payload inspection | Operation/tool | 5 |
| 7 | Composer, attachments, controls and resizable regions | Draft/control | 5 |
| 8 | Classic replacement and independent Classic visual acceptance | Classic | 4-7 |
| 9 | Dashboard replacement with Dark/Light themes | Dashboard | 4-7 |
| 10 | Context/search/service integration and coexistence hardening | Coexistence | 6-9 |
| 11 | Cross-interface adversarial, performance and integration acceptance | Production readiness without retirement | 8-10 |
| 12 | Retirement consideration only; no implementation or removal | Maintainer decision/assignment | 11, separate authorization |

Revised Stages 4-15 may be committed and pushed only after review and authorization.
Stages 11-12 pass independently and do not imply that the existing interface or
either framework composition is removed.

### Detailed workstream mapping

The detailed stage descriptions below are implementation workstreams remapped into the revised progression:

| Existing detailed section | Revised stage(s) |
|---|---|
| Baseline | 0 |
| UI Lab shell and live observation | 1 |
| History/replay | 2 |
| Synthetic and isolation | 3 |
| Framework/virtualization evidence gate | 4 |
| Canonical application/row models | 5 |
| Incremental conversation/operation store | 5 |
| Unified operation/timeline state | 6 |
| Tool/payload inspector | 6 |
| Composer/attachments/controls | 7 |
| Classic replacement viewport | 8 |
| Dashboard architecture and inspector | 9 |
| Context/search/service integration | 10 |
| Cross-interface coexistence and acceptance | 10-11 |

### Stage 0 — Audit, baselines and traceability

**Purpose:** establish measurable defects and a complete execution baseline.

**Dependencies:** design notes and current branch.

**Work:**

1. Reproduce known outer-scroll, reasoning-collapse and manual-history defects.
2. Inventory host protocol usage and webview coupling.
3. Record the real set of retained context/attachment behaviors.
4. Measure baseline DOM, memory, update rate and history-load behavior.
5. Add a baseline Progress Log entry with commit and test inventory.
6. Decide the initial test harness fixtures and Playwright/VS Code geometry approach.

**Acceptance:**

- Reproduction fixtures identify at least one exact sequence for every known scroll defect.
- Complete protocol and service inventory is linked to R-IDs.
- Baseline measurements are recorded or each unavailable metric has a named blocker.
- No implementation changes beyond diagnostics/tests.

**Exit evidence:** baseline report, test inventory, unresolved decision list.

### Stage 1 — Independent UI Lab shell and live observation

**Purpose:** introduce the replacement canvas immediately after baseline work while preserving the existing production interface.

**Dependencies:** Stage 0.

**Work:**

1. Add an independent development webview/editor-panel command.
2. Begin with read-only observation of the live host session.
3. Use production message, reasoning, operation and tool contracts.
4. Add an unmistakable Live mode label and ordinary styling.
5. Implement host-independent Lab disposal and reconnect behavior.

**Acceptance:**

- Lab closure/reload cannot interrupt or restart production inference or execution.
- Live observation makes no live command dispatch.
- Existing interface remains unchanged and operational.
- Lab and production views can coexist.

**Exit evidence:** Lab shell integration, lifecycle tests and screenshot/geometry baseline.

### Stage 2 — Lab history and replay

**Purpose:** add historical inspection and replay of actual Moriarty sessions.

**Dependencies:** Stage 1.

**Work:**

1. Reuse the Lab projection and renderer with a history adapter.
2. Record or import sufficient real-session events.
3. Provide original, accelerated and stepped replay controls.
4. Mark unavailable timing, raw payload stages and reconstruction explicitly.
5. Keep history/replay read-only unless live promotion is separately authorized.

**Acceptance:**

- Replay consumes production components, not a mock-only renderer.
- Recorded events cannot dispatch live approvals, commands or file operations.
- Missing fidelity is disclosed.
- History switching and Escape behavior are stable.

**Exit evidence:** replay fixture, isolation tests and visual recording.

### Stage 3 — Lab synthetic scenarios and adversarial isolation

**Purpose:** expose deterministic synthetic scenarios with an enforced execution boundary.

**Dependencies:** Stage 2.

**Work:**

1. Implement isolated synthetic state and a deterministic scenario catalog.
2. Cover reasoning, tools, invalid JSON/ABE, managed commands, pause/continue/stop and compaction.
3. Cover resize, large history, 2 MB results and 10,000 activity stress.
4. Use visible synthetic borders/labels independent of theme.
5. Prevent synthetic store writes and live command dispatch.

**Acceptance:**

- Synthetic payloads cannot reach live Chat, tool or evidence handlers.
- Synthetic selection and controls operate only on isolated state.
- Mode identity is text-labelled and unmistakable.
- Disposal/reload leaves live state unaffected.

**Exit evidence:** scenario catalog, adversarial isolation tests and deterministic fixture report.

## Revised remaining-stage architecture (Stages 4-15)

The following stages supersede the former Stage 4 through Stage 12 implementation
order beginning at this point. Stages 0-3 and their closeout evidence remain
preserved. The former detailed workstreams and Classic/Dashboard stage names are
historical remappings; they must not be implemented in the old order because the
UI Framework specification establishes the pipeline, SQLite journal, Widget
Zero, reactive subscriptions and widget runtime as architectural prerequisites.

### Revision findings

**Resolved by the authoritative specification**

- Rendering technology is deliberately deferred until the Stage 10 evidence gate.
  The former Stage 4 renderer preference experiment does not authorize a React,
  Virtuoso or ordinary-DOM selection.
- Widget Zero, its journal and reactive subscriptions precede transcript-row
  replacement or widget-level layout work.
- Live, replay, historical and synthetic data share processing contracts while
  retaining separate source/session identities and dispatch isolation.
- Existing Agent Bench functionality is reconstructed on the framework rather
  than replaced with a second synthetic or replay rendering pipeline.
- Existing production Chat remains operational and is not retired in a stage.

**Contradictions in the former plan**

- The former Stage 4 was a framework/virtualization decision before the new
  pipeline, journal and widget runtime existed.
- The former canonical-row and viewport work treated presentation rows as
  application state before Widget Zero and the chronological journal.
- The former Dashboard stage assumed tree/inspector components without widget
  registration, instance lifecycle or canvas placement.
- The former UI Lab stage repeated Bench functionality rather than using Agent
  Bench reconstruction as a framework consumer.

**Specification status note**

The specification header labels itself "Draft for maintainer review", while this
assignment designates it authoritative. This plan follows the normative
architectural rules in the specification. The Draft label should not be used to
reopen settled architecture; amendments require maintainer authorization.

**Explicitly deferred implementation decisions**

- SQLite DDL, storage directory settings, cache and durability thresholds.
- Exact envelope, category registration and widget class interfaces.
- SQL invalidation, batching, cursor and worker strategy.
- Blob title/description consolidation timing and foreground transition policy.
- Rendering and virtualization library selection.
- VS Code cross-canvas drag/move/clone behavior and floating-window feasibility.
- Detailed performance budgets and final numeric acceptance thresholds.

These decisions require evidence; they must not be inferred from the old plan,
invented to make an implementation stage look complete, or used to expand an
exhaustive event enum before producer discovery.

### Stage 4 - Bidirectional pipeline foundation

**Purpose:** establish the independent common fact/request pipeline and source
adapters without replacing existing host or webview services.

**Dependencies:** Stages 0-3.

**Implementation objectives:**

1. Add a versioned envelope for notifications, stream fragments, requests,
   correlated responses and lifecycle/correction semantics.
2. Preserve existing operation, request, invocation, execution and source IDs;
   add session sequence/timestamp only where applicable.
3. Add additive adapters for inference, reasoning, response, tool preparation,
   argument composition, tool execution/result, managed command, edit, TODO,
   evidence, context, approval, Git and notification facts.
4. Preserve existing presentation channels and legacy chat behavior as
   compatibility projections.
5. Add live, historical, replay and synthetic source identities and dispatch
   isolation.
6. Add bounded batching and backlog reporting. Do not execute synchronous
   database work or unbounded serialization on inference callbacks.
7. Instrument tool-call composition upstream of webview truncation/fitting.

**Reuse:** `OperationLifecycle`, `GenerationTracker`, `InferenceProgressTracker`,
`ChatGeneration`, `ToolSteps`, `ExecutionRegistry`, `CompletedDelivery`,
evidence/TODO/Git stores, `LiveObservationHub` and `ExtensionBridge`.

**Acceptance:**

- Producer activity can be recorded with no UI or Lab view attached.
- Existing chat and Agent Bench behavior remain unchanged.
- Live events cannot dispatch replay/synthetic mutations.
- Duplicate, reconnecting or replayed deliveries do not execute twice.
- Request/response correlation survives repeated and overlapping operations.
- Cancellation, refusal, error and completion are distinct.
- Slow or failed subscribers do not affect producer execution.

**Regression tests:**

- Envelope/source/sequence/duplicate/reconnect unit tests.
- Inference, tool-argument, malformed JSON/ABE, managed I/O, edit, approval,
  TODO, context and Git adapter fixtures.
- Existing chat, managed-command, tool and Agent Bench standalone suites.
- Two-consumer/no-consumer isolation tests.

**Measurements:**

- Producer callback cost and queue/backlog depth.
- Serialization/copy bytes and subscriber lag.
- Slow-subscriber recovery and no-subscriber throughput.

**Closeout:** record the pipeline contract, compatibility adapters, source
isolation evidence, measured overhead and next-stage dependencies.

### Stage 5 - Recoverable SQLite session journal and Widget Zero

**Purpose:** establish chronological session recovery and generic blob
consolidation independent of widgets.

**Dependencies:** Stage 4.

**Implementation objectives:**

1. Add a disposable host-side session SQLite database separate from the permanent
   project database.
2. Reuse existing SQLite dependencies and database experience.
3. Retain chronological events, payload references, blob indexes, lifecycle,
   request/response associations and recovery metadata.
4. Add bounded transactional/batched writes and explicit pending-durability
   reporting.
5. Implement blob creation, accumulation, completion, correction, cancellation
   and interleaved background association.
6. Maintain current foreground activity independently of chronological arrival.
7. Implement committed-record recovery and derived-index rebuild.
8. Maintain one authoritative live Widget Zero instance per host.

**Reuse/boundaries:**

- Reuse evidence/byte-object and TODO/Git repository concepts only where a
  payload is genuinely shared.
- Keep conversation, TODO, evidence, Git and project databases as their
  existing authorities.
- Do not infer completed state from presentation text.

**Acceptance:**

- Capture continues with zero attached widgets.
- Journal state survives webview/panel/reload recreation.
- Actual abrupt host/process termination preserves committed history.
- Interrupted operations remain interrupted/unknown unless an authoritative
  service proves a different terminal state.
- Sequential and interleaved activities consolidate correctly.
- Cleanup cannot delete permanent project or unrelated storage.
- Recovery cannot restart inference or dispatch live mutation.

**Regression tests:**

- SQLite create/open/recover/rebuild tests.
- 10,000-event, 2 MB payload and malformed payload fixtures.
- Interrupted write and abnormal host termination tests.
- Overlap/cancellation/correction lifecycle fixtures.
- Live/history/replay/synthetic source isolation.

**Measurements:**

- Write latency, pending queue, database size and blob/reference growth.
- Recovery time, RAM/disk growth and ingestion throughput.

**Closeout:** document journal DDL rationale, storage policy, crash guarantees,
recovery evidence and unresolved durability thresholds.

### Stage 6 - Reactive SQL subscriptions and registry foundations

**Purpose:** expose read-only, reactive journal and blob queries before adding
application widgets.

**Dependencies:** Stage 5.

**Implementation objectives:**

1. Add parameterized read-only session journal and blob registry queries.
2. Reevaluate subscriptions on relevant journal/blob revisions.
3. Provide initial, changed/delta and empty-result semantics.
4. Reevaluate when subscription parameters change even with no new event.
5. Implement deduplication, cursor/pagination and bounded result contracts.
6. Add only the minimum type/instance registration needed for foundational
   Widget One and Widget Flex work.
7. Isolate SQL/payload decoding failures to the relevant subscription.

**Acceptance:**

- Initial and changed-only results preserve semantics.
- Empty-result transitions notify subscribers.
- Parameter changes trigger reevaluation.
- Reattachment obtains current state and resumes without missed revisions.
- Skipped evaluations cannot hide relevant changes.
- Widget subscriptions cannot mutate permanent or journal state.

**Regression tests:**

- Foreground, blob detail, chronological range and latest-activity queries.
- Duplicate/reconnect/out-of-order revision tests.
- Empty-result, slow subscriber and parameter-change tests.
- Identical-query sharing and query-fan-out tests.

**Measurements:**

- Query evaluation cost, result bytes, cache/RAM growth and subscriber lag.

**Closeout:** record the minimal subscription contract and explicitly defer
public SDK/general capability freezing.

### Stage 7 - Widget runtime, Widget One, Generic Inspector and Flex Widget

**Purpose:** establish foundational widget instances and generic representations.

**Dependencies:** Stage 6.

**Implementation objectives:**

1. Add widget type/instance registration and independent instance identity.
2. Implement mount/unmount/reattach/dispose lifecycle and presentation state.
3. Implement Widget One with generic chronological/hierarchical projections.
4. Implement live/hover/inspect/follow bindings.
5. Implement Generic Inspector fallback for unknown categories.
6. Implement Flex Widget binding and specialized representation resolution.
7. Keep raw, decoded/normalized, effective and delivered payload stages distinct.

8. Add provider-widget registration only as an extensible backend/visualization
   family capability, not as a closed provider catalogue.

**Reuse:** existing Agent Bench evidence metadata, tool/payload inspector concepts
and bounded payload retrieval.

**Acceptance:**

- A new category is retained, queried and inspected without pipeline or Widget
  Zero changes.
- Widget One grouping does not alter chronological storage.
- Independent widgets can follow, inspect or pin separate objects.
- Hot preview restores prior binding; Escape/Return behavior is stable.
- Closing/cloning/recreating a widget does not duplicate subscriptions.
- Slow/no widgets do not affect execution or journal ingestion.
- Provider backends may exist as headless registered widgets; removing their
  visual representation must not retire the backend while it is in use.
- Provider widget types use capability metadata and protocol/SDK families
  rather than a closed provider catalogue.

**Regression tests:**

- Registration, duplicate ID, dispose, clone and independent binding tests.
- Unknown category, malformed JSON, ABE and 2 MB payload inspector tests.
- Provider capability, headless lifecycle and visual-cloning tests.
- Follow/Inspect/Hot preview and keyboard tests.
- Agent Bench 10,000-event and 2 MB payload fixtures.

**Measurements:**

- DOM growth, incremental tree latency, payload-detail latency and subscription cost.

**Closeout:** record foundational contracts and unresolved visual limitations.

### Stage 8 - Agent Bench reconstruction on the framework

**Purpose:** make Agent Bench consume the new pipeline/journal/widgets while
preserving completed Bench behavior.

**Dependencies:** Stage 7 and completed Stage 3 Agent Bench.

**Implementation objectives:**

1. Reconstruct Live, History, Replay and Synthetic views from framework objects.
2. Preserve alternate panel/editor hosting and placement configuration.
3. Preserve recording import/export, synthetic configuration, filtering,
   playback, seeking and complete-payload inspection.
4. Preserve maximum-throughput and recorded-timing playback on normal object
   delivery.
5. Preserve synthetic/live/replay source isolation and host-boundary dispatch
   restrictions.
6. Preserve one logical recorder and one active host bridge instance.

**Acceptance:**

- Existing Agent Bench standalone and VS Code integration behavior passes.
- Reload/rehosting preserves source identity and presentation state.
- Maximum throughput processes event order without jumping to final state.
- Recorded-timing drift and 10-minute sustained playback are repeatable.
- Moving/hiding/closing Bench does not interrupt production execution.
- No duplicate subscription, timer or recorder remains after relocation.

**Regression tests:**

- Existing UI Lab suites.
- 10,000-event, 2 MB payload and synthetic/live import isolation fixtures.
- Panel/editor relocation during capture/playback.
- Replay timing, interruption and viewport stability tests.

**Measurements:**

- DOM, heap, layout/long-task growth, replay drift and retained export size.

**Closeout:** record Agent Bench reconstruction and native host limitations.

### Stage 9 - Widget Manager and native canvas placement

**Purpose:** establish widget placement and layout lifecycle.

**Dependencies:** Stage 7 and actual VS Code/VSCodium host verification.

**Implementation objectives:**

1. Implement Widget Manager discovery/create/remove/move/clone/reset operations.
2. Support primary sidebar, secondary sidebar, lower panel and editor-area
   placement where native APIs expose them.
3. Persist layout/presentation settings independently from journal/session data.
4. Preserve instance selection and relevant inspection/playback state on move.
5. Run a separate floating/fifth-canvas feasibility experiment.
6. Add provider visual representations to canvas/move/clone/layout tests only
   after the provider capability contract is available.

**Acceptance:**

- Move preserves the logical instance without duplicate subscriptions.
- Clone has independent presentation state and shared read-only objects.
- Failed move/reload leaves the original instance intact.
- Layout restoration cannot dispatch live requests.
- Native resize/reopen behavior remains independent of production chat.
- Floating-window behavior is demonstrated or explicitly reported unavailable.

**Regression tests:**

- Panel/editor/secondary-sidebar placement and repeated relocation.
- Move/clone/hide/reopen/reload.
- Relocation during active capture/playback.
- Source editor remains accessible with lower-panel Bench compositions.
- Provider visual clones share one functional backend and do not duplicate
  SDK/authentication/polling state.
- Provider visual representations remain capability-driven and can expose
  connection, model, context, pricing, quota or diagnostics only when available.

**Measurements:**

- Mount/unmount cost, subscription count, layout restoration time and clone/move
  resource delta.

**Closeout:** record native API facts and unsupported operations, with no claim
of arbitrary docking beyond demonstrated behavior.

### Stage 10 - Resource monitoring and rendering feasibility

**Purpose:** measure infrastructure and candidate rendering approaches without
prematurely selecting or freezing a framework.

**Dependencies:** Stages 5-9 and representative Agent Bench workloads.

**Implementation objectives:**

1. Add Resource Monitor and Pipeline Monitor as framework widgets.
2. Report journal size/counts, backlog, queue, write/query latency, cache, disk
   and subscriber lag.
3. Run ordinary and adversarial fixtures through candidate rendering approaches.
4. Measure browser geometry and resource behavior at intermediate frames.
5. Record retain/revise/discard evidence.
6. Do not authorize a production framework or virtualization replacement solely
   from unit tests.
7. Measure provider functional-backend telemetry and resource sharing separately
   from visual widget rendering.

**Acceptance:**

- Diagnostics label measured, estimated and unavailable values.
- Slow or hidden subscribers do not recurse into unlimited telemetry.
- Real browser/webview frame, 10,000-event and 2 MB workloads are used.
- A recommendation identifies evidence and retained concepts; it is not a
  preference-only selection.

**Regression tests:**

- Ordinary and sustained adversarial workloads.
- Cumulative stream and repetitive event fixtures.
- Narrow/wide, zoom, theme and reduced-motion cases.
- Slow, hidden and disposed subscribers.

**Measurements:**

- DOM, heap, layout/render count, long tasks and token-to-frame.
- Journal write/read, queue, query and subscriber lag.
- Scroll stability, replay drift and export size.

**Closeout:** publish the recommendation record and measured budgets. Rendering
lock-in occurs only through a later authorized stage.

### Stage 11 - Independent canvas reconciliation

**Purpose:** establish the canvas as an independent, native VS Code interface surface that hosts future compositions without replacing or depending on Chat.

**Dependencies:** Stages 6-10 widget framework, journal, subscriptions, runtime and placement infrastructure.

**Implementation objectives:**

1. Register and launch one stable Canvas host in each native location: primary sidebar, secondary sidebar, editor area and bottom panel.
2. Support `moriarty.interface.canvas.locations` with the enumerated location values, default primary sidebar and live changes.
3. Keep the existing production Chat implementation independently accessible and unchanged.
4. Remove any settings.json mechanism that substitutes a framework Classic presentation for Chat.
5. Make each Canvas a blank presentation host for widgets belonging only to that Canvas location.
6. Host future Classic and Dashboard arrangements through the same canvas and widget infrastructure.
7. Bind view lifecycle to existing authoritative session, provider, generation and tool services without duplicating inference or host operations.

**Acceptance:**

- All four configured locations can be available simultaneously, with independent view identities and widget layouts.
- Each location can be enabled independently or in arbitrary combinations; an empty array disables all Canvas hosts.
- Live setting changes apply without an extension reload.
- The primary Canvas view is registered in its own top-level `moriarty-canvas-view` activity-bar container, not inside the existing Moriarty/Chat container.
- Secondary, editor and panel hosts are separately registered or launched and retain stable identity across recreation.
- Chat and Canvas coexist without restarting inference or changing provider/session state.
- Widget creation, placement and view recreation preserve location-specific layouts and authoritative state.
- Closing or recreating presentation views does not duplicate sends or host operations.
- No settings.json edit is required to access a selected Canvas location.
- Stage 12 and further Classic/Dashboard presentation development remain separate follow-on work.

**Regression tests:**

- Manifest/native registration tests for one or multiple enabled locations.
- Live configuration tests for full, independent and empty location combinations.
- Widget manager placement and recreation tests.
- Standalone lifecycle and shared-session state tests.
- VS Code command and view integration evidence.

**Closeout:** independent canvas architecture with simultaneous native Canvas hosts and maintainer review. Classic remains deferred until canvas acceptance.

**Post-acceptance addendum - canvas foundation accepted; first functional widget:**

The maintainer visually accepted the simultaneous multi-canvas implementation.

- Removed the redundant internal Canvas heading and location label from the canvas
  webview; the native VS Code container already identifies the canvas. Widget-management
  controls (widget-type picker, Add and Remove) remain.
- Delivered the first functional widget: a digital clock registered as the `clock`
  widget type, displaying local 24-hour HH:mm:ss time and updating once per second,
  through the existing widget registration, runtime and lifecycle infrastructure.
- The canvas host remains agnostic about the widgets it hosts: it forwards opaque
  widget type ids to the widget manager and renders through a presentation-side
  renderer map. No clock-specific logic lives in the canvas host.
- Multiple independent clock instances are supported within and across canvases;
  each instance owns its timer and clears it on removal or disposal without
  affecting other instances. Completely blank canvases remain supported.
- Architectural clarification: Agent Bench is a composition of individual reusable
  widgets, not a single monolithic widget. Classic, Dashboard and Agent Bench are
  arrangements of widgets hosted by the common canvas architecture.
- Classic, Dashboard and Agent Bench composition development has not started.

### Stage 12 - Dashboard composition

**Purpose:** assemble an initial configurable Dashboard from reusable widgets.

**Dependencies:** Stages 6-10 and context contract availability.

**Implementation objectives:**

1. Add tree/inspector/status/metrics/composer/TODO/widget layouts.
2. Add Dark and Light semantic themes.
3. Add live/history/replay/synthetic source switching where supported.
4. Add follow/inspect/hot-preview and independent bindings.
5. Preserve narrow/wide resize and keyboard behavior.

**Acceptance:**

- Tree/inspector identity remains stable during streaming.
- Widget layout cannot become execution truth or duplicate host operations.
- Live/history/source switching cannot execute live tools or inference.
- Source labels and replay/synthetic isolation remain unmistakable.
- Dark/Light changes cannot change layout, authorization or operation semantics.

**Regression tests:**

- Widget binding, resize, keyboard, theme and source-mode tests.
- Panel/editor reconnect and context-update tests.
- Replay/synthetic isolation and ordinary chat coexistence.

**Measurements:**

- Query fan-out, DOM growth, layout cost and subscription count.

**Closeout:** independent Dashboard visual/integration acceptance.

### Stage 13 - Context, evidence and service integration

**Purpose:** integrate authoritative context/evidence/search/TODO/Git/provider/
notification services.

**Dependencies:** Stages 6-12 and the ongoing `context-management` contract.

**Implementation objectives:**

1. Adapt context capacity, utilization, pruning/compaction and provider handoff
   facts.
2. Adapt evidence validity, observation refs and missing retained content.
3. Integrate TODO, Git, workspace search, attachments and notifications through
   pipeline facts/requests.
4. Keep context/evidence policy in the host.
5. Display stale/evicted/partial/unavailable states truthfully.
6. Integrate provider telemetry and controls only through existing provider
   service adapters and pipeline facts.
7. Preserve provider/model/transport/request/operation/session identity and
   original reported units.
8. Integrate provider capability discovery and functional backend lifecycle
   without duplicating the existing provider infrastructure.

**Acceptance:**

- No context/evidence policy is implemented in widgets.
- Partial inclusion and missing evidence are disclosed.
- Search navigates stable objects or reports missing retained content.
- Context updates do not change durable historical truth.
- Attachment identity/incorporation is backend-authoritative.
- Provider credentials never enter ordinary journals, evidence or recordings.
- Provider telemetry distinguishes measured, reported, estimated, configured,
  advertised, effective and unavailable values.
- Historical/synthetic provider telemetry cannot authenticate, infer, install
  runtimes or initiate charging actions.
- Provider backend visual representations share SDK/authentication/polling state
  and remain independent of visual mount lifetime.
- GitHub Copilot SDK/LM/runtime work is integrated by capability adapters rather
  than a separate provider event bus or duplicate implementation.
- Replay/synthetic provider telemetry cannot authenticate or run provider work.

**Regression tests:**

- Context/evidence/TODO/Git/provider contract matrices.
- Eviction/compaction/recovery/stale evidence tests.
- Cross-canvas attachment and context update tests.
- Provider identity, credential secrecy, replay/synthetic isolation and
  capability-matrix tests.

**Closeout:** record context-management dependency readiness and unresolved
backend contracts.

### Provider functional-widget implementation gate

Provider widgets are not assigned to a core stage before a provider feature
branch establishes its independently usable SDK/transport backend.

The appropriate implementation sequence is:

1. Complete core pipeline/source/registration foundations.
2. Preserve existing provider infrastructure and add pipeline adapters.
3. Introduce one common provider protocol backend family.
4. Integrate provider-specific SDK/VS Code LM/IDE-independent transports behind
   capability metadata.
5. Add provider visual representations after canvas and Widget Manager
   acceptance.
6. Integrate provider pricing, usage, allowance and diagnostic telemetry only
   when the provider authoritatively exposes or estimates it.

GitHub Copilot work on a provider feature branch is a dependency to coordinate,
not a reason to delay or duplicate the framework foundations.

### Stage 14 - Cross-interface acceptance

**Purpose:** prove existing Chat, Agent Bench, framework widgets, Classic and
Dashboard coexist safely.

**Dependencies:** Stages 8-13.

**Implementation objectives:**

1. Add explicit development/placement gates.
2. Run existing and framework surfaces side by side.
3. Validate the retained behavior inventory.
4. Fix duplicate events, draft divergence, operation divergence and subscriptions.
5. Preserve independent fallback surfaces.

**Acceptance:**

- Existing standalone, UI Lab and VS Code suites pass or are explicitly limited.
- Classic and Dashboard meet independent acceptance.
- Agent Bench remains functional on framework objects.
- Display switching cannot execute live inference/tools/files/approvals.
- Existing, Classic, Dashboard and Lab remain available together.
- Passing does not authorize retirement.

**Regression tests:**

- Full standalone harness and relevant UI Lab/Git/context/managed/Chat suites.
- Full build/lint.
- Manual visual acceptance matrix.

**Closeout:** independent acceptance reports and no-retirement record.

### Stage 15 - Retirement consideration only

**Purpose:** provide a separate maintainer decision boundary.

**Dependencies:** Stage 14 and explicit maintainer authorization.

**Implementation objectives:** none unless separately assigned.

**Acceptance:**

- No interface or mechanism is removed.
- Any eventual retirement record names the candidate and replacement evidence.
- Reversibility and fallback preservation are documented.

**Exit evidence:** accepted deferral or a separate follow-on retirement plan.

---

## Legacy Stage 4-12 implementation text — superseded

The framework-ordered stages and detailed workstreams that follow were the
pre-specification implementation plan. They remain here as historical context
and requirement remapping evidence, but are not the executable remaining-stage
sequence. Use [Revised remaining-stage architecture (Stages 4-15)](#revised-remaining-stage-architecture-stages-4-15)
and the updated Progress Log for the authoritative Stage 4 onward plan.

### Legacy Stage 4 — Framework and virtualization evidence gate

**Purpose:** decide React, Virtuoso and virtualization strategy using measurements, without coupling the decision to untested library preference.

**Dependencies:** Stage 0, plus the UI Lab shell and source-isolation work from Stages 1-3.

**Work:**

1. Run identical replay and synthetic fixtures through React/Virtuoso and candidate ordinary-DOM or purpose-built alternatives.
2. Measure frame-by-frame geometry, DOM growth, memory, streaming latency and history-load latency.
3. Test nested reasoning, dynamic Markdown, large payloads, resize, theme and reduced-motion cases.
4. Record retain/revise/discard evidence for React and Virtuoso independently.
5. Update the architecture before production-row implementation if evidence requires a framework or virtualization change.

**Acceptance:**

- At least one real-browser fixture is run for each candidate.
- Frame geometry and a comparison budget are recorded for streaming, collapse and manual history.
- The decision names retained concepts and retirements explicitly.
- Missing mandatory visual verification prevents a visual acceptance decision.

**Exit evidence:** framework/virtualization decision record, measurement report and no implementation lock-in.

---

### Legacy detailed workstream A — Canonical application and row models

**Purpose:** separate durable facts, operation facts and presentation projections.

**Dependencies:** Stage 0.

**Work:**

1. Extract conversation snapshot/delta and presentation projection types in `src/common/`.
2. Retain stable IDs for all existing message, reasoning, tool and operation entities.
3. Replace ad hoc row construction in `chat.tsx` with an explicit pure projection module.
4. Move current monolithic state access behind focused state modules without changing behavior.
5. Keep existing host protocol and `buildChatRows` compatibility during the migration.
6. Add unit tests for ordering, duplicate events, missing IDs and continuation transitions.

**Acceptance:**

- A pure projection from representative fixtures produces identical chronological row identity across streaming and saved states.
- Duplicate and stale events do not duplicate activities.
- Existing chat behavior remains unchanged in standalone tests.
- `chat.tsx` state breadth is demonstrably reduced.

**Exit evidence:** model and projection tests, before/after row fixture output.

---

### Legacy detailed workstream B — Incremental conversation and operation store

**Purpose:** remove whole-conversation rebroadcast assumptions and reconnect safely.

**Dependencies:** Stage 1 and host event inventory.

**Work:**

1. Add a snapshot/delta adapter to the existing bridge.
2. Sequence operation and conversation updates.
3. Implement gap detection and snapshot rehydrate.
4. Preserve host lifecycle across webview recreation.
5. Lazy-load detailed retained content only via request contracts.
6. Keep existing fire-and-forget protocol channels as compatibility adapters.

**Acceptance:**

- Reconnect, missed event, duplicate event and out-of-order event tests pass.
- Reopening the webview emits no inference or tool command.
- Live update cost remains bounded during token/step tests.
- Long history loads without broadcasting the complete conversation per token.

**Exit evidence:** store integration tests and payload/sequence diagnostics.

---

### Legacy detailed workstream C — Unified live operation and timeline state

**Purpose:** derive visible status and timeline from lifecycle facts.

**Dependencies:** Stage 2.

**Work:**

1. Replace implicit loading derivation with operation snapshot/delta state.
2. Implement one status state machine with prefill, reasoning, preparation, execution, wait, answer, pause and terminal phases.
3. Separate preparation, invocation and managed execution completion.
4. Centralize friendly descriptions and unknown/custom/MCP fallback descriptions.
5. Preserve raw partial arguments and lifecycle metadata.
6. Add deterministic lifecycle fixtures.

**Acceptance:**

- No UI state infers reasoning or success from missing answer text.
- Managed command remains running/waiting until host terminal state.
- Paused, stopped and failed states restore after reload.
- Preparation duration is excluded from reasoning round statistics.
- Tool timelines remain chronological across continuation.

**Exit evidence:** lifecycle test matrix and operation state transition report.

---

### Legacy detailed workstream D — Tool and payload inspector

**Purpose:** provide truthful raw/decoded/effective/delivered inspection.

**Dependencies:** Stage 3.

**Work:**

1. Extract tool activity components from `message-item.tsx`.
2. Add staged payload views with source-stage labels.
3. Preserve invalid JSON and partial streams.
4. Add lazy/full response request support.
5. Add copy, open-file, search and bounded folding controls.
6. Add missing-stage and truncation disclosures.

**Acceptance:**

- Raw and delivered values cannot be mislabeled as decoded/effective.
- Invalid JSON remains visible.
- 2 MB payload fixture loads without materializing the full interface DOM.
- Inspector scroll and selection survive unrelated streaming updates.
- Replay payload stages match available records.

**Exit evidence:** inspector tests, large-result measurements, replay fixture.

---

### Legacy detailed workstream E — Composer, attachments and interaction controls

**Purpose:** isolate draft/attachment/interaction state from transcript state.

**Dependencies:** Stage 1 and context contract inventory.

**Work:**

1. Extract `DraftEditor`, attachment, suggestion and send controls.
2. Preserve Tiptap Markdown behavior and prompt history.
3. Capture explicit attachment identity at Send.
4. Integrate authoritative context/evidence status facts.
5. Add Keep, Undo, Pause, Continue and Stop against host truth.
6. Recover draft state according to an explicit policy.
7. Add resizable transcript/composer/sidebar regions with maximize and restore controls.
8. Evaluate maximized composer for large prompt drafting.
9. Keep native IDE editor drafting optional and preserve one authoritative draft across all presentation changes.

**Acceptance:**

- Send captures exact explicit selection/attachment identity.
- Context checkmarks and stale/evicted states use backend facts.
- Composer scrolling never overlaps bottom controls.
- Pause/Continue/Stop and change controls survive reload/switch.
- Queued/steered messages remain distinct from new turns.
- Interface regions resize and restore without resetting the authoritative draft or operation.
- Maximized composer preserves the same send, attachment and continuation semantics.

**Exit evidence:** composer integration tests and context attachment fixture matrix.

---

### Legacy detailed workstream F — Classic replacement viewport

**Purpose:** deliver predictable real-browser Classic scrolling.

**Dependencies:** Stages 1-5.

**Work:**

1. Benchmark and, if needed, replace Virtuoso.
2. Implement the single outer viewport authority.
3. Implement natural growth, advancement and manual-follow behavior.
4. Implement bounded reasoning and independent inner scrolling.
5. Implement stable collapse geometry.
6. Add frame instrumentation and browser geometry tests.
7. Remove competing outer scroll mechanisms.

**Acceptance:**

- Existing content remains stationary while enough space exists.
- Live status remains visible during following in tested streams.
- Manual history is preserved during updates.
- Inner reasoning following does not move the outer viewport.
- Collapse upper anchors remain stationary in tested sequences.
- Exactly one programmatic outer mechanism is responsible.
- No frame reversals or visible intermediate jumps in the representative sequence.

**Exit evidence:** browser geometry report and 10,000-activity/2 MB stress measurements.

Stage 6 is a visual gate: settled-state helper tests alone are insufficient.
Missing mandatory visual verification prevents Classic visual acceptance.

---

### Legacy detailed workstream G — Conversation restoration and replay adapter

**Purpose:** establish deterministic reconnect, history switching and replay.

**Dependencies:** Stages 2 and 6.

**Work:**

1. Add snapshot restore for active conversation and operation.
2. Add incremental history loading.
3. Add replay source adapter consuming stored event fixtures.
4. Preserve unavailable fidelity markers.
5. Add replay controls: original timing, speed, pause, step and seek.
6. Keep restore and replay presentation separate from live state.

**Acceptance:**

- Reload restores current conversation without starting a turn.
- Switching active conversation restores host facts predictably.
- Large history loads without whole-conversation rebroadcast.
- Replay uses production projection and row components.
- Replay disclaims unavailable timing/raw stages.
- Replay controls cannot send live commands.

**Exit evidence:** restore/replay tests and deterministic fixture catalog.

---

### Legacy detailed workstream H — Dashboard architecture and inspector

**Purpose:** deliver a resizable Dashboard without coupling it to host truth.

**Dependencies:** Stages 1-7.

**Work:**

1. Implement stable tree/inspector model.
2. Share the Classic composer and tool/answer components.
3. Add live/history switching and Escape return.
4. Add telemetry widgets from authoritative service data.
5. Implement basic docking, resize, hide and restore.
6. Defer public widget SDK and custom theme format.
7. Implement initial Dark and Light semantic themes.
8. Keep appearance properties separate from layout, functionality and execution semantics.
9. Treat SiC and the fledgling LCARS Dashboard project as later reference only.

**Acceptance:**

- Tree identity and inspector selection remain stable during streaming.
- Live/history switching has no duplicate send or tool effects.
- Escape returns to the latest live activity predictably.
- Telemetry labels distinguish measured, configured and estimated values.
- Narrow/wide layouts and resize preserve execution state.
- Keyboard navigation and focus work.
- Dark and Light themes do not alter layout, authorization or operation semantics.
- No SiC implementation or public widget/theme SDK is required for acceptance.

**Exit evidence:** Dashboard browser/integration report and layout stress fixtures.

---

### Legacy detailed workstream I — UI Lab shell and isolation

**Purpose:** open a safe experimental canvas in the actual application.

**Dependencies:** Stages 1-8.

**Work:**

1. Add an independent development command/panel.
2. Implement Live, History, Replay and Synthetic source modes.
3. Add conspicuous mode labels and borders.
4. Route replay/synthetic controls exclusively to isolated stores.
5. Build deterministic scenario catalogue.
6. Ensure lab disposal cannot interrupt live inference.

**Acceptance:**

- Live observation never changes or restarts production operations.
- Synthetic and replay payloads cannot dispatch live host commands.
- Historical mode is read-only.
- Replay and synthetic borders are unmistakable without relying only on color.
- Synthetic and replay states do not write live conversation/evidence stores.
- Lab reload preserves source isolation.

**Exit evidence:** isolation adversarial tests and scenario catalog.

---

### Legacy detailed workstream J — Context, search and service integration

**Purpose:** complete integration with independent backend services.

**Dependencies:** Stages 5-9 and context-management branch contract availability.

**Work:**

1. Integrate context residency/eviction/compaction facts.
2. Integrate evidence and validity navigation.
3. Integrate conversation/tool/evidence search.
4. Integrate project statistics and telemetry.
5. Integrate notification behavior.
6. Remove any renderer-side context policy that remains.

**Acceptance:**

- No context-management policy is implemented in the webview.
- Partial inclusion and unavailable evidence are disclosed correctly.
- Search results navigate to stable rows or report missing retained content.
- Context and evidence state changes render without changing historical truth.
- Back-end contract tests pass against representative context-management states.

**Exit evidence:** integration matrix and architecture dependency check.

---

### Legacy Stage 11 — Cross-interface coexistence and acceptance

**Purpose:** run the existing interface, UI Lab, Classic and Dashboard together without authorizing removal.

**Dependencies:** Stages 6, 8 and 10 acceptance; independent Stage 9 Dashboard acceptance.

**Work:**

1. Introduce explicit development/placement gates controlled by the assigned interface.
2. Run replacement surfaces side-by-side with existing UI.
3. Validate retained functionality from §1.3.
4. Fix coexistence defects, duplicate events and draft/operation divergence.
5. Preserve independent fallback surfaces.
6. Record independent Classic and Dashboard acceptance results.

**Acceptance:**

- Existing VS Code integration tests pass.
- All retained behavior inventory items have a passing test or documented manual result.
- Side-by-side Classic behavior meets its independent Stage 8 acceptance.
- Dashboard meets its independent Stage 9 acceptance.
- No conversation/event duplication occurs during switching.
- Existing, Classic and Dashboard surfaces can remain available together.
- Passing acceptance does not alter or remove an existing interface.

**Exit evidence:** coexistence report, independent visual acceptance records and unresolved risks.

---

### Legacy Stage 12 — Retirement consideration; explicit maintainer decision only

**Purpose:** provide a separate retirement decision boundary. This stage performs no implementation or removal unless a later explicit assignment is issued.

**Dependencies:** Stage 11 and a separate authorized maintainer decision.

**Work:**

1. Document which surfaces or mechanisms are candidates for retirement.
2. Preserve current fallback, coexistence and draft behavior.
3. Identify migration costs and reversibility.
4. Await explicit approval for any commit or branch work.
5. If retirement is separately assigned, create a new stage plan for actual removal.
6. Do not merge or synchronize branches as part of this stage.

**Acceptance:**

- No interface or mechanism is removed.
- The maintainer decision explicitly names every retirement candidate.
- A follow-on assignment has separate acceptance criteria and authorization.
- Current interfaces and Lab remain available unless explicitly changed by a later assignment.

**Exit evidence:** retirement decision record or explicit deferral; no unsolicited code removal.

---

## 10. Functional testing requirements

### 10.1 Deterministic state tests

Cover:

- Pipeline envelope/source/sequence/correlation and duplicate delivery.
- Widget Zero blob creation, accumulation, completion, correction and cancellation.
- Reactive SQL initial, changed, empty and parameter-change subscriptions.
- Widget registration, instance identity, clone, move, dispose and reattach.
- Follow/Inspect/Hot preview and independent widget bindings.
- Live/history/replay/synthetic session identity separation.
- Journal committed recovery and interrupted operation truth.
- Message/user/assistant ordering.
- Streaming and saved row identity.
- Reasoning round open/close/interrupt/continue.
- Tool preparing/running/waiting/done/failed/skipped/stopped.
- Managed invocation vs. execution completion.
- Pause/Continue/Stop state transitions.
- Duplicate event and stale operation handling.
- Reconnect snapshot/delta gap handling.
- Conversation switch and reload.
- Attachment capture, invalidation and eviction.
- Raw/decoded/effective/delivered payload stage separation.
- Search navigation and missing retained content.

### 10.2 Browser geometry tests

Run actual Chromium/webview geometry over every frame. Measure:

- `scrollTop` origin and target.
- Outer and inner scroll positions.
- Live-status bounding rect.
- Reasoning-panel bounding rect.
- Collapse upper-edge displacement.
- Preceding-row displacement.
- Freed-space behavior.
- DOM element count.
- Layout/long-task frequency.
- Streaming update latency.

Browser tests must not rely only on state or settled DOM.

### 10.3 VS Code integration tests

Run for:

- Sidebar and full-screen entry.
- Conversation restoration.
- Theme/locale/zoom.
- Provider selection.
- Prompt send/continue/stop.
- Tool approvals.
- Managed command lifecycle.
- Change Keep/Undo.
- Replay/synthetic isolation.
- Host disposal/reopen behavior.

### 10.4 Adversarial tests

Include:

- 10,000 activities.
- 2 MB tool response.
- Rapid 1-token frames.
- Invalid/incomplete JSON.
- ABE argument corruption.
- Multi-call native tool responses.
- Managed command outliving tool invocation.
- Approval delay and timeout.
- Disconnect/reconnect.
- Out-of-order event arrival.
- Duplicate event delivery.
- Conversation switching during an active operation.
- Webview recreation during operation.
- Stale operation event after Stop.
- Context compaction and evidence eviction.
- Missing raw stage or unavailable timing.
- Narrow height and width.
- Font zoom and theme changes.
- Browser scroll anchoring interactions.

Adversarial tests must assert no live side effect, no duplicate history and no false lifecycle or authorization state.

---

## 11. Performance and visual budgets

Numerical budgets must be measured in Stage 0 and revised after representative workloads.

No guessed limit may be presented as a requirement. The initial plan sets no final threshold.

Track:

- Pipeline event throughput and backlog.
- Session journal write throughput and pending durability queue.
- Blob and query count.
- Reactive subscription evaluation and subscriber lag.
- Widget mount/update/dispose and clone/move cost.
- Journal disk growth and retained RAM trend.
- Recovered journal and index rebuild latency.
- DOM nodes.
- JS heap trend.
- Layout count.
- Render count per streaming frame.
- Scroll displacement count.
- End-to-end token-to-frame latency.
- History load latency.
- Large payload inspector load latency.
- Payload bytes emitted per update.
- Long-task count and duration.
- Inner and outer scroll event count.

Every stage should report a delta against baseline, not only pass/fail unit tests.

---

## 12. Migration and eventual retirement

### 12.1 Side-by-side period

Keep:

- Existing `Chat` entry behavior.
- Existing CSS and components as fallback.
- Existing protocol adapters.
- Existing host services.

Expose replacement by:

- Development command.
- Explicit setting or view mode.
- A fallback switch for maintainer recovery.

Existing interface, Classic and Dashboard may remain available indefinitely. Passing acceptance does not delete fallback code or change default exposure.

### 12.2 Retirement decision boundary

Retirement requires a separate explicit maintainer decision and assignment. If later authorized, a new stage plan must name:

1. The exact interface or mechanism to retire.
2. Independent acceptance evidence for the replacement.
3. Reversibility and fallback-preservation requirements.
4. Protocol, CSS and dependency cleanup scope.
5. Commit/push authorization and branch scope.

Never retire host services merely because an interface no longer calls them directly.

---

## 13. Progress Log

> The only cross-conversation memory for this plan. Update at the end of every stage.

| Stage | Status | Commit/branch | Measurable completion | Evidence | Notes |
|---|---|---|---|---:|---|
| 0 — Audit and baselines | complete, pending review | `02f632c037a28dd49abfba9eea37049cdbc8aea0` / `interface-overhaul` | 4/4 acceptance gates | `docs/Moriarty_Interface_Overhaul_Baseline_Report.md`; browser 1/1, viewport 11/11, history 7/7, context 23/23 | Baseline, traceability, reproduction fixtures and unresolved measurements recorded; no implementation or provider changes |
| 1 — UI Lab shell/live observation | complete, pending review | `4a936cde4b6` / `interface-overhaul` implementation work uncommitted | 4/4 acceptance gates | Targeted standalone 2/2; targeted VS Code 1/1; full standalone 1361/1361 | Started 2026-12-04 in `/home/stark/source/moriarty-three`; worktree was clean before implementation; full VS Code suite run was interrupted and recorded below; no commit, push or merge |
| 2 — Lab history/replay | complete | `23497a63` / `interface-overhaul` | 4/4 acceptance gates | Lab/recording standalone 10/10; evidence 21/21; targeted VS Code 1/1; maintainer import/playback confirmed | Agent Bench export/import, clipboard export, native import and isolated replay verified; no Stage 3 implementation started |
| 3 — Lab synthetic isolation | complete, maintainer accepted | `a6493655` / `interface-overhaul` | 4/4 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage3_Closeout.md`; deterministic standalone 30/30; targeted UI Lab integration 3/3; build passed; 10-minute manual playback accepted | Seeded synthetic catalog, isolated recording identity, green Matrix border, alternate panel/editor placement and 10,000-event stress evidence |
| 4 — Bidirectional pipeline foundation | complete, pending maintainer review | implementation work uncommitted on `interface-overhaul` | 7/7 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage4_Closeout.md`; pipeline/UI Lab/managed/tool/Git/evidence suites; build/lint; clean full standalone harness 1382/1382; targeted VS Code UI Lab 3/3 | Independent bounded pipeline, source isolation, upstream adapters, dropped-event accounting and legacy compatibility |
| 5 — Session SQLite journal and Widget Zero | complete, pending maintainer review | `464c850942385838ddaca6ac2f095881614d589d` / `interface-overhaul` | 7/7 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage5_Closeout.md`; direct Stage 5 standalone 9/9; authoritative SQLite harness 9/9; source isolation, 2 MB/malformed payload, abrupt termination, cleanup and recovery fixtures | Journal implementation and closeout are verified; no Stage 6 work started |
| 6 — Reactive SQL subscriptions | complete, pending maintainer review | `a70c34133d70918762fd3dab0d8819ccafedaffd` / `interface-overhaul` | 6/6 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage6_Closeout.md`; direct Stage 6 standalone 8/8; authoritative SQLite harness Stage 6 10/10; build/lint | Read-only journal/blob subscriptions, revision reevaluation, parameter changes, reattachment, bounded pagination, fan-out and minimum registry foundations; no Stage 7 work started |
| 7 — Widget runtime, Widget One, Inspector and Flex | complete, pending maintainer review | `bbcf4f707949989dbf6e16b38c0c0dc14a03d37b` / `interface-overhaul` | 7/7 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage7_Closeout.md`; Stage 7 standalone 10/10; build/build-tests; touched-file lint 0 errors | Widget lifecycle, independent bindings, generic projections/inspector, Flex resolution and provider capability foundations; no Stage 8 work started |
| 8 — Agent Bench reconstruction | complete, pending maintainer review | `96e2b5207d2c87050c5781c3c1537eb0171c4acc` / `interface-overhaul` | 7/7 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage8_Closeout.md`; Stage 8 standalone 9/9; existing UI Lab standalone 24/24; targeted VS Code UI Lab integration 3/3; build/build-tests; touched-file lint 0 errors | Reconstructed Live, History, Replay and Synthetic views over the framework journal/runtime, preserved presentation and relocation, and retained the existing production interface; no Stage 9 work started |
| 9 — Widget Manager and canvas placement | complete, pending maintainer review | `73c244e11ebafa0ebe005373605f086059f7d30a` / `interface-overhaul` | 6/6 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage9_Closeout.md`; Stage 9 standalone 6/6; Stage 8 9/9; Stage 7 10/10; build/build-tests; touched-file lint 0 errors | Widget Manager discovery/create/remove/move/clone/reset, layout/presentation persistence, lower-panel/editor/native repositioning and explicit unavailable floating/secondary capacities; no Stage 10 work started |
| 10 — Resource monitoring and rendering feasibility | complete, pending maintainer review | `dabed27a0ca69dbb7fc5a91dcfbcf2c6c6da246f` / `interface-overhaul` | 6/6 acceptance gates | `docs/Moriarty_Interface_Overhaul_Stage10_Closeout.md`; Stage 10 standalone 6/6; build/build-tests; touched lint; 10k pipeline/journal, 2 MB and 34 MB recording evidence | Retained existing React Virtuoso with explicit browser geometry and frame measurements unresolved; no production interface or dependency replacement; no Stage 11 work started |
| 11 — Independent canvas reconciliation | complete, maintainer review pending | `interface-overhaul`, implementation uncommitted | 8/8 acceptance gates exercised; maintainer visual review pending | `docs/Moriarty_Interface_Overhaul_Stage11_Closeout.md`; build/build-tests, standalone widget suites and VS Code Canvas 2/2 | Independent blank Canvas surface with native primary/secondary/editor/panel registrations, framework-backed widget lifecycle and layout persistence; production Chat preserved, Stage 11 replacement setting removed; no Stage 12 work started |
| 12 — Dashboard composition | planned | — | 0/6 acceptance gates | — | Independent visual gate |
| 13 — Context/evidence/service integration | planned | — | 0/6 acceptance gates | — | Depends on `context-management` contract |
| 14 — Cross-interface acceptance | planned | — | 0/6 acceptance gates | — | No retirement implied |
| 15 — Retirement decision boundary | planned | — | 0/4 acceptance gates | — | No implementation/removal |

**Planning status:** revised against the authoritative UI framework specification.
Stages 0-3 remain complete and preserved. Stage 4 implementation is complete,
pending maintainer review. Stage 5 has not started.

**Stage 0 completion report**

```text
Stage: 0 - Audit, baselines and traceability
Status: complete, pending review
Files changed:
- docs/Moriarty_Interface_Overhaul_Baseline_Report.md
- docs/Moriarty_Interface_Overhaul_Implementation_Plan.md
Architecture decisions:
- UI Lab remains deferred until this baseline is reviewed.
- Existing UI, CSS, protocol, host services and provider fixtures remain unchanged.
- React/Virtuoso remain baseline candidates only; no virtualization decision is made.
- Context, evidence, authorization and operation truth remain host-owned.
Acceptance results:
- 4/4 Stage 0 gates met or explicitly limited.
- Exact browser/standalone sequences exist for outer scroll, inner reasoning and manual history.
- Protocol and service inventory is linked to R-IDs.
- Baseline measurements are recorded with named blockers for unavailable metrics.
- No interface implementation or provider changes were made.
Test evidence:
- Chromium browser geometry: 1 passing, 23 frame samples.
- Viewport authority: 11 passing.
- Conversation history: 7 passing.
- Context usage: 23 passing.
- Test inventory: 83 standalone, 86 integration.
- TypeScript test build passed.
- ESLint: 0 errors, 43 existing warnings.
Measured limits or unresolved measurements:
- DOM element count and JS heap trend not measured.
- Layout/long-task and React render counts not measured.
- Token-to-frame and history-load latency not numerically measured.
- 2 MB payload inspector load not measured.
- VS Code sidebar/full-screen visual geometry remains pending.
- Actual provider/live inference was not run.
Deferred issues:
- Virtualization strategy remains undecided.
- Replay fidelity, attachment capture, overlap status and restoration policy remain unresolved.
- Numerical performance budgets remain to be measured after representative workloads.
- UI Lab implementation is not started.
Next stage:
- Stage 1 - Independent UI Lab shell and live observation, only after review authorization.
```

**Stage 1 completion report**

```text
Stage: 1 - Independent UI Lab shell and live observation
Status: complete, pending review
Files changed:
- docs/Moriarty_Interface_Overhaul_Implementation_Plan.md
- package.json
- scripts/build.mjs
- src/common/constants/commands.ts
- src/common/constants/events.ts
- src/common/messaging/protocol.ts
- src/extension/messaging/bridge.ts
- src/extension/live-observation-hub.ts
- src/extension/live-observation.ts
- src/extension/webview/lab.ts
- src/index.ts
- src/test/standalone/ui-lab.standalone.ts
- src/test/suite/ui-lab.test.ts
- src/webview/lab.tsx
- src/webview/styles/lab.module.css
Architecture decisions:
- Moriarty UI Lab is a separate webview panel and separate lab.js bundle.
- Opening the Lab never registers or initializes a second Chat service; it receives read-only server events through a bounded observation hub.
- The Lab is Live/Read Only only. It has no chat, approval, tool, terminal, conversation, provider or editing command handlers.
- Lab disposal unsubscribes and disposes only the Lab bridge/panel. Production bridge and provider ownership remain unchanged.
- Reload/reopen requests a bounded 200-entry journal snapshot, while live reconnect subscriptions receive subsequent host server events.
- Lab and production panels may coexist. Existing Main/Chat/sidebar/panel behavior is preserved.
Acceptance results:
- 4/4 Stage 1 gates pass in the implemented/disposable isolation slice.
- Lab closure/reload cannot call production completion, stop, tool or conversation handlers: the Lab bridge has no ClientEvent handlers except the read-only UiLabReady request.
- Live observation makes no live command dispatch; standalone fanout tests prove unsubscribe and bounded replay behavior.
- Provider credential payload channels are excluded from observation capture. Credential-shaped fields and exact registered provider credentials are removed before the UI Lab journal or webview receives them, independent of Secret Shield mode.
- Existing interface and production bundle remain operational; the existing sidebar/full-screen bundles were rebuilt unchanged.
- Lab and production panels coexist and the command opens/reopens independently.
Test evidence:
- Repository/build: npm run build passed.
- Standalone targeted UI Lab: 2 passing.
- Credential hardening UI Lab standalone: 5 passing, including off/always Secret Shield state coverage.
- Evidence credential exclusion standalone: 21 passing, including presentation-only storage with a registered provider credential.
- Full standalone SQLite suite: 1361 passing, 0 failing.
- VS Code targeted UI Lab: 1 passing, 0 failing.
- TypeScript diagnostics: no errors in changed Lab/protocol files.
- ESLint: targeted pretest/build phase passed with existing repository warnings.
- git diff --check: passed.
- Full VS Code suite: not completed; launch began, harness reported running with 0 discovered/0 executed tests after the tool boundary, and the stale run could not be canceled because its status never transitioned out of running.
Measured limits or unresolved measurements:
- No live provider, credential or inference run was used.
- Token-to-frame latency remains not measured.
- Lab screenshot and real VS Code sidebar/full-screen geometry remain unmeasured.
- DOM element count, JS heap trend, layout/long-task count and 2 MB payload load remain carried from Stage 0.
- Full standalone count increased from the Stage 0 83 baseline inventory to 84 standalone files, with 1361 cases passing.
- Screenshot/geometry acceptance remains blocked until a real VS Code visual/geometry pass is available.
Deferred issues:
- History, Replay and Synthetic modes remain deferred to later stages.
- No Lab composer or live control capability was added.
- No rendering architecture or existing renderer was repaired or selected.
- Replay fidelity, context contract, attachment identity and synthetic isolation remain unresolved Stage 0/Stage 2+ gates.
- The outstanding full VS Code suite run must be rerun and recorded before any future stage or review acceptance that requires it.
Next stage:
- Stage 2 - Lab history and replay, only after review authorization and satisfaction of Stage 1 dependencies.
```

**Stage 2 completion report**

```text
Stage: 2 - Lab history and replay
Status: complete
Files changed:
- docs/Moriarty_Interface_Overhaul_Implementation_Plan.md
- src/common/constants/events.ts
- src/common/messaging/protocol.ts
- src/extension/chat/generation.ts
- src/extension/live-observation.ts
- src/extension/webview/lab.ts
- src/test/fixtures/ui-lab-replay.json
- src/test/standalone/ui-lab.standalone.ts
- src/webview/lab.tsx
- src/webview/styles/lab.module.css
Architecture decisions:
- History uses a read-only Lab adapter over the existing durable conversation store.
- Replay uses isolated redacted fixtures and isolated Lab state; it has no live command handlers.
- Replay timing, raw-payload fidelity and reconstructed suffixes are explicitly labeled.
- Live, History and Replay are persistent source modes in the Lab; Escape returns to Live.
- Replay uses the existing production Message row, while keeping the replay readout pointer and command inactive.
- Replay uses hazard-stripe yellow/black border styling and persistent text, not color alone.
- Replay and live event journals exclude provider credentials and credential-shaped fields before display or persistence.
- Live observation is configurable and coalesces exact duplicate and cumulative payloads by complete sanitized JSON, not truncated previews.
- Agent Bench recordings use a versioned portable JSON package containing metadata, event counts, retained-event/truncation metadata, stream identities and incremental replay events.
- Export/import uses native VS Code file dialogs and import remains isolated in a separate read-only fixture map; imports never enter the live journal or dispatch live handlers.
- Imported packages are re-redacted, validated for format/version/structure/resource limits and clearly labeled as imported read-only replay sources.
- Important lifecycle, tool, notification and stop events cannot be displaced by low-priority reasoning or progress eviction.
- An unfiltered inspection mode retains individual sanitized events up to a separate bounded limit.
- Completion and reasoning emission is source-throttled to at least 50 ms between presentation updates.
Acceptance results:
- Replay/history/replay UI is implemented and reads existing production history and live captures.
- Recorded replay events cannot dispatch live chat, approval, tool, file or terminal handlers.
- Missing replay timing or raw-stage fidelity is disclosed by the fixture metadata and UI.
- History switching and Escape-to-Live behavior are implemented.
- Export/import controls are implemented for complete retained replay recordings, including metadata, counts, truncation and incremental stream updates.
- Imported replay is isolated from live capture and cannot dispatch production chat, approval, tool, file or terminal handlers.
- Malformed JSON, unsupported versions, incomplete structures and recordings over the resource limit fail gracefully.
- Real VS Code visual recording/screenshot geometry remains limited; no visual recorder was available.
Test evidence:
- npm run build: passed.
- UI Lab replay/spam standalone: 11 passing.
- Agent Bench export/import focused standalone: 5 passing, later expanded to 147-event native-import/direct-fixture regression.
- Evidence storage standalone: 21 passing.
- Evidence access standalone: 15 passing.
- Targeted VS Code UI Lab: 1 passing.
- Maintainer manual export/import acceptance: confirmed. The native file dialog, JSON parsing and 147-event import work, and imported recordings open and play back correctly after the replay handoff correction.
- Manual Stage 2 playback: recording and playback were confirmed functional.
- Manual presentation issue: Live displayed newest at the top while Replay displayed newest at the bottom; resolved by the shared persisted observation direction preference, newest-first by default.
- Known observation for future UI development: repeated reasoning/progress/tool updates can remain visually repetitive because replay preserves every recorded presentation stage; coalescing is a future presentation concern, not an import/export replay-fidelity change.
- Shared direction regression: 18/18 Lab ordering/stream tests passing.
- Evidence storage: 21/21 passing.
- Full standalone suite: 1376 passing, 2 failing, 0 pending.
- The 2 full-suite failures are isolated Git scratch/migration assertions:
  1. git-index-staging partial reconciliation: scratch index lock directory disappeared during git write-tree.
  2. git-stage8 migration: the migration assertion reported touching a database outside the scratch guard.
- Targeted reruns reproduced both Git failures independently of Lab evidence; no Lab evidence store or provider fixture was changed.
Measured limits or unresolved measurements:
- Exact replay timing and raw payload stages are available only for events actually recorded by the Live Observation Hub.
- Cumulative replay reconstruction uses 25-event/full-state checkpoints plus suffix deltas; unavailable timing remains disclosed.
- 500-event completion storm test produced 500 unfiltered events and one replay/observation coalescing target in the event storm fixture.
- Progressive 5,000-update stream storm remains bounded to 100 filtered entries and 500 unfiltered entries; heap growth is asserted below 100 MB in the standalone harness.
- Filtered, unfiltered and replay retained payload bytes are exposed in the Lab; browser visual heap remains not measured outside the VS Code webview.
- Full VS Code visual/screenshot geometry remains not measured.
- History load wall-clock latency remains not numerically measured.
- DOM, memory, layout/long-task and live token-to-frame measurements remain carried from Stage 0/1.
- The full standalone suite has 2 unresolved Git scratch failures.
Deferred issues:
- Synthetic mode remains deferred.
- Original timing playback is best-effort for live captures and unavailable for old reconstructed history.
- History stored by older builds may lack raw event stages.
- Conversation restoration scroll policy remains unresolved.
- Virtualization/renderer architecture remains undecided.
- No Stage 3 synthetic implementation is started.
Next stage:
- Stage 3 - Lab synthetic scenarios and adversarial isolation, only after review authorization.
```

**Stage 4 completion report**

```text
Stage: 4 - Bidirectional pipeline foundation
Status: complete, pending maintainer review
Files changed:
- src/common/ui-framework/pipeline.ts
- src/extension/ui-framework/pipeline.ts
- src/extension/ui-framework/pipeline-hub.ts
- pipeline protocol and producer adapters
- pipeline, Agent Bench and managed-command standalone tests
Architecture decisions:
- The pipeline is independent of SQLite, Widget Zero and widgets.
- Existing presentation and bridge channels remain compatibility paths.
- Live, history, replay and synthetic source identities are separate.
- Producer callbacks publish upstream facts where available; legacy messages remain projections.
- Subscriber delivery is asynchronous and bounded; slow subscribers do not mutate execution.
Acceptance results:
- 7/7 Stage 4 acceptance gates implemented and under closeout review.
- No SQL, blob, subscription or widget framework implementation was introduced.
Test evidence:
- TypeScript test compilation passed.
- Production build passed.
- Lint passed with no errors.
- UI Lab/pipeline standalone: 37 passing.
- Managed-command engine standalone: 37 passing.
- Tool-loop standalone: 94 passing.
- Full standalone suite: 1380 passing.
- Targeted UI Lab VS Code integration: 3 passing.
Measured limits or unresolved measurements:
- In-memory retained envelope and queue limits are implementation constants, not journal budgets.
- Browser and real 10-minute workload measurements remain deferred to Stage 10.
- Request dispatch handlers for specialized widgets remain deferred to later stage contracts.
Deferred issues:
- SQLite, Widget Zero, reactive SQL subscriptions and widgets belong to Stages 5-7.
- Rendering and virtualization remain deferred to Stage 10.
Next stage:
- Stage 5 - Recoverable SQLite session journal and Widget Zero, only after separate maintainer review/authorization.
```

---

## Week49 integration closeout

Integration commit: `5f62ebb5` (`week49`).

Integration method:
- Preserved the untracked native recording export fixture.
- Fast-forwarded the local Week49 baseline to `origin/week49` at `ae074e34`.
- Reproduced the chat-edit diagnostic-verification assertion failure before integration.
- Merged `origin/interface-overhaul` into Week49 with a merge commit because the branches had diverged after the latest Week49 updates.
- Confirmed `ef4bdc4e` is an ancestor of the integrated Week49 HEAD.

Verification:
- Compilation/build: passed.
- Lint: passed with 56 existing warnings and no errors.
- Complete standalone suite: 1380 passing, 2 failing; both failures are the existing Git scratch/migration assertions also identified in previous closeout evidence.
- Complete VS Code suite: 1005 passing, 78 failing, 11 pending; failures remain concentrated in registered-setting/configuration and existing read-file, agent-reply, Git and chat-edit areas.
- Targeted UI Lab integration: 1 passing.
- Targeted line-edit/background-editing integration: 66 passing, 6 pending, 0 failing.
- Targeted Agent Bench/UI Lab standalone: 10 passing.
- Post-integration chat-edit diagnostic test reproduces the pre-existing diagnostic-verification failure already present on the baseline.
- Targeted production-chat responsiveness test is blocked by an unregistered `twinny.feedback.enabled` test setting.

Readiness:
- Agent Bench, UI Lab, background editing and the existing production chat are not replaced or coupled through replay.
- No implementation changes are made by this closeout.
- Week49 is ready to freeze only after review of the outstanding baseline and integration failures.
- Main and Week50 remain unchanged.

## 14. Risks and unresolved decisions

| Risk / decision | Impact | Recommended resolution |
|---|---|---|
| Rendering/virtualization approach remains undecided | Geometry and memory defects may persist or replacement add risk | Stage 10 evaluates React, ordinary DOM and purpose-built candidates against real framework workloads |
| Host webview coupling may impede Lab/multi-view work | Second view can interrupt or couple operations | Stage 4 isolates pipeline dispatch; Stage 8 reconstructs Agent Bench without duplicate subscriptions |
| Context contract is on another branch | Interface could duplicate or infer context policy | Consume only read-only authoritative facts; make Stage 13 a contract gate |
| Replay fidelity is incomplete | Replay could falsely claim exact timing/raw stages | Mark unavailable fields explicitly and separate reconstructed evidence |
| Attachment capture differs among editor/terminal/explorer sources | Incorrect frozen identity or reinjection | Stage 13 host contract test; stage-by-stage source inventory |
| `ChatCompletionMessage` mixes durable facts and presentation | State migration can misclassify UI data | Introduce explicit fact/presentation types; compatibility mapper only |
| Existing protocol broadcasts whole data sets | Memory and update regressions | Snapshot/delta and lazy detail contracts before migration |
| Scroll policy final thresholds unknown | Classic could chase or lag | Measure baseline in Stage 10; define budgets in Stage 11 |
| One live operation status vs. concurrent operations | Status may hide a relevant approval or execution | Research real overlap in Stage 0; prioritize terminal/approval states explicitly |
| Draft recovery policy | Reload could lose or duplicate work | Stage 11 keeps one draft across Classic presentations; native editor remains optional |
| Dashboard layout and widget lifecycle | Complexity could block Classic | Keep Stage 11 Classic independent; Stage 12 starts simple stable Dashboard layout |
| Custom themes/SiC format | Early format could become irreversible | Stage 12 uses only Dark/Light; defer SiC and SDK work |
| 2 MB tool response budget | Browser and memory risk | Lazy detail plus bounded renderer; record measured baseline |
| Visual verification availability | Automated geometry may not cover host integration | Report limitation and retain maintainer acceptance gate |
| Provider SDKs and runtimes | Duplicate clients, auth state or polling loops | Stage 13 shares one functional backend per configured provider and coordinates the Copilot feature branch |
| Provider credentials and telemetry | Sensitive data could enter replay/evidence | Keep credentials outside data payloads and mark live-only operations in the pipeline |

---

## 15. Significant design decisions

1. **Classic stabilizes before Dashboard maturity.** This preserves daily use and avoids delaying concrete viewport defects.
2. **React is retained initially.** Framework replacement is evidence-driven, not an architecture preference.
3. **One outer viewport authority is mandatory.** Existing competing mechanisms must retire.
4. **Inner reasoning and tool scrollers are independent.** They do not command outer scroll state.
5. **Context-management remains independent.** The UI consumes facts only.
6. **Live/history/replay/synthetic are separate source modes.** Isolation occurs at the adapter/command boundary.
7. **Host truth is never reconstructed from presentation text.** Stable IDs and lifecycle fields are mandatory.
8. **Replay and Lab share production rendering/projection components.** This prevents mock-only correctness.
9. **Incremental data is preferred.** Snapshots plus ordered deltas are introduced before large history migration.
10. **Coexistence is indefinite.** Existing, Classic and Dashboard surfaces may remain together until a separate retirement decision.
11. **UI Lab is first.** Baseline precedes an independent Lab shell; replacement work begins there.
12. **Dark and Light are initial themes.** SiC, LCARS reference material and public SDK work are deferred.
13. **Provider widgets are functional widgets.** Visual representations share provider backends and never own provider SDK/auth/transport state.

---

## 16. Outstanding questions for review

1. Which virtualization or ordinary-DOM approach is acceptable after Stage 10 evidence and real-browser geometry benchmarks?
2. What exact trigger and advancement policy should be used for tiny and shallow viewports?
3. Which scroll/follow presentation state, if any, should restore across reload?
4. Which context-management contract types and revision semantics are available on `context-management`?
5. How are exact attachment identities exposed for editor selection, terminal selection, Explorer and drag/drop?
6. What raw, decoded, effective and delivered payload stages can actually be retained safely today?
7. What replay event fidelity is available from existing durable history?
8. Which placement and development gate should expose Dashboard while coexistence remains allowed?
9. Which provider/project telemetry widgets are required for the initial Dashboard, and what data is genuinely available?
10. What final numeric DOM, memory, update and geometry budgets are acceptable after baseline measurement?
11. If and when retirement is later authorized, which exact interfaces or mechanisms should enter the decision scope?
12. Which provider protocol/SDK families should share the initial provider backend types, and which capabilities justify provider extensions?
13. How should Copilot SDK, VS Code LM and IDE-independent transports share authentication and runtime state?
14. Which provider pricing, allowance, usage and quota values are authoritative, provider-reported or estimated?
12. Should maximized composer persistence restore per conversation, placement or only as transient presentation state?
13. Which optional native-editor-drafting experiments are worth pursuing, and which interaction risks are unacceptable?

No implementation stage should silently decide these questions. Reviewers should approve or supersede them in the Living Decision Record or in this plan before the relevant stage starts.
