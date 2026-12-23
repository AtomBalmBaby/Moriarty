# Mission 14 — Compact Reasoning Transactions and FlexTool Presentation

**Subproject:** `engine/` (native engine web interface)
**Branch:** `feature/native-engine`
**Status:** implemented and verified; held for operator acceptance before commit.

Starting from the accepted Mission 13 checkpoint, this mission refines the
presentation of reasoning records in the native dashboard. Committed records
are never altered: every change is presentation only, and the complete
original reasoning stays accessible in FlexTool and through each entry's
copy control.

## 1. WAS — Conversation History: the compact single-line transaction

The multi-line reasoning block is replaced with a compact, single-line
transaction (`engine/web/js/widgets/conversation.js`,
`reasoningTransaction()`):

- The record type and sequence number render inline beside the preview on the
  single horizontal line: `reasoning #300  Let's run ctest once more …`. The
  timestamp and any other metadata stay out of WAS and are presented in
  FlexTool only.
- The preview ends at the **first occurrence** of `". "`, `" -- "` or `" — "`
  in the collapsed reasoning; the separator itself is excluded from the
  preview.
- An ellipsis ` …` is appended when additional content exists — when the
  boundary cut something away, or when nothing was cut but the collapsed line
  exceeds the summary bound.
- The **whole entry** occupies one line, not merely its body: the metadata
  head of a reasoning transaction stays empty and is hidden by
  `.message.kind-thinking.compact .message-head { display: none }`, the body
  carries the `verbal compact` classes, and `.message.kind-thinking.compact`
  reduces the vertical padding to `3px 10px`. The body applies
  `white-space: nowrap`, `overflow: hidden` and `text-overflow: ellipsis`,
  truncating visually when necessary. The coloured border, the selection
  behaviour and the hover copy control are retained unchanged.
- The existing purple reasoning colour (`--reasoning`) and the bold verbal
  typography (`font-weight: 600`) are retained.
- The hover-revealed copy button is retained unchanged and copies the
  **complete original reasoning** (`committedRecordContent()`), never the
  preview.

## 2. FlexTool — Selected Reasoning Record

Selecting a reasoning transaction displays its **complete, unabridged content**
through the existing dedicated reasoning widget
(`engine/web/js/widgets/reasoning-content.js`), now styled with the same bold,
purple, proportional typography as WAS reasoning
(`.reasoning-content` carries `font-weight: 600` with the proportional UI
font; the monospace presentation is removed). Formatting, whitespace and line
breaks stay intact; the content scrolls inside its own box.

The record metadata is presented in the distinct statistics line
(`.reasoning-stats`, dim, monospace, tabular numerals) and is visually
separated from the reasoning content:

- the committed sequence (`record #N`), when the record carries one;
- the character count, as observed;
- the originating timestamp when it was captured (`reasoning began …`);
- any engine-reported duration.

Absence stays absence: nothing is estimated from anything the engine did not
report. The committed subject carries its sequence as its own member
(`content-subject.js`); an evolving request carries none.

## 3. NOW — Current Activity

NOW presents reasoning through the same registered widget, so live reasoning
uses the identical typography as a selected historical record. Live reasoning
still updates through `update()` alone and follows its end automatically while
growing; a manual scroll disengages the follow.

## 4. TODO widget presentation

The TODO widget presentation was refined (Mission 14 follow-up):

- the entry box is pinned at the top of the panel (`position: sticky`); the
  title input, the "+" add icon and the circular "⟳" refresh icon sit in it;
- each list item defaults to **collapsed**: its title and controls stay
  visible and an expand button ("▸"/"▾") reveals the full details — the
  reported status, the details text and the recorded timestamps, exactly as
  the engine reported them;
- each unfinished item carries a complete button ("✓") that marks it through
  the existing `session.todo.update` contract with the engine's own settled
  vocabulary; a settled item carries no complete button and keeps its struck
  marking;
- the eye icon in the TODO titlebar hides and reveals completed TODOs. The
  reveal state and the expanded items are interface state only: no TODO is
  altered by presenting or hiding one, and a hidden TODO stays committed.

Regression coverage lives in `engine/web/tests/todo_widget_test.mjs`: the
pinned entry box and its icons, the titlebar eye with its default-hidden
behaviour and truthful state statement, the body fallback when no titlebar
exists, the collapsed default with expand/collapse details, the complete
button through the update contract, the settled-item presentation, the add
control committing a new TODO, the empty-title refusal, the explicit
retrieval failure and the absent-session hint.

## 5. Session identification in the interface

The selected session is identified by its **title**, never by its raw identity
beside the words "session" or "selected":

- the top-bar selection notice (`app.js`, `sessionTitle()`) states the
  session's own title as the engine reports it; the identity appears only as
  the absence fallback when the session carries no title. The words "session"
  and "selected" are never stated;
- the composer's submission status and ready hint (`composer.js`,
  `submittedSessionLabel()`) state the session title the same way, so the raw
  identity is never presented beside the word "session" anywhere in the
  interface. The session list keeps its established title presentation.

## 6. Regression tests

`engine/web/tests/reasoning_widget_test.mjs` and
`engine/web/tests/conversation_concise_presentation_test.mjs` cover:

- each reasoning transaction occupies a single line in WAS — the whole entry,
  not merely its body: the metadata head stays empty and hidden, the type and
  sequence number render inline beside the preview, the preview ends at the
  first `". "`, `" -- "` or `" — "` boundary, an ellipsis appears when content
  remains, and the stylesheet's reduced padding, hidden head and one-line body
  are asserted directly;
- selecting a transaction displays its complete reasoning in FlexTool, with
  formatting intact;
- copying a transaction retrieves the complete original content;
- live reasoning uses the same typography and the same widget;
- actual assistant responses remain complete and bold;
- committed records are unchanged by presentation and copying;
- the session identification tests (`document_test.mjs`, `composer_ack_test.mjs`)
  assert the top-bar notice and the composer status state the session title,
  never the raw identity beside the word "session";
- the TODO widget tests (`todo_widget_test.mjs`) cover the presentation above.

## 7. Verification

Run:

- `cmake --build engine/build` — exit 0
- `ctest --test-dir engine/build` — 304/304 passed
- `npm run test:web` — 137/137 passed
- `node --check` on every changed widget and test file — exit 0

## 8. Limitations

- The transaction preview is bounded by the summary bound (160 characters);
  a reasoning whose first sentence is longer than the bound is clipped to the
  bound with an ellipsis.
- Visual truncation depends on the panel width; the committed content is
  always fully reachable through FlexTool and the copy control.
- Reasoning duration is presented only when the engine reports it; no elapsed
  time is estimated for committed records.