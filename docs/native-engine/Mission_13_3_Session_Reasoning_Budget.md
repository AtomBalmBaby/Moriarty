# Mission 13.3 — Session-level reasoning budget control

This document records the session-level reasoning budget control implemented on
the current stable native engine architecture: a persistent, per-session engine
setting, its translation into provider-facing request parameters, the dashboard
dropdown in the Provider & Model widget, and the regression verification.

## 1. Architectural objective

The reasoning budget is a **per-session engine setting**, owned by the engine
session and persisted through the existing session metadata infrastructure —
the same boundary the Auto-continue setting uses. It is not an interface
preference, not a browser-local choice, and not a second configuration.

- The ladder vocabulary is the established one from legacy Moriarty
  (`src/common/reasoning-budget.ts`) and mirrored natively in
  `engine/include/moriarty/engine/provider_configuration.h`:
  Low 2048, Medium 4096, High 6144, Ultra 8192, Maximum 65536. Auto asks for
  no budget. A value off the ladder is refused, never coerced and never
  substituted with a different budget.
- The setting is applied **immediately** on the next arranged inference request,
  without an engine restart.
- It is restored when the session is reopened, when the browser reconnects, and
  when the engine restarts: all reconstruct from the authoritative store.
- Only providers that actually take a token count are asked for it. A provider
  that does not is never sent a budget, and no different budget silently
  substitutes for it.

## 2. Engine implementation

### AgentLoop (`engine/src/agent_loop.cpp`)

- `setReasoningBudgetTokens(tokens, refusalMessage)` validates the value
  against the ladder and applies it under the loop mutex. Absence is Auto.
- `reasoningBudgetTokens()` reports the rung currently held.
- `arrangeDelivery()` carries the held setting on every arranged outgoing
  request (`request.sampling.reasoningBudgetTokens`), so the setting takes
  effect on the next request with no restart.
- `AgentStatus::reasoningBudgetTokens` reports the setting for observation.

### Provider connection (`engine/src/provider_connection.cpp`)

At resolve time, the session's budget is honoured only when the resolved entry
`supportsReasoningTokenBudget` (llamacpp / openai-compatible identities,
recognised by the usual port 8081 or a strata marker). The request's own budget
prevails over the entry's configured one; an off-ladder value is reported as
absence. For an unsupported provider the budget is reset — never sent.

### OpenAI-compatible provider (`engine/src/openai_compatible_provider.cpp`)

`reasoning_budget_tokens` is written into the request body only when
`reasoningBudgetSupported` is true and a budget is held. The budget travels
independently of the answer's own allowance, mirroring the established fluency
adapter semantics (Mission 13.1).

### Native inference capability (`engine/src/inference_capabilities.cpp`)

A `reasoningBudgetTokens` request argument is accepted and honoured through the
existing precedence rule: the request's own budget prevails over the entry's
configured one, and only a supported entry is asked for a count.

### Native session capability (`engine/src/session_capabilities.cpp`)

- New operation `session.agent.reasoning_budget` (result type
  `agent_reasoning_budget`): its absence reports the current setting; its
  presence sets it. The value is validated against the ladder; an off-ladder
  value is refused with its reason. The answer reports the setting as the
  engine now holds it, plus whether the persistence submission was accepted.
  The setting is observed without initiating (a read does not establish a loop).
- `persistReasoningBudget` commits the setting through
  `SessionStore::setSessionMetadata` under key `reasoning_budget_tokens`. One
  owned setting per session and key: a repeated write replaces the stored value.
- `restoreReasoningBudget` is called when a session's agent loop is
  established: an ordinary independently registered execution over the existing
  persistence boundary loads the persisted value and applies it to the loop.
  It never blocks establishment; absence stays absence (Auto); an off-ladder
  persisted value is reported and never applied. An operator setting applied
  while the load is in flight is never overwritten by the persisted value.
- `session.agent.status`, `session.list` and `session.get` report the setting
  as the engine holds it (`null` for Auto; never invented).

## 3. Web dashboard implementation

### Provider & Model widget (`engine/web/js/widgets/providers.js`)

- A **Reasoning budget** dropdown offering exactly the established ladder:
  Auto, Low (2048), Medium (4096), High (6144), Ultra (8192), Maximum (65536).
- The dropdown is engine state, not a browser preference: it is restored from
  the engine's authoritative report for the selected session
  (`session.agent.reasoning_budget` read), never from local storage.
- Changing the choice issues the setting operation; the issued state is
  visibly accounted for ("Issuing reasoning budget medium…"), and the reported
  state is re-read rather than assumed.
- Without a selected session the control is disabled and nothing is issued.
- `app.selectSession` restores the selected session's setting on switching,
  reconnection and reload (`loadReasoningBudget`).

## 4. Regression verification

Native engine (ctest):

- `agent-loop-reasoning-budget-request-parameters` — the actual provider-facing
  request body is asserted: no `reasoning_budget_tokens` under Auto; after
  setting Medium, the next request carries `reasoning_budget_tokens: 4096`
  without any engine restart; the loop status reports the held rung.
- `agent-loop-reasoning-budget-off-ladder-refused` — a value off the ladder is
  refused with its reason; the setting stays Auto.
- `agent-loop-reasoning-budget-unsupported-provider` — a provider that takes no
  count is never sent a budget, regardless of the session setting.
- `session-reasoning-budget-persistence` — the setting is committed through the
  existing persistence boundary, survives an actual process restart (second
  fixture lifetime over the same physical database), is restored onto the
  re-established loop, and is independent per session.

Web dashboard (`npm run test:web`, `reasoning_budget_widget_test.mjs`):

- The dropdown offers exactly the ladder's rungs plus Auto.
- The dropdown reflects the setting the engine reports; switching sessions
  restores the other session's setting.
- Choosing a rung issues the setting operation with the operator's choice; the
  engine's answer is reported and the dropdown reflects it.
- Auto issues the setting with no budget asked for.
- Without a selected session the control is disabled and nothing is issued.

Legacy vocabulary regression (`reasoning-budget.standalone`): 12/12 pass.
Live verification against the real Strata provider
(`.investigation-scratch/strata-reasoning-budget-live.mjs`): a fresh isolated
engine started with the existing provider configuration over an isolated
storage root, the Strata endpoint confirmed live (`service strata`), a session
created, the setting read as absence (Auto, reported `null`), the Low rung
(2048) set through `session.agent.reasoning_budget`, its persistence
submission accepted (`reasoningBudgetPersisted: true`), `session.agent.status`
reporting the held rung with no engine restart, one live inference request
committed and delivered to Strata while the budget is held, the request
settling and the loop returning to waiting, and the held budget surviving
the request unchanged. **All 9 live steps passed, exit 0.** The probe is
operator verification tooling; no credential is printed and the engine reads
the configuration.

## 5. Actual results

- Full native ctest suite: **299/299 passed** (including the four new checks).
- Web tests: **119/119 passed** (including the five new widget checks).
- Legacy reasoning-budget standalone: **12/12 passed**.
- Live Strata verification (isolated engine, real provider): **9/9 steps passed, exit 0**.
- Checkpoint regression on the accepted working tree: full native ctest
  **304/304 passed**, full web suite **124/124 passed** (the overlapping-widget
  regressions reconciled: the prefill-progress specialization claims only
  subjects still in the prefill phase, and the system-events presentation
  choice — disabled by default — is enabled explicitly in the tests that
  assert settlement and metadata-only presentation).

## 6. Boundaries kept explicit

- Parsing a setting is not supporting communication with a provider: the
  support flag is reported truthfully per resolved entry.
- Absence stays absence: Auto is reported as `null`, never invented as a
  figure; an off-ladder value is never coerced or substituted.
- The browser holds no session database of its own: the setting is restored
  from the engine's authoritative report, and reconnection reconstructs it.

## 7. Status

Implemented, verified against the live Strata provider, and
**operator-accepted**: Mission 13 operator acceptance is complete and the
checkpoint commit tagged `mission-13-accepted` records it.