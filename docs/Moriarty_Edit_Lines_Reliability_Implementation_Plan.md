# Moriarty edit_lines Reliability Implementation Plan

## Completed

1. Added short-lived, batch-scoped targeted repair of failed tool calls through `repair_tool_call`.
2. Added database-backed hash-only `edit_lines` resolution through the unified project SQLite fingerprint index.

1. Preserved and integrity-checked a separate SQLite research snapshot.
2. Verified both remotes and created the implementation branch from published `week49`.
3. Traced native/text/SSE tool-call parsing and the edit planning/application pipeline.
4. Added duplicate-key rejection.
5. Added uniquely identifiable `path` quote repair; valid/conflicting forms remain rejected.
6. Added exact complex-content and streaming-boundary regressions.
7. Verified standard JSON remains lossless through native argument readers and line patching.

## Tool-call repair and database hash resolution

Validation failures retain the complete available original invocation and expose a stable `repair_call_id`. The model submits a small correction map through `repair_tool_call`; the retained invocation is reconstructed only from explicit corrections, revalidated, and passed through authorization and source-fingerprint checks. Repairs remain valid only in the immediate recovery sequence and are consumed or invalidated at successful execution, task/conversation/cancellation boundaries and subsequent unrelated success. Historical evidence remains independent of repair eligibility.

Hash-only `edit_lines` resolution uses the unified project SQLite database and the indexed `documents.fingerprint` column. Coverage is calculated from applicable project records and affected dirty/pending/deleted paths, not aggregate synchronization health. Intentionally skipped or failed records are distinguished from eligible records with unknown fingerprints. A unique live target resolves automatically; duplicate live matches require `path`; no database-backed resolution enumerates or rehashes the whole workspace.

## Standard JSON improvements

- Keep required `expected_hash` and `edits`.
- Retain operation-specific `oneOf` and exact field descriptions.
- Avoid payload examples that encourage `edits` as a JSON string.
- Prefer `replace_text` for a short substring and line arrays for line replacements.
- Preserve provider native tool format; do not duplicate proprietary grammar markers.

## Constrained generation

Moriarty currently supports hosted JSON-object mode and has llama.cpp grammar fallback behavior. That prevents some malformed syntax when the provider accepts the OpenAI-compatible grammar/schema fields, but it cannot prevent stale hashes, wrong ranges, semantic content errors or provider disagreement.

Strata support must be probed separately; no live benchmark or provider modification was performed for this assignment.

## Historical JRS / Atom Balm Escape (ABE)

The historical experiment was named JRS and is now officially **Atom Balm Escape (ABE)**. ABE is not enabled in Moriarty and is developed independently. Historical JRS scripts, filenames and results remain unchanged. See the Moriarty proposal for feasibility and grammar requirements.

The v6 benchmark script and offline codecs are present. Its offline self-test passes. The JSONL contains no v6 live benchmark rows, so no provider-preservation or statistical conclusion is available.

## Recommended operation-schema corrective assignment

The provider constraint correction is now implemented as lossless recursive schema cloning for llama.cpp. Strata's OpenAI-compatible path already forwards the full schema. The local llama.cpp schema grammar supports the relevant operation discriminators and object constraints. Historical provider/model attribution remains unavailable.

Add complete per-operation examples and explicit forbidden-field statements. Keep standard JSON, native dispatch and atomic multi-range batching unchanged. Do not add separate tools or remove `line` shorthand as the first change; those are larger compatibility changes.

Proposed benchmark cases should include the 12 unexpected-field patterns, 12 multiline operand patterns, 4 ambiguous-range patterns, 4 missing-operation patterns, 22 wrong-line/missing-match patterns, and long-line `replace_text` cases that verify exact resulting bytes. The benchmark should distinguish schema-generation improvements from stale-coordinate problems.

## Operation guidance revision

The revised native/text guidance preserves all five operations, atomic mixed-operation batches, fingerprint verification and runtime validation. It distinguishes whole-line/line-block operations from surgical `replace_text`.

Measured effective guidance size:

- Original: description 2,840 + guidance 770 = 3,610 characters
- First revision: description 1,684 + guidance 868 = 2,552 characters
- Final restored revision: description 1,652 + guidance 1,242 = 2,894 characters

The final revision restores the operational facts and all five examples while remaining 716 characters (19.8%) below the original combined size.

The actual provider-payload test builds a real native and text-protocol request. It verifies that the native function description and native/text system guidance carry the examples and save/stale/line-state instructions.

## Unique-match implementation

Production implementation adds `match_scope: "unique"` to `replace_text` schema and guidance. The runtime verifies the fingerprint before target resolution, counts overlapping literal occurrences, rejects zero/multiple/conflicting targets and converts the unique offset to an original-snapshot patch. Mixed line-specific, unique, whole-line and insertion patches pass through the existing overlap and descending-application planner.

No live model performance claim is made; this addresses target selection/retry failure classes only if the model chooses the new mode and supplies exact text.

### Regression evidence

- Pre-implementation focused evidence: 3 pass, 5 fail among unique/mixed cases.
- Post-implementation standalone line-edit suite: 118 pass, 0 fail.
- Context: 22 pass, 0 fail.
- Chat tools: 49 pass, 0 fail.
- VS Code line-edit suite: 64 pass, 6 pending, 0 fail.
- TypeScript, lint and build pass.

## Unique-match hardening verification

Search uses `indexOf` with overlapping-safe advancement and retains only one first offset plus at most 20 candidate lines. Standalone coverage includes large documents, 101 repeated matches and overlapping occurrences.

VS Code coverage invokes the real `applyDocumentLineEdits` path for persisted unique success, unsaved editor text, ambiguity, stale fingerprint, mixed edits, overlap and line-specific compatibility.

## Parser hardening verification

`parseLenientJson` is used by both native and text calls. Decoded `path"` keys are normalized only when unambiguous; conflicting `path`/`path"` keys and nested duplicate keys are rejected. Syntactic extra-quote repair remains separate and conservative. Native llama.cpp SSE fragments are assembled by index and argument concatenation before parsing.

## Final parser hardening verification

Final standalone counts: chat tools 50/50, llama.cpp native streaming 15/15, line edit 118/118, context/provider 22/22. VS Code line edit 64 pass, 6 pending, 0 fail. TypeScript, lint, build and diff checks pass.

Native `edit_lines` uses strict JSON and duplicate-key detection; it does not invoke `repairJson` or `repairUniquePropertyQuote` on malformed replacement content. The decoded `path"` repair is schema-aware and only edit_lines-specific.

## Provider verification evidence

Before correction: 1 pass, 2 fail in the focused provider constraint subset.

After correction: 22 provider-conversion tests, 118 line-edit tests and 50 tool-protocol tests pass through the repository harness. Native llama.cpp streaming 15/15 passes. Compilation, lint and build pass.
