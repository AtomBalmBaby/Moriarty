# Moriarty edit_lines Failure Register

Historical evidence now comes from the refreshed 58 MB SQLite database and its WAL. The snapshot contains 291 `edit_lines` observations: 164 successful/current and 127 failed. Recorded failure-code frequencies are: `invalid_range` 59, `stale_hash` 22, `application_failed` 16, `invalid_argument_type` 15, `missing_target` 5, `hash_unproven` 4, `invalid_hash` 4, `permission_denied` 1, and `overlapping_edits` 1.

Additional argument-pattern counts:

- 9 observations omitted `path` in their normalized arguments.
- 22 failed outputs explicitly reported `stale_hash`.
- 127 observations failed overall.
- 164 observations were successful/current.

These counts describe recorded tool observations, not provider generation or retry attempts. The original provider fragments and model/provider identities are unavailable in dedicated fields.

| Class | Sanitized example | Cause category | Evidence | Result |
|---|---|---|---|---|
| Malformed property name | `{"path"": "src/a.ts"}` | Invalid model JSON / lenient parser input | Reproducer added | Unique `path` quote repair permitted only without a valid/conflicting `path` |
| Missing path | Arguments contain hash and edits only | Semantic resolution issue | Existing fingerprint resolver tests | Resolve one unique hash match; ambiguous/missing target refused |
| Stale fingerprint | Hash for old file text | Stale semantic data | Existing line-edit tests | `stale_hash`, no modification |
| String boolean | `save: "false"` | Schema/type violation | Existing strict argument tests | `save="false"` currently accepts as true/false spelling; this is a compatibility normalizer, not replacement content |
| Malformed quote | Unescaped quote in string content | Invalid model JSON | Reproducer in parser suite | Rejected unless repair remains unambiguous |
| Backslash | `C:\temp\a.ts` | Valid JSON with invalid escape spelling | Repair test | Invalid `\t`/`\a` sequences are conservatively preserved |
| Nested JSON | Edit content containing JSON object text | Valid JSON content | Exact-content regression | Preserved by JSON string escaping and no second decoding |
| Regular expression | `/\d+\.(ts|tsx)$/g` | Valid JSON content | Exact-content regression | Preserved exactly |
| Multiline content | Array entry with newline characters | Schema violation | Existing range tests | Rejected; use separate complete lines |
| TypeScript template literal | `` `value: ${name}` `` | Valid JSON content | Exact-content regression | Preserved |
| Shell/heredoc | Complete lines containing heredoc syntax | Valid JSON content | Exact-content regression | Preserved |
| Truncated JSON | Missing closing brace/string | Incomplete generated data | Existing text-call tests | Not executed |
| Duplicate key | Two `path` properties | Ambiguous JSON object | Regressions | Refused |
| Retry/recovery | First malformed call, then standard JSON | Model recovery | No authentic trace available | No success frequency available |
| Shell modification | Model invokes shell instead of edit_lines | Model strategy, not parser evidence | No authentic trace available | Host shell writes remain outside Moriarty edit audit |

Historical JRS benchmark records keep the JRS name for reproducibility. The technique is now officially **Atom Balm Escape (ABE)** and remains an independent project not enabled in Moriarty.

## Unique-match replace_text implementation

The 22 wrong-line/missing-match historical failures may benefit from explicit `match_scope:"unique"` calls, but live model performance is not established. The implementation requires exactly one exact match and never silently falls back from line-specific replacement.
The resolver uses bounded candidate-line diagnostics and overlapping-aware literal search, verified by large-document and repeated-substring standalone cases.

## Parser correction status

The generic parser no longer normalizes property names. Decoded `path"` recovery is schema-aware and edit_lines-only. Conflicts and nested duplicates are rejected before execution. Native SSE fragments are assembled before this normalization boundary.

## Parser correction status

Commit `e0f13e7` is shared by native and text parsing because `parseLenientJson` is used after native argument assembly. Decoded `path"` keys are normalized only when unique; conflicts and nested duplicates are rejected. Syntactic malformed-property repair remains separate and does not decode replacement content.

## Benchmark evidence

The local JSONL contains 28 rows and no v6 results. It records:

- v4 standard JSON: 5/7 exact in the compact result aggregate, with invalid regex JSON in one row.
- v4 raw marker: 7/7 exact.
- v4 hex: 5/6 exact where rows were recorded.
- v5 character substitution: 2/7 exact, 9,536 completion tokens, 311.873 seconds.

v6 is prepared and its offline codec self-test passes, including raw-string codec round trips and malformed-input checks. No v6 live inference was run.

## Investigated invalid_range breakdown

All 59 recorded `invalid_range` observations were examined by parsing the stored payload JSON and its `error.code`/`error.message`. The retained normalized `arguments_json` is not a complete edit argument object for these observations; it is generally only `{"path": ...}`. Therefore original full model arguments and provider fragments are unavailable, and no count is inferred from substring matching.

| Subcategory | Count | Establishment |
|---|---:|---|
| `replace_text.old_text` on another line or no matching line retained | 22 | Structured diagnostic: 13 identify an alternate line, 9 report no match on the named line |
| Operation-specific unexpected fields | 12 | Structured unexpected-field diagnostics |
| `replace_text` operand contains newline/carriage return | 12 | 4 `old_text`, 8 `new_text` |
| Ambiguous `line` combined with `start_line`/`end_line` | 4 | Structured ambiguity diagnostic |
| Missing `operation` | 4 | Structured unknown-operation diagnostic |
| Insertion boundary outside accepted bounds | 2 | Structured `Invalid insertion line` diagnostic |
| Line shorthand outside file bounds | 1 | Structured `Invalid line shorthand` diagnostic |
| Inclusive range outside/reversed against file bounds | 1 | Structured `Invalid inclusive range` diagnostic |
| Line outside bounds with a needs-one-through-N diagnostic | 1 | Structured line-bound diagnostic |
| Unknown due to unavailable full arguments | 0 | No unclassified retained diagnostics |

The operation-specific field breakdown within 12 cases is:

- `replace_text` with `content`: 4
- `replace_text` with `end_line`: 2
- `replace_text` with `start_line` and `end_line`: 1
- `delete` with `content`: 2
- `insert_after` with `start_line` and `end_line`: 1
- `replace` with `old_text` and `new_text`: 1
- `insert_before` with `start_line` and `end_line`: 1

### Cause assessment

- Model-generation/schema problem: 36 cases are strongly model-side (`replace_text` wrong/missing match 22, missing/unknown operation 4, unexpected fields 12).
- Semantically invalid model arguments: 12 multiline operand cases and 4 ambiguous range structures. Moriarty rejected them without modification.
- Moriarty 1-based bounds: 5 line/insertion-bound cases match the implemented bounds. No valid range was proven incorrectly rejected.
- Insufficient evidence: 22 wrong-line/missing-match cases and 1 out-of-bounds line case do not retain enough requested argument text to prove intent, stale knowledge or index origin.

No implementation defect was established. No `start_line > end_line` diagnostic was established; no zero-based diagnostic was established; no incorrect rejection of a proven valid range was established.

### Snapshot verification

Twenty target paths occurred. Eighteen have retained document metadata/text; 2 have no retained document. Reported `total_lines` matched retained text for 1/59 observations, mismatched for 52/59, and 6/59 had no document text for comparison. The mismatches show snapshot revisions differ, not that Moriarty incorrectly calculated a range.

Any later successful `edit_lines` call on the same target was found for 58/59 observations; 1 had no later success in the record. This association is by target and timestamp only and does not prove the later call corrected the same edit intent.

### Sanitized representative fixtures

- Unexpected fields: `{"operation":"replace_text","line":2,"old_text":"old","new_text":"new","content":["new"]}` is refused for using `content`.
- Wrong line: `{"operation":"replace_text","line":212,"old_text":"literal","new_text":"replacement"}` can be refused when the literal is on line 209.
- Multiline operand: `{"operation":"replace_text","line":654,"old_text":"prefix","new_text":"line1\nline2"}` is refused.
- Ambiguous range: `{"operation":"replace","line":10,"start_line":10,"end_line":12,"content":["x"]}` is refused.
- Missing operation: `{"old_text":"old","new_text":"new","line":12}` is refused for lacking `operation`.

## Operation schema correlation

- 12 unexpected-field failures are consistent with providers that flatten the item schema or model that mixes conventions from multiple operations.
- 12 multiline `replace_text` operand failures are semantically invalid under the existing JSON Schema and runtime. Clearer examples can help, but the schema already forbids carriage returns/newlines.
- 4 ambiguous range failures combine `line` with `start_line`/`end_line`; removing the shorthand or simplifying to ranges only could eliminate this ambiguity.
- 4 missing-operation failures are direct model generation failures. The outer item schema requires `operation`, but text-mode and provider-converted schemas must present it clearly.
- 22 wrong-line/missing-match failures are not evidence of operation-schema ambiguity. They remain stale-coordinate, wrong-source-line or exact-match problems and require separate diagnostics/benchmarking.

The llama.cpp adapter previously dropped `oneOf`, `anyOf`, `not`, `additionalProperties`, and `pattern`; that lossy conversion has now been corrected to lossless recursive schema cloning. Strata's OpenAI-compatible path already received the full schema and needs no converter-specific change. Historical provider/model attribution remains unavailable, so these observations cannot prove which converter produced a given failure.

### User-supplied live v6 benchmark

The user supplied one live v6 comparison for `qwen3.8-flash-next-iq2_xs` at `http://localhost:8081/v1`:

| Case | JSON exact | JSON seconds | JSON tokens | JRS-square exact | JRS seconds | JRS tokens |
|---|---|---:|---:|---|---:|---:|
| ASCII | Pass | 6.0 | 165 | Pass | 10.9 | 296 |
| Quotes | Pass | 5.9 | 170 | Pass | 8.6 | 257 |
| Escapes | Pass | 69.2 | 2210 | Pass | 25.5 | 876 |
| Regex | Pass | 341.7 | 9104 | Pass | 26.4 | 653 |
| Nested JSON | Fail | 927.8 | 24650 | Pass | 37.1 | 1092 |
| TypeScript | Fail | 56.1 | 1511 | Pass | 140.8 | 4393 |
| Shell | Pass | 21.3 | 599 | Pass | 22.0 | 627 |

Reported totals: JSON 5/7 exact, JRS-square 7/7 exact, JSON 38,409 completion tokens and 1,428.1 seconds, JRS-square 8,194 tokens and 271.3 seconds. This is one invocation, not statistical evidence, native tool-call compatibility or proof of file modification.

## Parser and native dispatch status

Native `edit_lines` arguments use strict JSON and duplicate-key rejection, so malformed loose JSON and repairable replacement content are not executed. Generic text-tool parsing retains documented lenient repair for compatible protocols. Decoded `path"` normalization occurs only in edit_lines native/text argument dispatch and rejects conflicts.
