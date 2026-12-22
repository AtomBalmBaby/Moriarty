# Mission 12 — Verification and comparative measurements

Isolated verification against the Mission 12 session database with 3,678 committed
records (isolated storage roots: the pre-correction measurement used
  `/tmp/m12-storage`; the corrected measurement used a fresh isolated copy
  `/tmp/m12-fresh`; the operator's databases, provider configuration and
  credentials are never touched). Both measurements run the real browser code
  (protocol.js and the conversation widget) against a real running engine over
  the real WebSocket transport, on the isolated port 1799.

Methodology note: the "before" measurement exercises the pre-correction engine
binary and the preserved pre-correction interface scripts (copy taken before the
correction), with the pre-correction orchestrator's actual polling intervals
encoded (history every 1200 ms, NOW every 800 ms, agent status every 1500 ms,
context every 2000 ms). The "after" measurement exercises the corrected engine
binary and the corrected interface scripts with the notification-driven lifecycle.

## Comparative table

| Metric | Before | After |
|---|---|---|
| Idle requests per minute | 610.9 | 0 |
| Idle state machine retirements per minute | 446.9 | ~1.0 |
| Idle network traffic (outbound frames/min) | 610.9 | 0 |
| Idle network traffic (inbound frames/min) | 694.8 | 227.0 (engine-published diagnostic records; engine-initiated pushes, not requests) |
| Initial history loading time (whole history presented) | 2510 ms | 2539 ms |
| Time to first record presented | 2510 ms (nothing presented before completion) | 200 ms |
| Incremental record delivery latency | n/a (full-history re-retrieval every 1200 ms) | 151 ms |

The before idle operation mix (60 s window): session.history 484 invocations
(whole paginated history re-retrieved ~15 windows per poll), session.now 74,
session.agent.status 39, session.context 29. Each polled capability operation
creates a SessionOperationExecution state machine that is admitted and retired —
the established source of the observed retirement churn.

The after idle operation performs no repeated retrieval: zero requests. The only
inbound traffic is the engine's own published diagnostic records, which are
engine-initiated state publication, excluded from the idle-activity objective.

## Observability established

- The churn source was established by measurement, not assumption: browser
  polling of the session capability, each poll re-retrieving the whole paginated
  history, each operation creating and retiring a SessionOperationExecution
  state machine.
- The diagnostic record contract now carries invocation activity: originating
  participant, capability namespace and operation, invocation frequency
  (invokedCount), outstanding protocol requests (outstandingCount) and operation
  lifecycle (lastLifecycle). Verified live: `browser-1 · session.agent.submit ·
  invoked: 1 · outstanding: 0 · settled`.
- Diagnostic transitions are not suppressed and no counter is manipulated; the
  retirement reduction is the removal of the polling, not an accounting change.

## Acceptance demonstrations

All seven demonstrations were run against the isolated engine instance and passed:

1. Complete retrieval without missing or duplicate records — 3710 records
   presented in 2558 ms; all 3678 seeded records present exactly once;
   originating chronology sorted.
2. Visible loading progress during retrieval — progress was presented while
   retrieval was underway.
3. Correct session switching during retrieval — 20 records of the switched
   session; superseded windows discarded.
4. Incremental record delivery following an engine commit — delivered in
   147 ms after acknowledgement.
5. Correct synchronization following interrupted retrieval and reconnection —
   3713 records; all 3678 seeded records present exactly once.
6. Independent responsiveness of dashboard loads — NOW, agent status, context
   and TODOs settled while history retrieval was underway.
7. Multiple connected participants both receive the notifications — both
   participants received the committed-change notification.

## Suite results

- Engine build: exit 0 with `-Werror`.
- Full native CTest: exit 0, 273/273 passed — run three times: before the
  diagnostic observability extension, after it, and finally against the fully
  corrected binary.
- Web suite (`npm run test:web`): exit 0, 90/90 passed — re-run against the
  final corrected interface scripts.