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
capabilities identically: every session-originated tool invocation passes the
guard's admission step before execution, whether it is dispatched through a
simple tool worker into the universal capability registry (native or remote) or
into the persistent Bash session worker.

The corrective warning is stated exactly once:

> WARNING: You have performed the same tool call three consecutive times and
> the output has not changed. This redundant invocation was not executed. Try
> a different approach.

### The bounded retrieval

`SessionStore::fetchRecentExecutions` issues one bounded SQL query over the
existing session database (no separate repetition-history database, no
duplicated in-memory execution history, no continuously running detector, no
dedicated monitoring state machine, no per-tool detectors):

- The last invocations of the originating session are selected by their
  committed sequence position, **before** any capability, operation or argument
  comparison — three matching operations separated by unrelated tool executions
  therefore do not constitute three consecutive repetitions.
- Each selected invocation is restricted to one whose correlated committed
  result reports a truthful execution (`succeeded` or `failed`), joined through
  the authoritative correlation identity (a result's parent is its invocation).
  A refusal never counts as an actual execution, so a corrective record is
  never mistaken for an executed tool result when evaluating subsequent
  repetitions.
- Additive index `session_records_parent_lookup (session_id, parent_id)`
  (initialized idempotently with the existing additive session schema) makes
  the correlated-result probe an indexed search. The verified query plan uses
  the sequence index for the bounded inner scan and the parent-lookup index for
  the probe, so retrieval cost does not grow with total session history size.

### The deterministic admission decision

`ToolRepetitionGuard::decide` compares the proposed invocation against all
three preceding invocations using effective operation and normalized argument
identity (canonical compact JSON with lexicographic key order and normalized
numeric form, so key order, spacing and numeric form never create a false
difference), and compares the three committed result contents excluding
incidental execution metadata (timestamps and execution identifiers are not
part of the comparison). Changed arguments or genuinely changed results
interrupt the matching sequence. Fewer than three observed executions never
intercept.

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
notification infrastructure as kind `repetition-intervention`. No additional
supervisory decision is implemented in response. The intervention functions
independently of the Auto-continue setting and of the Mission Commander's
availability: with no registry or no commander the occurrence is not published
anywhere, and the refusal and its delivery still proceed.

## 4. Verification

Focused native checks (`engine/tests/tool_repetition_test.cpp`, registered in
`engine/CMakeLists.txt`; all pass):

- `repetition-admission-query` — three equivalent invocations with three
  equivalent committed results are retrieved chronologically with parsed
  operation, arguments, status and content; the fourth equivalent invocation is
  intercepted; different operation, changed arguments and fewer-than-three
  observations do not intercept.
- `repetition-interleaved-not-triggered` — three matching operations separated
  by an unrelated execution do not trigger the consecutive-repetition guard.
- `repetition-changed-result-prevents-interception` — genuinely changed results
  prevent inappropriate interception.
- `repetition-session-isolation` — repetition state does not leak between
  sessions; each session's own equivalent sequence is evaluated independently.
- `repetition-refused-result-is-not-an-execution` — the corrective record stands
  in the committed history with its correlation intact and is never counted as
  an executed tool result; a retry is still intercepted.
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
  an unrelated execution do not trigger the guard; all calls execute.

Complete native regression suite: `ctest --test-dir engine/build` — 295
entries, 100% passing, exit 0 (63.53 seconds), with all existing Mission
13.1 and 13.2 checks preserved unchanged.

Web suite: `npm run test:web` — 102 tests, exit 0, including the focused
`engine/web/tests/session_clipboard_test.mjs` checks covering latest-response
copying with complete original content, empty-response skipping, large-history
(450-record) transcript retrieval through bounded windows, explicit failure
reporting, the synchronous fallback, menu behaviour and never copying another
session's records.

## 5. Outstanding acceptance issues (observed, not repaired here)

The latest native self-hosting exercise was observed with the following issues.
They are documented as outstanding acceptance issues; no speculative repairs
were attempted within this assignment:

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

Implemented and verified; **stopped for operator acceptance**. Nothing was
committed, tagged or pushed. Mission 13.1 and 13.2 changes are preserved
untouched.