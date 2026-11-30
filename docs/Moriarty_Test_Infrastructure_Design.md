# Moriarty Test Infrastructure Design

## Status and baseline

Audited repository: `/home/stark/source/moriarty-inference`

Branch and revision at audit:

- Branch: `main`
- HEAD: `30429969759047e643b95a4d9c9e27f195d4b8d8`
- Worktree: clean
- Source/compiled standalone files: 69/69
- Source/compiled VS Code suite files: 85/85

Pre-change measurements on the development machine:

| Gate | Result |
|---|---|
| clean + build-tests + build + lint | 21.01 s wall; pass |
| Standalone `npm run test:sqlite` | 1465 pass, 0 fail, 7.28 s wall |
| VS Code `npm test` | 184 pass, 7 pending, 0 fail, 244.78 s wall |

Measured standalone worker benchmark (1465 tests, successful runs):

| Workers | Wall | CPU | Peak RSS |
|---|---:|---:|---:|
| 1 | 47.93 s | 83% | 700 MB |
| 4 | 15.51 s | 263% | 712 MB |
| 8 | 10.41 s | 402% | 703 MB |
| 16 | 7.74 s | 573% | 681 MB |

The harness default is 8 workers: substantially faster than 1/4 workers while leaving more capacity for local inference than 16 workers. Scratch roots are cleaned after benchmark success.

## Final verification snapshot

- Standalone final gate: 1467 passing, 0 failing (the two added harness regression tests bring the old 1465-test inventory to 1467).
- Targeted provider bootstrap: 6 passing in the extension host.
- Targeted workspace-index suite: 26 passing, 1 pending, 0 failing.
- Targeted Git suite: 3 passing, 1 assertion failure in the existing host-fact Git dispatch test.
- Post-fix full VS Code inventory rerun: 1074 test instances, 1073 unique full titles, 983 passing, 80 failing, 11 pending across 1074 test executions.
- No assertion was weakened or test excluded to improve the final counts.

The integration summary is the actual merged-`main` baseline, not a Stage 8 historical count. Baseline scratch audit found 2288 directories with a `twinny-*` name under `/tmp`; current `/tmp` total usage was 297 MB, so the historical 6.1 GB pressure is not reproducible from this snapshot and must not be asserted as a confirmed current size.

## Current architecture

### npm lifecycle

- `pretest` runs `clean`, `build-tests`, `build`, and `lint` before every `npm test`.
- `test` launches `out/test/runTest.js`.
- `test:sqlite` directly runs `node --test out/test/standalone/*.standalone.js`.
- `build-tests` emits all `src` TypeScript under `out`.
- `clean` removes only `out`.
- There is no standalone pretest lifecycle.
- `.vscode-test.js` defines a separate five-file VS Code file list, but `npm test` does not consume it. `runTest.ts` instead sends the suite index to `vscode-test`.

### Standalone runner

Node's built-in test runner receives an explicit shell-expanded list of 69 compiled `*.standalone.js` files. Node executes files concurrently in child processes. The current worker count is Node/OS controlled rather than an explicit repository setting. Baseline wall time is 7.28 seconds for 1465 tests; the standalone suite must remain the fast, deterministic default.

### VS Code runner

`src/test/runTest.ts` spawns `node_modules/.bin/vscode-test` with:

- `--extensionDevelopmentPath=<repository>`
- `--extensionTestsPath=<out/test/suite/index>`
- `--disable-extensions`
- optional `--grep=<TWINNY_TEST_GREP>`

The suite index creates Mocha 10 with `ui: "tdd"`, discovers `**/*.test.js` below `out/test`, and applies `TWINNY_TEST_GREP` or `--grep=`. It has no explicit Mocha reporter, timeout, parallel setting, or file selection.

### Discovery and compilation

TypeScript compiles all test sources. Mocha discovery is broad and finds every compiled `suite/**/*.test.js`. Standalone discovery is an npm shell glob. An audit should compare source files, compiled files, suite index discovery, selected tests, and executed tests.

Two configured discovery sources exist:

- the suite index, used by `npm test`;
- `.vscode-test.js`, which currently names five integration files and is not used by the npm runner.

This configuration split can silently diverge. The implementation will make `.vscode-test.js` obsolete or bind it to the authoritative inventory.

### Provider bootstrap

`src/extension/providers/dev-bootstrap.ts` is the implementation used by extension activation.

- `TWINNY_DEV_PROVIDERS_FILE`: development/test JSON/JS-readable provider export path.
- `TWINNY_DEV_PROVIDERS_OVERRIDE`: `1` or `true` selects fixture providers as active types; any other/absent value preserves existing active providers.
- `TWINNY_LIVE`: `1` also enables override behavior.
- Provider bootstrap runs only in VS Code development/test modes and only with a nonempty file path.
- Missing or invalid files and provider reachability failures are currently caught as warnings; ordinary tests must not depend on that warning-only behavior.
- Every provider entry is checked for reachability before provider store updates.
- `TWINNY_LIVE_MODEL` is an additional live-completion test variable found in `src/test/suite/live-completion.test.ts`.

`runTest.ts` propagates caller variables and otherwise:

- defaults `TWINNY_DEV_PROVIDERS_FILE` to `src/test/twinny-providers.json`;
- defaults `TWINNY_DEV_PROVIDERS_OVERRIDE` to `1`.

This overrides the possibility of a caller explicitly choosing an unset provider file. That behavior is a defect for deterministic harness setup and must be corrected.

The caller-provided fixture is `/home/stark/.twinny/twinny-providers.json` in the current environment. It contains one ChatGPT Plan provider entry and will not be modified. It is unsuitable for ordinary live-independent tests unless a scriptable local provider fixture is supplied explicitly.

### Isolation findings

The baseline VS Code command reuses `.vscode-test/vscode-linux-x64-1.148.0` and repository-local VS Code test directories. It does not create an independent user data directory or workspace/configuration environment. It is also possible for global agents, providers, conversations, workspace state, global state, project databases, and MCP configuration to contaminate tests.

VS Code object-valued settings have global and workspace merge semantics. Tests currently restore some object-valued settings individually, but not consistently. Agent tests replace global/workspace `agents` values and restore both scopes. Harness setup must set each scope explicitly and restore both scopes and workspace-folder values.

### Fixture and teardown findings

Tests use `mkdtemp`/`mkdtempSync` under `/tmp`, SQLite databases, child processes, VS Code state, and file watchers. Cleanup is local and inconsistent:

- many suites use `try/finally`;
- some use suite-level roots;
- some create scratch at module import;
- some leave directories or sidecars after failure;
- no shared ownership manifest or orphan recovery exists;
- SQLite handles and gateway subprocesses are sometimes disposed, but disposal is not coordinated at run scope.

Git fixtures depend in some places on developer configuration or shell Git behavior. New fixtures must set isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<run scratch>/gitconfig`, and `safe.bareRepository=all` where needed. Test code should not invoke production behavior changes to pass.

### Failure and process findings

The runner does not own the VS Code host as an instrumented process: it relies on `exit` and inherited stdio, stores no run manifest, progress, phase, PID, signal, or incremental result. Timeout, cancellation, host crash, launch failure and cleanup failure can be conflated.

The run has no overlap lock, no orphan-resource owner, and no controlled per-run scratch root. Sleep/poll loops are not a primary mechanism and must be replaced by process events and bounded runner operations.

## Target design

### Authoritative harness

Add a small Node harness that owns run creation, process spawning, selection, reporting and cleanup. Reuse the existing npm scripts, Node test runner and VS Code test CLI/Mocha rather than introducing another test framework.

The harness will expose one run ID and two persistent report locations:

- scratch: configured scratch root, default `TWINNY_TEST_SCRATCH_ROOT` or platform temp;
- reports: repository-local `test-results/<run-id>/` or a documented override.

Recommended layout:

```text
<scratch>/<run-id>/
  manifest.json
  user-data/
  extensions/
  workspace/
  storage/
  providers/
  databases/
  repos/
  logs/
  results.partial.jsonl
```

The VS Code extension directory is controlled without installing or starting unrelated extensions. `--disable-extensions` remains enabled. The harness passes isolated user-data, extension, workspace, provider, database and storage paths explicitly.

The scratch owner manifest is the source of truth for resource cleanup. Only this root and its owned child paths may be removed. Success, failure, interruption and supported termination paths call the same cleanup routine. SIGKILL, OOM and power loss leave the manifest; subsequent runs recover only roots whose manifest is inactive and whose active-run lock is absent.

Active run resources are protected by an atomic lock and process identity check. Failed cleanup is reported; it never deletes unrelated resources.

### Provider setup

Ordinary test runs use the repository-owned deterministic provider fixture or a local scripted/mock provider. The user fixture is live-only and must never be copied or modified.

Precedence:

1. explicit harness CLI option;
2. a caller-set environment variable, when explicitly provided;
3. harness deterministic default.

For a live run, `TWINNY_LIVE=1` and `TWINNY_DEV_PROVIDERS_FILE=<fixture>` must be explicit. Live tests are named and can be discovered separately.

The bootstrap does not silently substitute or overwrite caller configuration. Missing/invalid JSON, missing provider fields and zero valid providers produce an infrastructure error before test execution. Credentials are redacted from logs and reports.

The harness verifies provider environment propagation in an actual extension-host test.

### VS Code state isolation

Every integration run supplies:

- unique `--user-data-dir`;
- unique controlled extension environment;
- unique workspace;
- explicit global/workspace settings;
- unique global and workspace storage paths;
- provider environment;
- unique database/storage paths.

Harness startup writes settings JSON at deterministic locations and test setup explicitly sets relevant settings. Agent discovery, MCP discovery and provider discovery receive no paths outside the run's scratch. `.vscode-test.js`, workspace `.vscode`, global state and developer databases are not inherited.

Object-valued settings are read and restored with `inspect()` for global, workspace and workspace-folder scopes, then updated explicitly. Feedback, intent compiler, agent restrictions and relevant feature flags are set in test setup and restored at suite/test boundaries.

### Selection and discovery

Support:

- all tests;
- standalone or integration only;
- live-only tests;
- file(s);
- suite name;
- individual title;
- title pattern;
- failed tests where a prior result manifest is available.

Selection rules will be documented and implemented as a CLI option plus environment alias `TWINNY_TEST_GREP` for compatibility. Invalid filters are errors. A valid filter that discovers zero tests is an infrastructure failure, never success.

The inventory report records source files, compiled files, discovered tests, selected tests and executed tests. The suite index will discover all compiled suite test files. `.vscode-test.js` will be removed or reconciled to the same inventory.

### Results

Results use a versioned JSON schema and JSON Lines incremental output. Each test record includes suite/title/state, timestamps, duration, assertion message, stack, retry and process metadata. Run records include run ID, revision, configuration, selection, discovery counts, pass/fail/skip/pending totals, exit code/signal, infrastructure errors and cleanup state.

The terminal output is concise and human readable. `TWINNY_TEST_LOG_LEVEL=...` or `--log-format=json` provides machine-only JSON/JSONL progress without ANSI. Detailed retained logs are referenced from the summary.

### Process lifecycle

The harness tracks PID, parent/child PIDs, start/end, exit code/signal, phase and last progress for the standalone runner and VS Code host. Cancellation terminates run-owned process groups only. It never scans or kills normal VS Code processes by name.

The harness maintains an overlap lock. Concurrent runs are allowed only as explicitly isolated runs; unsafe VS Code suites remain serial. Standalone Node workers are configurable. VS Code integration parallelism is benchmarked separately and unsafe host-shared suites remain serial.

### Cleanup and recovery

Suite and test teardown run for assertion failures. Database handles and watchers close before file removal. Child processes and event streams finish or are bounded and terminated before their working directories are removed. Cleanup errors remain in the result manifest.

Retained failed artifacts are opt-in, have an explicit max age/size policy, and are stored outside scratch. Orphan recovery runs before a new run, removes only inactive expired owned roots, and preserves active roots and unrelated developer resources.

## Concurrency policy

Do not use maximum logical CPU count as the default. Baseline standalone concurrency is measured, then benchmarks at 1, 4, 8 and 16 workers will compare duration, CPU, RSS, scratch usage and failure reproducibility. The measured default is expected to leave capacity for local inference.

VS Code hosts remain serial until shared-host hazards are removed. Future integration parallelism requires isolated user data, settings, workspace, storage and ports for each host.

## Regression coverage

Harness tests cover success, assertion/stack diagnostics, zero-test and invalid filters, missing/invalid provider fixtures, environment propagation, configuration contamination, launch failure, host termination, timeout, interruption, cleanup success/failure, orphan recovery, active-root protection, unrelated-resource protection, concurrent isolated runs, and serial/parallel equivalence.

## Final verification snapshot

- Repository: `/home/stark/source/moriarty-inference`
- Branch: `test-harness-overhaul`
- Clean/build/build-tests/lint: pass.
- Standalone: 1467 pass, 0 fail.
- Original detached-HEAD runner: 156 pass, 7 pending, 27 fail (190 outcomes).
- Post-fix full VS Code runner: 1074 test instances, 1073 unique full titles, 983 pass, 80 fail, 11 pending.
- Hook failures: 0.
- One cache test title is declared twice in source; it is one duplicate title, not runner double-loading.
- Full-run real `.twinny/project.sqlite`, WAL and SHM hashes/metadata remained unchanged.
- Successful cleanup: 100% in completed, failed, timeout, orphan and cancellation probes.
