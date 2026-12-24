# Mission 17 — Compact Tool Invocation Transactions

**Subproject:** `engine/` (native engine web interface)
**Branch:** `feature/native-engine`
**Status:** implemented and verified; held for operator acceptance before commit.

This mission applies the existing compact reasoning transaction presentation
pattern (Mission 14) to tool invocation records in WAS — Conversation History.
The multi-line tool-call block is replaced with a compact, single-line
transaction. Committed records are never altered: every change is presentation
only, and the complete original invocation stays accessible in FlexTool when the
entry is selected and through the entry's hover copy control.

## 1. WAS — Conversation History: the compact single-line transaction

Each tool invocation is presented on a single horizontal line
(`engine/web/js/widgets/conversation.js`):

- The transaction renders inline on one line: `Tool #2892  bash_run  sed -n
  '278,290p' engine/web/tests/todo_widget_test.mjs …`. The sequence number, the
  operation name and a concise argument preview render together beside the
  `Tool` prefix and its sequence, with no separate metadata header. The head of
  a tool-invocation transaction stays empty and is hidden, so the transaction
  occupies one line, not two. The timestamp and any other metadata stay out of
  WAS and are presented in FlexTool only.
- For `bash.run` the command itself is presented directly rather than the
  surrounding JSON argument structure (`argumentPreview()`): the command text
  appears and no JSON wrapper. Any other operation presents its arguments as
  bounded compact JSON.
- A long command or large argument object is clipped to the summary bound (160
  characters) and an ellipsis ` …` states what it hides; the committed payload
  stays whole in storage. Nothing large is dumped into the widget.
- The whole entry carries the `compact` class, so the stylesheet reduces its
  vertical padding to `3px 10px` and keeps the transaction on one line. The
  existing tool-invocation colour (the amber `--tool-call`) and the coloured
  left border are retained unchanged; the body is styled with `white-space:
  nowrap`, `overflow: hidden` and `text-overflow: ellipsis`, truncating visually
  when the line is longer than the panel.
- The hover-revealed copy button is retained unchanged and copies the complete
  original content (`committedRecordContent()`), never the preview.

The concise description (`invocationDescription()`) presents the operation name
and the concise argument preview inline; the `Tool` prefix and the sequence
number are supplied by `recordText()` so the whole entry stays on one line. The
purpose is no longer rendered into the WAS transaction; the canonical purpose is
carried by the normalized subject and presented in FlexTool, where the complete
invocation details are shown.

## 2. FlexTool — Selected Tool Invocation Record

Selecting a tool-invocation transaction retains its complete invocation details
through the existing content host: the complete committed payload — the
canonical operation, the arguments and the stated purpose — is presented whole
and unabridged, never the clipped preview. The compact WAS presentation does not
alter the normalized subject (`content-subject.js`) that FlexTool and NOW
present, so the operation name with the purpose it states is unchanged there.

## 3. Regression tests

- `engine/web/tests/conversation_concise_presentation_test.mjs` covers the tool
  invocation as a compact single-line transaction: the `Tool` prefix, sequence
  number, operation name and command preview render inline; the metadata head
  stays empty; the entry and body carry the compact class; for `bash.run` the
  command itself is presented and no JSON argument structure is rendered; the
  stylesheet's reduced padding, hidden head, one-line body and retained
  tool-call colour are asserted directly; selecting the transaction retains the
  complete invocation details in FlexTool; and committed records are unchanged.
- `engine/web/tests/flex_tool_test.mjs` covers the tool invocation as the compact
  transaction with the empty metadata head, the inline `Tool #N  operation  preview`
  body for both a purpose-bearing operation and a `bash.run` command, and the
  normalized subject still carrying the canonical purpose and identity.
- `engine/web/tests/reasoning_widget_test.mjs` covers the tool invocation among
  the unrelated record kinds: the compact transaction renders the `Tool` prefix,
  sequence, operation and a bounded argument preview (compact JSON for a non-
  `bash.run` operation).

## 4. Verification

Run:

- `npm run test:web` — 138/138 passed
- `node --check` on every changed widget and test file — exit 0

## 5. Limitations

- The argument preview is bounded by the summary bound (160 characters); a
  command or argument object longer than the bound is clipped to the bound with
  an ellipsis.
- Visual truncation depends on the panel width; the committed content is always
  fully reachable through FlexTool and the copy control.
- The purpose is presented in FlexTool with the complete invocation details, not
  in the compact WAS transaction line.