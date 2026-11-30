# Moriarty edit_lines Reliability Research

## Repository and evidence state

- Repository root: `/home/stark/source/moriarty-three`
- Integration baseline: `origin/week49` and `github/week49` both resolved to `68daae7dce94424894c0f11b5215f6389f1bdd0e`
- Implementation branch: `edit-lines-reliability`, created from `origin/week49`
- Historical database: `/home/stark/.twinny/project.sqlite`
- Refreshed historical database: `/home/stark/source/moriarty-three/.twinny/project.sqlite`
- Preserved snapshot: `/home/stark/.copilot/session-state/d0e40631-4cf5-4cf3-80db-7466bed7f8b0/files/edit-lines-reliability/project.sqlite`

The earlier `/home/stark/.twinny/project.sqlite` database was empty and was not used as evidence. The refreshed repository-local database is 58,122,240 bytes with a 4,120,032-byte WAL and 32,768-byte SHM file. It was backed up using SQLite's `.backup` mechanism, preserving committed WAL transactions, and the snapshot passed `PRAGMA integrity_check` as `ok`.

The snapshot has 291 `todo_tool_observations` for `edit_lines`: 164 marked current/successful and 127 marked failed/historical. It also has 1,648 `evidence_outcomes`, 1,568 `evidence_blobs`, and 814 documents.

Evidence availability:

- Normalized argument JSON: retained for all 291 observations.
- Tool output: retained for all 291 observations.
- Execution/invocation identity: `execution_id` is retained for all observations; `call_id` is absent.
- Payload blobs: all 291 edit observations link to a payload blob; 286 are inline and 5 are file-backed.
- External blob storage: 13 evidence blobs are file-backed overall, totaling 1,101,178 bytes.
- Raw provider argument fragments: no separate provider raw-fragment field or provider-response table was identified.
- Fully assembled raw argument strings: not identified as authentic output in the evidence tables.
- Replacement content: retained only where present in normalized/payload evidence; it was not assumed from normalized summaries.
- Parser errors: not identified as a dedicated provider/tool trace field.
- Provider/model identity: not identified in the `edit_lines` observations.
- Retries and successful recovery: grouped task contexts exist, but authentic provider/model call sequences and retry counts cannot be reconstructed from normalized observations alone.

No normalized argument or output was presented as original provider text.

## invalid_range investigation

All 59 invalid-range observations were examined only by parsed payload JSON and normalized observation fields. The primary measured breakdown is:

- 22 wrong-line/missing `replace_text` matches
- 12 operation-specific unexpected fields
- 12 multiline `replace_text` operands
- 4 ambiguous line range structures
- 4 missing `operation` fields
- 2 insertion boundaries
- 1 line shorthand bound
- 1 inclusive range bound
- 1 replace-text line bound

The 22 wrong-line cases comprise 13 cases where the diagnostic names an alternate line and 9 with no alternate match. The 12 multiline cases comprise 4 `old_text` and 8 `new_text` operands. The 59 payloads add no unknown case.

No implementation defect or valid-range false rejection was established. The evidence is strongest for model/schema mistakes and weak for index-origin hypotheses because complete requested arguments and provider fragments are absent.

## Supplied live v6 result

The user supplied a one-trial live comparison for `qwen3.8-flash-next-iq2_xs` at `localhost:8081/v1`. JRS-square reported 7/7 exact versus standard JSON 5/7 exact, with 8,194 versus 38,409 completion tokens and 271.3 versus 1,428.1 seconds. These are reported observations, not statistically significant claims or native tool-call compatibility evidence.

## Pipeline

1. Provider SSE/HTTP chunks are adapted to `ChatToolCall` deltas.
2. `toolCallCollector` assembles calls by stream `index`, concatenating argument fragments once.
3. Native arguments arrive as a string and are parsed in `parseArguments`.
4. Text calls are boundary-scanned by `findToolCall` and parsed by `parseLenientJson`.
5. `argumentObject`/argument readers preserve JSON types.
6. `workspaceTools.run` dispatches `edit_lines`.
7. `planLineEdits` verifies the fingerprint, validates ranges and overlap, and plans bottom-to-top patches against the original snapshot.
8. The edit sink applies and optionally saves atomically, with reconciliation and result reporting.

## Established behavior

Standard JSON remains canonical. `JSON.parse` is first priority. A loose JSON repair is already used for raw line breaks, tabs and invalid backslashes. The repair layer now:

- Detects duplicate JSON object keys and refuses the call.
- Repairs only an unambiguous extra quote on the `path` property name.
- Keeps replacement text untouched; it does not unescape or rewrite content.

No diagnosis was found to support model-specific production workarounds. Existing provider/tool schemas and native/MCP dispatch remain unchanged.
