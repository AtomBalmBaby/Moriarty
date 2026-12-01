# Run-command workstream B: progress record

Branch `run-command-services`, from the approved baseline `9b7cf89c341c8f1a7bba1d07beb9f3c4487a312f`.
This is Workstream B only: evidence, results, policy, configuration, and completion delivery. The shell
worker, the background engine, approval tickets, and tool schemas are Workstream A; nothing here runs a
command by itself.

## What exists now

| File | Stage | What it does |
| --- | --- | --- |
| `src/extension/command/evidence-adapter.ts` | 4 | One ordered write per execution against the project's existing byte store: pending record first, chunks in arrival order, control events for input writes and reported gaps, finalization measured from what the store holds. |
| `src/extension/command/evidence-writer.ts` | 4 | The persistence boundary. `memoryEvidenceWriter` is the deterministic fixture; `storeEvidenceWriter` binds the same port to `ProjectEvidenceStore` through its public API only. |
| `src/extension/command/result-projector.ts` | 4 | Model-facing result: bounded preview, per-stream facts, evidence refs for content the store actually holds, refusal reported as a refusal, retrieval that never re-runs. |
| `src/extension/command/command-policy.ts` | 5 | Shell tokenizer plus policy decisions: `off`, `recommend`, `enforce`; soft-refuse only at high-confidence equivalence or an enforceable rule; hygiene patterns reported as guidance. |
| `src/extension/command/config.ts` | 5 | The `commands` section read through the shared project document reader: defaults, validation, hot reload, independent timeouts. |
| `src/extension/command/completion-delivery.ts` | 6 (B) | Host events for agent turns: stable event IDs, persisted-before-notify, ordered delivery at step boundaries, acknowledgement only after dispatch reached the model, replay, lifecycle semantics, explicit storage failure reporting. |

## Decisions taken

1. **Event model A stays.** Delivery is an event stream with a durable pending set; no per-call waiter is
   created. Commands finish at a boundary, not in the middle of an in-flight provider request, and step zero
   of a resumed turn can read what arrived before it.
2. **Identities stay separate.** Invocation, execution, session, batch, command sequence and observation are
   carried through unchanged; the adapter never substitutes one for another, and no evidence ref is reported
   for content the store does not hold.
3. **Arrival and retention are different facts.** `originalBytes` is what arrived; `storedBytes` is what the
   store kept; a capture limit is reported as a gap, not quietly applied. Empty-but-captured, empty-but-not
   captured, partial, evicted, inaccessible and storage_error stay distinct in the projection.
4. **A refusal never claims an effect.** The policy returns `executed: false` with an actionable reason and,
   where the equivalence is provable, the tool and arguments that would answer instead. It does not rewrite
   the command, and a signal death is not turned into an exit code.
5. **The three durations are never aliases.** `executionTimeoutMs`, `toolCallWaitMs` and `hostWaitTimeoutMs`
   are read separately; a key that would stand for more than one is refused as a problem, not resolved.
6. **Single session is the default in force.** Four sessions apply when experimental concurrency is enabled;
   a configured count above one while concurrency is off is reported as ineffective rather than applied.
7. **No automatic continuation.** Pause keeps events queued; Stop records superseded waits, is not delivered
    into at a step boundary, and keeps the evidence; nothing in this workstream starts a provider request by itself.

## Integration change #1 (required, not done here)

`ProjectEvidenceStore` has no per-event append: `record()` writes the whole capture in one transaction, so a
per-chunk durability path needs a transaction-scoped append. The adapter states what the binding can do and
reports honestly when it cannot, but the intended production behaviour is:

```ts
// src/extension/todos/evidence-store.ts (owned by Workstream A / integration)
appendEventInTransaction(
  tx: Database,
  event: CommandEvidenceEvent,
  captured: CapturedResult,
  scope: CaptureScope
): Promise<void>
```

with the same completeness rules as `storeMeasurement` (chunk row per event, blob row when retention allows,
a gap row when it does not). Until that exists, `storeEvidenceWriter` runs in `settle_at_finalize` mode: the
pending record is written before any byte arrives, and the ordered chunks commit at finalization.

## Integration change #2 (required, not done here)

The delivery module depends on a `HostEventStore` port. Production must bind it to the existing project
database rather than a second store, so events survive a host restart. The in-memory implementation is for
tests and for a host that has not bound persistence yet; nothing claims durability through it.

## Tests

Run through the harness (`npm run test:sqlite -- --file=...`), 55 tests on this branch, all passing. Re-run on
2026-12-01 for this resume (the earlier claim said 35 while its own per-file counts added to 45):

- evidence: `moriarty-2026-12-01T15-15-16-200Z-17f2c912`, 15 passing, 0 failing, exit 0
- results: `moriarty-2026-12-01T15-15-16-657Z-c30e6136`, 8 passing, 0 failing, exit 0
- policy: `moriarty-2026-12-01T15-15-17-049Z-5d10306e`, 11 passing, 0 failing, exit 0
- config: `moriarty-2026-12-01T15-15-17-432Z-3fb84be7`, 7 passing, 0 failing, exit 0
- delivery: `moriarty-2026-12-01T15-15-17-828Z-e9b15021`, 14 passing, 0 failing, exit 0

- `managed-command-policy.standalone.ts` — 11: tokenizer facts, enforce vs recommend vs off, ambiguous
  pipelines allowed, hygiene reported as guidance, no rewrite, prior-output advisory.
- `managed-command-evidence.standalone.ts` — 15: ordered events, exact per-stream ranges, duplicate
  suppression, mismatched range reported, arrival versus retention, empty versus uncaptured, signal death,
  failed write reported as storage_error, real store through its public API, refusal recorded, plus the
  resume checks: out-of-order sequence recorded as it happened, negative/non-integer sequence refused,
  an event naming an unrecorded execution refused with no invented record, a chunk whose stated length does
  not match what it carries refused, and eviction taken from the store's fact rather than inferred.
- `managed-command-results.standalone.ts` — 8: bounded preview, exit code only when measured, no success
  claim for an unknown end, refusal shape, range read from retained bytes without re-running, plus a stream
  the store recorded but retained nothing from answered as missing (not as a partial read) and a genuinely
  partial read answered from its retained coverage with `truncated` set.
- `managed-command-config.standalone.ts` — 7: defaults, independent timeouts, alias key refused, invalid
  value reported without fallback, single session default with four when enabled, hot reload without a
  restart, other sections preserved.
- `managed-command-delivery.standalone.ts` — 14: stable event ID and single publication, persisted before
  notification, unfinalized evidence reported as failure, user steering kept separate, boundary-only
  delivery, pause keeps queue and no auto-resume, stop records superseded waits and is not delivered into
  until an explicit continuation, a dispatch that never reached the model leaves the event unacknowledged
  and replayable without being offered twice, acknowledgement recorded per event, close expires pending.

## Known limits to report

- The full standalone gate for this resume (`moriarty-2026-12-01T15-16-56-618Z-97072249`) is 1530 passing and
  the same 15 failing tests Workstream A recorded outside its own files (git authorship, evidence durability,
  inference rounds). None of them is in a workstream B file; they are reported here, not claimed as fixed.
- Acknowledgement is recorded per event, not per provider request; a request that carried several events
  acknowledges each separately, and an event that never reached the model stays queued rather than being
  marked done by a UI receipt.
- At-least-once host idempotency with durable event records and replay is what delivery provides; exactly-once
  receipt across a crash is not claimed.

## Corrections made on this resume (2026-12-01)

1. `result-projector.ts`: a range read on a stream the store recorded but retained nothing from was
   reporting `partial_prefix` with an empty text. It now answers `missing`, so "the record exists" and
   "nothing can be served from it" stay different facts, as the record claims.
2. `completion-delivery.ts`: a conversation in `stopped` was still delivered into at a step boundary. Stop
   records superseded wait continuations and retains events; delivery resumes only when an explicit
   continuation makes the conversation active. This matches decision 7 and the plan's "only a new explicit
   turn resumes agent work".

## What can and cannot be committed from this session

This record is the only path on the branch that holds work this session can prove, so it is the only thing
committed here. Every workstream B source and test file — including the two corrected above — was authored in
the interrupted conversation (`5377f20c-3573-4a66-806a-808249b3a431`), and the host records no hunk for this
session on any of them, so staging is refused with `git_hunk_selection_required` and `git_commit_empty`. No raw
`git add` or `git commit` was run to work around that boundary.

What is needed: a commit made from the original conversation, or an explicit authorship decision for the
existing work as recorded project work. Until then the corrections live only in the working tree.

What this session did send: commit `0ca762af9ee7cb26ac40a6778f3528ebbadb38c7` (this record alone) on
`run-command-services`, read back from origin as the same SHA. The second remote was refused: the effective
destination this project names is `origin`, and a call cannot choose a remote, so `github` needs an explicit
host decision. No raw push was run around that.



What is needed: either commit from the original conversation, or an explicit authorship decision for the
existing work as recorded project work. `git diff --check` on the working tree is clean; TypeScript
compiles (`tsc -p . --outDir out`), ESLint reports no error in workstream B files (6 warnings in the frozen
contract only), and `node scripts/build.mjs` completes.

The full standalone gate for this resume: `moriarty-2026-12-01T15-16-56-618Z-97072249`, 1530 passing,
15 failing — the same 15 failures Workstream A recorded as outside its own files, none in workstream B.

## Independent acceptance corrections (2026-12-01)

- Evidence adapter repeated finalization now settles once and returns the original stored outcome.
- Invalid chunks are not inserted into duplicate-sequence suppression before validation.
- Finalization passes the authoritative engine capture measurement to storage, preserving partial capture completeness.
- Result range reads map coverage offsets through the retained buffer rather than treating original offsets as retained-buffer offsets.
- Closed-conversation replay excludes expired events.
- Policy path normalization rejects parent traversal outside roots and does not claim native equivalence for multi-target cat/grep operations.

The independent owned Workstream B suites pass: evidence 18/18, results 9/9, policy 12/12, config 7/7,
delivery 15/15. The complete standalone gate is 1534 passing and 17 failing; the 17 failures remain outside
the Workstream B owned files and are not repaired here.
