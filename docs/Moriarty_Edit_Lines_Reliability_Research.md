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

## edit_lines operation schema investigation

### Exact model-facing inventory

The top-level `edit_lines` schema requires `expected_hash` and `edits`, permits optional `path` and `save`, and rejects additional top-level properties. `edits` is a nonempty array. Each item requires `operation`, whose enum is `replace`, `delete`, `insert_before`, `insert_after`, and `replace_text`.

- `replace`: one of `line` as a one-line shorthand or both `start_line` and `end_line`; neither combination may mix `line` with a range field. Requires `content`, a nonempty array of newline-free complete strings.
- `delete`: one of `line` or both `start_line` and `end_line`; forbids `content`, `old_text`, and `new_text`. The same line/range ambiguity rules apply.
- `insert_before`: requires `line` from 1 through `total_lines + 1` and `content`, a nonempty array of newline-free complete strings.
- `insert_after`: requires `line`; 0 is allowed for an empty document and otherwise 1 through `total_lines`, plus `content`.
- `replace_text`: requires `line` from 1, `old_text` nonempty and newline-free, and `new_text` newline-free. It forbids `content`, `start_line`, and `end_line`. `old_text` must occur exactly once on the named line.

All coordinates are 1-based and refer to the original whole-document snapshot in a batch. `replace_text` is the only operation designed to address a substring within one line.

### Schema accuracy

The `oneOf` branches already express operation-specific required and forbidden properties for providers that preserve the full schema. The item additionally retains a common `properties` map and runtime code performs the same validation again. This is more implementation than schema; providers that ignore or flatten `oneOf` can see every field as a common optional collection.

The llama.cpp adapter is a concrete compatibility limitation: `llamaCppSchema` preserves type, enum, description, properties and required, but drops `oneOf`, `anyOf`, `not`, `additionalProperties`, `pattern`, numeric limits and array constraints beyond items. Consequently the operation branches are not available to that provider's tool grammar. Runtime rejection remains correct, but the model receives less operation-specific guidance.

Text protocol fallback presents `edit_lines {path?, expected_hash, edits, save?}` and a large description, not a machine-readable nested schema. It is therefore fully standard JSON and dispatch-compatible, but operation conventions are primarily prose.

MCP dispatches MCP schemas independently and native `edit_lines` is not an MCP tool. MCP-converted native tools preserve their own input schema when the server supplies it; Moriarty's native dispatch still validates standard JSON objects. Standard JSON and existing native call assembly remain compatible with a corrected/discriminated native schema.

### Candidate designs

1. **Clear existing schema:** retain `oneOf`, add complete examples and shorter operation descriptions. Lowest risk, but provider support for `oneOf` remains uneven.
2. **Discriminated operation objects:** use explicit branches as already done, with a top-level `operation` discriminator and separate properties. This is the current shape semantically, but provider-specific `oneOf` support must be established.
3. **Reduced redundancy:** for `replace`/`delete`, standardize on `start_line` and `end_line` and remove `line` shorthand. This reduces 4 ambiguous-line cases but changes an existing convenience.
4. **Separate tools:** `replace_lines`, `delete_lines`, `insert_lines`, `replace_text`; atomic multi-range batching would need to remain in a batch tool or become a separate workflow. Highest compatibility cost and no evidence that this is needed.

### Complete examples

```json
{"path":"src/a.ts","expected_hash":"xxh64:0123456789abcdef","edits":[{"operation":"replace","start_line":10,"end_line":12,"content":["one","two"]}]}
```

```json
{"path":"src/a.ts","expected_hash":"xxh64:0123456789abcdef","edits":[{"operation":"delete","line":3}]}
```

```json
{"path":"src/a.ts","expected_hash":"xxh64:0123456789abcdef","edits":[{"operation":"insert_before","line":4,"content":["before"]}]}
```

```json
{"path":"src/a.ts","expected_hash":"xxh64:0123456789abcdef","edits":[{"operation":"insert_after","line":0,"content":["top"]}]}
```

```json
{"path":"src/a.ts","expected_hash":"xxh64:0123456789abcdef","edits":[{"operation":"replace_text","line":8,"old_text":"oldName","new_text":"newName"}]}
```

### Comparative benchmark methodology

Run repeated, fixed-temperature trials comparing:

- existing schema plus prose,
- existing schema with operation examples and shorter descriptions,
- fully discriminated `oneOf` schema,
- optionally a line/range simplification.

Fixtures should include all five operations, multiple ranges, empty strings, trailing newlines, CRLF, Unicode, quotes, backslashes, regex, nested JSON, TypeScript, shell/heredocs, ambiguous ranges, missing operations, multiline operands and wrong-line/wrong-bounds cases. Measure syntactic validity, schema validity, exact argument text, exact resulting bytes, first-attempt success, retry count, completion/reasoning tokens and elapsed time.

Do not benchmark isolated strings only; benchmark complete `edit_lines` argument objects and verify resulting file bytes.

### Recommendation

The smallest evidence-backed corrective assignment is:

1. Improve provider-schema conversion, especially llama.cpp, to retain supported operation constraints or provide a provider-compatible flattened branch description.
2. Add concise per-operation examples and explicit forbidden-field guidance to the native and text descriptions.
3. Keep `replace_text` semantics and all atomic fingerprint/range guarantees unchanged.
4. Defer removing `line` shorthand or splitting tools until trials show the ambiguity is worth the compatibility cost.

This is expected to help 12 unexpected-field and 4 missing-operation cases. It should not be assumed to prevent 22 wrong-line/missing-match cases or stale-coordinate failures.

## llamaCppSchema Git history

The reduced converter was introduced by commit `2a09de30ade0f346f0eb3df7c9d02c4279dac4f7` ("todos functional"). It first appeared as a general compatibility adapter for tool parameter schemas, not specifically for `edit_lines`. Commit `acbd7cb` retained and reformatted the converter during llama.cpp cancellation and inference-correlation work. The commit history contains no edit_lines-specific rationale or documented provider test demonstrating why nested constraints had to be removed.

The reduction was therefore likely a broad compatibility guard, not an established requirement from a provider grammar test. It introduced a real schema-information loss: nested `oneOf`, forbidden properties and operation bounds were absent. The current lossless clone is consistent with the local llama.cpp JSON-Schema grammar's support for those constructs. Unsupported provider patterns remain an upstream grammar limitation.

## Operation guidance revision

The revised native and text guidance explicitly separates whole-line/line-block operations from surgical `replace_text`, lists required/forbidden fields and newline constraints, and gives complete JSON examples. Prompt size decreased from 3,610 combined characters to 2,552, a 29.3% reduction.

## Operational guidance preservation

The revised guidance explicitly preserves:

1. Reusing `content_hash`/`next_expected_hash` for subsequent edits and rereading only after `stale_hash` or unavailable lines.
2. Empty `new_text` removes `replace_text.old_text`.
3. Terminal newline is not an extra source line.
4. EOF insertion preserves the final-newline convention.
5. Background editing does not take focus.
6. `save false` leaves disk unchanged.
7. `persisted` and `content_source` distinguish disk and buffer results.
8. `save_failed` with `current_hash` identifies an unpersisted buffer.
9. Exact overlap and touching-insertion boundary restrictions, while allowing adjacent non-overlapping ranges.
10. Complete examples for replace, delete, insert_before, insert_after and replace_text.

Tool results already communicate `next_expected_hash`, `persisted`, `content_source`, `current_hash` and `save_failed`; guidance duplicates only the concise rules needed before execution.

Final effective model-facing text measured 1,652 description characters and 1,242 guidance characters, 2,894 combined. This is compared with the original 3,610; the restored revision is 716 characters (19.8%) smaller and preserves all operational facts.

The native provider request test constructs the real `buildStreamingRequest` payload with `toolInstructions(..., native=true)` in the system message and `toolDefinition(tool).parameters` in the native tool. A separate text-protocol request uses `toolInstructions(..., native=false)` as the system payload. Both paths include all five operation examples.

## Provider constraint preservation correction

Strata is configured directly or through the llama.cpp provider identity, but the `Strata` OpenAI-compatible path uses `provider: "openai-compatible"` and is routed through the generic OpenAI-compatible request builder. It does not call `llamaCppSchema`; it receives the full `tool.parameters` object unchanged.

The llama.cpp provider path used `llamaCppSchema`, which only preserved type, enum/description, properties, required and items. It discarded `oneOf`, `anyOf`, `not`, `additionalProperties`, `pattern`, numeric bounds, string lengths and array bounds. The correction is lossless recursive JSON-Schema cloning: llama.cpp now receives the complete schema rather than a lossy subset.

The local llama.cpp JSON-Schema grammar implementation establishes support for `oneOf`, `anyOf`, `object/properties`, `additionalProperties`, arrays, patterns, string lengths and integer bounds. Unsupported patterns can still be reported by the upstream grammar as unsupported and remain a provider-side limitation. Runtime Moriarty validation is unchanged and continues to reject forbidden fields, malformed ranges and stale fingerprints.

Ordinary tool calls and Strata full-schema calls are unaffected. Native and MCP dispatch remain standard JSON. No historical JRS/Atom Balm Escape (ABE) activation, Strata modification or live inference was used.

### Research-only search-based replace_text

An explicit future field such as `match: "old_text"` plus `match_scope: "unique"` could allow fingerprint-verified search-based replacement without a supplied line. It must be opt-in and never silently correct an incorrect `line`.

The resolver should search the authoritative snapshot, require exactly one match across the file or a documented search scope, reject zero/ambiguous matches, preserve exact case-sensitive matching and forbid cross-line operands. It must reuse fingerprint verification, authorization and workspace scope, preserve overlap detection and descending original-snapshot application, and remain atomic. This semantic extension is not implemented.

## Implemented unique-match replace_text

The existing `replace_text` operation now accepts `match_scope: "unique"` with `old_text` and `new_text` and no `line`. It resolves exact literal occurrences against the fingerprint-verified authoritative snapshot, including unsaved editor content.

One occurrence produces a normal replace patch. Zero occurrences and multiple occurrences, including overlapping occurrences, return `invalid_range` and candidate line numbers where available. Supplying `line` together with `match_scope` is rejected as conflicting targeting.

All patches resolve against the same original snapshot and use the existing descending overlap detector. Existing line-specific calls remain unchanged. No regular-expression interpretation or whitespace/Unicode normalization is performed.

Complete interface:

```json
{"operation":"replace_text","match_scope":"unique","old_text":"timeout = 500","new_text":"timeout = 2000"}
```

It requires fingerprint verification, rejects `line` plus `match_scope`, and reports candidate line numbers for ambiguous matches. The standalone suite verifies exact quotes/backslashes, regex text, Unicode, empty replacement, missing/multiple/overlapping matches, stale fingerprints, unsaved text, mixed edits and overlap rejection.

### Final search hardening

Unique-match resolution uses `indexOf`/`indexOf`-bounded advancement, retaining only the first offset and at most 20 candidate line numbers. It advances one character after each match so overlapping occurrences are detected. It does not allocate an offset array for every occurrence. Ambiguity messages report the exact match count and bound candidate-line output.

The VS Code suite now directly invokes `applyDocumentLineEdits` for successful unique replacement, dirty editor text, ambiguous rejection, stale rejection, mixed edits, mixed overlap and existing line-specific compatibility.

## Parser correctness findings

Commit `e0f13e7` added duplicate-key detection, narrow malformed-`path` text repair and text-call object-boundary handling. `parseLenientJson` is shared by native and text argument parsing; native `toolCallCollector` concatenates fragments before `parseArguments` calls it.

The distinction is:

- Standard escaped key `{"path\\\"":"src/a.ts"}` decodes to `path"` and is accepted only as a uniquely recoverable top-level key mapped to `path`.
- A key conflict containing both `path` and `path"` is rejected.
- Syntactically malformed text such as `"path"":` is a separate repair case and is repaired only when no valid/conflicting `path` key exists.
- Duplicate keys are rejected at every object nesting level.

Valid standard JSON strings and replacement content are parsed first and are not passed through repair unless strict parsing fails.

Existing trace events record provider tool-call fragments, parsed arguments and execution start/results. No private traces or credentials are committed.

### Final parser hardening

Native text-capable tools that are not `edit_lines` use `parseLenientJson`; native `edit_lines` now uses `parseStrictJson`, so malformed JSON is rejected rather than repaired before dispatch. Decoded `path"` is normalized only as an unambiguous top-level/wrapper argument key at the `edit_lines` tool boundary. Conflicting `path` plus `path"` and nested duplicate keys are rejected. Valid standard JSON remains strict and replacement content is never rewritten.

Native llama.cpp SSE fragments are assembled by call index and argument concatenation; deterministic tests split escape boundaries and interleave two calls. Text-protocol parsing remains a separate compatibility path.

## Schema-aware argument normalization boundary

JSON parsing and tool normalization are separate. `parseLenientJson` parses strict JSON first, repairs only documented text-protocol syntax, and retains duplicate-key detection. It no longer rewrites tool property names.

Native `parseArguments` and text `parseJsonCall` call `normalizeToolArgumentsForName` after the tool name and argument object are known. Only `edit_lines` normalizes a top-level decoded `path"` key. It rejects both `path` and `path"` and leaves unrelated tools unchanged. Nested properties are never renamed.

Existing `repairJson` remains a text-protocol/lenient parser behavior. It does not run on valid standard JSON and does not alter replacement content after strict parsing succeeds.

## Pipeline

1. Provider SSE/HTTP chunks are adapted to `ChatToolCall` deltas.
2. `toolCallCollector` assembles calls by stream `index`, concatenating argument fragments once.
3. Native arguments arrive as a string and are parsed in `parseArguments`; native `edit_lines` uses strict JSON plus duplicate-key/schema-aware normalization, while other native tools retain their existing parser behavior.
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

## Provider correction verification

Pre-correction focused evidence, source revision `91c672b29bd0d51d9b4d40e3681a93dd27c75f94`: 1 pass, 2 fail. The failures showed lost generic constraints and absent edit_lines `oneOf`.

Post-correction evidence is retained under:

- Provider conversion: `/home/stark/.copilot/session-state/d0e40631-4cf5-4cf3-80db-7466bed7f8b0/files/provider-schema-results/after/reports/context/moriarty-2026-11-30T21-11-37-815Z-f4d4ed64/run.json`
- Line editing: `/home/stark/.copilot/session-state/d0e40631-4cf5-4cf3-80db-7466bed7f8b0/files/provider-schema-results/after/reports/line-edit/moriarty-2026-11-30T21-11-46-033Z-68b6eaf3/run.json`
- Tool protocol: `/home/stark/.copilot/session-state/d0e40631-4cf5-4cf3-80db-7466bed7f8b0/files/provider-schema-results/after/reports/chat-tools/moriarty-2026-11-30T21-11-53-578Z-1e05bcff/run.json`

Post-correction counts: provider conversion 22/22, line editing 105/105, tool protocol 49/49. TypeScript compilation, lint, production build and `git diff --check` pass.
