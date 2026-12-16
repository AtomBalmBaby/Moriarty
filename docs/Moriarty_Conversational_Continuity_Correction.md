# Conversational context continuity: restoring it

Correction to the follow-up turn distinction found in
`docs/Moriarty_Conversational_Context_Continuity.md`.

Architectural authority applied: conversation construction rebuilds the conversation faithfully, and context
management decides what a request retains, compacts, replaces with a recoverable reference, or excludes.
Construction pre-decides none of that.

## What was removed

`buildChatTurn` (`src/extension/chat/turn.ts`) had a Continue-only replay policy driven by `continuedIndexes`,
which collected only the replies a Continue carries on from and stopped at the first non-continuation user turn.
Every other reply contributed its text alone, and the immediately preceding reply's activity arrived as a clipped
notes block in front of the new question.

The policy is gone. The `continuing` option is gone from `buildChatTurn`, and its one caller
(`src/extension/chat/index.ts`) no longer passes it. `isContinuation` remains for the host's own resumability
logging and TODO-state decisions; it no longer shapes what the model is sent.

Each reply now carries its own `toolTranscript` — its calls and results, in the order they were exchanged, with
the roles the provider gave them — ahead of the reply's text, for every turn. Each call stays beside the result
it produced, so the pairing the projector depends on is preserved through construction.

The notes block no longer travels in front of the question. A reply's notes travel **with that reply**, and only
when the reply holds no transcript: then the notes are the only record of what its tools did, so they go with it
rather than being dropped. That follows from what a reply holds, never from what kind of turn started. Where a
transcript is available it is sent instead of a summary of it, so nothing is duplicated.

## History now reaches the pipeline as evidence

`ToolLoop.projectSegments` (`src/extension/tools/loop.ts`) classified every message without a result slot by role,
so a historical `tool` message became `user_instruction` — protected by Rule 0, and therefore hidden from every
compaction tier. That is silent reduction wearing the dress of protection. A tool message this reply did not
produce is now classified `evidence_projection`: prunable, in chronological order, with the age order the
strategies rank by.

Identity is read as found rather than invented. `observedResultId` (`src/extension/tools/budget.ts`) parses the
`[result_integrity]` envelope the existing compaction already emits beside a result, and returns its
`observationId` when one is named. `projectSegments` and `projectionFacts` use it, so facts are asked for every id
the request carries — including an identity a historical result names for itself — not only for ids this reply
produced. Where no envelope names an id, the id stays unknown and the projector cannot read the body as
recoverable; it then keeps the body and reports the capacity cost, which is the established honest behaviour.

Historical tool calls are inert. The loop executes calls taken from a provider response, never from conversation
history, so a replayed assistant message with `tool_calls` is carried to the provider and never run twice. The
projector enforces the same guarantee from the other side: a reference may name only `query_evidence`, so no
compaction decision can turn into a side-effecting tool running again.

## Interrupted-reply persistence

`Chat.persistBeforeReload` (wired through `ConversationHistory.persistBeforeReload`,
`src/extension/chat/conversation-history.ts`) wrote the reply a reload interrupted with its streamed text, its UI
steps and a stopped meta — and nothing else. That reply is resumable, so the resumed request had no transcript to
replay and no notes to carry: it said nothing at all about the work the reply had already done. This was the one
path where the exclusion was total, and it was silent.

`Chat.replyActivity()` now returns the working history the reply has reported: `notes` and `transcript`, held on
the instance beside the reply's text and steps. The loop reports that history **as it grows** — `onNotes` and
`onTranscript` are called after each tool step as well as in the reply's `finally` — so a reply that a reload or a
stop interrupts has already reported what its tools did, and the save preserves it. The save routine, the storage
key and the ordering are unchanged; only more of the available working history is written.

This is what makes the reload path stop discarding history: the interrupted reply arrives with its transcript, and
`buildChatTurn` replays it like any other reply.

## The provider compatibility fallback

`flattenToolHistory` (`src/extension/tools/loop.ts`) runs once, when the last request carries tool history but no
declared tools and the server refuses it. It is not an implicit reduction: it says each call in plain text as the
text protocol writes it, and each result as a user turn, so the calls, their names and their results are all still
there — reshaped, not dropped. The transformation is now reported where it happens. The existing
`tool_loop.retry_decision` event for `native-tool-history-unsupported` carries `history_messages`,
`history_chars`, `tool_calls_carried` and `tool_results_carried`, measured before the reshape, so a caller reading
the diagnostics can see what was reshaped and how much of it there was instead of the request simply arriving
smaller. The event already recorded the reason and the next action; no new sink method and no competing mechanism
was added.

## Verification

`src/test/standalone/conversational-continuity.standalone.ts` is the extended controlled comparison: eight cases,
each built through the real `buildChatTurn` and dispatched through the real tool loop with the real projector, so
what is measured is what reached the provider. Multiple preceding operations, not merely the immediately preceding
reply — the earlier operation's body is checked as well as the latest one's.

- **Below the trigger** the history is available without reduction: an ordinary follow-up carries the reply's tool
  history as the model saw it; both bodies are carried whole; no clipped notes stand in for a history carried in
  full; the earlier operation is carried too, not left out.
- **Turn kind decides nothing**: guidance and a question take the same shape; a follow-up after a completed
  operation and a typed "continue" after one carry the same history as an explicit Continue.
- **Pause/resume, reload/resume** carry the transcript, and a reload changes nothing about what the request holds.
- **An interrupted reply keeps its working history**: the reply `persistBeforeReload` now writes carries its
  transcript, and the resumed request replays it.
- **Historical calls are not re-executed**: the loop's dispatch is from provider responses, and every compaction
  reference names only `query_evidence`.
- **Provider-bound context and diagnostics agree**: the retrieval history carries the transcript fields the
  request sends, and the accounting counts the requests and compactions that ran.

Results, all exit 0:

| suite | result |
| --- | --- |
| conversational-continuity | 8 passing |
| tool-loop | 111 passing |
| context-regression | 9 passing |
| context-projector | 22 passing |
| context-management-p0 | 14 passing |
| context-budget | 16 passing |
| context-strategies | 12 passing |
| context-forced-compaction | 5 passing |
| evidence-access | 19 passing |
| conversation-history | 9 passing |

`tsc --noEmit` exit 0. eslint on the changed files: 0 errors (warnings only, of the kinds the committed code
already carries). `git diff --check` exit 0. The full standalone suite was not repeated, as instructed.

## Limits I am not papering over

1. **Replayed bodies usually have no recoverable identity.** A chat tool result is recorded asynchronously —
   `onToolResult` persists and returns `undefined` — so the delivered message names no observation id, and the
   envelope is written only when a result is not already complete. A replayed historical body therefore reaches the
   projector with `retrievable` unknown, and the projector keeps it rather than replacing it with a notice the
   store cannot answer. Below the trigger that costs nothing, because the body is carried. Above the trigger it
   means those bodies are kept and the capacity cost is reported, instead of being compacted to references.
   Naming the identity at delivery is the remaining step; it changes what every recorded result delivers, so it is
   a separate decision rather than something slipped into this correction.
2. **The bare-provider path still has no pipeline.** With no workspace view and no TODO scope, the conversation goes
   straight to the provider. Recorded earlier, unchanged here.
3. The production figures (235,838 → 20,003) cannot be re-derived from source. What is measured is what the
   current build sends, over bodies at production-shaped sizes.

## Not done

No new persistence machinery, no parallel compaction mechanism, no redesign. Evidence retention, reference
accounting, favourite protection and recoverability guarantees are unchanged. The deferred index and `projectRoom`
optimizations were not undertaken.