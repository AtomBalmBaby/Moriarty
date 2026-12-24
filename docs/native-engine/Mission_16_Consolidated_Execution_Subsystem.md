# Mission 16 — Consolidated Execution Subsystem, Deadline Policy, Independent Monitor and Terminal Settlement

**Subproject:** `engine/` (native engine)
**Branch:** `feature/native-engine`
**Status:** implemented and verified; held for operator acceptance before commit.

## Origin: the defect this repair removes

A session stalled permanently waiting for tool results. The blocking invocation was a `bash.run` committed at 2026-12-23T21:05:14Z with **no committed result**. The live process tree was:

```text
engine (pid 1636423)
 └─ sh -c  (pid 1981720, S+, do_wait)
     └─ node --check  (pid 1981722, Sl+, do_epoll_wait)
```

`node --check` was invoked with no script argument, so it blocked on stdin, which never EOFs. `BashSessionWorker::execute()` case `bash::EXECUTE` ran the command with `::popen(command, "r")` and then read to end-of-file with a blocking `fread` loop plus `pclose` — no timeout, no cancellation, and the child inheriting the engine's stdin. The read never reached EOF, so no result was ever committed, `AgentLoop::execute()` cycled DISPATCH→WAIT with `pendingInvocations_` non-empty forever, and `MissionCommander` refused every supervisory decision while `pendingInvocationIds` was non-empty.

The children shared **pgid 1636423, the engine's own process group**, so the operator's `^C` in the engine's terminal reached them and the read finally closed — the result appeared only at 22:04:42Z.

### Specification clauses that make this a deviation, not an alternative design

`docs/Moriarty_0.2.0_Native_Engine_Specification.md`:

- **§5 line 131** — "Do not keep a long-lived procedural stack as the authoritative representation of an operation."
- **§5 line 166** — "No synchronous blocking work may occupy the scheduling or notification path. Long I/O or computation shall be isolated in an appropriate worker or divided into bounded increments."
- **§5 line 162** — a state machine owns its own timeout and timing; a scheduler must never implement Bash-specific timeouts.
- **§5 line 164** — elapsed time uses a monotonic clock; **durable deadlines need a representation suitable across restarts**, and a process-local monotonic timestamp is not a durable wall-clock deadline.
- **§4 line 142** — five Bash workers may be alive at once; local serialization applies only when necessary.
- **§4 line 144** — failure and cancellation are not synonymous with finished; after a fatal runtime loss, absence of an outcome must remain explicit rather than fabricated on restart.

Three separate process-execution implementations existed: the capability's `fork`/pipe worker, the persistent session's `popen`, and a second fork-based blocking helper `runInWorkingDirectory()`. Only the first had a timeout.

## 1. The consolidated execution subsystem

`engine/include/moriarty/engine/process_execution.h`, `engine/src/process_execution.cpp`. One bounded, cancellable child execution, used by **both** bash paths. There is exactly one implementation of process execution in the engine.

- `fork`/`exec` of `/bin/sh -c`, with the child leading **its own process group** (`setpgid(0, 0)` in the child, and `setpgid(child, child)` from the parent immediately after fork).
- **Non-interactive stdin from `/dev/null`**: a command that reads stdin receives end-of-file instead of inheriting an interactive stdin that never ends. This is the exact failure above.
- `O_NONBLOCK` pipe carrying **stdout and stderr**, bounded non-blocking reads, output bounded at 1 MiB with `bounded` reported.
- **Self-enforced deadline**; zero removes it, so a legitimate long-running operation is never cut short by an invented bound.
- **Cancellation** applies `SIGKILL` to the child's whole process group, so descendants holding the output open are terminated and the read reaches EOF. A direct signal to the child is also applied, so a group signal that cannot be delivered still ends the command.
- **`WNOHANG` reaping**, plus a bounded **descendant grace**: after the command itself ends, surviving descendants are given a grace and then terminated, so the read never waits indefinitely. `incompleteOutput` is stated rather than concealed.

Each owning state machine keeps its own lifecycle:

- `BashExecutionWorker` (native bash capability): `VALIDATE → START → PROGRESS → SETTLE`, now driving the shared execution.
- `BashSessionWorker` (persistent agent bash session): `EXECUTE` now returns promptly after submission and a new **`bash::RUNNING`** state pumps bounded increments across ordinary scheduling opportunities. The blocking `popen` and the second blocking helper were deleted.

`ProcessOutcome` reports observed facts only: `started`, `reaped`, `exitedNormally`, `exitStatus`, `bounded`, `cancelled`, `signalled`, `groupSignalled`, `timedOut`, `incompleteOutput`, `outputClosed`, `failure`, `output`.

**Signal delivery, termination and reaping are three distinct confirmed facts.** `signalled` means a signal was accepted; `!exitedNormally && reaped` means the child was terminated and its status collected. A command that exits normally reports no signal and no cancellation. Reporting a delivery as a termination would assert what did not happen.

## 2. The deadline policy — one authority

`engine/include/moriarty/engine/execution_deadlines.h`, `engine/src/execution_deadlines.cpp`.

`DeadlinePolicy` carries a generous default (`defaultDeadline`, 30 minutes), per-operation overrides (`operationDeadlines`), and `settlementGrace`. It is loaded once in `production_startup` through the existing configuration vocabulary:

```json
{ "execution": { "defaultDeadlineMs": 1800000, "settlementGraceMs": 15000,
                "overrides": { "source.read": 30000 } } }
```

An absent section keeps the documented defaults; a present value of the wrong kind is reported, never accommodated. The policy is shared: the execution subsystem takes each execution's deadline from it, and the independent monitor measures outstanding invocations against the **same** policy. No consumer derives a bound of its own. `NativeBashSettings::operationTimeout` was replaced by the policy, so there is no second source.

Durable deadlines are measured against a committed record's own originating time in epoch milliseconds (`origin_at_ms`, confirmed populated in production records), never against a process-local monotonic timestamp — specification §5 line 164.

## 3. The independent execution deadline monitor

`engine/include/moriarty/engine/execution_monitor.h`, `engine/src/execution_monitor.cpp`. One independent state machine per session, admitted for independent execution alongside its loop.

States: `OBSERVE` (bounded history retrieval through the existing asynchronous submission pattern) → `EVALUATE` (measure outstanding invocations against the policy).

It exists precisely so that a worker whose own deadline handling **never executes** is still bounded — it does not depend on that machinery working. On expiry it requests cancellation through the responsible execution subsystem, records what that subsystem actually reported (`cancellationConfirmed`), verifies settlement within `settlementGrace`, and reports an unresolved failure once to `MissionCommander::reportExecutionFailure`.

After a restart it recovers outstanding invocations from the authoritative records and monitors them. **It never executes anything**: an invocation whose result is not committed is monitored and cancellable, never blindly re-executed by the monitor.

An invocation whose origin was never captured is **not actioned** — no deadline is invented for it.

## 4. The terminal settlement contract

`AgentLoop::settleOrphanedInvocation(invocationId, disposition, content, report)` brings one unsettled invocation to a truthful terminal settlement through the ordinary persistence boundary.

This is **execution lifecycle recovery, not an exception to inference scheduling**. The Mission Commander's pending-invocation gate is untouched: the invocation stops gating delivery because its result is committed, and corrective instructions then travel the normal delivery mechanism.

Two dispositions, never collapsed:

| Disposition | Meaning |
|---|---|
| `cancellation-unsettled` | the responsible subsystem confirmed the cancellation, but no result committed within the grace |
| `outcome-unknown` | no running execution answers the invocation and nothing was committed; the outcome is unknown, and nothing is asserted about an execution the engine never saw |

An identity that is not dispatched-and-unsettled is refused, so nothing is settled twice and no invented result lands against an invocation that already settled.

### Late-result semantics (conclusive)

`SessionStore::recordToolResult` derives its record identity deterministically — `recordId = invocationRecordId + ":result"` (`engine/src/session.cpp:1152`) — and `appendRecord` reports duplicate rather than committing twice. A late worker result therefore **cannot overwrite a terminal settlement and cannot establish another delivery obligation**. Verified: the committed result's identity, sequence, content and payload/disposition are all unchanged after a late result arrives.

## 5. Operator-directed continuation

`MissionCommander::processObservedRecords` now supersedes a prior mission disposition on a genuine operator direction: `missionComplete_` and `awaitingOperator_` are cleared, `lastDisposition_` is cleared, and the supersession is recorded with provenance `operator`.

Mission completion signifies the completion of an **assignment**, not of the session, so a session remains reusable for further operator-directed work. Explicit pause and stop are untouched — they remain the operator's own lifecycle controls and are never superseded.

## 6. Operator controls

- `session.agent.status` reports `pendingInvocations` with `id`, `operation`, `outstandingAtMillis`, `ageMillis` and `deadlineMillis`. `ageMillis` is `-1` when the origin was never captured.
- `session.agent.cancel_invocation(invocationId)` terminates the execution behind one outstanding invocation, reporting `acted` and `report` truthfully and refusing an unknown identity.
- `engine/web/js/widgets/agent.js` renders each outstanding invocation with its age inline and in the element's `title` on hover (operation, origin ISO timestamp, policy deadline), plus a **kill** control. `formatDuration` returns `"not measured"` for a non-finite value rather than inventing one.

## 7. Verification

| Check | Result |
|---|---|
| `cmake --build engine/build` | exit 0 |
| `ctest --test-dir engine/build` | exit 0, 314/314 passed |
| `npm run test:web` | exit 0 |
| `node --check` on changed web files | exit 0 |

New regression checks:

- `execution-stdin-blocking-removed` — reproduces the original failure through the shared execution; settles in 0.01 s instead of blocking forever.
- `execution-normal` — output and exit status carried exactly; no signal, no cancellation reported.
- `execution-deadline` — a long-running command is terminated and the expiry reported truthfully.
- `execution-cancellation` — **measured termination 5 ms**, asserted prompt within a bounded 1000 ms interval, with signal delivery and reaping confirmed as distinct facts.
- `execution-descendant-grace` — a surviving descendant is terminated and `incompleteOutput` stated.
- `execution-empty-command` — refused with its reason; nothing started, no outcome invented.
- `monitor-expiry-cancel-unknown`, `monitor-cancel-unsettled`, `monitor-restart-recovery`, `monitor-uncaptured-origin` — real `SessionStore`/database harness in isolated scratch roots, covering expiry, both dispositions, restart recovery, exactly-once settlement, unchanged late-result identity, and an uncaptured origin.

### Cancellation defect found and corrected during verification

The first cancellation regression passed at 30.01 s while masking a non-functional cancellation:

- the parent never established the child's process group, so `setpgid` raced the kill;
- `kill(-childGroup_)` then named a group that did not exist and returned `ESRCH` silently;
- `endChild()`'s **blocking** `waitpid` waited the command's full duration;
- `outcome.cancelled` was set when the request was made, not when a signal was delivered, so the assertion passed regardless.

Corrected by the parent-side `setpgid`, the direct child signal, and the three distinct reported facts. Measured termination is now 5 ms.

## 8. Outstanding work

- **Live stdout/stderr presentation in NOW** — `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §7.2 line 195 states Bash NOW is live stdout/stderr and progress while WAS is the resolved execution outcome and associated evidence. The consolidated execution accumulates output but publishes no increments. Retained as documented outstanding work; the committed outcome path is unaffected.
- **AgentLoop progression regression** — normal progression following a recovered settlement is covered at the store level (the settlement is committed and the invocation stops being outstanding), but not through a full `AgentLoop` harness.
- **Operator-directed continuation regression** — the supersession is implemented and the existing suite is green, but no dedicated check asserts continuation following mission completion.