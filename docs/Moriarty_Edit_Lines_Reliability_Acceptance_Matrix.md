# Moriarty edit_lines Reliability Acceptance Matrix

| Requirement | Evidence | Status | Remaining limitation |
|---|---|---|---|
| Preserve standard JSON | Existing native JSON scalar/array tests | Pass | Provider cannot be controlled outside Moriarty |
| Escaped quote/backslash | Existing repair and exact-content tests | Pass | A malformed quote is not reconstructed inside arbitrary ambiguous string text |
| Nested JSON | Exact complex-content replacement test | Pass | Not a JSON nested-argument repair |
| Regex | Exact complex-content replacement test | Pass | Backslashes are preserved only if the received JSON value is valid |
| Multiline replacement | Existing line-array and exact-content tests | Pass | `content` values must not contain line separators |
| Unicode/supplementary plane | Exact Unicode byte regression | Pass | Text encoding is UTF-8 on test fixture |
| Windows path text | Exact backslash fixture | Pass | No host path conversion |
| TypeScript template | Exact complex-content fixture | Pass | `${}` is ordinary string content |
| Shell/heredoc | Exact line-array fixture | Pass | Shell execution is not edited by this tool |
| Multiple ranges | Existing 104-test line-edit suite | Pass | Original snapshot rules remain |
| Streaming boundaries | Text-call fragment assertions | Pass | Native fragment accumulator must receive `index` consistently |
| Duplicate keys | Parser detail and text-call test | Pass | Duplicate keys are never disambiguated |
| Missing/malformed arguments | Existing argument tests | Pass | Missing content is never guessed |
| Truncated JSON | Existing cut-off text-call tests | Pass | Native truncated strings depend on provider transport |
| Excessively large arguments | Existing read/line budgets | Partial | Dedicated argument-size policy remains provider-dependent |
| No modification on rejection | Fixture transaction assertions | Pass | Sink/authorization failures are separate outcomes |
| Exact bytes for success | `Buffer.compare`/`fs.readFileSync` fixture | Pass | Sink test does not emulate VS Code disk formatting |
| Fingerprint and atomic guarantees | Existing line-edit suite | Pass | Save-time external conflicts remain surfaced, not overwritten |

## Initial and final focused results

- Baseline standalone `line-edit`: 102 passing, 0 failing.
- Final harness `line-edit`: 104 passing, 0 failing.
- Final harness `chat-tools`: 49 passing, 0 failing.
- Final direct suites: line-edit 104/104 and chat-tools 49/49.
- TypeScript compilation: passing.
- ESLint: passing.
- Production build: passing.
- `git diff --check`: passing.
- Refreshed historical SQLite snapshot: integrity `ok`; 291 edit observations, 127 failed and 164 successful/current.
- Blob inventory: 1,568 blobs; 13 file-backed, 1,555 inline; 291 edit payload blobs, 286 inline and 5 file-backed.
- Benchmark JSONL: 28 rows across v4/v5; v5 substitution 2/7 exact; v6 has no live-result rows.
- `invalid_range` investigation: all 59 observations classified from parsed payload JSON; no valid-range implementation defect established.
- Historical snapshot verification: 20 target paths, 18 with document metadata/text, 2 absent; reported line counts differ on 52/59 observations.
- Provider constraint preservation: generic and edit_lines provider regressions pass; llama.cpp receives full nested schema and Strata/OpenAI-compatible receives it unchanged.
- Provider correction before/after: pre-correction 1 pass/2 fail; post-correction context 22/22, line-edit 105/105, chat-tools 49/49.
- Operation guidance: native and text protocol test passes; combined prompt guidance is 2,552 characters versus 3,610 baseline (29.3% reduction).
- Final guidance verification: native and text provider-payload tests pass; context 22/22, line-edit 107/107, chat-tools 49/49; TypeScript, lint, build and diff checks pass.
- Final guidance size: description 1,652 + guidance 1,242 = 2,894 characters, 716 characters (19.8%) below 3,610 baseline.
- Unique-match replace_text: standalone suite proves unique/ambiguous/missing/conflicting/stale/mixed/overlap behavior and exact resulting text; VS Code integration remains optional follow-up evidence.
- Unique-match final harness: line-edit 117/117, context 22/22, chat-tools 49/49; VS Code line-edit 57 pass/6 pending/0 fail.
- Final hardening harness: standalone line-edit 118/118, context 22/22, chat-tools 49/49; VS Code line-edit 64 pass/6 pending/0 fail. TypeScript, lint, build and diff checks pass.
- Parser hardening: chat-tools 50/50, llama.cpp streaming 15/15, line-edit 118/118, context 22/22; VS Code 64 pass/6 pending/0 fail.
- Strict native edit_lines: duplicate and repairable malformed arguments are rejected before sink dispatch; decoded `path"` is normalized only through the edit_lines boundary.
- Fresh final acceptance runs: chat-tools 52/52, llama.cpp streaming 15/15, line-edit 118/118, context 22/22, VS Code 64 pass/6 pending/0 fail.

## Final branch classification

- Implemented and verified: standard JSON parsing, schema-aware edit_lines path key normalization, duplicate-key rejection, native SSE argument assembly, unique-match targeting, exact mixed-edit overlap checks, provider schema preservation, native/text guidance and real VS Code editing.
- Implemented but incomplete live-model verification: unique-match mode; live inference improvement is not claimed.
- Research completed: historical JRS, now Atom Balm Escape (ABE), provider constrained generation, search-based targeting and parser failure causes.
- Deferred: ABE integration and unique-match live benchmark adoption.
- Unresolved: provider-specific live grammar behavior beyond the established schema-conversion and offline grammar evidence; live model retry/recovery behavior; provider-received versus model-original malformed argument provenance.
