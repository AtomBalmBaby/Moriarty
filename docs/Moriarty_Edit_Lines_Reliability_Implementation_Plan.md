# Moriarty edit_lines Reliability Implementation Plan

## Completed

1. Preserved and integrity-checked a separate SQLite research snapshot.
2. Verified both remotes and created the implementation branch from published `week49`.
3. Traced native/text/SSE tool-call parsing and the edit planning/application pipeline.
4. Added duplicate-key rejection.
5. Added uniquely identifiable `path` quote repair; valid/conflicting forms remain rejected.
6. Added exact complex-content and streaming-boundary regressions.
7. Verified standard JSON remains lossless through native argument readers and line patching.

## Standard JSON improvements

- Keep required `expected_hash` and `edits`.
- Retain operation-specific `oneOf` and exact field descriptions.
- Avoid payload examples that encourage `edits` as a JSON string.
- Prefer `replace_text` for a short substring and line arrays for line replacements.
- Preserve provider native tool format; do not duplicate proprietary grammar markers.

## Constrained generation

Moriarty currently supports hosted JSON-object mode and has llama.cpp grammar fallback behavior. That prevents some malformed syntax when the provider accepts the OpenAI-compatible grammar/schema fields, but it cannot prevent stale hashes, wrong ranges, semantic content errors or provider disagreement.

Strata support must be probed separately; no live benchmark or provider modification was performed for this assignment.

## JRS

JRS is not enabled. It is rejected from production dispatch and schemas. See the proposal for feasibility and grammar requirements.

The v6 benchmark script and offline codecs are present. Its offline self-test passes. The JSONL contains no v6 live benchmark rows, so no provider-preservation or statistical conclusion is available.
