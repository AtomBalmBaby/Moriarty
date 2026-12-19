# Assignment 10 — Session Persistence and Context Management

## Scope delivered

The native engine now has an authoritative information architecture and a
context-management subsystem. The central principle is implemented throughout:

**The inference context is a disposable working projection of persistent
session information. It is not the authoritative storage of that information.**

- Native session persistence on the existing SQLite infrastructure: sessions,
  typed history records, execution records, session-scoped TODOs, context
  reconstruction records and handoff records, all on the existing per-scope
  database execution boundary. No second database subsystem, no independent
  table per capability, no competing authority.
- The approved NOW/WAS architecture: evolving information is observable while
  it is produced; resolved information is committed as coherent durable records
  exactly once; failed, cancelled and interrupted outcomes are truthful; an
  incomplete tool call is never an executable invocation.
- An independent context object assembled from authoritative records under a
  deterministic selection policy, with tracked provenance of included and
  excluded information.
- Routine context-budget enforcement with generation headroom, estimates
  identified as estimates, and an explicit actionable failure when essential
  information cannot fit.
- Independent active and candidate contexts with revision tracking, stale
  detection through committed-change notifications, reconciliation before
  promotion, and promotion only at a safe inference request boundary.
- Economic automatic compaction evaluation distinct from routine budget
  enforcement, exposing inputs and reasoning with measured/estimated
  distinction.
- Session-preserving handoff: preparation, persistence and activation from a
  supplied report or an inference-requested report, retaining session identity,
  complete authoritative history, TODOs, evidence, execution records, mission
  objectives and working metadata.
- Session and context operations exposed through the existing universal
  capability registry and protocol — no separate context protocol, nothing
  hardwired into a model tool language.
- An operational dashboard widget over the existing widget framework and
  protocol connection with real session and context information and operator
  controls.
- The repetition-evidence foundation for Mission 11: persistent execution
  attempt records making repeated equivalent operations against unchanged
  conditions identifiable and comparable.
- Completion of the managed-engine provider-configuration path wiring reported
  in Mission 9.

The native agentic loop is **not** implemented (Mission 11). Model-generated
tool calls are not automatically dispatched. The legacy TypeScript chat,
inference engine and reranker are retained. No second scheduler, database
manager, global transition controller or dependency framework is introduced.

## Baseline and final identities

- Baseline: `21cb5e9d` on `feature/native-engine`, working tree clean at the
  start of the mission.
- Implementation identity: `0f7f92b6d75a8e1a6f611e21ddb3cc2096882565` on
  `feature/native-engine` (23 files changed; native session persistence,
  NOW/WAS, context management, session-preserving handoff, session
  capabilities, dashboard widget, repetition evidence and managed-engine
  provider-configuration wiring).
- Final identity: the documentation commit referencing it, recorded in the
  Git history of `feature/native-engine`.

## 1. Session persistence schema

The additive session schema is established transactionally and idempotently on
the engine database scope through the existing execution boundary. It never
touches the database's schema version, which the existing versioned schema
owns, and never rewrites or deletes committed information.

| Table | Purpose |
|---|---|
| `sessions` | Stable session identity independent of any inference request, active context, model, provider, extension connection or process lifetime. Project scope, title, status, mission and metadata. |
| `session_records` | Coherent typed history records: `user_message`, `mission_instruction`, `assistant_response`, `thinking`, `tool_invocation`, `tool_result`, `evidence`, `event`. Producer-assigned stable record identity, monotonic per-session sequence, request and parent linkage. |
| `session_executions` | Execution attempt records: operation, invocation identity, condition fingerprint, result fingerprint, truthful outcome. The repetition-evidence foundation. Each attempt is recorded; repeated attempts are legitimate facts. |
| `session_todos` | Session-scoped TODOs with stable identity, status and timestamps. |
| `session_metadata` | Per-session metadata key/value pairs. |
| `context_projections` | Reconstruction records describing a working projection: revision, budget, capacity, reserve, consumed (estimated), item count, excluded categories, construction time, handoff linkage. A description of a projection; never authoritative history. |
| `handoffs` | Handoff records with lifecycle status `prepared`, `activated`, `superseded`, provider/model selection and context linkage. |

Foreign keys tie every record to its session. Unique constraints protect the
commit-once invariants: `(session_id, seq)` on records and executions,
projection `(session_id, revision)`, TODO identity.

## 2. Session lifecycle

1. **Creation** — `SessionSubsystem` observes database scope readiness locally
   in its own states (no central dependency resolver), submits the additive
   schema, and publishes the `SessionStore` through a readiness store. Session
   creation is idempotent on the stable identity: a repeated creation reports
   the existing session, not a second one.
2. **Operation** — every store operation is submitted through the scope
   boundary, never blocks, and its completion is observed by the submitting
   state machine, never called back. Committed-change publication happens
   through the existing dispatcher after successful transaction completion.
3. **Recovery** — an actual process restart re-opens the same physical
   database; sessions, history, TODOs, execution records, projections and
   handoffs are recoverable. Absence of an outcome is reported, never
   fabricated.
4. **Shutdown** — the stopped boundary refuses submissions with a report;
   committed information remains recoverable. Graceful shutdown settles the
   session subsystem and context manager through their own states.

## 3. NOW/WAS contract

- **NOW** is bounded runtime observation (`NowTracker`): evolving thinking,
  response text, tool-call assembly and provider-reported progress per request.
  Interested consumers read snapshots independently; live consumers do not
  govern production. NOW is not authoritative and does not survive a crash
  uncommitted — stated, not papered over.
- **WAS** is coherent resolved information committed as durable records. Each
  producing subsystem decides when its information is sufficiently resolved.
  The inference execution commits its resolved outcome (user message, assistant
  response, thinking, every tool invocation with its true completeness, and the
  outcome event) in one transaction with stable producer-assigned identities
  derived from the request identity. A repeated commitment of the same identity
  is reported as already-committed, never committed twice merely because
  several consumers observed it.
- The inference stream continues to publish incremental events over the
  existing stream contract; NOW and the stream are distinct from the WAS
  commitment. The terminal settlement does not wait for the commitment: the
  execution observes it in its own `PERSIST` state with its own bound, and the
  absence of a commitment is reported truthfully.
- Notifications communicate that information changed; consumers retrieve
  authoritative records themselves. No centralized transition controller.

## 4. Context representation and selection policy

`InferenceContext` is a model-facing projection assembled from authoritative
records. It is independent of provider serialization, model tool syntax,
dashboard presentation, physical storage details and the current inference
execution state. Multiple independent contexts of the same session can be
constructed. Provider adapters remain responsible for converting the canonical
projection (`canonicalMessages()`) into their model's representation.

Deterministic selection (practical filtering precedes any ranking algorithm):

- **Essential, never excluded:** mission instructions, the handoff report when
  handoff-rooted, outstanding TODOs, unresolved tool-call relationships (an
  invocation without its result stays explicitly unresolved; its missing result
  is never fabricated), the last user message (current direction), and the most
  recent interaction window.
- **Exclusion categories with tracked reasons:** `superseded_file_read` (a
  later read of the same path supersedes an earlier one), `redundant_tool_result`
  (content already retained), `repeated_directory_listing` (identical arguments),
  `obsolete_diagnostic` (a later diagnostic supersedes it), `settled_reasoning`
  (historical thinking outside the window), `budget_ceiling` (the effective
  ceiling is reached).
- Ordinary historic information is included newest-first while the estimate fits.
- Excluded information remains accessible through the database; provenance is
  tracked in the projection so the manager can explain what was included,
  excluded or replaced.

## 5. Routine budget enforcement

The five quantities are kept distinct: provider/model capacity, operator-configured
budget, estimated or measured consumption, reserved generation budget, and
remaining headroom. The effective input ceiling is the lesser of the configured
budget and the known capacity, minus the generation reserve and the estimation
margin. The operator's configured budget controls reconstruction behaviour; it
does not change the provider's physical limit.

Exact token counting is unavailable in the engine; consumption is an explicitly
identified estimate (conservative characters-per-token ratio) with a conservative
margin. Enforcement works without an additional inference request. A context
whose essential information cannot fit produces an explicit, actionable failure
naming the excess — never silently exceeded.

## 6. Candidate contexts and promotion

The context manager maintains an active context and an independently constructed
candidate context. The candidate is another projection of the same authoritative
session, not a forked conversation. Construction is submitted through the scope
boundary and progressed by independent `ContextConstructionExecution` state
machines; it never pauses otherwise productive engine activity and never requires
model-generated summarization.

- **Revision tracking:** each construction assigns a revision; the persisted
  projection record carries it.
- **Stale detection:** committed-change indications for session records,
  executions, projections and handoffs mark candidates stale; a lost indication
  buffer conservatively marks every candidate stale.
- **Reconciliation before promotion:** a stale candidate is refused promotion
  until rebuilt incorporating the intervening committed information.
- **Safe boundary:** promotion is refused while an inference request for the
  session is in flight (the boundary probe), so an in-flight request's submitted
  context is never mutated underneath it. Promotion proceeds at the safe
  request boundary.

## 7. Optimization economics

Automatic compaction is proactive optimization, distinct from routine budget
enforcement. `CompactionEvaluator` considers: current consumption, projected
growth over expected remaining activity, candidate size, prefill throughput and
prefix-cache reuse **only when the provider actually reported them**, promotion
construction cost, and a promotion churn bound. The decision exposes its factors
with a measured flag distinguishing reported information from estimates; absent
cache behaviour is reported as absent, never claimed. Promotion beyond the churn
bound without meaningful benefit is avoided so useful inference caches are not
repeatedly invalidated. No mandatory model-generated summarization and no
reranker dependency.

## 8. Handoff interfaces

Three distinct public operations, not equivalent:

- `session.rebuild` — reconstruct a working context from authoritative records
  under the budget (routine operation).
- `session.handoff.prepare` / `session.handoff.activate` — prepare and activate
  a session-preserving handoff. Preparation persists the handoff from a supplied
  report or requests a continuity report through the existing inference
  capability (automatic agentic dispatch is not a prerequisite). Activation marks
  the durable handoff record and requests a handoff-rooted context construction
  that settles at a safe boundary; session identity, complete authoritative
  history, TODOs, evidence, execution records, mission objectives and working
  metadata are retained unchanged. A previously activated handoff is superseded,
  never discarded. Provider or model may change at the boundary.
- `session.create` — create a new session.

A handoff never orphans an in-flight execution, duplicates a side effect or
discards an outstanding result: pending invocation and execution identities
survive activation, and promotion waits for a safe boundary.

## 9. Capabilities and protocol

All operations are exposed through the existing universal capability registry
and protocol under the `session` namespace: `create`, `list`, `get`, `history`,
`now`, `context`, `rebuild`, `promote`, `optimize`, `handoff.prepare`,
`handoff.activate`, `todo.add`, `todo.list`, `todo.update`, `execution.record`,
`repetition`, `handoffs.list`. Database-backed operations claim their correlation
identity for deferred settlement and settle from their own executions. No
separate context-management protocol exists and nothing is hardwired into a
particular model's tool language.

## 10. Operational dashboard

The `native-session-context` widget is registered through the existing widget
registry and renderer map and wired through the existing canvas watch/action
bridge over the host's engine connection. It presents: session identity,
committed record/execution/TODO counts, active and candidate revisions,
estimated consumption and headroom, excluded categories, promotion/rebuild
counts, the last optimization decision with its measured/estimated factors,
construction failures, handoff history and status, and NOW information. Operator
controls request reconstruction, candidate promotion, optimization evaluation
and handoff preparation/activation. No parallel dashboard exists.

## 11. Repetition evidence (Mission 11 foundation)

Persistent execution attempt records make it possible to identify repeated
equivalent operations against unchanged relevant conditions and compare their
results. `detectRepetition` reports runs where the operation repeats while the
recorded condition fingerprint stays unchanged; `noProgress` flags unchanged
conditions **and** unchanged results across the run. Repetition against changed
circumstances is legitimate and does not appear as a run — the objective is
detecting absence of progress, not counting identical commands. The Mission 9
pattern (104 executions of the same failing test) is verified identifiable from
recorded information. No language-model repetition detector is built; agentic
intervention and execution policy belong to Mission 11.

## 12. Provider-configuration wiring (Mission 9 outstanding item)

The managed engine now receives its provider configuration automatically at
launch. `NativeEngineHostOptions.providerConfiguration` flows through
`nativeEngineProductionArguments` into the engine's documented
`--providers-config=FILE` path. The path is resolved through the existing
`ProviderStore` authority: a file-backed store is passed directly; global-state
providers are materialized as a derived credential-free handoff in the engine
storage root, regenerated on every managed start. Gateway tokens remain in
secret storage; no credential is exposed and no provider settings are duplicated.
The engine operates normally with no provider configuration; absence is reported,
never accommodated.

## 13. Verification results

Native CTest (full suite, `engine/build`): **194/194 passed, 0 failed, exit 0,
17.83 s** — the 172 prior tests preserved unchanged plus 22 new session checks
(create/list, commit-once, inference commit-once, truthful outcomes, unresolved
relationships, history after filtering, large-history shrinkage, budget and
headroom, essential-fit failure, active/candidate coexistence, reconciliation
before promotion, safe-boundary promotion, compaction economics, handoff
preservation, pending identity survival, repetition detection, TODOs, NOW
observability, restart recovery, independent progression, graceful shutdown,
capability invocation).

Focused TypeScript standalone suites (current working tree and branch):

- `native-session-context.standalone.ts`: **9 passing, 0 failing, exit 0** —
  registration, renderer dispatch, view validation, service over a real protocol
  connection, refusals, reconstruction/promotion/optimization/handoff operations,
  widget rendering, watch/action plumbing, and the provider-configuration launch
  argument.
- `native-engine-inference.standalone.ts`: exit 0 (preserved).
- `native-engine-diagnostics.standalone.ts`: exit 0 (preserved).
- `native-engine-production.standalone.ts`: exit 0 (preserved, 10 tests).
- `native-capability-bridge.standalone.ts`: exit 0 (preserved).
- `native-protocol.standalone.ts`: exit 0 (preserved).
- `widget-manager.standalone.ts`: exit 0 (preserved).

Extension build (`npm run build`): exit 0.

Direct engine verification with a fixture provider configuration: the engine
reports `configuration initialized; published configurations: 1`, admits the
session subsystem, context manager and session capability, and shuts down
gracefully (exit 0, instances retired).

Sustained synthetic demonstration (`session-large-history-shrinkage`): a
development session of **902 history records (62,179 characters)** containing
redundant file reads, repeated tool results, historical reasoning, tool results,
a mission instruction and a current direction reconstructs into a working
context of **311 items consuming 5,832 estimated tokens** under a 15,392-token
effective ceiling, with **21 ms** construction time. Redundant and settled
information is excluded, not concealed; the full history remains available
through the database.

All databases live in isolated scratch directories created by the tests; no
production database, provider fixture or credential is touched. No live inference
provider is required for the core mission.

## 14. Limitations (reported, not hidden)

- Token counting is an estimate, not a measurement; a conservative margin and
  explicit estimation flags apply. Measured consumption would require provider
  usage counters, which are carried only when actually reported.
- Prefill throughput and cache reuse are measurable only when the provider
  reports them; absent behaviour is reported as absent, never claimed.
- Growth projection and expected remaining activity are estimates; the
  evaluation exposes them as such.
- The derived provider-configuration handoff for global-state stores is
  regenerated on managed start; provider edits are picked up by the next launch,
  not by a running engine.
- NOW is runtime observation; it is not durable and does not survive a crash
  uncommitted. Durable recovery relies on committed WAS records.
- The native agentic loop, automatic tool dispatch, legacy retirement and
  provider-side KV-cache preparation remain out of scope (Missions 11+).

## 15. Stop point

Implementation, verification, documentation, commit and push are complete.
The mission stops here for operator review before Mission 11 (the native
agentic loop) begins.