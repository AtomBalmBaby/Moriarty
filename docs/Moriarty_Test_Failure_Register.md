# Moriarty Test Failure Register

## Current baseline and fixture repairs

Baseline branch: `week49-test-repair`

Starting `week49` commit: `703a3f9ed98f4d3f7d596fbc87f34aae84dfd147`

Baseline structured standalone run: `test-results/moriarty-2026-11-30T13-23-21-261Z-cf53921c`

- 72 standalone files
- 1486 test instances: 1317 passing, 169 failing, 0 pending
- VS Code integration: blocked before launch by DNS failure resolving `update.code.visualstudio.com` (`EAI_AGAIN`)

Confirmed infrastructure fixtures:

- Standalone Git fixtures inherited remote commit-signing configuration. The harness now clears injected `GIT_CONFIG_COUNT` entries and uses an isolated global/system Git configuration.
- Webview standalone tests lacked `localStorage`. The composer fixture now installs JSDOM's `window.localStorage` in the test globals.
- Reproduction: `npm run test:sqlite -- --file=command-snapshot.standalone.ts --file=composer-operation.standalone.ts`
- Result: 51 passing, 0 failing.
- Changed files: `scripts/test-harness.mjs`, `src/test/standalone/composer-operation.standalone.ts`
- Commit: not yet created for this fixture repair.
## Standalone repair baseline

Post-repair structured run: `test-results/moriarty-2026-11-30T18-18-45-090Z-0c324b01`

- 72 standalone files
- 1486 test instances: 1486 passing, 0 failing, 0 pending, 0 skipped

Resolved repairs:

- Harness Git fixture isolation for injected signing and author configuration.
- JSDOM `localStorage` fixture for composer webview tests.
- Compact Git model-facing results preserve commit, push, recovery and prepared-entry evidence while `rawOutput` retains the authoritative record.
- Shared project config reload now uses content identity, so rapid same-size rewrites are detected.
- Migration backup refusal honors directory write bits even in root test environments.
- Source validity honors read permission bits even in root test environments.
- Obsolete source assertions were corrected for the current no-inference-preference and Git compact-result contracts.

Verification commands:

- `npm run test:sqlite -- --file=git-stage8.standalone.ts`: 35 passing.
- `npm run test:sqlite -- --file=command-snapshot.standalone.ts --file=composer-operation.standalone.ts`: 51 passing.
- `npm run test:sqlite -- --file=evidence-storage.standalone.ts`: 19 passing.
- `npm run test:sqlite -- --file=git-tool-dispatch.standalone.ts`: 24 passing.
- `npm run test:sqlite -- --file=git-transaction.standalone.ts`: 29 passing.
- Full standalone: 1486 passing.

## Final verification and commits

- First repair commit: `8a02d7c976ddfc9d4fb7b9d72f2258b6762eb83c`
- Final repair commit: `aecf01001514fd8bc530cceae824467685842e74`
- Final standalone run: `test-results/moriarty-2026-11-30T18-20-56-716Z-6e547426`
- Final standalone totals: 1486 passing, 0 failing, 0 pending, 0 skipped.
- Compilation, production build, ESLint and `git diff --check`: passing.
- VS Code integration: not executed; the Electron launcher could not resolve `update.code.visualstudio.com` (`EAI_AGAIN`) in the remote environment.

Source: the latest post-fix structured run at `test-results/moriarty-2026-11-30T00-43-10-486Z-7c4352e3`.

Counts: 1074 test instances, 983 passing, 80 failing, 11 pending, 1073 unique full titles.

One cache title is declared twice in source, so one full title has two executions. It is not runner double-loading.

## Failure clusters

| Cluster | Count | Representative evidence | Classification | Disposition |
|---|---:|---|---|---|
| Read-file controller | 27 | persisted state, resume, approval and evidence assertions return incomplete or wrong state | Confirmed application suite defects or stale fixtures | Deferred backlog |
| Prompt Compiler and Feedback | 14 | `fsPath` undefined contexts and missing trace directories | Obsolete/contaminated test context fixture in 13 cases; trace cleanup fixture in 1 | Fix test context fixture only if rerun shows harness contamination |
| Chat edit_file | 10 | external `/tmp` files reported outside workspace; undo/edit state false | Harness workspace/authorization fixture conflict | Rerun representative suite; fix harness workspace mount if reproduced |
| Edit operation recovery | 10 | edit dispatch/reconciliation counts remain zero | Application/controller suite defect cluster | Deferred backlog |
| Agent reply, end to end | 7 | Continue planning, corrective turns and recovery counts differ | Application behavior or obsolete sequencing fixture | Deferred backlog |
| Inference chat | 4 | `fsPath` undefined in context | Obsolete test context fixture | Deferred backlog |
| Inline edit region | 2 | undo step retains/reverts the wrong text | Application or stale editor-fixture expectation | Deferred backlog |
| Provider validation | 1 | normalized unsupported reasoning differs from expected | Pre-existing or current-code assertion mismatch | Deferred backlog |
| Inference cancellation | 1 | live codellama model validation fails | Obsolete live-model fixture outside ordinary suite | Live-only or replace fixture |
| Git dispatch | 1 | host fact/attribution assertion differs | Application or fixture classification; representative original runner does not execute this suite in isolated inventory | Deferred pending targeted rerun |
| Gateway policy | 1 | Secret Shield error text differs | Demonstrably pre-existing or stale expected diagnostic | Deferred backlog |
| Custom agent registry | 1 | `startupSelection` remains `default` instead of `lastUsed` | Harness/settings contamination vs application behavior; isolated current run remains 1 fail, original run also fails unsaved-settings contamination | Deferred application fixture test |

No failure cluster has been hidden or removed from discovery.
