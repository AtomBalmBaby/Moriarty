# Session Clipboard Control and Tool Repetition Intervention

This assignment implements two priority usability and execution reliability
improvements on the current stable native engine architecture, preserving all
existing Mission 13.1 and 13.2 changes. Nothing was committed, tagged or pushed;
the work stops for operator acceptance.

## 1. Session clipboard control (Sessions widget)

`engine/web/js/widgets/sessions.js` adds a compact clipboard control to every
session list item: one clipboard icon with a small action menu offering two
actions:

- **Copy latest response** — the most recent non-empty committed assistant
  response, including its complete original content. The retrieval filters by
  the committed record kind `assistant_response`, so inference settlement
  records (`event`), empty assistant responses and tool-call metadata are never
  mistaken for assistant response content. The scan walks back through bounded
  history windows from the end of the committed assistant responses until a
  non-empty one is located; reaching the scan bound without locating one is
  reported as absence, never invented.
- **Copy transcript** — the complete committed conversation in chronological
  order, retrieved through successive bounded `session.history` windows. Every
  committed record is retrieved; none is discarded. Each line identifies the
  record meaningfully by its committed sequence position, kind and role; tool
  invocations carry their committed operation and arguments, tool results their
  truthful status, and original content is preserved exactly. The transcript is
  never rendered into the widget.

Requirements honoured:

- Authoritative committed session records only, through the existing
  `session.history` capability contract.
- Works with historical and active sessions and regardless of the current WAS
  scroll position or the conversation widget's rendering state: retrieval goes
  straight to the engine's authoritative history.
- Large histories are supported through the existing bounded retrieval
  (windows with offsets, reported totals and completion facts).
- The control acts on the session identity of the item it was issued from —
  records of another session are never copied, and the currently selected
  session is irrelevant.
- Brief visual confirmation (`copied`) on success; clipboard and retrieval
  failures are reported explicitly with their real reasons.
- The async clipboard API is used when available; a synchronous fallback
  covers contexts without it. A failure of both is reported.

Styling: `engine/web/css/style.css` adds the compact button, menu, action and
confirmation styles. Asset cache versions are bumped in `engine/web/index.html`.

## 2. Tool repetition intervention (ported Twinny repeat guard)

The original Twinny tool loop stops a model that keeps asking for what it
already has: identical calls keyed by name and normalized arguments, counted
against a three-call bound, refused before execution with a corrective message
delivered through the ordinary tool-result path. That established semantics is
ported to the native engine at the common tool-dispatch admission boundary
(`engine/include/moriarty/engine/tool_repetition.h`,
`engine/src/tool_repetition.cpp`), covering native and remotely supplied
capabilities identically, extended to a bounded lookback window: the guard
considers the session's last N actual tool executions and matching executions
need not be consecutive. Every session-originated tool invocation passes the
guard's admission step before execution, whether it is dispatched through a
simple tool worker into the universal capability registry (native or remote) or
into the persistent Bash session worker.

The corrective warning is stated exactly once:

> WARNING: You have performed the same tool call three times within the
> repetition lookback window and the output has not changed. This redundant
> invocation was not executed. Try a different approach.

### The bounded retrieval

`SessionStore::fetchRepetitionWindow` issues one bounded SQL query over the
existing session database (no separate repetition-history database, no
duplicated in-memory execution history, no continuously running detector, no
dedicated monitoring state machine, no per-tool detectors):

- The session's persisted Repetition lookback setting resolves the window
  before the retrieval: the last N actual tool executions are selected, with
  N defaulting to 20 operations and a minimum of 3. The setting is owned by
  the engine session, persisted in the session's durable `session_metadata`
  (key `repetition_lookback`), independently configurable per session and
  applied without an engine restart. Absence stays the default; text that is
  not a whole number stays the default; a value below the minimum is raised
  to the minimum.
- The last invocations of the originating session are selected by their
  committed sequence position, **before** any capability, operation or argument
  comparison — matching executions need not be consecutive: three matching
  operations separated by unrelated tool executions remain observable.
- Each selected invocation is restricted to one whose correlated committed
  result reports a truthful execution (`succeeded` or `failed`), joined
  through the authoritative correlation identity (a result's parent is its
  invocation). A refusal never counts as an actual execution, so a synthetic
  repetition-refusal result is never mistaken for executed tool evidence when
  evaluating subsequent repetitions.
- Additive index `session_records_parent_lookup (session_id, parent_id)`
  (initialized idempotently with the existing additive session schema) makes
  the correlated-result probe an indexed search. The verified query plan uses
  the sequence index for the bounded inner scan and the parent-lookup index for
  the probe, so retrieval cost does not grow with total session history size.

### The deterministic admission decision

`ToolRepetitionGuard::decide` selects, within the retrieved window, the three
most recent executions whose effective operation and canonical argument
identity match the proposal (canonical compact JSON with lexicographic key
order and normalized numeric form, so key order, spacing and numeric form
never create a false difference). They need not be consecutive. The proposal
is intercepted when their three committed result contents are equivalent
excluding incidental execution metadata (timestamps and execution identifiers
are not part of the comparison). Fewer than three matching executions within
the window, or a genuinely changed result among them, never intercept.

### The Repetition lookback setting

The setting is exposed to the operator through the existing Agent Controls
widget (`engine/web/js/widgets/agent.js`): a numeric input labelled
"Repetition lookback", defaulting to 20 operations with a minimum of 3. It
reflects the setting the engine reports through `session.agent.status`
(`repetitionLookback` and `repetitionLookbackPersisted`) and issues
`session.agent.repetition_lookback` when changed. The operation validates the
value (a whole number, at least 3), persists it for the session and applies it
on the next admission observation without an engine restart. When a session's
loop is established the persisted setting is restored onto the guard through
the existing persistence boundary; a setting already held for the session is
never overwritten by the in-flight load. Without an established loop the
setting is reported as absence and the control stays disabled.

### Truthful commitment and delivery

On interception the worker:

- publishes the intervention occurrence for the Mission Commander before
  committing the refusal;
- commits the refused invocation's corrective response through the existing
  WAS persistence as the invocation's correlated tool result, with the truthful
  `refused` status and an intervention marker in its metadata;
- commits no execution record (the invocation never executed);
- delivers the warning to the model through the ordinary tool-result delivery
  path — no pause, suspend, cancel or stop, no second inference cycle, no
  fabricated operator message, and no repetition detection logic inside
  AgentLoop (the loop holds the guard dependency only).

The agent continues normally after receiving the corrective response.

## 3. Mission Commander notification

`ToolRepetitionGuard::publishIntervention` acquires the session's Mission
Commander from the existing registry and calls
`MissionCommander::observeRepetitionIntervention`, which records the occurrence
in the commander's bounded diagnostic records (decision
`repetition-intervention-observed`, provenance `tool-dispatcher`, the invocation
identity, the repetition count, references to the preceding equivalent results,
the intervention reason and a timestamp) and publishes it through the existing
notification infrastructure as kind `repetition-intervention`. In response to
the occurrence the commander establishes a corrective supervisor instruction
through the existing mission_instruction delivery mechanism (Mission 15):

- the instruction is a supervisor-authored record (role `supervisor`, identity
  carrying the commander prefix, payload provenance `repetition-intervention`)
  stating the corrective text `repetitionCorrectiveInstruction` exactly:

  > You are stuck in a repetitive tool execution loop. The results have not
  > changed. Stop repeating these operations. Use the information already
  > obtained and proceed with a different approach to completing your
  > assignment.

- it is committed through the existing session boundary by the commander's own
  state machine and carried by AgentLoop as ordinary eligible information into
  the next eligible inference request alongside the settled tool result: no
  operator message, no terminal assistant response and no separate inference
  request is required;
- it is independent of the Auto-continue setting: it never gates on the setting;
- duplicate notifications are coalesced by the intervention evidence identity
  (operation plus the preceding equivalent invocation identities), so a single
  intervention never generates multiple corrective instructions.

The intervention functions independently of the Mission Commander's
availability: with no registry or no commander the occurrence is not published
anywhere, and the refusal and its delivery still proceed.

## 4. Verification

Focused native checks (`engine/tests/tool_repetition_test.cpp`, registered in
`engine/CMakeLists.txt`; all pass):

- `repetition-admission-query` — three equivalent invocations with three
  equivalent committed results are retrieved chronologically within the
  default window with parsed operation, arguments, status and content; the
  unpersisted setting is reported as the documented default of 20 operations;
  the fourth equivalent invocation is intercepted; different operation,
  changed arguments and fewer-than-three matching executions do not intercept.
- `repetition-lookback-setting` — the persisted setting's resolution (absence
  stays 20, unparseable text stays 20, a value below the minimum is raised to
  3) and the guard's per-session reporting and clamping.
- `repetition-interleaved-matches-triggered` — three matching executions
  separated by an unrelated execution still trigger the guard: matching
  executions need not be consecutive.
- `repetition-alternating-matches-triggered` — an alternating sequence of two
  reads triggers the guard on its three most recent matches.
- `repetition-changed-result-prevents-interception` — genuinely changed results
  prevent inappropriate interception.
- `repetition-expired-window` — matching executions older than the window's
  last N executions have expired out of the evidence and do not trigger;
  widening the window brings them back and triggers.
- `repetition-session-isolation` — repetition state does not leak between
  sessions; each session's own equivalent sequence is evaluated independently.
- `repetition-refused-result-is-not-an-execution` — the synthetic
  repetition-refusal record stands in the committed history with its
  correlation intact and is never counted as executed tool evidence; a retry
  is still intercepted.
- `repetition-worker-native` — the real ToolWorker through the real native
  filesystem capability: three equivalent calls execute with equivalent
  results, the fourth is refused with the corrective warning without execution,
  a different subsequent invocation executes normally, and the Mission
  Commander receives and records the intervention occurrence with session
  identity, invocation identity, capability and operation, repetition count,
  preceding references, reason and timestamp.
- `repetition-worker-remote` — a participant-supplied capability routed through
  the registry's own remote router: the same admission semantics apply; the
  participant executes exactly three invocations and the fourth is never routed.
- `repetition-query-plan` — the exact bounded retrieval's query plan uses the
  parent-lookup index for the correlated-result probe.

End-to-end agent-loop checks (`engine/tests/agent_loop_test.cpp`):

- `agent-loop-tool-repetition-interception` — a scripted model requests one
  tool call four consecutive times; three execute, the fourth is intercepted,
  the corrective warning reaches the model through the ordinary tool-result
  delivery path in the fifth inference request, and the model then settles.
- `agent-loop-tool-repetition-interleaved` — three matching calls separated by
  an unrelated execution still trigger the guard: the fifth matching call is
  intercepted before execution and the model then settles.

Complete native regression suite: `ctest --test-dir engine/build` — 304
entries, 100% passing, exit 0. Focused suites for this revision: the
`repetition-` checks 11/11, the `agent-loop-` checks 28/28, the `session-`
checks 30/30 and the `commander-` checks 13/13, all passing, exit 0.

Mission 15 follow-up verification (this revision): the new checks
`commander-repetition-corrective`, `agent-loop-repetition-corrective-disabled`
and `agent-loop-repetition-corrective-auto-continue` all pass; the
repetition-relevant suite is 17/17 passing, exit 0; the complete native
regression suite `ctest --test-dir engine/build` — 321 entries, exit 0.

Web suite: `npm run test:web` — the focused Agent Controls checks pass,
including the new `engine/web/tests/agent_repetition_lookback_test.mjs`
checks covering the reflected setting, the issued setting operation with the
operator's choice, the never-issued sub-minimum value, the disabled control
without an established loop and no issuance without a session. The five
outstanding web regressions from the overlapping widget changes were
reconciled at the checkpoint: the prefill-progress specialization now claims
only subjects still in the prefill phase (its fixtures state a request whose
prefill statistics are the only reported progress), and the system-events
presentation choice — successful settlement events and metadata-only
responses hidden by default — is enabled explicitly in the tests that assert
their presentation. The complete web suite now passes **124/124, exit 0**.

## 5. Known limitations (observed by the operator; not repaired here)

Mission 13 operator acceptance is complete. The latest native self-hosting
exercise was observed with the following issues. They remain documented as
known limitations; no speculative repairs were attempted within this
assignment, and they are accepted as outstanding:

1. **No visible TODO items.** The exercise produced no visible TODO items in
   the operator interface. The TODO subsystem persists session tasks and the
   TODO widget presents them (Mission 13.2 §8), so the observed absence during
   the exercise remains unexplained and outstanding.
2. **Uncertain automatic continuation behaviour in a restored historical
   session.** After restoring a historical session, automatic continuation
   behaviour was uncertain. Mission 13.2 documents that a restart re-observes
   the authoritative history and may re-establish an outstanding continuation
   as intentional recovery; the observed behaviour in the restored session is
   recorded here as an outstanding acceptance issue rather than diagnosed.
3. **Continued execution after apparent mission completion.** The agent
   continued executing after the mission appeared complete. Completion is
   established only by the model's explicit disposition (Mission 13.2 §3);
   apparent completion without an explicit disposition does not stop
   progression by design, and the observed case is recorded as an outstanding
   acceptance issue.

## 6. Status

Implemented, verified, and **operator-accepted**: the checkpoint commit and the
annotated tag `mission-13-accepted` record this acceptance. Mission 13.1 and
13.2 changes are preserved untouched within it.