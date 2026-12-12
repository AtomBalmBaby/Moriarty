# Moriarty Hierarchical Tools Implementation Progress

**Branch:** `feature/hierarchical-tools`
**Base:** integrated `week50`
**Revision:** reconciliation increment after baseline commit `73e6fd52`
**Commit target:** existing `feature/hierarchical-tools` branch

## Implemented

- Added a reusable Moriarty hierarchy registry for dynamic namespaces, methods, parameter concepts, discovery, manuals, JSON invocation normalization and typed result composition.
- Removed Git-owned dotted-expression regex parsing; Git expressions now enter through the generic registry parser and dispatcher.
- Added synthetic namespace coverage without production-tool migration.
- Added public `git` V2 provider transport with `expression`, structured `operation` compatibility and structured `args`; no V2/legacy implementation name is exposed.
- Registered Git namespace contracts and result composition contracts for status, commit, discovery and manuals.
- Preserved original Git implementation and disabled-mode selection.
- Kept Rule 0 as the primary attribution rule in Git preparation and historical edit settlement evidence.
- Corrected merge commit inventory comparison to include merge-parent differences.
- Settled MERGE_HEAD, MERGE_MSG and MERGE_MODE after successful merge commits.
- Preserved sparse commit/prepare responses and complete service evidence.

## Root causes identified

- The baseline had a Git-specific regex parser and did not route calls through registered generic handlers.
- The provider-facing Git catalog still advertised the legacy typed/args interface rather than the hierarchical contract.
- Merge commit inventory used a first-parent-only diff in one path; merge-parent comparison now uses merge-aware inventory.
- MERGE_HEAD-family cleanup was split outside the Git execution service and could remain stale.
- Framework result composition and synthetic extensibility were untested.

## Verification status

- Git attribution: 14 passing, 0 failing (exit 0), including direct Rule 0 commit preparation and execution.
- Git transaction: 30 passing, 0 failing (exit 0), including merge-parent and MERGE_HEAD-family cleanup assertions.
- Git dispatch: 26 passing, 0 failing (exit 0).
- Hierarchical focused suite: 6 passing, 0 failing (exit 0).
- Full standalone gate: 1674 passing, 0 failing, 9 skipped (exit 0); 1683 discovered, 1683 selected, 1683 executed.
- Diagnostics: no TypeScript diagnostics in the hierarchy registry, Git V2, Git service, or hierarchical standalone test.

## Outstanding limitations

- Live VS Code integration discovery did not discover standalone files; it was not counted as a pass.
- Live inference/provider calls require explicit live credentials and remain outside the offline harness.
- Additional production domains are intentionally not migrated.
