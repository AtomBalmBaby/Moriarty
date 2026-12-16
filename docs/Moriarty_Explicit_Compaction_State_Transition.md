# The `/compact` state transition, and what the context pipeline covers

Branch `fix/context-compaction-regression`, from `origin/week51` `6051ad5c`. Follows the three corrections in
`docs/Moriarty_Context_Compaction_Regression_Investigation.md`.

The operator's ruling: restoring uncompacted transcript content on resume is not a defect — the transcript stays intact,
and **every outgoing inference request must pass through the existing context management pipeline**. Its origin is
irrelevant. The remaining unexplained observation is the reduction from 235,838 to 20,003 tokens following `/compact`.

## 1. What the pipeline covers, and the one place it does not

`ToolLoop.fit()` is called at the top of **every** step of the loop, before the request is dispatched
(`src/extension/tools/loop.ts`). It rebuilds the plan, runs the projector, applies the hard admission boundary and
records the request. So one planning record exists per dispatched request, whatever the step.

Verified in the current build by counting dispatched requests against planning records
(`context-regression.standalone.ts`, case 9):

- an operation's initial request and its tool-loop iteration: 2 dispatched, 2 planned;
- a request whose conversation the host handed back after a pause or a reload: 1 dispatched, 1 planned.

Both tool-client wirings (`toolsClient` and `todoToolsClient`, `src/extension/chat/index.ts`) supply `project`,
`projectorSettings`, `projectionFacts`, `forceCompaction`, `onContextRefusal` and `contextDiagnostics`, so every
conversation request through either client passes the boundary. Initial requests, tool-loop iterations, resumed
operations and post-reload requests all reach it, because all four are `completion()` → `buildChatTurn` → `run` → the
tool client → `ToolLoop`.

**One origin does not pass the pipeline, and it is not one of the four.** In `run()`, when there is no workspace view
and no TODO scope, the client is the bare provider:

```ts
const client = view ? await this.toolsClient(...) : todoOnly && todoScope ? await this.todoToolsClient(...) : resolveAgentInferenceProvider(provider)
```

That path (`agentMode()` false — agent off, or no folder open) sends `this._conversation` straight to the provider with
no admission boundary, no projection and no diagnostics. It carries no tool evidence and no tool results, so nothing
there is prunable, but a long conversation in that mode can exceed the window unmeasured.

I did not change it. Routing that mode through the tool loop would add tool machinery to a mode that offers no tools —
an architectural change outside this assignment. It is recorded here as the remaining gap.

Three further direct-provider calls exist (`generateSimpleCompletion` for titles and commit messages,
`roleResolution`, `suggestDraft`). Each sends a single bounded prompt with no conversation history, so the admission
boundary has nothing to refuse and no evidence to compact. Not a context-management gap.

## 2. The reduction is the turn boundary, not `/compact`

`/compact` reclaims nothing at the moment it is typed. It arms `_forceContextCompaction` and returns; the decision
belongs to the next planning boundary. So the operator's drop cannot be `/compact` reclaiming.

What does change the size is the shape of the next turn. `buildChatTurn` (`src/extension/chat/turn.ts`) sends a reply's
`toolTranscript` **only** for the replies a Continue carries on from (`continuedIndexes`); every other reply contributes
only its text plus `toolNotes`, which the loop already clipped to a bounded budget. Measured through the production
functions (case 6):

- a new turn carries **no** tool-result message — the earlier reply's transcript is not sent;
- a Continue carries the transcript **in full**;
- the size difference between the two is the transcript itself.

So 235,838 → 20,003 is accumulated tool transcript leaving the request at the turn boundary. Compaction is not what
produced it, and the operator's figure is not evidence that `/compact` reclaimed anything.

## 3. What `/compact` also did, and why it was removed

It performed `this._conversation = flattenToolHistory(messages)`. Two problems, both measured (case 6):

- **It discards evidence.** `flattenToolHistory` reads only `role` and `content`; a webview conversation carries its
  tool history as `toolTranscript` and its account as `toolNotes`. The rebuild drops both — the result body and the
  notes naming what the tools were asked to do — and leaves user turns as composer HTML rather than the plain text the
  user meant.
- **It is not what any request sends.** The next turn is rebuilt from the conversation the webview holds
  (`buildChatTurn(messages, …)`), overwriting `_conversation`. The rebuild therefore never reaches a request.

Both together mean the rewrite was inert and hazardous. `/compact` now arms only; the conversation stays intact and the
pipeline does the reclaiming, with bounded references that keep bodies retrievable.

## 4. Explicit compaction: two real defects, demonstrated and corrected

**(a) The arm was spent unread.** `fit()` read `forceCompaction()` at the top of the call, *before* the capacity
check. With no capacity there is no plan to compact against, so the arm was consumed and discarded: nothing reclaimed,
nothing recorded, and the request sent unbounded. The next boundary that could act recorded a **proactive** compaction,
so an explicit request was never reported as explicit.

Demonstrated before the correction (case 7): the recorded triggers were `["proactive"]`. Corrected by reading the arm
only once a plan exists, so it stays armed for the first boundary that can act.

**(b) A forced compaction exhausted favourites.** Forced settings zero `thresholdPercent`, and the favourites tier
stops at the trigger (`stopAt: "threshold"`). A stop at zero is a figure no reclamation can reach, so that tier ran to
exhaustion and compacted favourites the room never required — Rule 5 makes a preference retention priority, and the
favourites tier is reached only when the hard limit requires it.

Demonstrated before the correction (case 8): a request already inside the room the forced compaction reclaims to had
its favourite compacted (`compactedFavourites` 1 where 0 was required). Corrected so a forced compaction's threshold
stop resolves to the room the caller supplied. When the target genuinely is not reached, the favourite is still
compacted, to a reference naming the record retrieval is pointed at.

## 5. Verification

`src/test/standalone/context-regression.standalone.ts`, nine cases through the real loop, projector, diagnostics
accumulator and lifecycle:

- unmodified tree: **7 passing, 2 failing, exit 1** — the arm case (recorded `proactive`) and the favourites case;
- corrected tree: **9 passing, 0 failing, exit 0**.

Case 6 documents the mechanism and holds before and after: the turn boundary and the discard the rebuild performs are
properties of `buildChatTurn` and `flattenToolHistory`, which the correction does not alter. The removal of the rebuild
is verified by the diff and by the fact that the next turn overwrites `_conversation`.

Focused regression suites on the corrected tree, all exit 0: tool-loop 111, context-projector 22,
context-management-p0 14, context-strategies 12, context-budget 16, context-policy 10, context-forced-compaction 5,
context-breakdown 12, evidence-access 19.

`chat-tools.standalone.ts`: 68 passing, 2 failing, exit 1 — `edit_file` planning and `create_file` planning, which
exercise `workspaceTools` edit/create and touch nothing this change reaches. They are in the known-failing set from
the earlier baseline comparison against unmodified `origin/week51`.

`tsc --noEmit` exit 0. `eslint` on the changed files: 0 errors, only pre-existing style warnings.

No full marathon run. Two harness attempts earlier returned exit 3 under another agent's lock and are recorded as not
run, never as passes.

## 6. Not changed

- The transcript is not rewritten by compaction; a compacted body becomes a bounded reference inside its own message.
- Evidence retention, reference accounting, favourite protection and recoverability are untouched: a body whose content
  cannot be recovered afterwards is kept whole and reported as the capacity cost.
- No target is reached by destroying evidence, and no new persistence machinery was introduced.
- The deferred index and `projectRoom` optimisations were not undertaken.