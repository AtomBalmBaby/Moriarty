# Moriarty Context Compaction Strategies — Architecture, Configuration and Diagnostics

**Branch:** `feature/context-compaction-strategies` (from integrated `week50` at `b54e996b`)
**Status:** implemented, verified on the standalone harness; not merged into `week50`.

This document is the persistent record for the selectable compaction-strategy assignment: the strategy
architecture and extension points, the available strategies and their configuration, exact trigger/target
semantics, the diagnostic fields and their measurement sources, the experimental comparison procedure,
verification results, known limitations and the remaining proposed strategies.

## 1. Strategy architecture and extension points

All context management lives in the shared machinery; a strategy decides only **when to compact, what to
compact and how much**. It never implements an independent context-management system. Shared by every
strategy (unchanged, in `src/extension/context/projector.ts`, `src/extension/tools/budget.ts`,
`src/extension/tools/loop.ts`):

- The context projector (segment decisions, pruning mechanics, bounded references, chronological order,
  tool-call/result pairing) and the capacity planner (`planContext`: reservations, margin, planning budget).
- Durable evidence storage and retrieval (observations stay in the store; a compacted body is answered by
  the retrieval mechanism, never by re-running the tool).
- Protected user instructions and operative intent (Rule 0): protected segments are never selected by any
  phase, whatever the target asks.
- Native TODO and operation continuity mechanisms.
- Provider-specific message ordering requirements.
- Hard capacity enforcement and context-exhaustion recovery: the provider's hard limit is enforced
  whatever the projector decided, and provider-reported exhaustion forces compaction and a resend without
  repeating completed tool operations, regardless of the selected strategy and of whether proactive
  automatic compaction is enabled.
- Independent reasoning and output reservations (`planContext`), unchanged.

A strategy is an ordered list of **phases** (`src/extension/context/strategies.ts`). Each phase:

| Field | Meaning |
|---|---|
| `select(input)` | The unprotected, prunable segments this phase may compact, in the strategy's chosen order (oldest first within a tier, caller relevance as tie-breaker). |
| `reason` | The `SegmentReason` the projection reports for a body this phase reclaims. |
| `onlyWhenCrossing` | Whether the phase runs only after the request crossed the trigger. |
| `stopAt` | Where the phase stops reclaiming: `"target"` (post-compaction target), `"threshold"` (back at the trigger — favourites), or `"exhaustive"` (everything selectable). |
| `countedAs` | Which reported counter the reclaims feed (`stale` / `valid` / `favourite`). |

Adding a strategy means adding a `CompactionStrategy` record (id, label, description, the setting
parameters it reads, its `targetTokens` function and its phases) to `COMPACTOR_STRATEGIES`. The projector
executes the phases against the shared mechanics; nothing else changes. Strategies the design documents
propose but this assignment does not make selectable are recorded in `PLANNED_COMPACTION_STRATEGIES` and
are never exposed as working options (§8).

## 2. Available strategies

| Id | Label | Status | Parameters |
|---|---|---|---|
| `two-tier` | Two-tier | functional, **default**, experimental control group | `thresholdPercent`, `hysteresisPoints` |
| `stale-first` | Stale first | functional | `thresholdPercent`, `hysteresisPoints` |
| `aggressive` | Aggressive | functional, first experimental strategy | `thresholdPercent`, `targetPercent` |

The two-tier migration is behaviour-preserving: its phases reproduce the pre-existing procedure exactly
(stale tier to the hysteresis target, then the rest of what can be pruned, then favourites only while the
hard limit requires it). The existing 22-test `context-projector.standalone.ts` suite passes unchanged
apart from the one documented shape addition (`targetPercent` carried by the settings reader).

## 3. Configuration

Existing settings are reused; nothing new replaces them:

- `twinny.chatContextAutoPruning` — whether proactive automatic compaction runs (unchanged meaning).
- `twinny.chatContextMaxUtilization` — the compaction trigger, percent of the planning budget (default 80).
- `twinny.chatContextPruneStrategy` — the strategy selector (enum extended with `aggressive`; default `two-tier`).
- `twinny.chatContextCompactionTarget` — **new**: post-compaction target utilization in percent (default 40,
  range 10–75, step 5), read by strategies that use a target (currently `aggressive`).
- `twinny.chatContextHysteresisPoints` — unchanged; read by the two-tier control group.

The chat settings interface (`src/webview/agent-settings.tsx`) shows a strategy selector and, per selected
strategy, only its relevant parameters: the trigger always; hysteresis for the control-group strategies;
the target for `aggressive`.

Validation (`validateProjectorSettings`, `src/extension/context/settings.ts`):

- The target must be meaningfully below the trigger (at least `MIN_TARGET_GAP_POINTS` below), whole
  percent in steps of 5, inside `TARGET_RANGE`. Invalid combinations are **refused with a reported
  problem**, never silently replaced; the projection then does not act on a target it cannot use.
- A parameter the selected strategy does not read is never a problem for that strategy (e.g. an
  out-of-range target does not block `two-tier`).
- An unknown strategy id is refused.

Strategy and parameter changes take effect at the next safe context-planning boundary: the host re-reads
the configuration at each planning boundary, so a changed value arrives without an operation restart,
conversation reset or extension reload. Existing configuration precedence and project-specific overrides
are preserved (the settings reader keeps its existing precedence; only the key set grew).

## 4. Trigger and target semantics (exact)

- **Trigger**: `tokensBefore >= floor(planningBudget * thresholdPercent / 100)`, where `planningBudget` is
  the effective prompt budget after reservations and margin — not the physical capacity. Crossing is
  computed per request before projection.
- **Target**: where a phase stops reclaiming after crossing.
  - `two-tier` / `stale-first`: the hysteresis target `floor(planningBudget * (thresholdPercent - hysteresisPoints) / 100)`.
  - `aggressive`: `floor(planningBudget * targetPercent / 100)`; an absent configured target takes the
    documented default (40).
- The target is a **goal, not permission to discard protected content**. Protected segments are never
  selected. When the target cannot be reached, the projection reports the actual achievable utilization
  and the reason (`targetAchieved: false` plus `shortfallReason`: protected/kept content above the target,
  exhaustion of prunable bodies, or no compaction needed because the request stayed under the trigger).
- **Forced compaction is strategy-independent**: imminent context exhaustion (provider-reported) and
  context-driven tool-result truncation force compaction through the same `fit()` path with the trigger
  forced to 0, regardless of the selected strategy and regardless of whether proactive automatic
  compaction is enabled. An explicit `/compact` request is its own trigger (`"explicit"`). No unnecessary
  full-context reconstruction is introduced: forced compaction still runs through the existing projector
  and result-slot trimming.

## 5. Diagnostic fields and measurement sources

Typed internal records (`src/extension/context/diagnostics.ts`) are the authoritative source; the output
channel (`src/extension/tools/context-breakdown.ts`) renders them and is never their source. The records
carry counts and durations only — never prompt content — and never consume model context. Disabling
diagnostic logging does not change compaction behaviour (the sink is optional; recording is a no-op
without it). Rendered histories are bounded (`MAX_RECORDED_COMPACTIONS`) while cumulative counts stay
complete; accumulated history is never repeatedly re-serialized.

### Normal status line (`formatContextStats`)

Provider and model; physical context capacity **with its discovery source**; effective planning budget;
reasoning and output reservations; safety margin; current prompt token count with **estimated vs
provider-counted** marking; physical and effective-budget utilization each with an explicit denominator;
available prompt headroom; active strategy; trigger and target as percentages **and** tokens. Physical
capacity and effective planning budget are clearly distinguished.

### Compaction decision record (`formatCompactionDecision`)

Per actual compaction: sequence and operation identity; active strategy; trigger reason (proactive /
explicit / provider-exhaustion / tool-result-truncation); prompt size before and after; requested target
and actual result; tokens reclaimed; stale and valid evidence compacted or removed; favourite evidence
reduced to references; protected content retained; host-side duration; whether the target was achieved;
reasons for any shortfall. Projection-driven replacement is reported separately from actual evidence
deletion (references created vs bodies removed), so unexpected context reductions can be explained and
the authorizing policy identified.

### Inference performance record (`formatInferencePerformance`)

Where available: actual prompt token count (marked provider vs host estimate), reused/cached prefix
tokens, newly processed prefill tokens, prefill duration and throughput, reasoning token count, output
token count, generation duration and throughput, total request duration. Provider figures appear only
when the provider reported them; nothing is fabricated. Logical prompt-prefix similarity is never
presented as physical KV-cache reuse.

### Cumulative operation statistics (`formatOperationStatistics`)

Per operation (preserved across continuations of the same operation identity): total inference requests;
total compactions categorized by trigger; total tokens reclaimed; peak and average prompt utilization;
total prefill, generation, tool and compaction time; **weighted** average prefill and generation
throughput (total processed tokens over total time — not the average of per-request rates); evidence
retrieval frequency; forced context recovery attempts; context exhaustion events; overall elapsed time
and terminal status. A concise report is produced at operation termination, including paused, failed and
cancelled outcomes.

The interface is typed so the future UI framework can consume the statistics directly without parsing log
strings; coordination with the ongoing UI overhaul is by interface only — no widget was implemented here
and the UI branch was not modified.

## 6. Experimental comparison procedure

`src/test/standalone/context-strategies.standalone.ts` establishes a deterministic workload exercised by
both strategies against identical input: a fixed synthetic window (100,000-token plan), one user
instruction, three stale bodies, two current bodies and a favourite body sized to cross the 80% trigger.
The measurement loop replays identical segments through `project()` under each strategy and records:
number of compactions, tokens reclaimed per compaction, peak and average prompt sizes, remaining usable
context, serialized-prefix preservation (kept protected bodies and their order), evidence retrieval
requirements (retrievable references), protected-content preservation, and context-exhaustion behaviour
(oversized input reported as a problem, never silently shrunk). Synthetic measurements are kept strictly
distinct from real provider performance: the file uses no provider, no clock and no filesystem, and the
workload is pure.

## 7. Verification results

All runs on the repository-local harness, current working tree, actual exit codes reported.

| Check | Command | Result |
|---|---|---|
| Type check | `npx tsc -p . --noEmit` | exit 0 |
| Lint (changed files) | `npx eslint <changed src files> --quiet` | exit 0 |
| Strategy/diagnostics suite | `npm run test:sqlite -- --file=context-strategies.standalone.ts` | exit 0 — 12 passing, 0 failing |
| Two-tier control group | `npm run test:sqlite -- --file=context-projector.standalone.ts` | exit 0 — 22 passing, 0 failing |
| Tool-loop regression | `npm run test:sqlite -- --file=tool-loop.standalone.ts` | exit 1 — 92 passing, 17 failing |
| Context-budget regression | `npm run test:sqlite -- --file=context-budget.standalone.ts` | exit 1 — 8 passing, 4 failing |
| Context-budget regression | `npm run test:sqlite -- --file=context-budget.standalone.ts` | exit 1 — 8 passing, 4 failing |
| chat-tools suite | `npm run test:sqlite -- --file=chat-tools.standalone.ts` | exit 0 — 70 passing, 0 failing |
| Full standalone suite | `npm run test:sqlite` | exit 1 — 1633 passing, 23 failing, 9 skipped |

The tool-loop suite's 17 failures, the context-budget suite's 4 failures and the remaining full-suite failures are
**pre-existing on the integrated `week50` baseline**: each was verified by restoring the baseline sources at
`b54e996b` (with the new files temporarily moved aside) and running the same suites, then comparing the retained
`standalone.tap` failure sets — the post-change failure set is identical to the baseline set everywhere
(zero new failures; the baseline full run had 1617 passing / 23 failing, this branch has 1633 passing /
16 added passing tests). Two corrections were made where changes legitimately required them:
the settings-shape `deepEqual` in the production-path verification test was extended with the documented
`targetPercent` default, and a pre-existing race in the "ToolSteps suppresses duplicate unchanged snapshots"
test was later root-caused as a **production idempotency defect**: `ToolSteps.finish()` unconditionally re-stamped
`endedAtMs`, so a redundant finish for a completed step rewrote the real completion time, changed the serialized
snapshot signature and re-emitted a duplicate webview update. The first correction (pinning the clock) masked the
defect; commit `eaa09d4f` fixes it properly — finish now preserves the original completion timestamp, and the
test deliberately advances the clock by 5 s between the two identical finish calls, asserting both suppression
and timestamp preservation. Both assertions strengthened, not weakened.

Regression coverage for the assignment's listed cases:

- Existing two-tier behaviour — `context-projector.standalone.ts` (22 passing, unchanged assertions).
- Aggressive trigger/target behaviour, invalid threshold/target combinations, protected content exceeding
  the requested target, live configuration changes reaching the next projection, strategy switching —
  `context-strategies.standalone.ts`.
- Missing provider performance metrics, cumulative statistics accuracy, bounded record history, renderer
  fidelity — `context-strategies.standalone.ts`.
- Manual `/compact` (explicit trigger), forced compaction on context-driven tool-result truncation, provider-reported
  context exhaustion recovery without repeating completed tool operations, and diagnostics logging enabled versus
  disabled not changing compaction behaviour — new loop-level tests in `tool-loop.standalone.ts` (4 passing).
- Automatic compaction disabled, oversized individual tool results that nevertheless fit, no repeated execution
  of completed tool operations, independent reasoning/output reservations — existing suites
  (`tool-loop.standalone.ts`, `context-budget.standalone.ts`), whose relevant assertions pass; the
  exhaustion/trimming failures above are baseline conditions recorded, not weakened.

Commits on `feature/context-compaction-strategies`, all pushed to `origin`:
`ca8334e3` (implementation), `cded50c9` (documentation), `60be3df6` (loop-level regression tests),
`7a049b0d` (documentation verification update), `e27ab15b` (deterministic ToolSteps test, superseded by
`eaa09d4f` — the production idempotency fix above).
Not merged into `week50`.

## 8. Known limitations and remaining proposed strategies

- **Pre-existing failures (17 in tool-loop, 4 in context-budget)** on the `week50` baseline remain red;
  they pre-date this assignment and were verified identical before and after. They concern
  trimming-message shapes, request-capture assumptions and projection-execution accounting in the
  integrated baseline and are recorded, not fixed here.
- **Cache-aware compaction** — not implemented; the framework's extension point is recorded in
  `PLANNED_COMPACTION_STRATEGIES`. Provider cache telemetry is not assumed to exist.
- **Adaptive performance-based compaction** — not implemented (addendum §Follow-on); the cumulative
  statistics provide the measured curves it would consume, but the controller itself is deferred, as is
  repetition detection and pathological-inference recovery (explicitly out of scope).
- **Operational-state reconstruction** — not implemented; recorded as proposed.
- The aggressive strategy's defaults (80/40) are experimental suggestions, not tuned optima; the
  long-term optimization objective is **minimum elapsed time to successful task completion**, which the
  cumulative diagnostics now make measurable per operation.
- The UI overhaul consumes these typed records in a future framework task; no visualization widget was
  built here, and the UI branch was untouched.