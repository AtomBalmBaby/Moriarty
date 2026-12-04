# Moriarty: Interface Overhaul — Implementation Plan

**Audience:** any coding agent or maintainer continuing this work in a fresh conversation.  
**Repository:** `/home/stark/source/moriarty-three`  
**Work branch:** `interface-overhaul`  
**Planning baseline:** HEAD `97bd7df3` (`Add design doc`)  
**Status:** implementation plan. No interface implementation is assigned or started by this document.  
**Authoritative design input:** `docs/Moriarty_Interface_Design_and_Exploration_Guide.md`  
**Reference implementation discipline:** `docs/Moriarty_Context_Management_Implementation_Plan.md`  
**Context-management branch boundary:** `context-management`

---

## 0. How to use this plan

### 0.1 Fresh-conversation rule

One stage may be implemented and verified in one conversation. Do not start the next stage unless its dependency criteria are recorded as satisfied.

At the start of a stage:

1. Confirm repository `/home/stark/source/moriarty-three`, branch `interface-overhaul`, and a clean worktree.
2. Read this plan and the stage's referenced design sections.
3. Record the start in the Progress Log.
4. Inspect only the files named by the stage and their direct dependencies.
5. Implement one coherent slice.
6. Run the smallest relevant test command, then the stage's full verification gate.
7. Update the Progress Log and leave the worktree in a resumable state.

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
- The existing production interface remains the fallback until Stage 11 migration acceptance passes.
- No stage in this plan may alter provider JSON fixtures or live provider credentials.

### 0.3 Verification discipline

A stage is complete only when all of the following are true:

- The stage's acceptance criteria pass.
- Relevant deterministic tests pass.
- Relevant browser/VS Code integration tests pass or their visual limitation is explicitly recorded.
- No unrelated implementation is changed.
- The Progress Log contains measurements or `not measured` with a concrete blocker.
- Outstanding decisions are recorded rather than silently resolved.

For standalone tests, use `/home/stark/source/moriarty-inference` as the test harness workspace and branch `test-harness-overhaul`. For ordinary standalone tests: `npm run test:sqlite`. For VS Code integration tests: `npm test` or `npm run test:vscode`. Repository scripts and harness targeting conventions are defined by the Moriarty test harness instructions.

Do not run or modify tests in any checkout other than `/home/stark/source/moriarty-three`, except the harness's explicitly isolated scratch and report locations.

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
| R01 | Existing content remains stationary while viewport space permits incoming growth | Guide §§5, Appendix §5 | 1, 6 |
| R02 | Live status follows in natural document flow, not as a floating docked footer | Guide §§5, 7 | 6 |
| R03 | Page-like viewport advancement with bounded trigger policy and useful bottom growth space | Guide §§5, 13 | 1, 6 |
| R04 | Live status fully visible during automatic following wherever physically possible | Guide §§5, 13 | 1, 6 |
| R05 | Manual scrolling suspends following and displays Jump to latest | Guide §§5, 13 | 1, 6 |
| R06 | Programmatic scrolling must not be confused with user scrolling | Guide §§5, 10, 12 | 1, 6 |
| R07 | Conversation restore, reload and switching have predictable scroll and presentation state | Guide §§5, 10 | 7 |
| R08 | Reasoning is inline and active reasoning is bounded by an independent inner viewport | Guide §6 | 2, 6 |
| R09 | Active reasoning follows internally, and upward manual scrolling suspends inner following | Guide §6 | 2, 6 |
| R10 | Completed reasoning collapses to concise timing summary without overriding user expansion | Guide §6 | 2, 6 |
| R11 | Automatic collapse preserves upper anchor and preceding geometry | Guide §§6, 13 | 6 |
| R12 | One unified live operation status covers all phases | Guide §7 | 3, 6 |
| R13 | Operation phases derive from lifecycle events, not answer absence or presentation text | Guide §§7, 10 | 3 |
| R14 | Prefill and reasoning present real measurements only and respect reduced motion | Guide §7 | 3 |
| R15 | Tool activity is chronological and groups preparation, arguments, execution, outcome and recovery | Guide §8 | 4 |
| R16 | Raw, decoded, effective and delivered tool data remain distinguishable | Guide §8 | 4, 8 |
| R17 | Invalid/incomplete JSON remains inspectable and is never silently rewritten | Guide §8 | 4, 8 |
| R18 | Large results are bounded and lazily accessible | Guide §§8, 10, 13 | 4, 8 |
| R19 | Copy, undo, keep and keep-all reflect genuinely available host state | Guide §9 | 5 |
| R20 | Pause, Continue and Stop are distinct and state persists across reload/switch | Guide §9 | 5 |
| R21 | Managed invocation completion differs from underlying command completion | Guide §§8, 9 | 4, 5 |
| R22 | Composer is resizable and independent of transcript scrolling | Guide §10 | 5 |
| R23 | Shared context and attachment semantics are authoritative and not owned by the renderer | Guide §§7, 10, 11 | 5, 10 |
| R24 | Context status is explicitly categorized as draft, retained, incorporated or stale/evicted | Guide §7.3 | 10 |
| R25 | Dashboard tree and inspector provide stable live/history switching and keyboard navigation | Guide §§5, 13 | 8 |
| R26 | Search uses existing conversation, index and evidence services rather than a competing store | Guide §9 | 9 |
| R27 | Host events and durable facts feed shared state, presentation projection, rendering and layout boundaries | Guide §10 | 2, 3 |
| R28 | Incremental/lazy loading avoids whole-conversation serialization per token | Guide §§10, 13 | 2, 7, 10 |
| R29 | Persisted facts are distinct from transient presentation state | Guide §§10, 11 | 2, 7 |
| R30 | Lab replay is based on real past sessions or explicit replay records | Guide §11.2 | 9 |
| R31 | Replay/synthetic/live boundaries prohibit accidental live side effects | Guide §§11, 13 | 9 |
| R32 | Lab mode identity is visible, text-labelled and independent of theme | Guide §11.1 | 9 |
| R33 | Synthetic catalogue covers reasoning, tools, managed execution, resize, failures, compaction and stress | Guide §11.3 | 9 |
| R34 | Telemetry comes from authoritative inference/context subsystems and never invents measurements | Guide §12 | 8, 10 |
| R35 | Browser geometry is verified at intermediate frames, not only after settlement | Guide §13 | 6, 11 |
| R36 | Keyboard access, focus, contrast, reduced motion and narrow/wide layouts are preserved | Guide §13 | 6, 8 |
| R37 | Long sessions remain bounded in DOM count, memory, layout work and update frequency | Guide §13 | 6, 10 |
| R38 | Existing interface remains production-fallback until replacement acceptance | Guide §14 | 11 |
| R39 | Public SDK/theme/widget compatibility is deferred unless a stage proves a direct need | Guide §15 | 8, 10 |
| R40 | Deferred future work remains separate: context, Overseer, worktrees, notifications and ALICE | Guide §15 | 12 |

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
| Virtuoso | Transcript virtualizer | Evaluate, not automatically retain | Stage 1 benchmark against Classic geometry; replace only with measured defect and fallback |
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
- `WidgetHost`: third-party or experimental widgets only after Stage 8 contracts are tested.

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

Initial implementation should retain React and evaluate React Virtuoso against a purpose-built benchmark. This minimizes unrelated churn and lets Stage 1 prove real behavior.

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
| Provider | provider manager/hooks | Reuse provider UI or split route |
| Team/P2P | existing bridges/services | Retain outside replacement core |
| Notifications | existing notification service | Integrate, do not duplicate |

No migration may silently remove provider, agent, attachment or approval controls.

---

## 9. Incremental implementation stages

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

---

### Stage 1 — Canonical application and row models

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

### Stage 2 — Incremental conversation and operation store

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

### Stage 3 — Unified live operation and timeline state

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

### Stage 4 — Tool and payload inspector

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

### Stage 5 — Composer, attachments and interaction controls

**Purpose:** isolate draft/attachment/interaction state from transcript state.

**Dependencies:** Stage 1 and context contract inventory.

**Work:**

1. Extract `DraftEditor`, attachment, suggestion and send controls.
2. Preserve Tiptap Markdown behavior and prompt history.
3. Capture explicit attachment identity at Send.
4. Integrate authoritative context/evidence status facts.
5. Add Keep, Undo, Pause, Continue and Stop against host truth.
6. Recover draft state according to an explicit policy.

**Acceptance:**

- Send captures exact explicit selection/attachment identity.
- Context checkmarks and stale/evicted states use backend facts.
- Composer scrolling never overlaps bottom controls.
- Pause/Continue/Stop and change controls survive reload/switch.
- Queued/steered messages remain distinct from new turns.

**Exit evidence:** composer integration tests and context attachment fixture matrix.

---

### Stage 6 — Classic replacement viewport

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

---

### Stage 7 — Conversation restoration and replay adapter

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

### Stage 8 — Dashboard architecture and inspector

**Purpose:** deliver a resizable Dashboard without coupling it to host truth.

**Dependencies:** Stages 1-7.

**Work:**

1. Implement stable tree/inspector model.
2. Share the Classic composer and tool/answer components.
3. Add live/history switching and Escape return.
4. Add telemetry widgets from authoritative service data.
5. Implement basic docking, resize, hide and restore.
6. Defer public widget SDK and custom theme format.

**Acceptance:**

- Tree identity and inspector selection remain stable during streaming.
- Live/history switching has no duplicate send or tool effects.
- Escape returns to the latest live activity predictably.
- Telemetry labels distinguish measured, configured and estimated values.
- Narrow/wide layouts and resize preserve execution state.
- Keyboard navigation and focus work.

**Exit evidence:** Dashboard browser/integration report and layout stress fixtures.

---

### Stage 9 — UI Lab shell and isolation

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

### Stage 10 — Context, search and service integration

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

### Stage 11 — Production migration and fallback

**Purpose:** migrate the existing interface without losing working behavior.

**Dependencies:** Stages 6, 8 and 10 acceptance; Stage 9 for Lab parity only.

**Work:**

1. Introduce a mode/feature gate controlled from a development setting or explicit command.
2. Run new Classic side-by-side with existing UI.
3. Validate all retained functionality from §1.3.
4. Fix migration defects before increasing default exposure.
5. Switch the production entry point to the replacement.
6. Retain fallback code until full migration acceptance.

**Acceptance:**

- Existing VS Code integration tests pass.
- All retained behavior inventory items have a passing test or documented manual result.
- Side-by-side Classic behavior meets Stage 6 acceptance.
- Dashboard, if enabled, meets Stage 8 acceptance.
- No conversation/event duplication occurs during switching.
- Fallback can be restored without data migration or cache loss.

**Exit evidence:** migration report and maintainer visual acceptance.

---

### Stage 12 — Retirement, cleanup and adversarial handoff

**Purpose:** remove superseded mechanisms after proof of replacement stability.

**Dependencies:** Stage 11.

**Work:**

1. Retire competing scroll controllers and old row/projection code.
2. Remove unused dependencies and stale CSS/fixtures.
3. Keep compatibility adapters only when explicitly needed.
4. Run the complete standalone and VS Code suites.
5. Run performance and adversarial matrices.
6. Publish measured budgets and unresolved risks.

**Acceptance:**

- One authoritative outer scroll implementation remains.
- No dead duplicate bridge or projection state remains.
- Build, lint and relevant tests pass.
- Browser geometry/performance/stress budgets pass or limitations are explicit.
- Progress Log contains final status and outstanding questions.

**Exit evidence:** final retirement diff and release verification report.

---

## 10. Functional testing requirements

### 10.1 Deterministic state tests

Cover:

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

Do not delete fallback code before Stage 12.

### 12.2 Retirement order

Retire in this order:

1. Competing scroll controllers and their diagnostics.
2. Monolithic `chat.tsx` presentation state.
3. Old `buildChatRows` implementation if its stable concepts are fully migrated.
4. Old CSS and components no longer used.
5. Compatibility protocol adapters not required by external integrations.
6. Virtuoso dependencies only if measured replacement is chosen.

Never retire host services in this project merely because the interface no longer calls them directly.

---

## 13. Progress Log

> The only cross-conversation memory for this plan. Update at the end of every stage.

| Stage | Status | Commit/branch | Measurable completion | Evidence | Notes |
|---|---|---|---|---:|---|
| 0 — Audit and baselines | planned | `interface-overhaul` | No stage exit yet | — | Design and code audit complete for planning |
| 1 — Canonical application/row models | planned | — | 0/6 acceptance gates | — | |
| 2 — Incremental conversation/operation store | planned | — | 0/4 acceptance gates | — | |
| 3 — Unified operation/timeline state | planned | — | 0/5 acceptance gates | — | |
| 4 — Tool/payload inspector | planned | — | 0/5 acceptance gates | — | |
| 5 — Composer/attachments/controls | planned | — | 0/5 acceptance gates | — | |
| 6 — Classic replacement viewport | planned | — | 0/7 acceptance gates | — | Visual acceptance pending |
| 7 — Restore/replay adapter | planned | — | 0/5 acceptance gates | — | |
| 8 — Dashboard | planned | — | 0/5 acceptance gates | — | |
| 9 — UI Lab | planned | — | 0/6 acceptance gates | — | |
| 10 — Context/search/service integration | planned | — | 0/5 acceptance gates | — | Depends on context-management contract |
| 11 — Production migration | planned | — | 0/6 acceptance gates | — | |
| 12 — Retirement/handoff | planned | — | 0/5 acceptance gates | — | |

**Planning status:** architecture and implementation plan authored. No implementation stage started.

---

## 14. Risks and unresolved decisions

| Risk / decision | Impact | Recommended resolution |
|---|---|---|
| Virtualization approach remains undecided | Geometry defects may persist or replacement add risk | Stage 0 benchmark React Virtuoso and ordinary DOM/purpose-built candidates against real fixtures |
| Host webview coupling may impede Lab/multi-view work | Second view can interrupt or couple operations | Stage 2 model host services independently; lab mode adapter without live dispatch |
| Context contract is on another branch | Interface could duplicate or infer context policy | Consume only read-only authoritative facts; make Stage 10 a contract gate |
| Replay fidelity is incomplete | Replay could falsely claim exact timing/raw stages | Mark unavailable fields explicitly and separate reconstructed evidence |
| Attachment capture differs among editor/terminal/explorer sources | Incorrect frozen identity or reinjection | Stage 5 host contract test; stage-by-stage source inventory |
| `ChatCompletionMessage` mixes durable facts and presentation | State migration can misclassify UI data | Introduce explicit fact/presentation types; compatibility mapper only |
| Existing protocol broadcasts whole data sets | Memory and update regressions | Snapshot/delta and lazy detail contracts before migration |
| Scroll policy final thresholds unknown | Stage 6 could chase or lag | Measure baseline, define budgets from observed geometry and user acceptance |
| One live operation status vs. concurrent operations | Status may hide a relevant approval or execution | Research real overlap in Stage 0; prioritize terminal/approval states explicitly |
| Draft recovery policy | Reload could lose or duplicate work | Native editor experiment in Stage 5; host-durable draft only if UX requires |
| Dashboard layout and widget lifecycle | Complexity could block Classic | Stage 6 before Stage 8; simple stable layout before public widgets |
| Custom themes/SiC format | Early format could become irreversible | Prototype first; no stable SDK contract until Stage 8 evidence |
| 2 MB tool response budget | Browser and memory risk | Lazy detail plus bounded renderer; record measured baseline |
| Visual verification availability | Automated geometry may not cover host integration | Report limitation and retain maintainer acceptance gate |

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
10. **Retirement is staged.** Existing production behavior remains the fallback until measured acceptance passes.

---

## 16. Outstanding questions for review

1. Which virtualization approach is acceptable after Stage 0 geometry and stress benchmarks?
2. What exact trigger and advancement policy should be used for tiny and shallow viewports?
3. Which scroll/follow presentation state, if any, should restore across reload?
4. Which context-management contract types and revision semantics are available on `context-management`?
5. How are exact attachment identities exposed for editor selection, terminal selection, Explorer and drag/drop?
6. What raw, decoded, effective and delivered payload stages can actually be retained safely today?
7. What replay event fidelity is available from existing durable history?
8. Is Dashboard enabled as a concurrent first-class mode or introduced behind a development gate?
9. What dashboard widget contract is required for the first provider/project telemetry widgets?
10. What final numeric DOM, memory, update and geometry budgets are acceptable after baseline measurement?
11. Which current fallback behaviors are officially part of 1.0 compatibility versus candidates to retire?

No implementation stage should silently decide these questions. Reviewers should approve or supersede them in the Living Decision Record or in this plan before the relevant stage starts.
