# Defect report: Mission 16 persistent Bash worker returns the first command's output for every subsequent command

## Summary

Mission 16 consolidated the engine's Bash execution subsystem so that one
persistent Bash session worker runs many commands through a single
`ProcessExecution` instance (`BashSessionWorker::process_`,
`engine/include/moriarty/engine/tool_workers.h`). The consolidation did not
carry a reset of per-work-item state into the shared execution:
`ProcessExecution::start()` (`engine/src/process_execution.cpp`) started a new
child without clearing the finished work item's accumulated output, byte
accounting, lifecycle facts (`started_`, `reaped_`, `settled_`, `pipeClosed_`,
`cancellationRequested_`), terminal outcome (`exitedNormally_`, `exitStatus_`,
`cancelled_`, `timedOut_`, `signalled_`, `groupSignalled_`,
`incompleteOutput_`, `bounded_`, `failure_`) or process identity
(`childPid_`, `childGroup_`).

Consequence: after the first command settles, `settled_` remains true, so the
worker's RUNNING state sees `pump()` report the outcome as already known, and
`outcome()` still carries the **first command's output with the first command's
success**. Every subsequent distinct command on the same persistent worker is
reported as succeeded with the original command's output, without the new
command ever being pumped, reaped or accounted.

## Reproduction

Focused regression added to `engine/tests/execution_process_test.cpp`:

- `execution-reuse-consecutive` — one `ProcessExecution` instance (the shape
  the persistent Bash worker owns) runs three consecutive distinct commands
  (`echo first-command`, `echo second-command`, `echo third-command`), each
  with a distinct known output. Before the correction the check fails: the
  instance stays settled between work items, and the second submission's
  outcome carries the first command's output instead of its own.
  Observed failure against the unfixed tree: exit code 1
  (observation `fc6d13fd-7611-4789-bda4-a6a268dfdcf7`).
- `execution-independent-concurrent` — two separate instances (two agent
  sessions) execute concurrently; each carries only its own output, with
  distinct child identities. This check passed before the fix, isolating the
  defect to single-instance reuse rather than the execution itself.

## Root cause

`ProcessExecution` is documented as reusable — "one persistent session can run
many commands through one instance" — but `start()` treated every call as a
first submission. The terminal-outcome reset, output-buffer reset, lifecycle
transition and process-identity facts of the finished work item were never
cleared at submission, so the settled state and the previous output persisted
into the next work item.

## Correction

`engine/src/process_execution.cpp`, `ProcessExecution::start()`: each submission
now begins a new work item by resetting everything the finished work item
observed, before the child is started:

- the owned output descriptor is released (`outputFd_` closed if still open,
  leak guard);
- process identity (`childPid_`, `childGroup_`) cleared;
- lifecycle and terminal facts cleared (`started_`, `reaped_`, `settled_`,
  `pipeClosed_`, `cancellationRequested_`, `exitedNormally_`, `exitStatus_`,
  `bounded_`, `cancelled_`, `signalled_`, `groupSignalled_`, `timedOut_`,
  `incompleteOutput_`, `startedAt_`, `reapedAt_`);
- output buffer and accounting cleared (`output_`, `bytesRead_`, `failure_`);
- `compose()` publishes the fresh empty outcome, so nothing of the previous
  command is reported before the new command's facts are observed.

Settings and working directory are preserved; the reset is exactly the
per-work-item state the shared execution owns.

## Verification (all exit codes observed)

Against the corrected tree, through the repository's CMake harness
(`cmake -S engine -B engine/build`, configure exit 0):

| Check | Result |
|---|---|
| `execution-reuse-consecutive` (new regression) | pass — repeated executions on the same instance each carry their own output |
| `execution-independent-concurrent` (new regression) | pass — two independent concurrent executions, no cross-contamination |
| `execution-stdin-blocking-removed` | pass |
| `execution-normal` | pass |
| `execution-deadline` | pass |
| `execution-cancellation` | pass |
| `execution-descendant-grace` | pass |
| `execution-empty-command` | pass |
| Full `^execution-` CTest run | exit 0, all 8 tests passed (observation `fa83394c-f46a-4ca6-ac0a-98c54f2fa793`) |
| `native-bash-run` (native capability consumer) | exit 0 (observation `8c6d6217-28a1-4022-986d-72f3fcb12145`) |
| `agent-loop-bash-run` (persistent Bash session worker through the real agent loop) | exit 0 (observation `e786019b-e7e1-4586-86ff-bfd772c4af23`) |
| `agent-loop-multiple-sessions` (two agent sessions) | exit 0 (observation `459edf07-1778-4ad5-b5a6-2a38d0d6dec8`) |
| `^monitor-` execution monitor checks | exit 0 (observation `f474aa8d-6a8c-42ac-8dc9-04cb0b642273`) |

The two new checks are registered in `engine/CMakeLists.txt`
(`EXECUTION_PROCESS_CHECKS`) so each has its own real CTest exit code.

## Status

Corrected in the working tree; no commit made. Stopped for operator acceptance.