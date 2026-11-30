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

## Benchmark evidence

The local JSONL contains 28 rows and no v6 results. It records:

- v4 standard JSON: 5/7 exact in the compact result aggregate, with invalid regex JSON in one row.
- v4 raw marker: 7/7 exact.
- v4 hex: 5/6 exact where rows were recorded.
- v5 character substitution: 2/7 exact, 9,536 completion tokens, 311.873 seconds.

v6 is prepared and its offline codec self-test passes, including raw-string codec round trips and malformed-input checks. No v6 live inference was run.
