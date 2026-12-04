# Moriarty Interface Overhaul - Stage 0 Baseline Report

Date: 2026-12-04
Branch: `interface-overhaul`
Commit: `02f632c037a28dd49abfba9eea37049cdbc8aea0`
Initial worktree: clean
Final worktree: documentation-only changes; no interface implementation changes

## 1. Scope

Stage 0 establishes the baseline described in
`Moriarty_Interface_Overhaul_Implementation_Plan.md`, using the reviewed
`Moriarty_Interface_Design_and_Exploration_Guide.md`. No provider fixtures,
provider credentials, live provider services or checkout/branch state were
changed.

## 2. Repository and test baseline

- Repository root: `/home/stark/source/moriarty-three`
- Assigned branch: `interface-overhaul`
- Upstream: `origin/interface-overhaul`
- Baseline commit: `02f632c037a28dd49abfba9eea37049cdbc8aea0`
- Initial status: no tracked or untracked working-tree changes
- Test inventory: 83 standalone files and 86 integration files
- Browser executable: `/usr/bin/google-chrome`
- Browser mode: headless Chromium through the existing CDP harness

## 3. Reproduction fixtures

The existing production-component harnesses provide exact baseline sequences.
They are preserved for Stage 1 and later UI-Lab work rather than changing the
existing interface.

### Outer conversation scrolling

Fixture:
`src/test/harness/conversation-render-harness.tsx`
Test:
`src/test/standalone/conversation-render.standalone.ts`

Sequence:

1. Start in a 428 px viewport with fitting content.
2. Grow the active reasoning panel within its configured panel height.
3. Insert a 20-row history overflow and request Jump to latest.
4. Add six sustained streaming growth frames.
5. Fold the reasoning panel.
6. Scroll manually upward 200 px and add three streaming frames.
7. Return to the tail.
8. Resize the transcript to 240 px.

Baseline observed geometry:

- Everything-fitting frame: `scrollTop=0`, `scrollHeight=428`,
  `clientHeight=428`, live status bottom `242`.
- Overflow frame after history insertion: `scrollTop=826`,
  `scrollHeight=1254`, live status bottom `436`, viewport height `428`.
  The live status is outside the raw 428 px viewport but within the existing
  bottom guard of 8 px.
- Streaming advances: `scrollTop` progressed `826 -> 946 -> 1066 -> 1186`,
  with each authority-applied decision downward.
- Manual reading frame: `scrollTop=986`, following state false, with no
  authority movement during subsequent streaming frames.
- Tail return: `scrollTop=1186`, following state true.
- Resized viewport: `clientHeight=248`, live status bottom `256`,
  authority moved from top `1186` to `1366`.

The production browser harness passed. This establishes the exact baseline
sequence and current geometry, but not a defect-free VS Code visual acceptance.
The historical severe oscillation, wrong-direction fold and delayed status
visibility defects remain unresolved until reproduced in VS Code/webview
geometry.

### Inner reasoning scrolling

Fixture:
`src/test/harness/conversation-render-harness.tsx`
Test:
`src/test/standalone/viewport-anchor.standalone.ts`
and
`src/test/standalone/conversation-render.standalone.ts`

Sequence:

1. Grow reasoning below the bounded panel height.
2. Fill and exceed the panel.
3. Move the inner reader away from the bottom.
4. Add further reasoning growth.
5. Collapse active reasoning.

The standalone authority test passed with the following invariants:

- content below panel height does not scroll internally;
- growth at panel height follows only measured overflow;
- unchanged/shrinking content does not jump;
- inner manual reading suspends inner following;
- collapsing reasoning does not trigger a compensating outer authority move.

The browser harness used an 18 px diagnostic panel rather than the historical
300 px policy. That value is a fixture size, not a measured final UI budget.

### Manual history and conversation restoration

Fixture:
`src/test/standalone/conversation-render.standalone.ts`

Sequence:

1. User scrolls away from the live tail.
2. Streaming and history growth continue.
3. The authority records no movement while reading.
4. User returns to the tail or invokes Jump to latest.
5. Resize and retest.

Observed result:

- manual reading state remained false across three continued-growth frames;
- the scroll position remained `986`;
- tail return restored following state;
- Jump to latest produced one measured authority decision.

Conversation restoration also has dedicated baseline tests for active-conversation
restoration, non-active saves, pinned titles, large-history migration and
`globalState` cleanup.

## 4. Baseline measurements

| Metric | Measured baseline | Source / blocker |
|---|---:|---|
| DOM/row geometry | 428 px initial viewport; 248 px resized viewport; `scrollHeight` 428 to 1614 in fixture | Browser CDP fixture |
| Scroll position | 23 frame samples; authority advances and manual position preserved | Browser CDP fixture |
| Inner panel geometry | 18 px fixture panel; no authority movement while reader held position | Browser CDP fixture |
| Scroll authority decisions | 11 recorded decisions: 1 jump, 3 streaming advances, 1 resize, plus 6 non-applied panel/fit decisions | Browser CDP fixture |
| JS heap trend | Not measured | No Chrome heap API or VS Code webview baseline instrumentation in the Stage 0 gate |
| DOM element count | Not measured | Browser fixture did not dump or count retained DOM nodes |
| Layout/long-task count | Not measured | No `PerformanceObserver(longtask)`/layout instrumentation in the baseline fixture |
| Render count per streaming frame | Not measured | React profiler/host frame instrumentation is not enabled |
| Token-to-frame latency | Not measured | Live inference was not run; no provider credential or live inference use is permitted |
| History load latency | Not measured numerically | Conversation-history test passed 7 cases, but no wall-clock load benchmark exists |
| 2 MB payload inspector load | Not measured | No Stage 0 inspector fixture; named blocker for later harness work |
| Payload bytes/update | Not measured | Existing bridge diagnostics aggregate only when explicitly enabled |
| Inner/outer scroll event count | Browser fixture: 23 outer/inner frame observations; exact native event count not retained | CDP fixture |

No numerical performance threshold is inferred. Numerical budgets remain
unresolved until Stage 4 or later measured evidence.

## 5. Architecture and host inventory

### Webview

- `src/webview/chat.tsx`: monolithic application state, transcript, Virtuoso,
  composer and attachment/change surfaces.
- `src/common/reply-parts.ts`: `buildChatRows` stable-key row projection.
- `src/webview/hooks/useViewportAnchor.ts`:
  single outer scroll authority coupled to Virtuoso.
- `src/webview/hooks/useReasoningScroll.ts` and
  `src/webview/reasoning-scroll.ts`: inner reasoning following.
- `src/webview/messaging/bridge.ts`: one document message listener and named
  typed subscriptions/requests.
- React 18, Tiptap 2, React Virtuoso, VS Code webview UI toolkit and
  `react-i18next` remain baseline dependencies.

### Host

- `src/extension/chat/`: generation, operation lifecycle, tools, history,
  context compilation and turn assembly.
- `src/extension/inference/`: provider streaming and context-window handling.
- `src/extension/tools/`: workspace/edit/MCP/command tools.
- `src/extension/command/`: managed execution and reconciliation.
- `src/extension/review/` and `src/extension/edit/`: change capture and
  keep/undo behavior.
- `src/extension/todos/`: evidence and TODO persistence.
- `src/extension/embeddings/`: workspace search and embeddings.
- `src/extension/conversation-history.ts`: durable conversation storage.
- `src/extension/messaging/bridge.ts`: one subscription per webview, typed
  handler table and correlated replies.

## 6. Protocol and service traceability

The typed protocol has 166 payload-channel declarations in
`src/common/messaging/protocol.ts`, linked at compile time to event constants
in `src/common/constants/events.ts`. The bridge has one
`window.addEventListener("message")` in the webview and one
`onDidReceiveMessage` subscription per host webview.

| Inventory area | Principal files | R-ID links |
|---|---|---|
| Chat/completion/reasoning/tool lifecycle | protocol.ts, chat/index.ts, chat/generation.ts, chat/operation-lifecycle.ts, chat/reasoning-interruption.ts | R12-R18, R27-R29 |
| Conversation history/create/select/rename/remove/clear/save | conversation-history.ts, useConversationHistory.ts, protocol constants | R07, R19-R20, R27-R29 |
| Composer, prompt compile, prompt history and steering | chat.tsx, prompt-compiler-draft.ts, chat/prompt-compiler.ts | R22, R43-R44 |
| Attachments/context/workspace/selection/mentions | workspace-context.tsx, useWorkspaceContext.ts, useSelection.ts, useComposerSuggestions.ts, chat/context.ts | R23-R24 |
| Evidence/TODO integration | todo-panel.tsx, extension/todos/, chat/tool-evidence.ts | R26, R34 |
| Review, Keep, Undo and file/change navigation | reply-changes.tsx, review.tsx, edit/, review/ | R19, R26 |
| Search/index/evidence and embeddings | useWorkspaceSearch.ts, embeddings/, workspace-index/ | R26, R34 |
| Providers/models/agents/settings | provider and agent webview modules, provider/agent host services | R34, R45-R47 |
| Managed command lifecycle | command/, managed-command-contract.ts, chat/execution-reconciliation.ts | R15-R21 |
| Team/P2P/provider administration | team/, p2p/, providers/ | R38-R40 |
| Replay/synthetic isolation | No dedicated baseline source adapter; replay and synthetic boundaries are unresolved | R30-R33, R41 |
| Theme/locale/notifications | useTheme.ts, useLocale.ts, assets/locales, status/notification services | R36, R45-R46 |

Protocol constraints observed:

- request replies use correlation IDs;
- unsolicited events are broadcasts;
- tool-step and message payloads can describe whole or changing snapshots;
- bridge payload diagnostics exist but uniform snapshot/delta semantics do not;
- replay/synthetic/live mode is not explicit in the protocol baseline;
- the host/`Chat` service dispatches to whichever webview is registered.

## 7. Context and attachment baseline

Existing behaviors to preserve:

- workspace files and project context;
- current selection and symbol/mention context;
- composer suggestions;
- session/global/workspace context values;
- pasted Markdown and image/context items;
- context items can be added, updated and removed through typed protocol events;
- TODO and project evidence remain host-owned;
- context compaction/pruning/pinning policy remains in backend services;
- the webview does not own or infer authoritative context incorporation state.

Attachment lifecycle and changed-source frozen identity are not fully proven
by a browser baseline. Named blocker: an end-to-end capture-at-Send and
submission/evidence identity fixture is needed in Stage 7 or the UI-Lab replay
gate.

## 8. Test evidence

| Check | Result |
|---|---|
| Browser geometry | `1 passing`, 0 failures; 23 frame observations |
| Viewport authority | `11 passing`, 0 failures |
| Conversation history | `7 passing`, 0 failures |
| Context usage | `23 passing`, 0 failures |
| TypeScript test build | passed |
| ESLint | 0 errors, 43 warnings |
| Test inventory | 83 standalone, 86 integration |

VS Code integration visual verification was not run in this Stage 0 pass.
The existing browser geometry test uses actual Chromium geometry, but it does
not exercise VS Code sidebar/full-screen webviews or real inference.

## 9. Reproduction fixtures and acceptance

Reproduction fixtures identify exact sequences for:

- outer scroll overflow and resize;
- inner reasoning manual reading and collapse;
- manual history reading and Jump to latest;
- conversation history restoration and migration.

Acceptance disposition:

- R-IDs inventory: complete at subsystem level and linked in this report.
- Baseline measurements: measured geometry is recorded; unavailable memory,
  live timing, payload and VS Code geometry metrics have named blockers.
- Diagnostics-only change policy: no interface or provider implementation
  changed in Stage 0.
- Reproduction fixture coverage: browser/standalone sequences exist.

Stage 0 acceptance gates: **4/4 met or explicitly limited**.

## 10. Unresolved decisions

1. Final virtualization/React Virtuoso strategy requires Stage 4 comparative evidence.
2. Numerical scroll, DOM, memory and latency budgets remain unmeasured.
3. One live operation status versus overlapping operations must be observed with real/synthetic overlap.
4. Replay fidelity and lightweight event recording require stored-session evidence.
5. Attachment capture-at-Send identity and failure behavior require end-to-end fixtures.
6. VS Code visual acceptance remains pending until sidebar/full-screen geometry tests run.
7. Context contract remains a Stage 10 gate; the renderer must consume only host facts.
8. Conversation restoration scroll policy remains unresolved.

## 11. Deferred implementation

No Stage 1 implementation is authorized or included. Existing interface
behavior remains unchanged. The UI Lab remains to be introduced only after
review of this baseline.
