# Moriarty Context Compaction Regression — Investigation and Correction

**Assignment:** P0 production context regression observed in Moriarty Three on December 15.
**Branch:** `fix/context-compaction-regression`, from integrated `origin/week51` at `6051ad5c`.
**Scope:** the observed production regression only. The context-management implementation plan is complete and
integrated; nothing here reopens it.

## 1. The incident as reported

Server-confirmed capacity 262,144 tokens; admission boundary 233,882; configured trigger 90%, configured target 40%;
effective reconciled trigger 210,493 and effective reconciled target 93,552. Before the upgrade, compaction 4 reclaimed
235,287 → 227,754 and compaction 5 reclaimed 235,673 → 231,070 — neither approaching the target. After reload and
resume, request 1 stood at 146,760 tokens and request 2 at 233,684, leaving 198 tokens of headroom; the next attempt at
235,838 was refused; the operation summary reported two requests, zero compactions and zero reclaimed tokens, and the
terminal classification was **completed**. A subsequent explicit `/compact` reduced prompt usage to 20,003 tokens while
recording zero explicit compactions and zero reclaimed tokens.

The reported figures are internally consistent with the current build: `reconcilePolicyPair` (`src/extension/tools/
budget.ts`) applies the configured percents to the admission boundary when the configured trigger cannot be reached —
`floor(233882 × 0.90) = 210493` and `floor(233882 × 0.40) = 93552` are exactly the reported effective figures. The
reconciliation mechanism is therefore present and working as documented; it is not the defect.

## 2. What the reproduction measured

Reproductions run through the production request lifecycle (`withTools(...).chat(...)`, the real projector, the real
diagnostics accumulator and the real `OperationLifecycle`), in
`src/test/standalone/context-regression.standalone.ts`. Against the build **before** any correction:

| Case | Observed before the correction |
|---|---|
| Automatic compaction at the effective trigger | no compaction decision recorded at all |
| Compaction above the trigger that reclaims nothing | no compaction decision recorded (`[]`) |
| Admission refusal | terminal outcome `completed` |
| Armed explicit compaction | no compaction decision recorded (`[]`) |
| Increase between two consecutive requests | the appended result, with no duplicated body |
| Increase across a resume | the transcript the host persists is handed back |

## 3. Demonstrated root causes

### Cause A — a compaction that reclaims nothing was never recorded

`fit()` in `src/extension/tools/loop.ts` recorded a compaction decision only when
`projectionCounts > 0 || projection.references.length > 0 || removedBodies > 0`. A compaction that ran, crossed the
trigger and reclaimed nothing therefore produced **no record at all** — no trigger, no before/after figures, no
shortfall reason, no cumulative count. That is precisely the reported "zero compactions, zero reclaimed tokens" while
the request climbed to the admission boundary.

The condition under-reported rather than over-reported: it counted only successful reclamations. The projector already
computes the shortfall (`shortfallReason`: protected content above the target, exhaustion of prunable bodies, or no
compaction needed) and the diagnostics accumulator already renders it (`formatCompactionDecision` prints
`target not reached: <reason>` and `reclaimed 0`); the record simply was never written.

**Correction.** A compaction decision is recorded when the machinery acted **or** when it decided above the trigger /
was forced and reclaimed nothing. The projector gained one additive fact, `crossed`, so a decision that reclaimed
nothing stays distinguishable from one that never ran. Nothing about what may be reclaimed changed: an unrecoverable
body is still kept whole and reported as a capacity cost, never destroyed to reach a target.

### Cause B — an admission refusal was classified as a completed operation

`fit()` returns `Context admission refused: …`, and `ToolLoop.run` yields it and **returns normally** (the refusal is
delivered as the reply). `Chat.operate` is `OperationLifecycle.run(body)`, whose `finally` settles the operation as
`operation.failed ? "failed" : "completed"`. Nothing marked the operation failed, so a request the boundary refused
announced **success**. That is the reported "classified as completed despite being unable to continue".

**Correction.** The loop reports the refusal to the host through a new additive option `onContextRefusal`, and
`OperationLifecycle.refuse(reason)` marks the open operation failed with that reason without throwing and without
abandoning the work that reported it. Both chat tool-client wirings supply it. The refusal text and the truthful
`exhausted` diagnostic are unchanged.

### Cause C — `/compact` claimed a compaction it had not performed

`Chat.completion` detected `/compact` by host string match — which is correctly host-managed and independent of the
model and of inference admission — but then replied **"Context compacted locally … the next inference request will use
the rebuilt context"** at the moment nothing had been compacted, and recorded nothing. Combined with Cause A, an
explicit compaction that reclaimed nothing was reported as having happened and then never recorded, so the operator saw
zero explicit compactions.

**Correction.** The reply now states what is true: compaction is armed for the next request, runs at the next
context-planning boundary, and is recorded there with what it reclaimed and why the target could not be reached. With
Cause A corrected, the armed explicit compaction always produces a recorded decision under the `explicit` trigger,
whether or not it reclaimed anything.

## 4. What the token increase actually was

Two mechanisms, measured, and they are not the same thing:

- **Within one operation**, the increase between two consecutive requests is the result the loop appended between them.
  Measured: exactly one tool message is appended, the growth equals that message, and no result body is carried twice.
  This is real prompt content — not duplicated streaming content and not incorrect accounting.
- **Across a pause, reload and resume**, the increase is **restoration of transcript content**. Compaction is a
  per-request projection: it replaces a body inside the request the loop builds, and never rewrites the persisted
  transcript. A resumed operation is handed the transcript the host kept, so a body compaction had replaced returns in
  full. Measured: the compacted operation's last request no longer carries the body, and the resumed request carries it
  again. No tool is re-run to obtain it.

So the reported 146,760 → 233,684 climb is accounted for by appended results and by restoration from the transcript,
not by compaction destroying or duplicating evidence.

## 5. Not defects, preserved as they are

- **Effective threshold reconciliation.** The configured percents are kept as written and their denominator reconciled
  into the admission boundary only where the configured figure cannot be reached, reported as a reconciliation. The
  incident's effective figures match this exactly. Unchanged.
- **Evidence preservation.** A body whose content cannot be recovered afterwards is kept whole, counted
  (`preservedUnrecoverable`) and reported as the capacity cost. No correction touched this; no target is reached by
  destroying evidence.
- **Truthful refusal text and `exhausted`.** Unchanged.
- **Protected context (Rule 0).** Unchanged; no phase selects a protected segment whatever the target asks.

## 6. Already resolved by intervening corrections

The streaming-integrity, cumulative-response-persistence, journal-query and evidence-eviction corrections are all in
## 7. Verification

Focused suites, repository-local harness, current working tree, actual exit codes:

| Suite | Command | Result |
|---|---|---|
| New reproduction | `npm run test:sqlite -- --file=context-regression.standalone.ts` | exit 0 — **5 passing, 0 failing** (before the correction the same file ran 1 passing / 4 failing) |
| Tool loop | `--file=tool-loop.standalone.ts` | exit 0 — 111 passing, 0 failing |
| Two-tier control group | `--file=context-projector.standalone.ts` | exit 0 — 22 passing, 0 failing |
| Hard-capacity / evidence contract | `--file=context-management-p0.standalone.ts` | exit 0 — 14 passing, 0 failing |
| Capacity and admission | `--file=context-budget.standalone.ts` | exit 0 — 16 passing, 0 failing |
| Strategy framework | `--file=context-strategies.standalone.ts` | exit 0 — 12 passing, 0 failing |
| Forced compaction | `--file=context-forced-compaction.standalone.ts` | exit 0 — 5 passing, 0 failing |
| Context policy | `--file=context-policy.standalone.ts` | exit 0 — 10 passing, 0 failing |
| Context diagnostics rendering | `--file=context-breakdown.standalone.ts` | exit 0 — 12 passing, 0 failing |
| Evidence retrieval | `--file=evidence-access.standalone.ts` | exit 0 — 19 passing, 0 failing |
| Types | `npx tsc -p . --noEmit` | exit 0 |
| Lint (changed files) | `npx eslint <changed files> --quiet` | exit 0, 0 findings |

The harness lock was held by another agent's VS Code run for several attempts; those attempts returned exit 3 with
the lock message and are recorded as not run, never as passes. No full standalone marathon was run.

Focused suite `src/test/standalone/context-regression.standalone.ts`, plus the static gates. Results are recorded in
the completion report. No full standalone marathon was run.

## 8. Remaining, not undertaken here

- The production figures themselves (262,144 / 233,882 / 210,493 / 93,552 and the per-request token counts) cannot be
  re-derived from source; they come from the retained December 15 diagnostic log. The mechanisms above are what the
  current build demonstrably does.
- The adaptive performance-based compaction controller remains deferred, as recorded in
  `docs/Moriarty_Context_Compaction_Strategies.md`.