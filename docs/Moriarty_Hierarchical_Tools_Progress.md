# Moriarty Hierarchical Tools Implementation Progress

**Branch:** `feature/hierarchical-tools`
**Base:** integrated `week50`
**Revision:** first implementation slice

## Implemented

- Added a reusable Moriarty hierarchy registry for dynamic namespaces, methods, parameter concepts, discovery, manuals and JSON invocation normalization.
- Added a public `git` tool V2 selected by `moriarty.hierarchicalToolsEnabled` (default false). Disabled mode retains the original `git` implementation.
- Registered the Git namespace and its status, inspect, prepare/commit/push, branch, query, grep and man contracts.
- Added structured JSON array argument support for authorized read-only Git subcommands.
- Added sparse Git V2 commit and preparation responses.
- Added successful merge commit cleanup for stale MERGE_HEAD-family state.
- Applied Rule 0 in historical edit reconciliation: matching successful post-mutation content overrides host/operation liveness conflicts.

## Root causes identified

- The Git original implementation mixes legacy argument handling and typed operations, which allowed array framing to become ambiguous and made inventory shaping easier to misreport.
- Commit inventory omitted markers were derived too aggressively from expected vs observed path sets rather than actual commit-tree inventory.
- Custom commit-tree merges did not consistently settle MERGE_HEAD family state.
- Historical edit reconciliation gave host/operation ownership liveness precedence over definitive post-mutation content hash matches.

## Verification status

- Hierarchical slice: 3 passing, 0 failing (exit 0).
- Git dispatch: 26 passing, 0 failing (exit 0).
- Git attribution: 14 passing, 0 failing (exit 0).
- Git transaction: 30 passing, 0 failing (exit 0).
- Git index staging: 20 passing, 0 failing (exit 0).
- Git stage 8: 36 passing, 0 failing (exit 0).
- Diagnostics: no TypeScript diagnostics in the new registry, Git V2, or focused test.

## Remaining work

- Complete targeted test execution and correct any diagnostics.
- Expand chain/search behavior and result composition tests.
- Run the standalone Git regression baseline.
- Record final test results and commit/push the branch.
