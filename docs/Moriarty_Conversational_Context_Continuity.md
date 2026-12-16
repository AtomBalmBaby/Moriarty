# Conversational context continuity: the follow-up turn distinction

Investigation only. No behaviour was changed: the working principle is that conversation construction preserves
continuity while context management decides what may be compacted, and the original rationale had to be understood
before any correction.

Instrument: `src/test/standalone/conversational-continuity.standalone.ts` — eight cases over one conversation and one
preceding tool activity (two operations, each running `read_file` and returning a 1,507-character body), each path
dispatched through the real loop so the measurement is what actually reached the provider.

## 1. Origin of the distinction: two mechanisms, two different authors

`git log -S toolTranscript` over `chat/turn.ts`, `chat/index.ts` and `common/types.ts` returns exactly one commit.

| Mechanism | Commit | Author | Date |
| --- | --- | --- | --- |
| `TOOL_NOTES_HEADER` + "the previous reply's notes" | `6f1d58d0` — "4.3.0: agent mode switch, queued messages, chat keys, Anthropic tool fix (#533)" | mia (upstream Twinny) | 2026-10-01 |
| `toolTranscript` replay for a Continue | `6fd33eca` — "Hopefully continue actually will continue without losing the entire context!" | Bart VandeBelt | 2026-11-18 |

The inherited Twinny rule is deliberate and documented at its point of introduction:

> "What the previous reply's tools were asked and returned comes with the new question, once: as context from the user's
> side, and not in the reply itself. A model shown a transcript in its own earlier turn writes the next one the same
> way, tool results and all, without calling a tool (qwen3-coder did, one follow-up in three). Older replies carry only
> their answers, which already say what they found."

So the notes mechanism is **not** a legacy context-reduction mechanism awaiting supersession. It is upstream's chosen
substitute for a transcript, with a stated model-behaviour rationale, and "older replies carry only their answers" is
part of that design.

`6fd33eca` added the transcript replay as a repair for **Continue only**: it introduced `continuedIndexes`, the
`continuing` option, and the `!transcribed` guard that stops the notes search when the steps are sent instead. It did
not extend the replay to ordinary follow-ups. The asymmetry between the two paths is therefore an added repair applied
to one origin, not two competing designs.

Associated tests: `src/test/suite/chat-turn.test.ts` covers turn shaping but never asserts the notes/transcript
distinction; `tool-loop.standalone.ts` builds turns with `toolNotes` and `toolTranscript` at lines 1115–1212 and
1893–1917, asserting loop behaviour rather than what the exclusion costs. Neither pins the distinction, which is why
it could diverge unnoticed.

## 2. What an ordinary follow-up turn excludes

`buildChatTurn` (turn.ts:167–207) on the non-continuing path:

- `continued` is empty, so **no reply's `toolTranscript` is sent**. Every reply contributes only its text.
- The notes search runs from `messages.length - 2` backwards while the message is an assistant reply, and takes the
  **first** reply's `toolNotes` only. Every earlier reply contributes nothing at all — no notes, no transcript.
- The notes are already clipped when they were produced: `notes()` (loop.ts:2928–2941) clips each entry to
  `max(200, min(1200, floor(notesChars / entries) - 100))` with `notesChars = clamp(0.08 · window · charsPerToken, 1200, 6000)`,
  and drops entries from the front while the total exceeds the budget. So a reply with many tool calls loses its
  earlier calls from the notes too.
- `modelText` sends a reply "as it was shown" (markdown) — no reduction. `withoutSources` strips mention markup —
  transformation, not loss.

## 3. Recoverability of what was excluded: none on this path

Every non-continuation measurement reports `observation: false`. An observation id reaches a request only where
compaction replaced a body with a bounded reference. Evidence windows (`renderRecentObservations`,
`renderRequiredEvidence`, `observationReference` in `index.ts:3098–3127`) are produced only when a TODO scope and plan
outline exist, and they describe TODO tool observations, not chat tool results. `ToolStepView` is documented in
`common/types.ts:90` as "shown above it; never sent to the model".

So on an ordinary follow-up the model has **no id, no path and no notice** naming what it cannot see. It cannot ask
for it back through `query_evidence`, because it is never told the record exists.

## 4. Context management receives no indication

`planned: 1`, `compactions: 0` on every path. The projector plans what the request holds; content dropped in
`buildChatTurn` never enters `_messages`, so there is no segment, no diagnostic and no shortfall. Compaction cannot
recover what was never admitted, and nothing reports that it was never admitted.

One inconsistency worth naming: the history handed to `additionalContext` is built by spreading each message
(`{ ...message, content: text }`), so it **still carries `toolTranscript`** — `historyCarriesTranscript: true` on
every non-continuation path. Context retrieval therefore sees fields the request never sends. Inert today, but the two
views of the same conversation disagree.

## 5. Other paths performing implicit context reduction

- `flattenToolHistory` (loop.ts:807) — only on the retry fallback when a server refuses tool history without the tools
  declared beside it; it rewrites calls as fenced text and results as user turns. It was also what the previous
  `/compact` used, removed in the earlier correction.
- `notes()` front-dropping inside one reply's own history (above).
- **`ConversationHistory.persistBeforeReload`** (`conversation-history.ts:413–434`) — writes the reply a reload
  interrupted as `{ role, content, toolSteps, meta: { stopped: true } }`. It carries **no `toolNotes` and no
  `toolTranscript`**, because the reply had not been delivered. That reply *is* resumable, so the resumed request is a
  continuation — but there is no transcript to replay and no notes to carry. Measured: `reload-interrupted` reaches the
  provider at **545 characters with 0 tool messages, no notes header and no trace of the work**, against **2,152
  characters and 1 tool message** for the same reply delivered normally. This is the one path where the exclusion is
  total, and it is silent.
- The bare-provider path (`resolveAgentInferenceProvider`, index.ts:3444) — no pipeline at all; recorded earlier.

## 6. Controlled comparison

Same conversation, same preceding tool activity, dispatched through the real loop. `chars` is the provider-bound
payload; "op1" is the earlier operation, "op2" the immediately preceding reply.

| Path | continuing | tool msgs | chars | op1 body | op2 whole | notes header | observation id |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1. ordinary follow-up question | no | 0 | 1,868 | absent | absent | yes | none |
| 2. additional implementation guidance | no | 0 | 1,888 | absent | absent | yes | none |
| 3. explicit Continue | yes | 1 | 2,152 | absent | **whole** | no | none |
| 4. pause then resume | yes | 1 | 2,152 | absent | **whole** | no | none |
| 5. reload then resume | yes | 1 | 2,152 | absent | **whole** | no | none |
| 6. follow-up after completion | no | 0 | 1,868 | absent | absent | yes | none |
| 6b. typed "continue" after completion | no | 0 | 1,846 | absent | absent | yes | none |
| 8. reply interrupted by a reload | yes | 0 | 545 | absent | absent | no | none |

Readings:

- Pause/resume and reload/resume are **identical** (2,152 characters each). A reload is not a second, separate
  reduction when the reply was delivered normally — the transcript is persisted with the conversation and replayed.
- A typed "continue" after a **completed** reply is not a continuation (`isResumableReply` is false), so it takes the
  ordinary path and its history is dropped exactly like a plain question.
- An explicit Continue replays **only the reply it carries on from**. `continuedIndexes` stops at the first
  non-continuation user turn, so the earlier operation's transcript stays out on every path, including Continue.
- The exclusion depends on the reply's terminal state and whether the message is a continuation — never on what the
  user asks for (paths 1 and 2 differ only by the question's own length).

## 7. Is the model informed enough for follow-up work?

- **Immediately preceding reply:** partly. Clipped notes name its calls and their first ~1,200 characters, and the
  reply's own prose says what it found. Enough for a short follow-up on that one reply.
- **Anything older:** no. The earlier operation's body and notes are absent on every path, with no reference. A
  follow-up that depends on earlier investigation cannot see it and cannot retrieve it, so the model would repeat the
  tool call — which is precisely the "unnecessarily repeating its previous investigation" the principle forbids.

## 8. Where a correction belongs, when approved

Not in a new persistence mechanism. Two things, both inside the existing architecture:

1. **Conversation construction:** carry each reply's tool history as bounded evidence references (observation ids the
   store can answer) instead of dropping it, so continuity survives without re-sending whole bodies. This is the same
   bounded-reference machinery compaction already uses.
2. **Accounting:** report the exclusion where it happens, so context management knows history was left out and can
   name it, rather than planning a request that silently lacks it.

The reload-persistence gap (section 5) is separate and should be decided on its own: either the interrupted reply
keeps its notes and transcript, or the resumed request is told the work is not visible.

No source behaviour was changed in this investigation. Verification of the instrument: 8 passing, exit 0. Focused
regression: tool-loop 111, context-projector 22, context-management-p0 14, context-regression 9,
conversation-history 9 — all exit 0. `chat-tools` 68 passing / 2 failing (`edit_file`, `create_file` planning),
unchanged from the established baseline. `tsc --noEmit` exit 0; eslint 0 errors on the new file.