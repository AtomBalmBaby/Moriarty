# Moriarty Interface Design and Exploration Guide

**Revision:** 0.1 (living design baseline)  
**Date:** 2026-12-04  
**Status:** Conceptual design / preliminary exploration; not an implementation assignment or compatibility standard.  
**Suggested repository location:** `docs/Moriarty_Interface_Design_and_Exploration_Guide.md`

## 1. Purpose and reading conventions

Moriarty is an autonomous coding agent derived from Twinny, presently hosted in VS Code/VSCodium and intended to inform the eventual ALICE universal AI workbench. This guide consolidates the original Conversation Renderer Replacement Project synopsis (December 3, 2026) and the subsequent interface design discussion through December 4, 2026.

The project began because repeated fixes to the existing renderer passed standalone tests while visible scrolling and lifecycle defects persisted. It has evolved into a broader exploration of a desktop agent workbench, without abandoning the familiar chat experience.

This document records intentions and observable behaviour, not a frozen design. Use the following distinctions throughout:

- **Established:** user-approved product direction or behavioural requirement.
- **Preserve:** existing functionality or behaviour to retain, correcting defects.
- **Candidate:** plausible design or experiment, not a commitment.
- **Open:** unresolved question to investigate using working prototypes.
- **Deferred:** related work belonging elsewhere or later.
- **Historical:** observed defect or prior implementation detail; not a claim that it persists in the current build.

The original synopsis is retained verbatim in Appendix A for traceability. Later decisions in this guide take precedence where the original synopsis describes only one presentation mode or leaves decisions open. The appendix is a historical baseline, not a second active specification. No code changes, branch creation, library evaluation or repository upload are authorized merely by this document.

## 2. Product direction and development philosophy

**Established:** Moriarty offers two freely interchangeable presentations of the same agent session: **Chat (Classic)** and **Dashboard**. Classic is a restored familiar interface; Dashboard is the evolving workbench. The user decides what to display, where to display it, and how it is styled.

The design philosophy is behaviour before technology, working experiments before permanent abstractions, and one responsibility with one authoritative owner. Separate durable conversation facts, operation lifecycle, presentation state, geometry and viewport control. Reuse the indexing, evidence, context and execution systems instead of rebuilding them in UI code.

Early implementations are intentionally disposable. No public widget SDK, versioned theme standard, stable layout schema or cross-language API should be committed to prematurely. Internal interfaces may change incompatibly during exploration; do not spend effort migrating discarded prototypes. Nevertheless, protect actual user data and existing production functionality. Keep decisions and experiment outcomes documented, test real rendering, and avoid introducing corrective layers that fight one another.

ALICE provides direction, not an obligation to solve hypothetical portability requirements now. Keep VS Code-specific hosting details separable where practical, but choose abstractions based on demonstrated needs. The eventual C++ direction does not dictate a language or framework for the current UI experiment.

## 3. Scope and ownership

| Area | Direction | Status |
|---|---|---|
| Classic renderer | Restore existing look and feel, remove defects, then freeze presentation features | Established |
| Dashboard | Flexible, customizable workbench with docked widgets | Established |
| Shared composer | Native editor drafting and explicit attachments | Established direction |
| UI Lab | Independent experimental interface alongside production | Established direction |
| Replay and synthetic inputs | Reuse actual renderer with controlled data | Established |
| Widget and theme API | Discover through implementation | Open |
| Indexing, evidence, context lifecycle | Consume authoritative existing subsystems | Established boundary |
| Multi-agent coordination | Overseer; separate agent worktrees | Deferred |
| Existing deletion approval repair | Separate focused investigation; no general redesign here | Separate work |

The existing stabilization assignment is independent of this exploration. The earlier proposal was a dedicated `feature/conversation-renderer` branch based on `week49`; confirm branch and integration strategy against repository state before starting. Avoid permanent parallel production implementations of competing scroll or state controllers. Two supported presentation modes are intentional; duplicate engines and redundant infrastructure are not.

## 4. Classic: restoration, not modernization

**Established:** Classic should look and feel like the current chat interface, minus the bugs. The user's analogy is a 1957 Chevrolet: restore its character, do not turn it into a 2027 vehicle. After replacement/stabilization and acceptance, Classic is a maintenance-only presentation. No new Dashboard features should be imposed on it.

Preserve chronological conversation, inline expandable reasoning and tools, familiar composer and TODO presentation, theme integration, copy controls, operation status, and existing execution controls. Correct visual instability, accessibility defects, compatibility issues and performance problems. Shared engine improvements remain available to Classic; a new engine capability does not require a parallel new Classic presentation. Native editor drafting and attachments were discussed as shared composer capabilities; how to expose them with minimal change to Classic is to be verified in exploration, not a license to redesign Classic.

Classic's live operation status is inline, immediately after the current content, not a fixed footer or overlay. Keep natural downward growth, bounded independently scrollable reasoning, concise completed summaries and predictable manual history navigation. Preserve the original renderer synopsis's observable behaviour, detailed below.

### 4.1 Viewport behaviour

- Existing content stays stationary while sufficient space remains; newly generated content extends downward.
- While following live activity, advance only when needed to keep the active status fully visible, insofar as viewport dimensions permit. Provide useful growth room rather than chase each token or wait for clipping.
- Do not introduce oscillation, intermediate jumps, flicker, needless reversals or unsolicited displacement.
- Manual scrolling away suspends automatic following. Preserve reading position during streaming. Return to the live tail or explicitly select Jump to latest to resume. Programmatic movement must not be interpreted as manual input.
- When reasoning or tool activity collapses automatically, preserve its upper edge and preceding content, collapse the body toward the header, allow subsequent content to move upward, and leave freed space for future growth. Do not scroll merely to consume the freed space.
- Keep the composer independent of the transcript scroll container. Preserve viewport positions when feasible across resizing, history insertion and restoration.

**Candidates:** a lower advancement trigger and distinct upper destination (hysteresis); reserved growth space with one owner; semantic anchors consisting of stable item identity plus relative offset; following/manual state rather than loosely coordinated flags. An activity-aware destination may keep more of the active panel visible than positioning status alone. Exact thresholds, geometry policy, anchor fallback and behavior for tiny viewports remain open. Do not codify guessed constants.

### 4.2 Reasoning and inline activities

Reasoning grows naturally until a configurable maximum external height, then scrolls internally while external geometry remains stable. Outer following and inner following are independent. Manual internal scrolling suspends inner following; returning to its bottom resumes it. Keep an accessible visible scrollbar. Incoming tokens must not cause outer scrolling solely because a bounded inner panel changed content.

On completion, collapse into a concise summary (e.g. `Thought for 47s`); preserve full content and meaningful timing/throughput. Right chevron means collapsed, down means expanded. Do not continually override a user's explicit expansion. Resolve the interaction between automatic collapse and active reading through prototype tests. No redundant Thinking heading when the unified status already conveys it.

Group tool preparation, arguments, invocation, execution, results and errors as one coherent activity. Tool argument generation is not reasoning, and preparation duration must not pollute reasoning statistics. Keep preparation collapsed by default but inspectable. Support multiple native calls in one inference response and standard JSON and ABE paths. Friendly descriptions should come from a centralized presentation catalogue and use actual resolved arguments, including filenames resolved from hash-only edits. Handle custom and MCP tools sensibly.

### 4.3 Unified status and controls

One reusable live-operation status component consumes authoritative lifecycle and telemetry, including prefill, reasoning, tool preparation, execution, managed-command waiting, answer generation, pause/interruption, failure and completion. A returned execution ID is not proof of command completion. Concurrent activities may exist; which operation gets prominence is open, not a reason to flatten the underlying lifecycle into one global flag.

Preserve prefill current/total token counts, throughput and elapsed time when available. The original Classic format is `Prefill · 71,905 / 71,910 · 402 t/s · 1s` without literal 'tokens' or percentage in status text; actual percentage can drive progress visualization and stall detection. Use recognizable prefill/loading and brain icons that exist in shipped assets; animate independently of update cadence, without changing geometry. Respect reduced motion. Never invent metrics.

Preserve contextual copy controls (hover and keyboard accessible), Undo where genuinely available, Keep and Keep All, and persisted acceptance state. Accepted changes should no longer display obsolete Undo. Checkpoint authority stays host-side.

Pause temporarily interrupts while preserving continuation; Continue resumes that specific task; Stop abandons its continuation rather than advancing it. Preserve accurate controls across reloads and conversation changes. Typed `continue` is not a substitute for the inline control. Do not reconstruct context or execution requests in the renderer.

## 5. Dashboard: the configurable agent workbench

**Established:** Dashboard is the home for future UI innovation. The default arrangement is only one useful layout, not a permanent composition. The conversation becomes a collapsible tree; a docked detail inspector displays selected or live content. Ordinary human-readable messages and operational activities remain accessible without stuffing large bodies into the navigation tree.

### 5.1 Tree and inspector

Click an entry to inspect it. Expansion exposes children; selection exposes content. In live-follow mode, the tree follows current activity and the inspector displays it in real time. Selecting a historical activity enters inspection mode; incoming events continue but do not steal focus or replace the selected detail. Escape returns to live scrolling/following and the current item. Determine focus and shortcut conflict behaviour in the real IDE, including modal dialogs and native editor controls.

The tree uses concise summaries and stable identities. Large source reads, reasoning streams and command output should not inflate tree rows; they belong in independently scrolling detail content. Candidate hierarchy: user turn containing inference rounds, responses and grouped tool activities, with preparation/arguments/execution/results as children when useful. Exact grouping is open; do not imply a causal parent relationship merely because two events are adjacent.

Inspector content adapts to the selected item: Markdown for messages, streaming reasoning, source/code, JSON, diff, command stdout/stderr, evidence details, task or prefill information. Keep full answers readable; avoid auto-switching away before users can read them. Classic remains available for continuous conversation. The final-answer retention policy, inspector selection synchronization, and possible multiple inspector instances are experiments.

### 5.2 Placement and switching

The user may switch Classic/Dashboard at any time, including during inference or tool execution. No restart, duplicate inference, cancellation, lost draft or lost conversation events should result. Preserve relevant per-view navigation/expansion/inspection state; determine exact restoration rules through tests. Remember preferred mode. Do not force a mode change because the window becomes narrow.

Placement is independent of mode: primary/secondary sidebar, bottom panel or editor tab are desired hosting options. VS Code supports webview views and editor webview panels, but the actual inherited Moriarty commands and current host wiring need inspection. Do not assume moving a webview view to an editor tab is always a generic IDE command. The user has observed the existing chat in a wide editor tab; reproduction is unverified. Investigate before reimplementing.

A wide, shallow bottom panel is especially attractive: it uses horizontal space without taking over the source editor, and background `run_command` has reduced the need for an interactive terminal. A full editor tab is also useful. Adapt layout to width and height, not just stretch the narrow sidebar UI. Multiple surfaces may observe one session; opening/closing or hiding one must not stop the agent. Exact simultaneous editing/control ownership is open.

### 5.3 Docking and widgets

Established direction: flexible docking, custom widgets, user-configurable workspace. Candidates to explore: drag/drop, horizontal and vertical splits, adjustable sizes, tabbed groups, collapse/hide/maximize, named layout profiles, reset/default recovery, detachable panels where host permits, multiple instances and per-instance configuration. Do not choose a docking library or file format yet.

Start with genuinely different widgets so useful common interfaces emerge from actual code:

| Widget | Candidate role |
|---|---|
| Conversation tree | Compact navigation and current activity |
| Live/detail inspector | Live and selected content, independent scrolling |
| Composer | Drafts, attachments and execution controls |
| Tasks | Existing TODO data and dependencies |
| Inference telemetry | Live measurements and history |
| JSON inspector | Raw/structured tool diagnostics |
| Context/evidence inspector | Evidence, freshness and actual context residency |
| Command monitor | Managed execution and separate stdout/stderr |
| Git/change inspector | Repository status and diffs |
| Provider/log monitor | Provider-specific diagnostics; Strata is a useful experiment |
| System monitor | CPU/GPU/memory/temperature if actually available |
| Session navigator/replay controls | History and simulation controls |

Not all candidates are initial deliverables. Whether composer itself is dockable, and whether some controls must remain accessible outside docks, are open. Do not hide critical approval, failure or paused state simply because a widget is closed. Integrate with existing notifications.

Widget definitions and instances may need distinct identities; instances might have independent data sources, history durations, configuration and selection. Explore follow-live, follow-selection, locked, session-specific and global bindings without formalizing a communication standard now. Closing or moving a widget must not cancel the observed operation or start another collector. Hidden widgets should avoid needless rendering. A custom widget must not acquire implicit access to credentials, project data or executable operations merely by being installed; investigate isolation, permissions and failure containment before third-party code is supported.

Multi-agent coordination across worktrees belongs to Overseer. Do not turn Dashboard into an orchestrator. Keep the option of independently bound widgets where useful inside the current project, but do not implement cross-agent worktree management here.

## 6. Theming and SiC

**Established:** Dashboard is themeable. Initial development themes are **Dark** and **Light**. LCARS-inspired appearance is not mandatory. Classic retains its established appearance and native theme integration.

Keep appearance properties separate from functionality, layout and execution semantics. Future **Starfleet Inspired Console (SiC)** styling and custom themes may be explored without blocking initial acceptance. The previous LCARS Dashboard project is a fledgling design reference, not an implementation dependency; no detailed geometry or asset inheritance is required from it. Use appropriately licensed materials for later experiments. Themes style functionality, widgets provide functionality, and docking arranges widgets. Themes cannot redefine execution, authorization, navigation semantics or simulation boundaries.

Semantic design tokens and declarative theme packages are candidates, not standards. Avoid executable theme code where ordinary appearance customization suffices; do not give themes tool or credential access. Theme changes should not interrupt sessions or lose drafts. Font, density, border and zoom changes affect geometry; preserve semantic reading position and test them through replay. Package format, theming depth and distribution model remain open.

## 7. Shared composer and attachments

### 7.1 Native editor drafting

**Optional exploration:** native IDE editor drafting may open the current prompt in a normal editor pane, especially for 300+ line Markdown assignments. Use native editing features rather than recreate a full editor inside a webview. The user could edit, return to chat or explicitly send from the editor; a physical project file should not be necessary.

Maintain one authoritative draft across Classic, Dashboard and placement changes; avoid stale copies and duplicate submission. Resizable regions and maximized composer behavior are mandatory interface requirements. Native untitled-documents, editor synchronization, close/discard/recovery, keyboard shortcuts and persistence remain optional experiments rather than initial acceptance requirements. Preserve normal agent selection, controls and attachments.

### 7.2 Attachments: capture at Send

**Established:** files and selections are references while composing. Pressing Send is the capture boundary: resolve the references, freeze the actual content, find matching immutable evidence or copy into evidence if it does not exist, then submit the evidence references with the user payload. Do not continuously inject changes from live files, and do not automatically refresh an already submitted frozen attachment just because the source changed.

The evidence system owns content identity, storage, deduplication and freshness. The submission pipeline owns capture. Context lifecycle management owns incorporation, reuse, retention and eviction. The UI simply collects references and displays authoritative outcomes.

A file or selection must be tied to sufficient source identity to resolve accurately. For selections, investigate how to handle edits that invalidate a draft range before Send, and how to preserve explicit selection intent. Missing or unreadable references must not be silently represented as delivered. Atomicity, retry and partial-failure behaviour at submission are open. Once submitted, historical evidence remains immutable and associated with that message even if the original source changes or disappears.

### 7.3 Context lifecycle and inclusion indicator

Injection occurs when the user sends the payload, not merely when an attachment is added or selected. Moriarty is responsible for avoiding redundant logical injection of already-incorporated evidence on each subsequent inference round or user turn. A stateless provider may still require transmission of the full assembled context; this is distinct from duplicate entries in logical context. Do not implement another deduplication system in the UI.

Provide an authoritative checkmark when the exact evidence version has been incorporated into active context. It is not a permanent 'sent' receipt: if context management evicts the content, the state updates. Distinguish pending draft, captured/retained evidence, incorporated evidence, and stale source; partial inclusion or unavailable information should not be falsely shown as full inclusion. Clarify how compaction or summaries affect the indicator based on actual context-manager semantics.

Pinning, frozen identity, active-context residency and source freshness are distinct. The user explicitly wants add/pin files; exact pin lifetime, preferential retention versus guaranteed residency, and project-wide pins remain open. Pinning must not silently cause reinjection on every round or mutate the evidence version. Existing favourites and retention priorities may provide integration points; inspect before creating new ones.

### 7.4 Attachment interaction candidates

Explorer context menu, editor selection context menu, composer picker, drag/drop, multi-file selection, shortcut and terminal output attachments. Investigate existing editor-selection character count: the UI shows selected character count, but this does not prove actual selected text is sent. Trace the editor context and prompt assembly paths; determine whether filename/range/content are captured, automatic inclusion behaviour, terminal selection differences, and subsequent retention. Explicit attachment should be distinguishable from incidental selection. Do not assert a VS Code terminal selection API is available without checking.

## 8. Tool-call and response inspection

**Established:** Dashboard must display formatted JSON tool calls and responses. Provide raw inspection as well; friendly tool summaries alone are insufficient for debugging malformed requests and ABE behaviour.

Candidate views, subject to what is actually captured:

| Representation | Meaning |
|---|---|
| Raw generation | Original model-produced stream/payload |
| Decoded arguments | After parsing/ABE decoding |
| Effective arguments | Actual normalized/corrected inputs supplied to tool |
| Raw response | Original returned result |
| Formatted response | Structured readable rendering, not a modified result |
| Delivered response | Content actually delivered to model after filtering/truncation |
| Metadata | Timing, tool identity, evidence IDs, hashes, lifecycle, delivery status |

Preserve distinctions between raw, decoded, normalized and delivered values. Invalid JSON is diagnostic information, not a reason to hide the content. During generation display incomplete raw text; when parseable, offer formatted representation without losing the raw stream. Never repair actual arguments merely to pretty-print them. If a tool result is not JSON, display it accurately in a suitable format. Do not invent missing raw stages; identify unavailable or incomplete records. Investigate how exact raw and delivered data can be retained safely using existing evidence and lifecycle data.

Candidates: syntax highlighting, indentation, line numbers, folding objects/arrays, search, wrapping, copy entire payload or value, open in native editor, and comparison of stages. Support large results via lazy loading and bounded rendering; preserve inspector scroll position. Sensitive material and tool permissions remain governed by host policy. Replay should expose available recorded stages without reexecuting calls or passing them through live correction paths.

## 9. Search, evidence and navigation

**Established:** plan for search; leverage existing indexing and evidence infrastructure. Do not build a competing search engine or parallel source store. Investigate which conversation, tool and evidence fields are currently searchable, and add integration where needed. Search and filters by filename, tool, result/failure status, content, evidence ID/fingerprint and time are useful candidates. A search result should navigate to the corresponding tree activity and inspector content where a stable association exists. Preserve historical identity across context compaction. Respect scope and authorization; missing retained content should be reported rather than reconstructed.

## 10. Data, lifecycle and rendering boundaries

Candidate model: host events and durable facts → shared conversation/operation state → presentation projection → renderer/widgets → layout/geometry → viewport controller. These are responsibility boundaries, not required services or classes. Investigate current history/evidence/protocol implementations before creating new types.

The host owns operation truth and commands. The UI never derives authorization, successful execution, context inclusion or checkpoint validity from incidental display strings. Use stable identities and ordering for user messages, assistant responses, reasoning, tool calls, results and managed executions. Tool invocation completion differs from underlying command completion. Support streaming updates and multiple operations without duplicating history. Context pruning changes what the model sees, not historical truth.

Avoid broadcasting or serializing the whole conversation per token; support incremental history loading and lazy access to large retained results. Distinguish persisted conversation facts from transient presentation state. A possible snapshot-plus-incremental event approach should be tested for reconnects, ordering, duplication and missed events; no wire protocol is selected. The existing extension may be coupled to a single webview; verify and disentangle only as needed for the lab. Host lifecycle must survive disposal and recreation of views. Reopening a view must not start a new agent turn.

Rendering candidates include existing React/Virtuoso, alternatives, purpose-built virtualization and ordinary DOM plus lazy historical rendering. None is selected. Investigate active vs completed content, Markdown reflow, stable row geometry, resize and font changes, observer interactions, browser anchoring, scheduling and update batching. Exactly one authoritative programmatic outer scroll mechanism per Classic viewport; inner reasoning scroll remains independent. Do not add another competing observer to paper over an existing one.

## 11. UI Lab: experimental canvas

**Established direction:** introduce a second experimental chat/interface canvas in the actual application without prematurely replacing working production UI. Candidate temporary name: Moriarty UI Lab. Open as an independent webview/editor panel through a development command; experiment with alternative placements as useful. The existing chat continues daily work. The lab initially observes live state read-only, then acquires shared composer and authorized control capabilities when proven safe. A crash, closure or reload of the lab must not interrupt production inference or execution.

The lab should accept three sources, plus ordinary historical inspection:

| Mode | Source | Execution semantics |
|---|---|---|
| Live | Actual running Moriarty session | Real operations through host authorization; lab initially observational |
| History | Completed stored conversation | Historical inspection; no historical operations reexecuted |
| Replay | Recorded event sequence | Recorded events only; no live execution |
| Synthetic | Artificial scenario event sequence | Simulated events only; no live execution |

Live and simulation state must be isolated at the actual command boundary, not merely by disabling a button. Recorded approvals, commands, file operations, notifications and other effects cannot be dispatched into production handlers. Simulated selection and controls may operate on simulation state only. Explicit transition to live operation is required; no accidental promotion of synthetic payloads. No simulation writes to live conversation/evidence stores unless deliberately exporting a separately identified diagnostic artifact. Scope exact implementation through the lab.

### 11.1 Mode identity

Established visual direction: **replay uses thick diagonal yellow-and-black hazard tape around the interface; synthetic uses a distinct, conspicuous Matrix-inspired green digital-code border.** The operating mode label stays visible regardless of docking or maximization. Live uses ordinary styling; a muted blue-grey historical border and read-only indicator are candidates. Distinction is not conveyed by colour alone; explicit text and distinct patterns are essential.

Mode indicators should be independent of theme (Native, SiC or custom). Consider reserved border space to avoid geometry changes when mode changes. Keep hazard stripes static; digital rain animation is optional, not required, and must respect reduced-motion preferences. Exact pattern, thickness, contrast, animation and layout are to be evaluated. The border communicates the enforced execution boundary; it is not the boundary itself.

### 11.2 Historical replay

Replay an actual past session, rather than invent an unrelated test format. Candidate controls: original timing, accelerated/slowed playback, pause, step by event, seek/reset, and reproduce a specific fault sequence. Allow resizing, scrolling, docking, theme changes and selection during playback. Both Classic and Dashboard should consume replay through actual production rendering/event paths. No real LLM or actual tool calls needed.

Inspect existing durable history and event capture. Old sessions may lack original token deltas, timing or raw call stages. Replay must distinguish faithfully recorded data from reconstructed or synthetic events; do not claim exact timing when unavailable. Investigate lightweight recording sufficient for future reproducibility, keeping resource use and data sensitivity in mind. Replay fixtures can be exported and reused for regression tests. Use the same source adapter path for production components where practical, not a simplified mock renderer.

### 11.3 Synthetic scenario catalogue

Use deterministic seeds or explicit sequences where useful. Include short and long reasoning, prefill changes, multi-call generation, invalid/incomplete JSON and ABE, large tool results, managed execution that outlasts invocation, approval interruptions, failure/disconnection, pause/continue/stop, compaction and evidence residency changes, large history insertion, resizing and rapid collapse. Candidate stress scales include 10,000 activities and 2 MB tool responses; these are experimental inputs, not mandated performance limits. Build scenarios to reproduce observed defects, not merely idealized demos.

## 12. Telemetry and attention

Preserve existing operation statistics from authoritative inference and context subsystems. Dashboard candidates: throughput and prefill history, context utilization, cache reuse, project statistics and provider health, with approximately 30 minutes of recent telemetry as a prior design idea. Distinguish configured capacity, provider-confirmed capacity, effective allocation, actual prompt utilization, cached context and physical KV occupancy where genuinely known. Never label estimates as measurements. The original composer SVG progress visualization is a preserved idea to evaluate against Classic freeze and shared telemetry; do not add a competing collector.

Provider-specific widgets (e.g. Strata log/monitor) are useful experiments for custom data sources, not a requirement to embed a terminal or support every provider. Actual metric availability must be verified. Use real measured prefill percentage for appropriate stall detection in the responsible subsystem, not UI inference from text. Critical states must remain noticeable even if a widget is hidden. Integrate with existing notification functionality; do not duplicate it. Approval messages should convey actual authorization reasons, but deletion policy investigation remains separate.

## 13. Verification and acceptance philosophy

Passing helper/unit tests is not sufficient to establish visual correctness. Measure actual browser-rendered geometry throughout event sequences, including intermediate frames. The lab and standalone testbed should exercise the same production components; retain VS Code webview integration tests and maintainer visual acceptance.

| Area | Representative acceptance observations |
|---|---|
| Classic flow | Stationary content while space remains; live status contained; no jitter/reversals; sensible advancement |
| Bounded reasoning | Stable outer height; inner following/manual independence; no unwanted outer movement |
| Collapse | Upper anchor and preceding content stable; freed space retained; no intermediate jump |
| History | Preserve reading identity during streaming/insertion; predictable return to live |
| Dashboard | Stable tree rows; correct live/inspection switching; Escape returns to latest; full content accessible |
| Docking | Resize/rearrange/hide/maximize without lost state or execution changes |
| Mode/placement | Switch during every operation phase; no duplicate requests; drafts and identity preserved |
| Theme | Geometry remains predictable after font/spacing/theme changes; simulation indicators remain unmistakable |
| Attachments | Capture at Send; matching evidence reuse; changed source yields new frozen identity; no duplicate logical injection; truthful checkmark |
| JSON | Raw invalid data retained; actual argument stages distinguishable; large and partial payloads remain inspectable |
| Replay/synthetic | Deterministic where supported; no live side effects; missing record fidelity disclosed |
| Lifecycle | Managed execution not prematurely marked complete; controls accurately restored; authorization not inferred by UI |
| Performance | Bounded DOM/memory/update costs under long sessions; no whole-history work per token |

Measure DOM count, memory growth, render frequency, layout work, streaming latency, scroll displacement and history load latency. Establish numerical budgets after realistic baseline measurements, not by guessing. Test narrow sidebar, wide editor, shallow bottom panel, font scaling, zoom, reduced motion and varied themes. Instrument scroll origin without adding competing controllers. Include keyboard access, contrast, visible focus, and accessible mode labels.

If actual rendering verification is unavailable, report it and leave visual acceptance pending; do not claim a visual fix based only on settled geometry or standalone results. Preserve test fixtures and diagnostic traces where useful. Existing build/test/lint checks remain part of later implementation verification.

## 14. Provisional exploration progression

This is a sequence of learning objectives, not a staged coding assignment or fixed schedule.

1. **Baseline:** review current host/webview, conversation history, evidence, context, existing editor-tab commands and renderer; recover previous LCARS Dashboard materials; capture known visual defects.
2. **UI Lab shell:** immediately after the baseline, open an independent experimental canvas without changing production behaviour. Begin with safe observational controls.
3. **Input experiments:** connect live events, then historical replay and deterministic synthetic fixtures as practical; prove isolation and restoration.
4. **Evidence gate:** compare framework and virtualization approaches against real rendering and geometry before consolidating production row/rendering architecture.
5. **Presentation experiments:** build tree, inspector, telemetry, composer and a provider-specific widget; try docking alternatives and Dark/Light styling. Evaluate Classic and Dashboard independently.
6. **Interaction experiments:** navigation, Escape, JSON views, search integration, optional native draft editor, evidence attachments; test realistic data and window placements.
7. **Practical evaluation:** use the Lab during real development, compare it with existing UI, reproduce faults, measure behaviour and discard unsuccessful approaches.
8. **Consolidation:** decide framework, layout and event interfaces from evidence; document decisions and define acceptance budgets. Only now consider stable extension interfaces and theme contracts.
9. **Coexistence and independent acceptance:** deliver Classic and Dashboard with independent gates, preserving existing UI and all host/data functionality. Acceptance does not authorize retirement.
10. **Retirement decision:** if and only if a separate maintainer decision and assignment is issued, plan and implement explicit removal; otherwise coexist indefinitely.

The ordering may change with discoveries. Do not require a comprehensive docking or theme implementation before the first canvas opens. Do not delay Classic stabilization waiting for Dashboard maturity.

## 15. Open questions and deferred boundaries

| Question | How to resolve |
|---|---|
| Existing editor-tab implementation | Inspect registered commands and actual webview creation paths |
| Host coupling to one view | Test second observational canvas and reconnect behaviour |
| Event fidelity and recording | Inspect stored sessions; replay representative histories |
| Framework and virtualization | Compare real rendered workloads, not library popularity |
| Docking and responsive layout | Prototype narrow/tall and wide/shallow arrangements |
| Widget definition, linking, instance lifecycle | Extract common needs from several working widgets |
| Theme format and future SiC reference | Define Dark/Light first; prototype SiC only as an optional later experiment |
| Classic advancement and tiny viewports | Geometry experiments, user acceptance |
| Final response inspector behaviour | Live-use reading and selection tests |
| Draft ownership and close recovery | Prove one authoritative draft across presentation changes; native editor remains optional |
| Attachment capture failures and selection identity | Test submission/evidence integration |
| Pin residency policy and partial context indication | Resolve with context-management subsystem, not renderer |
| Search coverage | Inspect existing index/evidence/history links |
| Concurrent operation status prioritization | Observe real and synthetic overlapping operations |
| Layout/profile persistence and missing widgets | Prototype resize/maximize/restore and restoration/fallback; avoid early format commitment |
| Permissions for custom widgets | Investigate isolation and host-controlled access before third-party support |
| Exact acceptance limits | Measure representative workloads |

Deferred or separate: Overseer multi-agent orchestration and independent worktrees; functional tool picker restoration for 1.0; broader approval policy changes; deletion repair; context compaction/indexing redesign; incremental durable storage evolution; notification transport work; ALICE implementation and C++ port; Strata standalone chat integration; public widget SDK, stable custom-theme standard and SiC implementation. These should not be obstructed, but are not automatically deliverables of this exploration. Interface retirement is also separate and requires explicit maintainer authorization.

## 16. Living decision record

Record future experiments with date, question, candidate approach, observed behaviour, evidence/test results, decision (retain/revise/discard), consequences and remaining uncertainty. Distinguish user-approved behavioural direction from provisional implementation decisions. Update this guide rather than silently allowing an early prototype to become the permanent architecture.

### 16.1 Maintainer decisions — 2026-12-04

The following decisions were reviewed for the interface-overhaul implementation plan:

1. **UI Lab first:** perform baseline investigation, then introduce an independent experimental canvas before replacement production integration. Existing production UI remains active. Live observation, history, replay and synthetic sources enter incrementally with enforced execution isolation.
2. **Repository portability:** no implementation plan may hardcode a checkout path or machine-specific test location. Assignment start establishes the repository root and assigned branch. All repository-local operations remain in that assigned working tree.
3. **Indefinite coexistence:** Classic, Dashboard and the existing interface may coexist indefinitely. Each replacement mode has independent acceptance gates. Passing a gate does not imply removal or default replacement.
4. **Retirement boundary:** removal or retirement requires a later, explicit maintainer decision and a separate assignment. This implementation plan does not authorize merging, cross-branch synchronization or retirement.
5. **Resizable regions:** provide resize and maximize/restore controls for interface regions. Evaluate maximized composer behavior for large prompts. Native IDE editor drafting is optional; one authoritative draft must survive presentation and placement changes.
6. **Initial themes:** implement Dark and Light for Dashboard development. Theme appearance properties must remain separate from functionality, layout and execution semantics. Future SiC styling and public theme/widget SDK work remain deferred.
7. **LCARS/SiC status:** the existing LCARS Dashboard project is only a fledgling design reference. It is not an implementation dependency.
8. **Testing isolation:** repository-local builds and tests run in the assigned working tree. Tests are not switched to or executed in another checkout.
9. **Visual acceptance:** missing mandatory real-browser or VS Code visual verification prevents visual acceptance.
10. **Commit and branch authority:** completed stages may be committed and pushed to the assigned development branch only after review and authorization. No unsolicited merge or cross-branch synchronization is permitted.
11. **Evidence gates:** React, Virtuoso and virtualization strategies require explicit comparative evidence gates based on real rendering and geometry.
12. **Backend boundaries:** context management, evidence, durable conversation facts, authorization and operation lifecycle remain owned by backend/services and are consumed by the interface through contracts.

These decisions establish the maintainer-reviewed implementation direction. Appendix A remains historical; its scroll, reasoning and renderer descriptions are baseline evidence and do not supersede the main Guide.

**Current conclusion:** the overall ideals are sufficiently established to begin a controlled experimental canvas. The purpose of preliminary implementation is to discover the final architecture, not to demonstrate compliance with an invented standard.

---

# Appendix A — Original renderer synopsis (historical baseline)

The following is the original supplied synopsis, retained verbatim. Sections referring to the single flowing conversation apply principally to Classic after the subsequent decision to support two presentation modes. Later decisions in the main guide supersede earlier proposals where they differ. This appendix is preserved to prevent loss of detailed behavioural requirements and historical context.

# Moriarty: Conversation Renderer Replacement Project

## 1. Purpose of this conversation

We are designing a replacement for Moriarty's existing chat presentation, conversation rendering and scrolling subsystem.

Moriarty is our autonomous coding agent, developed from the Twinny VS Code extension. It is also a stepping stone towards ALICE, our eventual universal AI workbench.

The existing conversation interface has accumulated numerous overlapping mechanisms for rendering, scrolling, anchoring, virtualization, inference status presentation and activity lifecycle management.

Repeated attempts to repair these mechanisms have passed standalone tests while continuing to exhibit serious defects during actual use.

We intend to design a coherent replacement from first principles rather than continue accumulating corrective patches.

Moriarty is separately assigned to stabilize the existing implementation while we research and develop the replacement design.

**This conversation is for research, discussion and design. Do not begin implementation.**

The eventual deliverables should be:

- A comprehensive design guide.
- A clearly defined behavioural contract.
- An architectural specification.
- A verification and visual acceptance strategy.
- A staged implementation and integration plan.

We will develop these through discussion rather than prematurely committing to an architecture.

## 2. Development strategy

The replacement should eventually be implemented on a dedicated feature branch derived from `week49`.

Proposed branch name: `feature/conversation-renderer`.

The replacement should be developed and verified independently before being integrated into the main extension.

Consider building a standalone rendering testbed that can replay actual recorded Moriarty conversations and simulate streamed inference without requiring a running LLM.

Once the replacement is accepted, remove the superseded rendering and scrolling infrastructure. We do not want permanent parallel implementations, redundant compatibility paths or competing controllers.

Preserve existing functionality and conversation data. Do not preserve architectural mistakes merely for compatibility with the existing development implementation.

## 3. Design philosophy

- Establish behaviour before choosing implementation technology.
- One responsibility, one authoritative owner.
- Separate conversation data, presentation state, operation lifecycle, rendered geometry and viewport positioning.
- Avoid competing mechanisms that attempt to correct each other's behaviour.
- Prefer predictable, deterministic state transitions.
- Do not compensate for architectural defects with arbitrary delays, repeated corrections or unexplained constants.
- Avoid unnecessary complexity.
- Preserve the user's control of the interface.
- Treat visual stability as a functional requirement.
- Design for long-running autonomous agent conversations, not merely short question-and-answer chats.
- Keep the eventual ALICE architecture in mind without expanding this project into ALICE implementation.

## 4. Historical defects motivating replacement

The following defects have been observed during development.

### Outer conversation scrolling

- Active reasoning pushes the live operation status below the visible conversation viewport.
- The viewport eventually advances, but the delayed correction is itself a defect.
- Previously rendered conversation content unexpectedly jumps vertically.
- Successive scrolling corrections sometimes produce rapid oscillation and flickering.
- Automatic scrolling can behave differently during streaming and after content settles.
- Collapsing reasoning can cause the conversation to move in the wrong direction.
- Previous implementations attempted permanent status-widget docking, which is not the desired behaviour.

The most recent recording demonstrates severe vertical oscillation during reasoning generation. This is a visual accessibility concern as well as a usability defect.

### Internal reasoning scrolling

- Existing reasoning text jitters vertically as incoming tokens arrive.
- Text sometimes appears to move upward and downward even when the reasoning panel should have reached a stable external height.
- The interaction between Markdown reflow, internal scrolling and outer conversation anchoring remains unresolved.

### Activity presentation

- Thinking icons have been missing.
- An attempted brain icon used a Codicon glyph that was absent from the bundled stylesheet.
- The brain has also appeared in the wrong location, beside the composer controls rather than beside the Thinking status.
- Tool-call argument generation has incorrectly been presented as reasoning.
- Live operation presentation has historically been fragmented across several rendering paths.
- Active reasoning has displayed a redundant Thinking heading above the reasoning box.
- A completed tool invocation can be displayed as done while its underlying managed command is still running.

### Lifecycle synchronization

- Continue controls have sometimes been absent during live interruption but appeared after reloading the VS Code window.
- Inline Continue after reloading has produced substantially larger prompt prefill than typing continue or resume.
- The first character of a generated response has occasionally disappeared.
- Conversation history storage in VS Code globalState grew excessively large and contributed to application crashes.

Some of these defects have received patches. Their inclusion here does not mean every defect remains present in the latest build.

The replacement must avoid reintroducing them.

## 5. Required conversation viewport behaviour

Our desired behaviour is inspired by Copilot's flowing conversation presentation, but we should define it precisely rather than imitate its implementation.

### Natural downward growth

New conversation content grows downward from its existing position.

Existing content remains stationary while there is sufficient viewport space for incoming content.

The active operation status is positioned immediately after the currently active conversation content, as part of the natural document flow.

It is not a floating overlay or a permanently docked footer.

### Viewport advancement

When incoming content approaches the bottom of the conversation viewport:

- Advance the viewport sufficiently to maintain visibility of the active operation.
- Provide useful empty space below the active content for subsequent growth.
- Allow the active content to move towards the upper portion of the viewport and then grow downward again.
- Do not chase every incoming token with a separate scroll adjustment.
- Do not wait for the live status to disappear before correcting the viewport.

This produces a page-like progression through a long conversation rather than constantly gluing the latest line to the bottom edge.

The exact advancement distance and trigger policy remain design questions.

### Automatic following invariant

During automatic following, the live operation status should remain fully visible within the conversation viewport whenever the available viewport dimensions make that physically possible.

Evaluate actual rendered geometry rather than relying solely on logical row positions.

The invariant must hold during streaming, not merely after layout settles.

### Manual history navigation

The user must be able to scroll freely through previous conversation content while inference continues.

Manual scrolling away from the live content suspends automatic following.

New events must not pull the user away from their reading position.

Provide a clear down-arrow or Jump to latest control.

Returning to the live conversation tail or explicitly selecting Jump to latest resumes automatic following.

Programmatic scrolling must not be mistaken for user scrolling.

### Conversation restoration

Switching conversations, reloading the extension and restoring persisted conversations should have predictable viewport behaviour.

We need to define which presentation and scroll state is persisted and how it is restored.

This remains an area for design discussion.

## 6. Active reasoning presentation

Reasoning belongs inline in chronological conversation order.

### Active reasoning panel

The active reasoning content appears in a bounded, independently scrollable panel.

A previous implementation used a configurable default maximum height of 300px. Retain the concept of a configurable bound; reconsider the exact sizing policy during design.

Before reaching the maximum height:

- The panel grows downward naturally.
- Existing content remains stationary where possible.

After reaching the maximum height:

- New reasoning scrolls within the panel.
- The panel's external geometry remains stable.
- The outer conversation viewport does not move simply because internal reasoning content changes.

Scrolling upward within the panel suspends its internal automatic following.

Returning to its bottom resumes following.

The panel should have an accessible, visible scrollbar.

The active panel does not require a Thinking heading above it. The unified live status below it already communicates that information.

### Completed reasoning

On completion, reasoning automatically collapses into a concise summary such as:

`Thought for 47s`

The completed reasoning remains available through an expand/collapse control.

Preserve timing and throughput information where appropriate.

Collapsed chevrons point right. Expanded chevrons point down.

User-controlled expansion must not be continually overridden by unrelated streaming events.

### Collapse geometry

When a reasoning panel automatically collapses:

- Its upper edge remains stationary relative to the viewport.
- All preceding content remains stationary.
- The body collapses upward towards its upper edge.
- The completed summary occupies the former upper edge of the active panel.
- Subsequent content and the live operation status move upward into the released space.
- Newly available space below remains available for future content growth.

Do not automatically scroll downward to consume that space.

Do not introduce an intermediate visible jump.

Apply the same principle to automatic collapse of tool-activity panels.

## 7. Unified live operation status

The interface should have one reusable live operation status component.

All operation phases use the same fundamental layout, typography, icon position and statistics presentation.

Do not create a separate special-purpose widget for each operation.

The widget belongs in the flowing conversation, not inside the composer or reasoning panel.

### Operation phases

Distinguish at least:

- Context prefill.
- Reasoning.
- Native tool-call preparation.
- Tool execution.
- Managed execution waiting.
- Answer generation.
- Paused or interrupted execution.
- Completed and failed terminal states, where applicable.

Derive operation state from actual lifecycle events.

Do not infer that the model is reasoning merely because no answer text has arrived.

### Prefill

Use a continuously animated prefill icon, preferably based on appropriate database/loading imagery.

Animation must operate independently of telemetry update frequency.

Example presentation:

`Prefill · 71,905 / 71,910 · 402 t/s · 1s`

Retain current and total token counts, throughput and elapsed time where available.

Remove the percentage and literal word tokens from the status text.

Continue using percentage internally for progress visualization and stall detection.

Never fabricate unavailable measurements.

### Reasoning

Use a recognizable brain icon immediately to the left of the Thinking label.

The brain gently pulses during active reasoning and stops when reasoning finishes.

Use an icon implementation that actually exists in the shipped assets. An embedded SVG is a candidate worth considering instead of relying on uncertain icon-font glyphs or inconsistent emoji rendering.

Example:

`Thinking · 14s`

Preserve meaningful reasoning-round timing and throughput statistics.

### Animation

Respect reduced-motion preferences.

Animation must not change the widget's layout geometry or introduce scrolling disturbances.

Animation and elapsed-time updates should not require rerendering the entire conversation.

## 8. Tool activity timeline

Tool activity must appear inline in chronological order alongside reasoning and answer content.

### Unified grouping

A tool activity should coherently group:

- Tool-call preparation.
- Generated arguments.
- Actual execution.
- Execution outcome.
- Returned results.
- Relevant errors and recovery information.

Do not scatter these across unrelated conversation items.

### Tool preparation

Tool-call preparation is not reasoning.

Show friendly descriptions while native tool calls are being generated.

The preparation content should be collapsed by default but expandable to inspect partially generated arguments.

Preserve completed preparation content within its associated tool activity.

Do not include tool preparation duration in reasoning-round statistics.

Handle multiple native tool calls generated within a single inference response.

Support both standard JSON and ABE tool argument paths.

### Friendly descriptions

Maintain a centralized presentation catalogue for native tool activity.

Examples:

- Preparing file read.
- Reading filename.
- Preparing edit to filename.
- Editing filename.
- Preparing command.
- Running command.
- Waiting for command.
- Retrieving command output.
- Searching workspace.
- Retrieving evidence.
- Updating tasks.

Enrich descriptions as actual arguments become available.

Do not invent filenames or targets.

For hash-only edits, use the resolved filename when it becomes available.

Provide sensible descriptions for custom and MCP tools.

### Managed execution

Distinguish tool invocation completion from underlying execution completion.

A run_command call returning an execution ID does not establish that the command has finished.

Support running, waiting, successful, failed, cancelled and other genuine execution states.

Avoid making a still-running command appear complete.

## 9. Interaction controls

### Copy controls

Provide contextual copy controls on individual conversation/activity rows.

Show them on hover where appropriate, while retaining keyboard accessibility.

Users should be able to copy relevant reasoning, arguments, tool results and other rendered content without manually selecting large regions of text.

### Undo, Keep and Keep All

Historical undo controls are dangerous and visually distracting when browsing old conversations.

Preserve:

- Undo for applicable unaccepted changes.
- Keep to accept an individual change.
- Keep All to accept applicable changes together.

Accepted changes should no longer present obsolete undo controls.

Keep state must survive conversation restoration.

The presentation layer must accurately reflect whether undo is actually available.

Checkpoint retention and automatic checkpoint eviction are related host-side work, not responsibilities to duplicate in the renderer.

### Pause, Continue and Stop

These are distinct operations.

Pause temporarily interrupts the active task while preserving its continuation state.

Continue resumes that specific paused or interrupted task.

Stop abandons the current continuation rather than automatically advancing the task.

The running composer should provide Pause where applicable.

A paused conversation must provide an appropriate Continue action and Stop control.

Typing continue in the composer is not a substitute for a correctly functioning inline continuation action.

Continuation controls must accurately reflect persisted task state across reloads and conversation switches.

Do not duplicate activity events during continuation or replay.

## 10. Composer and telemetry ideas

These ideas were discussed previously. Their exact scope and implementation priority remain open.

### Composer

- Resizable composer.
- Prevent composer scrolling from overlapping the bottom control bar.
- Preserve agent selection and existing controls.
- Support practical editing of Markdown prompts.
- Render pasted Markdown appropriately when submitted.
- Keep the composer independent of the scrolling conversation viewport.

### Progress visualization

Previously requested an SVG progress visualization behind or within the chat entry area.

Use actual prefill progress for progress presentation and appropriate stall detection.

The conversation status and composer visualization should consume the same authoritative telemetry rather than maintain independent interpretations.

### Dashboard concept

A more capable resizable composer/telemetry dashboard has been discussed, potentially including:

- Context utilization history.
- Approximately 30 minutes of recent telemetry history.
- Inference throughput history.
- Prefill progress.
- Cache reuse information.
- Relevant project statistics.

These are design candidates, not established mandatory requirements for the initial renderer replacement.

Avoid turning the composer into a cluttered control panel.

### Context information

Distinguish:

- Configured context capacity.
- Provider-confirmed capacity.
- Effective allocation.
- Actual prompt utilization.
- Cached context.
- Physical KV-cache occupancy, when genuinely available.

Do not present estimates as authoritative measurements.

The renderer should consume diagnostics from the context-management and inference subsystems, not calculate competing estimates.

## 11. Conversation data and presentation boundaries

The renderer must not become another conversation storage or context-management system.

Moriarty has durable conversation and evidence infrastructure under development.

Context pruning changes what the model receives. It does not delete historical conversation records or change what actually occurred.

The visual conversation must remain consistent with durable history even when model context is compacted.

User requests, tool observations, execution outcomes and source evidence must not be reconstructed from incidental presentation strings.

We should investigate:

- A stable chronological conversation event model.
- Stable identities for messages, reasoning rounds and tool activities.
- Explicit active versus completed lifecycle states.
- Derived presentation state.
- Persisted versus transient UI state.
- Incremental history loading.
- Replay and restoration without duplicate activities.
- Efficient access to large retained tool results.
- Loading detailed content only when requested or visible.

Recent work moved conversation history out of VS Code globalState because very large serialized state and broadcasts contributed to memory exhaustion and crashes.

A future incremental project-scoped history store has been discussed.

The replacement renderer must not require copying or broadcasting the entire conversation on every token or small state change.

Do not reopen the durable evidence and context-management architecture as part of this design unless a specific integration requirement demands discussion.

## 12. Rendering and scrolling architecture research

No rendering framework or virtualization strategy has yet been selected for the replacement.

The existing React implementation uses Virtuoso and has accumulated additional mechanisms involving:

- Direct scrollTop updates.
- Index-based scrolling.
- ResizeObserver.
- MutationObserver.
- Animation-frame containment checks.
- React effects and layout effects.
- Browser-native scroll anchoring.
- Collapse anchoring.
- Dynamic spacers.
- Nested scroll containers.

These mechanisms may interact in ways that produce oscillation and unpredictable movement.

The precise root cause of every observed defect is not yet established.

Research the alternatives rather than assume that any particular existing library is inherently defective.

### Architectural questions

- Should we retain React for the conversation renderer?
- Is Virtuoso appropriate for our required behaviour?
- Would a simpler purpose-built virtualizer be preferable?
- Could ordinary DOM layout with lazy historical rendering satisfy our needs?
- How should active content and completed history be rendered differently?
- Can stable completed content avoid unnecessary rerendering?
- How should dynamic-height rows be measured and cached?
- How do we preserve anchors during history insertion, removal, expansion and collapse?
- How do we avoid browser scroll anchoring competing with application anchoring?
- How do we render streaming Markdown without repeatedly destabilizing completed content?
- How should incomplete Markdown syntax be handled?
- Can incoming updates be batched without making the interface appear sluggish?
- How can an outer viewport controller and independent nested-panel controllers cooperate without feedback loops?
- How should resize events, font changes and zoom affect geometry?
- What happens when the viewport is too small to satisfy all ordinary containment requirements?

### Candidate architectural separation

Investigate separate ownership of:

1. Conversation and operation state.
2. Conversation event projection into presentation items.
3. Incremental content rendering.
4. Layout and geometry measurement.
5. Outer viewport positioning.
6. Independent internal panel scrolling.
7. User interaction and presentation state.
8. Telemetry presentation.

There must be exactly one authoritative mechanism responsible for programmatic outer conversation positioning.

This does not mean every responsibility requires a separate class or subsystem. Avoid unnecessary abstractions.

## 13. Performance requirements

Moriarty conversations are not ordinary short chatbot exchanges.

An autonomous coding task can generate hundreds or thousands of tool calls, lengthy reasoning, substantial source reads and very large retained results.

The renderer must support:

- Long-running inference.
- Large accumulated conversation histories.
- Large tool results.
- Frequent streaming updates.
- Multiple activities within a single inference response.
- Repeated expansion and collapse.
- History navigation during active inference.
- Extended operation without excessive memory accumulation.

Investigate measurable budgets for:

- DOM element count.
- Memory consumption.
- Layout calculations.
- Render frequency.
- Streaming update latency.
- Scroll displacement.
- History loading latency.

Do not invent acceptance thresholds before investigating realistic workloads.

Avoid reparsing, serializing or rerendering the complete conversation whenever a single token arrives.

## 14. Visual verification strategy

Previous standalone tests repeatedly reported success while actual visual behaviour remained defective.

The replacement requires real rendering verification.

### Standalone testbed candidate

Build a test environment capable of exercising the actual proposed renderer without requiring a live inference server.

It should eventually support:

- Replay of recorded Moriarty conversations.
- Configurable token streaming speeds.
- Long reasoning sequences.
- Native tool-call preparation.
- Multiple tool calls.
- Very large tool outputs.
- Managed commands that remain running.
- Reasoning and tool activity collapse.
- Pausing and continuing.
- Manual scroll interactions.
- Conversation restoration.
- Viewport resizing.
- Large history stress tests.

The replay environment should reproduce the actual component and event paths intended for production, not a simplified unrelated implementation.

### Geometry verification

Measure actual rendered geometry over the entire activity sequence.

Verify:

- Stationary existing content when no displacement is necessary.
- Continuous containment of the live operation status during automatic following.
- Stable external reasoning-panel geometry after reaching its configured bound.
- No unintended repeated scroll-direction reversals.
- No visible intermediate collapse jumps.
- Preservation of manual history position.
- Correct resumption of automatic following.

Final settled geometry is insufficient.

Tests should observe the frames the user actually sees.

Instrumentation may help identify the origin of each scroll adjustment, but diagnostic mechanisms must not themselves become competing layout controllers.

### Acceptance

Combine:

- Deterministic state-transition tests.
- Real-browser geometry tests.
- Actual VS Code webview integration tests.
- Performance and memory stress tests.
- Maintainer visual acceptance.

If real rendered verification cannot be performed, report that limitation rather than declaring visual correctness established.

## 15. Related work and deferred ideas

The following historical items should be remembered but not automatically included in this replacement's implementation scope:

- Configurable notifications for completion, failure, pause, approval requirements and step-limit exhaustion.
- User-defined notification commands.
- Functional agent tool picker with actual tool selection and persistence, required before Moriarty 1.0.
- Evidence and context-management inspection interfaces.
- Full Auto approval configuration.
- Incremental project-scoped conversation storage.
- Independent Overseer verification.
- Eventual integration of Moriarty into Strata's standalone chat interface.
- Eventual migration towards ALICE and its intended C++ architecture.
- LCARS-inspired presentation for ALICE.

We should consider integration boundaries that do not obstruct these future developments, without attempting to implement them now.

## 16. How to proceed in this fresh conversation

First review this synopsis and identify unclear or potentially conflicting requirements.

Then work through the conversation replacement design collaboratively, beginning with observable viewport behaviour and the conversation lifecycle model.

Research current rendering, virtualization, streaming Markdown and browser scrolling approaches where useful.

Do not immediately produce an implementation assignment.

Do not treat proposed architecture, branch names, numerical defaults or deferred ideas as finalized decisions.

Maintain a distinction between:

- Established user requirements.
- Observed defects.
- Existing functionality to preserve.
- Candidate design decisions.
- Deferred enhancements.
- Questions requiring further discussion.

The goal is to produce a coherent, maintainable conversation renderer that behaves predictably throughout long autonomous agent sessions.

We are replacing the accumulated patchwork, not reproducing it with a new collection of hooks.