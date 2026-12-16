# Observation identity delivery: every recorded result names its observation

Correction to the delivery gap recorded in `docs/Moriarty_Conversational_Continuity_Correction.md`.

## The gap

A result the store recorded is an account of something real. Two places lost that identity.

**The envelope was gated on a shortfall.** `ToolLoop` emitted the `[result_integrity]` line only when
`result.integrity.status !== "complete"` (`src/extension/tools/loop.ts`). A result the store had recorded but
that was delivered whole therefore carried no identity in what the model was given, so a later turn replaying
it could not name the record: `projectSegments` left the id unknown, `projectionFacts` asked nothing for it,
and the projector kept the body and reported its capacity cost rather than compacting it to a reference.

**The identity never reached the loop at all.** `Chat`'s `onToolResult` wired `void persist()` and returned
`undefined` (`src/extension/chat/index.ts`), so `recordToolResult`'s observation id was discarded even though
the hook's own contract is `Promise<string | undefined>` and the loop already awaits it.

Together these meant ordinary chat tool evidence was never recognisable as evidence, whatever the trigger.

## The correction

`src/extension/tools/loop.ts` — the envelope is emitted whenever the result has an identity, complete or
trimmed alike. The identity is part of what was recorded, not a qualification of a shortfall. `result.integrity`
is left as it was found; only the delivered text gains the line, so nothing downstream reads a different
delivery state than before.

`src/extension/chat/index.ts` — the hook returns `persist()`. A record failure is still reported and the
result still stands as the host saw it: evidence remains provenance, never a prerequisite for delivery. The
cost is that the step now waits for the record instead of overlapping it with the model turn.

`src/extension/tools/loop.ts` — `projectSegments` named a message the reply did not produce as `turn${index}`,
the zero-based array index, while `applyProjection` resolves that name as `Number(id.slice(4)) - 1`. The
reference therefore landed on the message before the one it belonged to. It is now named one past the index.
This was latent before: a historical message was classified as a protected user instruction and never pruned,
so the mismatch was unreachable. Making it evidence made it reachable.

## What is verified

`src/test/standalone/observation-identity.standalone.ts`, three cases, all against a real project store with
the production wiring (the recording hook and the boundary's `projectionFacts`):

1. A complete, untruncated result names the observation the hook actually recorded, and `query_evidence`
   answers that identity with the bytes the tool produced.
2. Above the trigger, two ordinary historical results - complete, never truncated, never previously compacted -
   are read as evidence, compacted into two references, both naming recorded identities, and both retrieved
   through the real retrieval tool. The bodies are gone from the request.
3. The identity survives `buildChatTurn` reconstruction, pause/resume and reload alike, and survives the
   conversation as storage persisted it.

Case 2 is the one that matters: it is above-trigger compaction over ordinary results, not over results that
were already truncated or compacted, and recovery is proved by reading the bytes back.

## The measured cost, reported rather than hidden

The identity line is part of what a result costs. It is roughly 90–110 characters per recorded result, so at
tight context windows the loop's outcomes shift. Measured, with the correction reverted for comparison:

- `tool-loop` "old results are trimmed, oldest first": the newest result was carried whole at estimates
  1108, 2210, 2389, 2568, 2658 against a 2663 limit. With the identity line it is cut to the room the plan
  leaves. Every request still fits the plan's limit.
- `tool-loop` "what the user said mid-reply … outlasts the result it followed being trimmed": at a 4096 window
  the rebuilt request is now estimated at 2875 against a 2663 limit and is **refused at admission**, so the
  loop stops at three requests and nothing is trimmed. The trim-then-steer sequence this test was written for
  is no longer reachable at that window. The refusal names the capacity and what it holds back, and the
  evidence stays retrievable by its identity.
- `context-budget` MIN_FRESH_CHARS: the repeat of a read is now **answered from stored evidence** rather than
  refused for lack of room, because the identity in the conversation makes the record reachable. That is a
  better outcome than the pointer to content the model cannot have; the history is resized to 8200 characters
  so the test's own stated precondition still holds.

No assertion was weakened to obtain a pass. Where an outcome changed, the test now measures the measured
outcome and says why.

## Pre-existing failures, not caused by this change

Verified by reverting the correction and re-running:

- `agent-instructions` "a folder's instructions outlast the output they came with when the context is short" -
  fails identically before and after (exit 1, same assertion).
- `chat-tools` - 67 passing / 3 failing before and after, the same three (`edit_file`, `create_file`, and the
  reply's notes case). The earlier 68/2 figure recorded in an earlier report does not hold at this revision.

Two harness invocations returned exit 3 under another agent's lock; those are recorded as not run, not passes.

## Results

Exit 0 with the correction in place: observation-identity 3, tool-loop 111, conversational-continuity 8,
context-budget 16, context-regression 9, context-projector 22, context-management-p0 14, context-strategies 12,
context-forced-compaction 5, evidence-access 19, evidence-query-tool 6, evidence-favourites 14,
conversation-history 9, tool-output 6, response-guidance 9.

Exit 1, unchanged from baseline: agent-instructions 8/1, chat-tools 67/3.

`npx tsc -p . --noEmit` exit 0. `npx eslint src --quiet` exit 0. `git diff --check` exit 0. The full standalone
suite was not repeated, as instructed.

## Not addressed

The bare-provider path still has no context pipeline. Recorded earlier, deliberately untouched here.

## Limits

The identity line's cost is real and is paid on every recorded result. Whether a workload near the admission
boundary should instead be trimmed to fit rather than refused is a separate question about the admission
boundary, not about identity, and was not changed here.