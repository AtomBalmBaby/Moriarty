# Mission 13.2 — Mission Commander: Continuation Foundation

Mission 13.1 is suspended due to recurring premature termination of autonomous
execution. Its session, history, backlog and working-tree changes are preserved
untouched; this mission does not resume or complete it.

This document records the Mission Commander continuation foundation implemented
on the current stable native engine architecture, the TODO-subsystem assessment
required by the addendum, the defects found and corrected, the capabilities and
defects reported separately, and the remaining limitations.

## 1. Architectural objective

An independent registered **Mission Commander** state machine
(`engine/include/moriarty/engine/mission_commander.h`,
`engine/src/mission_commander.cpp`) evaluates and establishes continuation
obligations. It is the initial foundation for future Overseer functionality.

- Supervisory decision-making is **not** embedded in AgentLoop. The loop remains
  unaware of why an ordinary inference delivery obligation was established.
- The Commander reuses the existing session, notification and execution
  infrastructure. It creates no separate inference execution path and never
  invokes inference directly.
- It is registered through the existing state machine infrastructure
  (`ThreadedRegistry`, like the AgentLoop) and observes the authoritative
  session records through the existing persistence boundary using the same
  submission pattern the agentic loop uses.

States: `OBSERVE` (persisted setting, authoritative history, event-driven task
observations), `EVALUATE` (continuation decision), `ESTABLISH` (commit the
supervisor obligation and observe its commitment), `SHUTDOWN`/`FINISHED`.

### Single continuation authority

One supervisory mechanism handles three distinct inputs:

1. **Model-requested continuation** — the model states its disposition through
   the compact `mission.disposition` capability. For `continue`, the obligation
   is fulfilled through the ordinary tool-result delivery path: the disposition
   tool result is ordinary eligible information the AgentLoop arranges into the
   one outgoing queue. No duplicate obligation is established and no second
   execution path exists.
2. **Automatic continuation** — when the session's Auto-continue setting is
   enabled, the Commander observes authoritative inference settlement, execution
   state and outstanding obligations, and may establish a continuation
   obligation following an otherwise terminal response when further work is
   warranted.
3. **Explicit operator continuation requests** — `session.agent.continue`,
   established through the same authoritative boundary.

### The continuation obligation

The resulting delivery obligation is a committed supervisor record: an existing
`mission_instruction` whose role is `supervisor` and whose payload carries its
provenance (`mission-commander`, cause, obligation identity). It is
distinguishable from genuine operator messages and never fabricates user
authorship. AgentLoop observes it as ordinary eligible information and arranges
its delivery through the one outgoing inference queue. The obligation identity
carries the instance's own tag, so an identity is never reused across
Commander recreations.

## 2. Model-requested continuation

The model-facing capability is one compact operation:

- `mission.disposition` with `disposition` ∈ {`continue`, `complete`,
  `await_operator`} and an optional `reason`.

The capability never invokes inference. The Commander interprets the committed
disposition from the authoritative records (the tool result of the disposition
invocation) and fulfills the request:

- `continue` — continuation proceeds through the ordinary delivery path; the
  non-progress counter is reset (the model explicitly stated further work).
- `complete` — the mission is explicitly complete; automatic continuation is
  never established afterwards.
- `await_operator` — automatic continuation is withheld until the operator
  responds; an operator direction ends the awaiting state.

An invalid disposition is refused with its real reason; an unestablished
Commander is reported as absence, never accommodated.

## 3. Automatic continuation

- **Session-specific Auto-continue setting**, owned by the engine session:
  persisted in the session's durable `session_metadata` (key `auto_continue`),
  independently configurable per session, applied without an engine restart,
  reflected in every interface observing the session, and surviving restarts.
- Decisions are conservative and deterministic: explicit model disposition and
  established session/task state decide. **Particular phrases in assistant
  responses never decide continuation or completion.** The termination condition
  is the authoritative settlement fact: a successful inference settlement that
  carried no tool invocations.
- For an ambiguous terminal response during an unfinished mission, a bounded
  supervisory continuation requests the model to either continue the outstanding
  work or state an explicit mission disposition through `mission.disposition`.
- Automatic continuation never continues indefinitely on ambiguity: when the
  configured safety bound (default 3 consecutive unsuccessful attempts) is
  reached without demonstrated progress, automatic continuation **suspends
  with a clear diagnostic reason**.

### Execution constraints

Continuation respects: operator pause (establishment deferred, honoured on
resume), cancel and stop (stop refuses establishment outright), explicit
mission completion, pending operator decisions or approvals (withheld results),
outstanding inference requests (queue and NOW gating), outstanding tool
invocations and result-delivery obligations, repeated unsuccessful continuation
attempts, and lack of demonstrated progress. Duplicate continuation obligations
and simultaneous inference requests for the same autonomous agent loop are
prevented (one outstanding obligation at a time; no establishment while a
request is outstanding).

Disabling Auto-continue prevents unattended supervisory continuation without
interfering with ordinary tool execution and result delivery (verified: the
ordinary tool cycle completes untouched).

## 4. Demonstrated progress

The supervisory non-progress counter is reset **only** when meaningful progress
is established:

- a complete tool invocation committed by the model (actual work performed),
- an explicit model disposition (`continue`, `complete`, `await_operator`),
- an operator direction (a user message carrying no inference request identity).

It is **not** reset merely because another inference request completed, and
**arbitrary TODO mutations alone are never demonstrated progress** (the
Commander observes task transitions as diagnostics but does not reset the
counter for them).

## 5. Ambiguous mission disposition

An ambiguous terminal response (settled without tool invocations, mission not
explicitly complete) is handled by a bounded supervisory continuation whose
instruction text asks the model to continue the work or state an explicit
disposition. Each such attempt is counted; when the obligation settles without
demonstrated progress since its establishment, the attempt count rises. At the
safety bound, automatic continuation suspends with the diagnostic reason
recorded in the Commander status and published as a notification. The model
regains control through `mission.disposition`; an operator may also continue
explicitly or stop the loop.

## 6. Operator interface

- **Auto-continue checkbox** in the existing Agent Controls widget
  (`engine/web/js/widgets/agent.js`). It reflects the setting the engine
  reports, issues `session.agent.auto_continue` when changed, and stays
  disabled when no Commander is established (absence is reported, never
  invented).
- **Supervisor state** is presented concisely: the setting and its persistence,
  mission-complete / awaiting-operator state, unsuccessful attempts, the
  outstanding obligation identity, the suspension reason, the last refusal, the
  last decision with its provenance, and the outstanding task count.
- **Event-driven notification**: supervisor state occurrences are published to
  connected participants on the existing notification infrastructure as the
  `mission.commander` topic; the browser subscribes and refreshes incrementally.
  No polling exists. Task observations use the existing committed-change
  notification (the `session_todos` category) through a Consumer subscription.

## 7. Diagnostics

Every Commander decision is recorded (bounded collection, newest last) with:

- observed termination condition,
- model disposition, when supplied,
- continuation decision and provenance (model / automatic / operator / session),
- reason for continuation or refusal,
- consecutive unsuccessful continuation attempts,
- established continuation obligation identity,
- supervisory suspension reason.

These records are Commander diagnostics exposed through `session.agent.status`
(`commangerState`) and the Agent Controls widget. They are **never** model-facing
conversation content and are never session records.

## 8. TODO subsystem assessment (addendum)

Assessed before relying on TODO state, through the existing implementation only:

| Concern | Finding |
|---|---|
| Persistent task representation | `session_todos` table, session-scoped, durable through the existing SQLite boundary. Survives restarts. |
| Model-facing TODO capabilities | `session.todo.add`, `session.todo.list`, `session.todo.update` registered through the universal capability contract; model-facing names `session_todo_add`, `session_todo_list`, `session_todo_update`. |
| Supported task lifecycle transitions | `addTodo` commits `pending`; `updateTodoStatus` sets any supplied status. **No validated lifecycle vocabulary** — arbitrary status strings are accepted; `in_progress`/`completed` are conventions, not enforced transitions. No task deletion operation exists. |
| Operator-facing TODO widget | `engine/web/js/widgets/todo.js` presents the session's TODOs; refreshed through the `session.todos` notification. |
| Session isolation | Every query and mutation is scoped by `session_id`; a mutation against another session's TODO is refused. |
| Notification-driven updates | Committed task changes publish through the existing database change notification (`session_todos` category) and the committed-change bridge (`session.todos`). |
| Persistence and restart recovery | Durable table; `listTodos` recovers committed tasks after restart. |
| Relationship between tasks and mission completion | **None is enforced.** TODO state does not gate mission completion; completion is established only by the model's explicit disposition. The Commander reports the outstanding task count as supervisory context; task mutations alone are never continuation progress. |

**Defect found and corrected (required by the addendum):** model-issued
`session_todo_add` / `session_todo_update` were refused with
`INVALID_ARGUMENT: missing required parameter: sessionId`. The operations
declared `sessionId` as a required argument, but a model-originated invocation
carries the session identity through the serving tool worker's request
(`request.sessionId`), not as an argument. Corrected minimally: the `sessionId`
parameter of the three TODO operations is now optional, and the session
capability falls back to the request-provided session identity when the argument
is absent (the argument remains authoritative when supplied; operator
invocations are unchanged). Verified end-to-end: the model creates a task,
transitions it to `in_progress`, completes it; the task is persisted in the
selected session and the Commander observes the transitions as diagnostics.

No parallel task database or task manager was introduced.

## 9. Other defects found and corrected during this mission

- `NativeMissionCapability` read the session identity from arguments instead of
  the request-provided origin; corrected to `request.sessionId` (argument kept
  as fallback).
- The session metadata upsert SQL was concatenated without separating tokens
  (`SETVALUE`), making every write fail; corrected with explicit spacing.

## 10. Capabilities and defects reported separately (not fixed — out of scope)

Reported, not corrected, to avoid expanding this assignment:

- **Same sessionId-source class in other session operations**: `session.history`,
  `session.now`, `session.context`, `session.rebuild`, `session.promote`,
  `session.optimize`, `session.handoff.*`, `session.execution.record`,
  `session.repetition`, `session.handoffs.list` still declare `sessionId` as a
  required argument, so model-originated invocations of those operations are
  refused for the same reason the TODO operations were. Correcting them all is
  a broader change requiring operator authorization.
- **TODO lifecycle vocabulary is unvalidated**: any status string is accepted;
  there is no enforced `pending → in_progress → completed` transition, no
  deletion, and no linkage between task completion and mission completion.
- **TODO state is supervisory context only**: the Commander reports the
  outstanding task count but never decides continuation or completion from it.

## 11. Verification

Focused native checks (`engine/tests/mission_commander_test.cpp`, registered in
`engine/CMakeLists.txt`; all 12 pass):

- `commander-premature-termination` — reproduces the Mission 13.1 failure with
  a scripted provider: the model requests and consumes tool results, then
  returns a successful terminal response without tool calls while mission work
  remains outstanding; the Commander establishes a continuation obligation and
  resumes progression without an operator message; the model then completes
  explicitly. Exactly one obligation, supervisor role, automatic provenance,
  one establishment notification, no duplicate delivery, no inference churn.
- `commander-self-continuation` — explicit model continuation through the
  ordinary delivery path; no duplicate obligation.
- `commander-mission-complete` — explicit completion; no automatic continuation
  afterwards; refusal reason recorded.
- `commander-await-operator` — awaiting operator input withholds automatic
  continuation; the operator's direction resumes progression.
- `commander-auto-continue-disabled` — no unattended continuation; ordinary tool
  execution untouched; refusal reason reported.
- `commander-operator-continue-pause` — establishment deferred while paused,
  honoured on resume; stop refuses establishment with its reason (read from the
  durable diagnostic records).
- `commander-outstanding-request` — no simultaneous obligation for an outstanding
  request; established after it settles.
- `commander-repeated-termination` — bounded suspension at the safety bound
  after three unsuccessful attempts; no churn after suspension.
- `commander-two-sessions` — independent settings and decisions per session;
  dedicated fixture servers so scripted responses never land on another
  session's connection.
- `commander-restart-recovery` — the persisted setting survives the restart;
  progression resumes without an operator message.
- `commander-task-observation` — the model-issued TODO lifecycle is persisted and
  observed by the Commander; task mutations alone establish no obligation.
- `commander-disposition-validation` — invalid disposition refused; valid
  disposition accepted and echoed; unestablished Commander reported as absence.

Regression: the full native suite passes (ctest, 285 tests, exit 0 — two
consecutive clean runs; one intermediate run exited 8 and did not reproduce),
and the full web suite passes (`npm run test:web`, exit 0), including the
focused `agent_auto_continue_test.mjs`.

## 12. Remaining limitations

- The Commander observes authoritative records and the loop's published state;
  it does not monitor another state machine's internal execution state.
- Continuation decisions are deterministic and conservative: they rest on
  settlement facts, explicit dispositions, task state and operator directions.
  No semantic judgement of assistant response content is performed.
- The safety bound is a fixed configured value (default 3); it is not adaptive.
- Supervisor obligations are in-memory observations plus durable records; a
  restart re-observes the authoritative history and may re-establish an
  outstanding continuation (verified behaviour), which is intentional recovery.
- The full Overseer, comprehensive task management, provider transaction archive
  and sequential-thinking subsystem are deliberately not implemented here.

## 13. Status

Implemented, verified, and **operator-accepted**: Mission 13 operator
acceptance is complete and the checkpoint commit tagged
`mission-13-accepted` records it. Mission 13.1 was not resumed.