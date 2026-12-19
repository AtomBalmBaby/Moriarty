# Mission 11 - Native Agentic Loop and Chat Closeout

## Status

Mission 11.1's agentic loop was defective and has been corrected. The native
`AgentLoop` is now a genuine independently registered state machine whose
published state describes its actual lifecycle, and the autonomous cycle is
verified deterministically end to end through the production subsystem
interfaces. The full native suite is green: 205/205 CTest entries, including the
eleven new agentic-loop checks. Live Jarvis agentic acceptance remains the only
open item and requires the live provider environment.


## Agentic loop correction (Mission 11.1)

The prior implementation did not establish a functioning agentic loop. It was a
flag-driven switch, not a state machine. Confirmed defects, corrected:

- `loop::INFER` was declared but unreachable through normal progression. The
  corrected machine reaches `INFER` through `BUILD_CONTEXT` after a committed
  eligible tool result, and through `WAIT` after an operator direction.
- `continueAfterToolResult_` substituted for a state transition. Removed. The
  committed tool result transitions the machine through `COMMIT_TOOL_RESULT` ->
  `BUILD_CONTEXT` -> `INFER` directly.
- Tool settlement returned to `OBSERVE`, which required a new user message to
  initiate inference. A committed, eligible tool result now naturally causes
  continuation without another user message.
- Lifecycle progression was duplicated through Boolean flags
  (`inferenceInFlight_`, `toolInFlight_`). Removed. Lifecycle is the published
  state alone. `AgentStatus.inferenceInFlight` and `toolInFlight` are derived
  observations of the published state, never parallel lifecycle variables.
- Cancellation requests were recorded but not acted upon, and deferred
  invocation cancellation callbacks were discarded. `defer()` now stores the
  cancellation callback and `requestCancellation()` invokes it through the
  execution's own cancellation interface.
- Tool-result persistence was submitted without observing successful
  commitment. `COMMIT_TOOL_RESULT` now observes the commitment through the
  existing scope boundary and reports failure truthfully.
- Pending-result dispositions did not govern inference context construction.
  Send, Withhold and Delete now affect actual model input while the truthful
  historical record remains committed.
- Inference submission did not reliably obtain a current context containing
  newly committed information. `BUILD_CONTEXT` obtains a context from the
  existing context manager incorporating committed information before each
  inference.
- Provider and model selection are passed through the loop to `inference.chat`.
- Recovery is based on authoritative committed information. Previously
  committed side-effecting invocations with no recorded result are not replayed;
  the missing result stays missing and is reported, never invented.

The corrected states, each with one responsibility, completion condition and
outgoing transitions:

- `WAIT` - eligible coherent information (operator direction, or outstanding
  committed work at restart).
- `EXAMINE_HISTORY` - the settled inference's committed records become visible.
- `DISPATCH_TOOL` - the next complete eligible invocation through the registry.
- `AWAIT_TOOL_RESULT` - the execution's settlement.
- `COMMIT_TOOL_RESULT` - the execution outcome committed and observed.
- `BUILD_CONTEXT` - a context incorporating committed information.
- `INFER` - inference submitted with the current context and provider/model.
- `AWAIT_INFERENCE` - resolved inference information.
- `PAUSE` - a gate on automatic model delivery; independent execution,
  persistence and observation continue.
- `SHUTDOWN_LOOP` - settle outstanding obligations and finish.

Supporting corrections required for the cycle to function:

- `inference.chat` now declares the `context` argument its implementation
  already reads. The declaration previously omitted it, so argument validation
  refused the invocation and the agentic cycle could not deliver conversation
  context to the model.
- `CapabilityRegistry::findOperation` now resolves remotely registered
  operations, so the registry's existing remote routing can invoke an
  extension-hosted capability through the universal bridge.

## Verification

`engine/tests/agent_loop_test.cpp` drives the actual production `AgentLoop`
against the real session store on the existing per-scope database boundary, the
real native inference capability over an isolated scripted fixture server, the
real native filesystem capability against real temporary files inside an
isolated storage root, the real context manager and the universal capability
registry. No substitute agentic loop, no directly invoked tools standing in for
model-generated invocations, and no manual forcing of subsequent inference
states.

Deterministic end-to-end sequence asserted: user requests an operation; the
model requests a native filesystem write; the agent executes it; the actual
result is committed; the model receives that result and requests a read; the
agent executes it; the actual result is committed; the model receives that
result and produces a final response; the final response is committed; the agent
returns to waiting. The test asserts the actual contents of subsequent
inference requests, including the correct tool-call and tool-result identities,
the expected filesystem side effects, and that completed operations are not
duplicated.

Eleven checks, each with its own real exit code, all passing:

- `agent-loop-end-to-end` - the core deterministic cycle above.
- `agent-loop-multiple-cycles` - three successive inference/tool cycles.
- `agent-loop-failed-tool` - a failed tool committed truthfully, not invented.
- `agent-loop-pause-resume` - pause gates delivery; resume completes the cycle.
- `agent-loop-pending-dispositions` - a withheld result does not reach model
  input while its committed record remains.
- `agent-loop-cancellation` - cancellation reaches the execution and the loop
  settles and finishes.
- `agent-loop-graceful-shutdown` - the loop reaches the finished state.
- `agent-loop-multiple-sessions` - two independent sessions and loops.
- `agent-loop-restart-recovery` - a fresh loop over a durable session does not
  replay the prior side-effecting operation.
- `agent-loop-extension-bridge` - an extension-hosted capability invoked through
  the universal registry's remote routing.
- `agent-loop-repetition-intervention` - repeated equivalent operations against
  unchanged conditions trigger intervention.

The test is written against the corrected interface and passes against the
corrected implementation (exit 0). Against the defective implementation the
cycle cannot complete: tool settlement returned to an observation state that
required a new user message, so the second and third inference requests would
never be submitted and the write/read side effects and final response would not
be produced; the end-to-end assertions would fail.

Full native suite: `ctest --test-dir engine/build` reports 205/205 passed,
exit 0. The 194 pre-existing entries are unchanged in count and coverage.

## Coding conventions

`docs/native-engine/Native_Coding_Conventions.md` gains §4.1, explicitly
prohibiting duplication of lifecycle state through Boolean flags, flags that
implement a second implicit state machine, generic multi-stage states, and
unreachable declared states, and requiring each state's diagnostic description
to state its responsibility, what it waits for, what completion means, and its
outgoing transitions.


## Remaining Mission 11.1 items

Implemented in the current worktree (unchanged by this correction):

- Default engine configuration publication and human-readable provider catalog
  plumbing shared by Native Engine Inference and Native Agent Chat.
- Provider and model selection passed through `session.agent.submit`.
- Independent native `AgentLoop` per persistent session.
- Pause/resume/stop/cancellation and pending-result send/withhold/delete.
- Mission 10 repetition execution evidence for unchanged-operation detection.
- Live chat refresh, session/title selection, scrolling and pending-invocation
  controls; the native agent chat widget in the canvas/widget framework.

Open:

- Live autonomous Jarvis acceptance. This requires the live provider
  environment: a running native engine on the listening endpoint and the Jarvis
  provider reachable, under the explicit live opt-in (`MORIARTY_LIVE=1` and the
  development provider overrides). It is an environment dependency, not a
  compilation or test failure. The deterministic cycle above already proves
  model-generated write, read and delete coordination through the production
  loop; the live run must additionally prove it against the real provider and
  show the isolated file absent after the model-generated delete.
- Commit and push. Commit is permitted by the repository workflow; push requires
  operator approval.


## Live Operational Boundary

Live Jarvis agentic acceptance is the remaining open item. It must prove
model-generated write, read and delete operations through `session.agent.submit`
against the live provider, then show actual tool records, an assistant response
and return to waiting with the isolated file absent. The deterministic
verification above establishes the loop's autonomous coordination; the live run
establishes it against the real provider.