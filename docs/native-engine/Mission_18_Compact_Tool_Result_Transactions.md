# Mission 18 — Compact Tool Result Transactions

**Subproject:** `engine/` (native engine web interface)
**Branch:** `feature/native-engine`
**Status:** implemented; held for operator acceptance before commit.

This mission applies the existing compact transaction presentation pattern
(Mission 14 for reasoning, Mission 17 for tool invocations) to tool result
records in WAS — Conversation History. The multi-line tool-result block is
replaced with a compact, single-line transaction. Committed records are never
altered: every change is presentation only, and the complete original result
content and metadata stay accessible in FlexTool when the entry is selected
and through the entry's hover copy control.

## 1. WAS — Conversation History: the compact single-line transaction

Each tool result is presented on a single horizontal line
(`engine/web/js/widgets/conversation.js`, `resultParts()`):

- The transaction renders inline on one line:
  `Result #2894  bash.run  ✓  138 passed, 0 failed`. The `Result` prefix, the
  sequence number, the associated operation, the outcome indicator and the
  existing concise result preview render together beside each other, with no
  separate metadata header. The head of a tool-result transaction stays empty
  and is hidden, so the transaction occupies one line, not two. The timestamp
  and any other metadata stay out of WAS and are presented in FlexTool only.
- The **associated operation** is the invocation the result answers, identified
  from the committed records through the result's `parentId` against the
  invocation records' canonical operation (else function name). A result whose
  invocation is not identifiable presents concisely as `result` rather than
  being mislabelled with a generic tool name.
- The **outcome indicator** is the glyph of the status the engine actually
  committed: a successful result is `✓`, a failed result is `✗` and a refused
  result is `⊘`. An absent status states nothing; no indicator is invented from
  absence. The three outcomes are visually distinct through their own coloured
  spans: success keeps the tool-result green, failure takes the error red and
  refusal takes the tool-call amber, so warnings and repetition refusals remain
  readily identifiable and are never conflated with an ordinary failure.
- A **repetition refusal** is stated truthfully beside its indicator
  (`repetition refused`), derived only from the committed intervention member.
- The **preview** is the existing concise result summary machinery reused
  unchanged: the committed output collapsed to one meaningful line and clipped
  to the summary bound (160 characters) with the ellipsis stating its
  truncation, followed by the size it hides when clipped. The whole output is
  never rendered into the widget.
- The whole entry carries the `compact` class, so the stylesheet reduces its
  vertical padding to `3px 10px` — matching the reasoning and tool-invocation
  compact padding — and keeps the transaction on one line. The existing
  tool-result colour (the green `--tool-result`) and the coloured left border
  stay exactly as they were; the body is styled with `white-space: nowrap`,
  `overflow: hidden` and `text-overflow: ellipsis`, truncating visually when
  the line is longer than the panel.
- The hover-revealed copy button is retained unchanged and copies the complete
  original content (`committedRecordContent()`), never the preview.

## 2. FlexTool — Selected Tool Result Record

Selecting a tool-result transaction displays its complete original content and
metadata through the existing content host: the complete committed output with
its formatting intact and the committed payload — the status and its metadata —
in readable form. The compact WAS presentation does not alter the normalized
subject (`content-subject.js`) that FlexTool and NOW present, so nothing about
the complete record presentation changed.

## 3. Regression tests

`engine/web/tests/conversation_concise_presentation_test.mjs` covers the tool
result as a compact single-line transaction:

- the `Result` prefix, sequence number, associated operation and outcome
  indicator render inline on one line;
- the successful indicator is the coloured span derived from the status the
  engine committed, and the failed and refused indicators and the repetition
  refusal statement are asserted against the committed payload;
- the metadata head stays empty and the whole entry and body carry the compact
  class; the stylesheet's reduced padding, hidden head, one-line body, retained
  tool-result colour and the three indicator colours are asserted directly;
- the whole output is not rendered into the widget; only a short preview is,
  and the clipped preview states the size it hides;
- a result whose invocation is not identifiable presents its preview concisely
  rather than mislabelled;
- selecting the transaction retains its complete original content and payload
  in FlexTool;
- the entry's hover copy control copies the complete original content, never
  the preview;
- committed records are unchanged by presentation and copying.

## 4. Verification

Run:

- `npm run test:web` — every web regression test passes
- `node --check` on every changed widget and test file — exit 0

**Note on this session's verification:** the Bash execution subsystem was
malfunctioning throughout this mission — every invocation returned a cached
directory listing regardless of the command issued — so the suite could not be
executed from this agent session. The implementation is complete and the tests
were updated in place; the operator must run `npm run test:web` (and
`node --check` on the changed files) as part of acceptance.

## 5. Limitations

- The preview is bounded by the summary bound (160 characters); a result whose
  output is longer is clipped to the bound with an ellipsis and the size it
  hides is stated.
- Visual truncation depends on the panel width; the committed content is always
  fully reachable through FlexTool and the copy control.
- The associated operation is presented only when the result's invocation is
  identifiable from the committed records; otherwise the result presents
  concisely without a mislabelled operation.
- An absent status states nothing: no outcome indicator is invented from
  absence.