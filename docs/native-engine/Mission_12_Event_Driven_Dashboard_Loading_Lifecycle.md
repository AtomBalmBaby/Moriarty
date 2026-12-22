# Mission 12 — Event-driven dashboard and loading lifecycle

**Subproject:** `engine/` (native engine web interface)
**Branch:** `feature/native-engine`
**Status:** implemented, verified against the isolated Mission 12 database with
3,678 committed records, and operator-accepted (§5). The accepted implementation
and this documentation are committed and tagged as the Mission 12 checkpoint
(`mission-12-accepted`); committed records, frame bounds and all prior Mission 12
work are preserved.

This mission makes the browser dashboard a **subscriber to authoritative engine
state, not an interrogator of engine state**, and gives every widget the standard
loading lifecycle. It also establishes the design requirement below for all future
widgets.

## 1. What was established

### The subscriber lifecycle (design requirement for all future widgets)

Every widget follows one lifecycle, using only the existing notification
subsystem, the universal protocol and the state machine infrastructure. No
parallel event bus, alternative state authority or redundant subscription
infrastructure exists:

1. **Authoritative initial snapshot.** On selection or reconnection the widget
   retrieves the authoritative information through the existing capability
   contract (bounded windows for history).
2. **Subscribe to relevant state changes.** The engine publishes committed-change
   indications and activity occurrences as protocol `Notify` notifications to
   every connected participant. The widget listens for the topic relevant to it.
3. **Receive incremental notifications.** An indication drives the widget's own
   incremental retrieval — never a repeated full retrieval.
4. **Update the presentation accordingly.** Presentation is reconciled against
   authoritative information; committed records are never altered.
5. **Reconcile missed information upon reconnection.** Reconnection re-reads
   authoritative engine state; history retrieves records missed since the last
   confirmed commit sequence when the presentation has settled completely, and
   the whole history otherwise.

Increasing polling intervals was never an acceptable substitute: the repeated
full-history polling was removed entirely, not slowed.

### Notification sources (the table from the mission addendum)

| Widget | Notification source |
|---|---|
| WAS | `session.records` — committed session record changes |
| NOW | `session.activity` — activity started, updated or settled |
| FlexTool | Selected evolving subject changes are local; committed content follows WAS records |
| Context | `session.context` — projection or accounting changes |
| Agent controls | `session.activity` and `session.records` — agent state changes |
| TODO | `session.todos` — task changes |
| Sessions | `sessions.changed` — session state changes |
| Projects | `projects.changed` — project registry changes |
| Diagnostics | The existing diagnostic stream subscription (engine-published records) |

### Engine-side additions (existing infrastructure, reused)

- `ProtocolContext::broadcastNotify(topic, content)` — publishes one protocol
  `Notify` occurrence to every ready connected session through each session's
  bounded outbound storage. Production never waits for a consumer; overflow drops
  the oldest and counts it.
- `SessionCommitNotifier` — an ordinary registered state machine that consumes the
  existing `ChangeDispatcher` indications for the session's durable categories
  (`session_records`, `session_todos`, `context_projections`, `sessions`,
  `projects`) and publishes at most one occurrence per changed category per
  drained batch. An indication is a hint, never authoritative information.
- `ActivityNotifier` — an ordinary registered state machine that consumes NOW
  activity occurrences published by `NowTracker` producers (activity started,
  updated or settled) and publishes at most one occurrence per session per drained
  batch on its own state-owned cadence. Occurrences are bounded; overflow drops
  the oldest and counts it.
- `session.history` window responses report `total` — the committed count the
  retrieval filter matches, counted from the store. A count that could not be
  observed is absent rather than an invented zero.

### Browser-side additions

- `loading-overlay.js` — the reusable widget loading overlay. It is confined to
  the widget's own panel, distinguishes loading, empty, unavailable and failed
  states, states determinate progress only from reported information
  (`2,207 of 3,678 records` with a bar and percentage), presents indeterminate
  progress when no total is reported, and never conceals a failed or unsettled
  protocol request. It preserves dashboard responsiveness and the widget's
  dragging and resizing.
- `conversation.js` — the corrected WAS lifecycle: windowed retrieval presented
  progressively as each window arrives; a retrieval generation token discards
  superseded retrievals safely so sessions can be switched during retrieval; a
  durable commit-sequence cursor drives incremental retrieval; originating-time
  chronology is preserved independently of retrieval order; duplicate identities
  never present twice; retrieval failures are presented explicitly rather than
  leaving the widget loading indefinitely.
- `app.js` — the orchestrator subscribes through the notification topics above
  with per-widget coalescing (an indication during an in-flight refresh is
  retained and honoured when it completes). Session selection loads NOW, agent
  status, context and TODOs independently of history retrieval. The repeated
  polling intervals were removed.
- `composer.js` — the prompt submission acknowledgement is presented immediately
  and independent of history retrieval and rendering; the committed record
  follows through incremental retrieval.
- `diagnostics.js` — the displayed elapsed time advances client-side from the
  reported value and the actual publication instant; no repeated engine request
  is required merely to advance a displayed clock.

## 2. Verification (actual)

- Engine build exit 0 with `-Werror`.
- Full native CTest: **exit 0, 273/273 passed**, including the extended
  `session-history-window-delivery` check asserting the reported total and the
  new `notification-commit-bridge` and `activity-notification-bridge` checks.
- Web suite (`npm run test:web`): **exit 0, 90/90 passed**, including the new
  loading-overlay, composer-acknowledgement, incremental-cursor, chronology and
  failure-presentation checks.
- Isolated verification against the Mission 12 database with 3,678 committed
  records (isolated storage root; the operator's databases are never touched):
  see `docs/native-engine/Mission_12_Verification_Measurements.md` for the
  comparative measurements and the acceptance demonstrations.

## 3. Comparative measurements

See the verification record for the before/after table: idle requests per minute,
idle state machine retirements per minute, idle network traffic, initial history
loading time and incremental record delivery latency.

## 4. Remaining limitations (honest report)

- **Notification delivery is best-effort by design.** The notification subsystem
  is bounded; under overflow the oldest indication is dropped and counted. A
  dropped indication can leave a widget momentarily behind until the next
  indication, a reconnection, or an operator action. Reconnection reconciles
  fully, and correctness never depends on every indication being delivered —
  consumers discover relevant records through their own authoritative retrieval.
- **No live inference in this environment.** Incremental delivery during active
  inference was demonstrated through engine-committed records (`session.agent.submit`
  commits through the engine's own authoritative path). A live provider run
  remains operator acceptance work.
- **NOW between commits.** Activity occurrences are published on NowTracker
  mutations and consolidated per drain batch on the notifier's own cadence; the
  browser refreshes on those notifications. Evolution between notifications is
  presented when the notification arrives, not continuously.
- **Diagnostic churn source.** The pre-correction churn was established as
  browser polling: each polled capability operation creates a
  `SessionOperationExecution` state machine that is admitted and retired, and
  each history poll re-retrieves the whole paginated history. The correction
  removes the polling; legitimate connection maintenance and actual engine
  state changes remain, as the objective excludes them.

## 5. Operator acceptance (recorded)

The operator accepted Mission 12 after live acceptance on the operator's own
system. The actual operator observations, recorded as stated:

- The previously inaccessible large session history now loads successfully.
- Loading progress is visibly presented during the load.
- The actual large-session loading time on the operator's system is approximately
  8 seconds.
- A residual empty loading rectangle remains after completion. This is accepted as
  a minor presentation defect pending further observation; it is recorded in the
  development backlog (§6) and is not corrected in this checkpoint.
- No database repair or historical record modification was required: the
  previously committed records loaded intact.

## 6. Outstanding work — development backlog (recorded, not implemented)

The following items are recorded for future work. None is implemented in this
checkpoint:

- Investigate the residual idle diagnostic traffic of approximately 227 inbound
  frames per minute (engine-published diagnostic records on an idle connection).
- Notification sequence-gap detection and reconciliation during active connections.
- Guaranteed settlement of correlated protocol requests under outbound queue pressure.
- WAS viewport virtualization and on-demand detailed record presentation.
- Residual loading-overlay cleanup (the accepted minor presentation defect above).
- Engine lifecycle performance instrumentation, including tool-result-ready to
  subsequent inference-dispatch latency.

## 7. Out of scope (preserved as future work)

- Native evidence subsystem, native source-editing tool parity, hierarchical
  tool-call conversion, project-aware remote capability routing beyond Mission
  11.8, and unrelated legacy TypeScript repairs remain untouched.

## 8. How to resume in a fresh chat

1. Confirm the working tree on `feature/native-engine`: the Mission 12 acceptance
   checkpoint (`mission-12-accepted`) is the head and the tree is clean.
2. Rebuild and run: `cmake --build engine/build` then `ctest --test-dir engine/build`
   (expect exit 0, 273 tests) and `npm run test:web` (expect exit 0, 90 tests).
3. The measurement and demonstration scripts are under `scripts/mission12/`:
   `seed-mission12-db.mjs`, `loading-measurement.mjs`, `loading-demonstrations.mjs`.
4. Mission 12 is accepted and checkpointed; do not begin the next mission without
   authorization. The outstanding items are the development backlog in §6.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment
variables for that invocation only; do not modify persistent Git identity
configuration. Do not force-push or rewrite history.