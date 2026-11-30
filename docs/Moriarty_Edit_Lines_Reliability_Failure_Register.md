# Moriarty edit_lines Failure Register

Frequency is unknown for historical cases because the available SQLite database was empty and contained no trace data. The entries below are reproducible failure classes, not measured historical observations.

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
