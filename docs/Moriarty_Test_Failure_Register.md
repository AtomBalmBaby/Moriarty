# Moriarty Test Failure Register

Source: the latest post-fix structured run at `test-results/moriarty-2026-11-30T00-43-10-486Z-7c4352e3`.

Counts: 1074 test instances, 983 passing, 80 failing, 11 pending, 1073 unique full titles.

One cache title is declared twice in source, so one full title has two executions. It is not runner double-loading.

## Failure clusters

| Cluster | Count | Representative evidence | Classification | Disposition |
|---|---:|---|---|---|
| Read-file controller | 27 | persisted state, resume, approval and evidence assertions return incomplete or wrong state | Confirmed application suite defects or stale fixtures | Deferred backlog |
| Prompt Compiler and Feedback | 14 | `fsPath` undefined contexts and missing trace directories | Obsolete/contaminated test context fixture in 13 cases; trace cleanup fixture in 1 | Fix test context fixture only if rerun shows harness contamination |
| Chat edit_file | 10 | external `/tmp` files reported outside workspace; undo/edit state false | Harness workspace/authorization fixture conflict | Rerun representative suite; fix harness workspace mount if reproduced |
| Edit operation recovery | 10 | edit dispatch/reconciliation counts remain zero | Application/controller suite defect cluster | Deferred backlog |
| Agent reply, end to end | 7 | Continue planning, corrective turns and recovery counts differ | Application behavior or obsolete sequencing fixture | Deferred backlog |
| Inference chat | 4 | `fsPath` undefined in context | Obsolete test context fixture | Deferred backlog |
| Inline edit region | 2 | undo step retains/reverts the wrong text | Application or stale editor-fixture expectation | Deferred backlog |
| Provider validation | 1 | normalized unsupported reasoning differs from expected | Pre-existing or current-code assertion mismatch | Deferred backlog |
| Inference cancellation | 1 | live codellama model validation fails | Obsolete live-model fixture outside ordinary suite | Live-only or replace fixture |
| Git dispatch | 1 | host fact/attribution assertion differs | Application or fixture classification; representative original runner does not execute this suite in isolated inventory | Deferred pending targeted rerun |
| Gateway policy | 1 | Secret Shield error text differs | Demonstrably pre-existing or stale expected diagnostic | Deferred backlog |
| Custom agent registry | 1 | `startupSelection` remains `default` instead of `lastUsed` | Harness/settings contamination vs application behavior; isolated current run remains 1 fail, original run also fails unsaved-settings contamination | Deferred application fixture test |

No failure cluster has been hidden or removed from discovery.
