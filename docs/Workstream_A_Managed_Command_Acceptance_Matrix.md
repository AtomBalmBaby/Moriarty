# Workstream A Managed Command Acceptance Matrix

| Requirement | Test | Status |
|---|---|---|
| Persistent cwd and exported shell state | managed-command-engine: persistent shell retains cwd and export | Passing |
| One execution identity per command | engine and batch identity assertions | Passing |
| Independent stdout/stderr | direct transport stream test | Passing |
| Authoritative exit and shell termination | direct transport and explicit exit tests | Passing |
| Engine stdout/stderr output | persistent shell engine test | Passing |
| Lifecycle terminal exactly once | terminal lifecycle race test | Passing |
| Output pagination with byte offsets | output pagination limit test | Passing |
| One/any/all waits | wait supports one any all | Passing |
| Wait timeout distinct | timeout/cancellation wait test | Passing |
| Cancellation isolation | cancelSession and concurrent session tests | Passing |
| Timeout settlement | timeout and wait test | Passing |
| Session reuse | persistent state identity assertion | Passing |
| Concurrent sessions | session concurrency test | Passing |
| Session limits and creation races | concurrent session creation test | Passing |
| Cross-scope rejection | session scope isolation test | Passing |
| Binary invalid UTF-8 and capture limit | capture limit test | Passing |
| Protocol spoof resistance | ordinary MI1 output test | Passing |
| Shell variables, exports, unset and functions | persistent shell state test | Passing |
| Cwd in a different directory | persistent shell state test | Passing |
| Explicit shell exit | explicit exit and direct transport tests | Passing |
| Batch ordered stop behavior | batch suite | Passing |
| Process cleanup | timeout/cancel isolation tests | Passing |
| Cleanup state propagation | engine status cleanupState verified/unresolved tests | Passing |
| Capture helper verification | successful EOF, nonzero, signal, deadline and truncation cases | Passing |
| Session suite natural termination | all session fixtures close owned managers/transports | Passing |
| cancelSession stale-state protection | close/reset/failed/replacement cancellation barriers | Passing |
| Authoritative transport settlement (private race) | private competing settlement and dispatch-boundary barrier test | Passing |
| Public cancellation lifecycle | real public dispatch/cancel/close/reuse barrier tests | Passing |
| Capture helper sibling cleanup | nonzero/signal/active/deadline sibling cleanup verification | Passing |
| Foreground cancellation reuse | explicit cancel and timeout foreground READY-boundary reuse tests | Passing |
| Reuse boundary notification completeness | READY/DONE ordering, missing notifications, shell exit and deadline cases | Passing |
| Process identity cleanup verification | `/proc` start-ticks and zombie-state verification for owned descendants/root; SIGTERM-ignore foreground/background and close cases | Passing |
| Process identity observation outcomes | absent, running, zombie, PID-reused, inaccessible and malformed observations; explicit deadline outcomes | Passing |
| Close cleanup settlement | close verifies descendants/root before lost settlement and reports cleanupState verified/unresolved accurately | Passing |
| Default implicit session reuse | ordinary create reuses one exact-scope implicit session | Passing |
| Per-conversation session limit | active sessions scoped by project/conversation/owner/security context enforce maxSessionsPerConversation | Passing |
| Per-project session limit | active sessions scoped by projectId enforce maxSessionsPerProject | Passing |
| Concurrent global session limit | active sessions across all projects enforce maxConcurrentSessions | Passing |
| Experimental concurrency opt-in | allowExperimentalConcurrency requires experimentalConcurrency and creates independent sessions | Passing |
| Concurrent/failed lifecycle admission | serialized global admission, initializing reservations, failed/closing release capacity, reset replacement no extra count | Passing |
| Closing-session capacity retention | close retains capacity until transport close boundary; close failure retains failed-lifecycle capacity | Passing |
| Close/reset race protection | competing reset/close barrier test prevents replacement transport resurrection | Passing |
| Unresolved close and reset cleanup | repeated close and reset unresolved cleanup retain failed-lifecycle ownership and capacity | Passing |
| Retained unresolved cleanup obligations | repeated close re-verifies unresolved descendants/capture helpers; concurrent close shares one cleanup operation; successful re-verification permits capacity release | Passing |
| Practical Unicode pipeline workload | multiline/pipeline/Unicode/no-newline/no-output/nonzero reused-session test | Passing |
| 100-command reused-session workload | 100 sequential commands preserve session identity, exact stdout and bounded FIFO tracking | Passing |

## Frozen Contract and Audit Notes

- Shared contract diff from the original `run-command` revision: only `EngineExecutionRecord.cleanupState?: "verified" \| "unresolved"` was added. This property was provisionally authorized for Workstream A. No other shared contract fields or interfaces changed.
- Internal transport additions such as `reuseEstablished` are not part of the frozen shared contract.
- Session lifecycle logical availability and physical transport ownership are separate: closing retains capacity until cleanup, failed close retains physical ownership, and successful close releases capacity.

## Deferred or Incomplete Work

- Evidence persistence, durable evidence finalization and notification delivery remain Workstream B dependencies.
- Detached/reparented descendants outside discoverable shell ancestry and `/proc` observation-to-signal PID races remain documented Linux limitations.
- PTY/TTY behavior is not modeled.
- Batch admission failure without a resolvable session has no evidence record contract; batch command/nonzero/timeout stop behavior is verified, while synthetic-session failure reporting remains unresolved.
- Background and foreground execution share the persistent transport; host wait/continuation behavior is implemented, but dedicated background scheduling/evidence presentation is not fully verified.

## Evidence Metadata Note

- `test-results/session-limits-before-20261201T000000Z-1/result.txt` and `test-results/session-limits-after-20261201T010000Z-1/result.txt` contain hardcoded timestamps. Those timestamps are not actual invocation timestamps and must not be treated as evidence of when the runs occurred.
- `test-results/lifecycle-before-20261201T230400Z-1/result.txt` also contains a hardcoded timestamp and is not authoritative pre-correction evidence.

## Known Limits

- Linux is fully supported; other platforms are intentionally unsupported.
- Detached descendants may outlive foreground ownership and are conservatively unresolved.
- PTY/TTY behavior is not modeled.
- Evidence persistence and notification delivery belong to Workstream B.
- Host/proc process identity verification is Linux `/proc` start-ticks based.
- Cleanup verification covers descendants discoverable under the persistent-shell process at cancellation/close time; reparented descendants or descendants that escape their process group may be outside Linux `/proc` ownership discovery.
- `/proc` access failure or PID identity changes are reported unresolved or conservatively resolved only when the owned identity is gone or replaced, never as proof from signal delivery alone.
- Identity observation and PID-based signalling remain subject to the Linux `/proc` identity-observation-to-SIGKILL race; PID reuse is rejected only when a fresh observation differs from the recorded start tick.

## Final Integration Readiness

- **Verified engine functionality:** persistent shell reuse, independent execution identity, independent stdout/stderr capture, bounded capture, waits, cancellation/timeout, authoritative settlement, lifecycle exactly-once behavior, batch stop behavior, session limit scopes/admission, close/reset lifecycle accounting and Linux process identity verification are implemented and covered by owned suites.
- **Remaining architectural limitations:** escaped/reparented descendants, `/proc` availability and the identity-observation-to-SIGKILL race are not fully containable; complete process-tree containment is not claimed.
- **Deferred to Workstream B:** durable evidence persistence, evidence finalization and notification delivery.
- **Stage 7 requirements:** cross-subsystem integration, UI presentation, provider/tool hosting integration and broader deployment qualification remain outside Workstream A.
- **Unresolved material defects:** none established within the implemented and tested Workstream A scope. Batch admission failure with no resolvable session and dedicated background scheduler semantics remain incompletely verified and should not be represented as fully complete.
- **Recommendation:** ready for integration at the run-command-engine boundary, with the stated limitations and Workstream B/Stage 7 boundaries made explicit.

## Workstream B/Stage 7 Integration Handoff

- Engine construction: `ManagedExecutionEngine` owns its `ExecutionRegistry`, session manager and lifecycle waiters; callers receive construction via `ManagedExecutionEngine({ config, sessions? })`.
- Session lifecycle: session manager exposes create/list/get/reset/close and retains `closing`/`failed` ownership state separately from logical availability.
- Dispatch and output: transport dispatch creates independent stdout/stderr capture files and bounded chunk records; `readOutput` advances byte cursors and `wait` satisfies on authoritative terminal state.
- Lifecycle subscriptions: terminal events are emitted once through `ExecutionRegistry`; Workstream B may subscribe without changing engine settlement.
- Cleanup: close returns internal verified/unresolved cleanup; unresolved state retains session ownership and capacity until repeated close re-verifies descendants/helpers/root.
- Known integration assumptions: Linux `/proc` identity limits, reparented descendants, Workstream B evidence persistence and Stage 7 UI/provider orchestration remain outside this implementation.
