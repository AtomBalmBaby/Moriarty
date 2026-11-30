# Moriarty Test Infrastructure Implementation Plan

## Delivery constraint

This is test infrastructure only. Do not reset or migrate database state, alter production database guards, change Git authorization semantics, rewrite Feedback, modify inference/provider architecture, alter chat UI, implement managed `run_command`, or change the developer provider JSON.

Production code changes are allowed only for a demonstrated harness-blocking defect and require a directly related regression test.

## Baseline

The audit was performed from clean `main` at HEAD `30429969759047e643b95a4d9c9e27f195d4b8d8`.

- Build/lint gate: pass, 21.01 s wall.
- Standalone: 1465 pass, 0 fail, 7.28 s wall.
- VS Code: 184 pass, 7 pending, 0 fail, 244.78 s wall.
- Source/compiled standalone inventory: 69/69.
- Source/compiled suite inventory: 85/85.
- Current abandoned-looking `/tmp/twinny-*` count: 2288. The 297 MB `/tmp` snapshot does not reproduce the earlier 6.1 GB report.

Standalone worker benchmark (1465 tests):

| Workers | Wall | CPU | Peak RSS |
|---|---:|---:|---:|
| 1 | 47.93 s | 83% | 700 MB |
| 4 | 15.51 s | 263% | 712 MB |
| 8 | 10.41 s | 402% | 703 MB |
| 16 | 7.74 s | 573% | 681 MB |

The implemented default is 8 workers. It is 4.6 times faster than one worker and leaves more local-inference capacity than the 16-worker configuration.

Performance work will preserve 1465 standalone tests and all 85 suite files and 184 baseline integration test executions unless a discovered defect or explicit live-only classification justifies an inventory change.

## Stage 0 - Audit and design

Tasks:

- Complete runner/provider/discovery/fixture/process audit.
- Record pre-change measurements.
- Create design and implementation documents.
- Review repository diff and current progress.

Acceptance:

- Both documents exist.
- All incidents are listed as suspected or verified, with evidence.
- No source or test behavior is changed in this stage.

## Stage 1 - Run isolation and resource lifecycle

Tasks:

- Add a run ID, manifest and atomic active-run lock.
- Add isolated scratch layout, root override and report directory.
- Add a shared owned-resource registry and cleanup routine.
- Close databases/watchers/child streams before removal.
- Add safe orphan recovery and retain-failed policy.
- Add VS Code user-data, extension, workspace, settings, global/workspace state and storage directories.
- Set isolated Git environment for fixtures.

Acceptance:

- Two successive integration runs use distinct scratch roots.
- A failed assertion still reaches suite/test cleanup and removes owned resources.
- Cleanup leaves no orphan root for a successful run.
- An active run root is never deleted by recovery.
- Missing/inactive orphan roots are recovered only when owned by this harness.
- Developer VS Code state and project databases are unchanged.

Regression coverage:

- cleanup after failure;
- cleanup failure reporting;
- abandoned scratch recovery;
- active-root protection;
- unrelated-resource protection.

## Stage 2 - Provider and extension-host bootstrap

Tasks:

- Create one repository-owned deterministic provider fixture for ordinary testing.
- Add a scripted/mock provider if provider reachability or live inference is required.
- Make harness precedence explicit and prevent caller environment from being silently replaced.
- Correct missing/invalid fixture diagnostics.
- Pass provider variables and live opt-in to the actual extension host.
- Ensure provider initialization finishes before provider-dependent tests.
- Identify live tests independently and leave them opt-in.
- Add environment propagation and contamination integration tests.

Acceptance:

- Ordinary integration starts with no interactive provider notice.
- Missing fixture fails with path and remediation.
- Invalid fixture fails with sanitized validation details.
- Explicit caller file and override values are preserved.
- Environment variables reach the extension host.
- Live tests execute only with explicit live opt-in.
- No credential appears in terminal or JSON reports.

Regression coverage:

- missing/invalid fixture;
- environment propagation;
- configuration contamination;
- live model opt-in separation;
- actual extension-host provider bootstrap.

## Stage 3 - Reliable selection and discovery

Tasks:

- Add `test`, `test:sqlite`, `test:vscode`, live, file, suite/title/pattern and failed-test options to the harness.
- Retain `TWINNY_TEST_GREP` as a compatibility alias.
- Resolve and report requested/compiled/discovered/selected/executed counts.
- Remove or reconcile `.vscode-test.js` with authoritative discovery.
- Make zero-test selection fail as infrastructure error.
- Add validation for invalid filters and file names.

Acceptance:

- Standalone-only, integration-only and all-test modes work.
- Individual and multiple file selection work without editing test sources.
- Suite/title/pattern selection works.
- Invalid filter and valid zero-match filter return different actionable errors.
- Every compiled source file participates in the relevant inventory audit.
- Live tests are excluded unless live-only is requested.

Regression coverage:

- successful targeted run;
- zero-test selection;
- invalid test filter;
- file and title selection;
- previously failed test list where available.

## Stage 4 - Structured results and process supervision

Tasks:

- Add versioned JSON run/result schema and JSONL incremental output.
- Record assertion messages and stacks.
- Track host/worker PIDs, process group, phase, timing, exit code/signal and last progress.
- Add concise terminal summary and log-friendly JSON progress.
- Add an overlap lock and run-owned cancellation.
- Prevent node or VS Code harness behavior from launching or killing unrelated processes.

Acceptance:

- Successful and failed runs produce incremental machine-readable results.
- Partial JSON survives a host crash.
- Final summary appears even if host completion is abnormal.
- Cancellation terminates only run-owned processes.
- Normal VS Code, VSCodium, Strata and unrelated processes are untouched.
- Terminal output does not require ANSI for machine consumption.

Regression coverage:

- assertion diagnostics;
- launch failure;
- host crash;
- timeout;
- interrupted run;
- unexpected process termination;
- cleanup failure.

## Stage 5 - Concurrency and performance

Tasks:

- Benchmark standalone runner at 1, 4, 8 and 16 workers plus any justified configuration.
- Record wall time, CPU, peak RSS, scratch usage, startup/teardown and reproducibility.
- Choose a measured default and add explicit worker override.
- Benchmark integration serial behavior; do not parallel unsafe suites.
- Remove repeated clean/build/extension build where a direct gate can avoid unnecessary work.
- Preserve standalone and integration coverage.

Acceptance:

- 1/4/8/16 standalone benchmarks are recorded.
- Default worker count is documented and justified.
- Integration serial mode is reliable.
- Parallel and serial suite results are equivalent for any suite designated safe.
- No benchmark is achieved by excluding tests or weakening assertions.

Regression coverage:

- serial versus parallel equivalence;
- concurrent isolated runs;
- active-run lock behavior.

## Stage 6 - Regression, fault injection and documentation

Tasks:

- Add harness unit/integration tests for successful runs and infrastructure faults.
- Add concise run-command examples and troubleshooting documentation.
- Update `.github/copilot-instructions.md`.
- Add a progress/retention policy to agent guidance.
- Verify all environment variables and precedence.

Acceptance:

- Harness tests pass.
- Agent instructions provide start/status/detail/cancel commands.
- Scratch layout, ownership, result schema and cleanup are documented.
- Provider/live/concurrency/troubleshooting sections are complete.

## Stage 7 - Final acceptance

Run all gates exactly:

1. `npm run clean`
2. `npm run build-tests`
3. `npm run build`
4. `npm run lint`
5. `npm run test:sqlite`
6. `npm test`
7. `git diff --check`

Acceptance:

- All gates pass.
- Exact pass/fail/pending counts are recorded.
- 69 standalone and 85 integration source files are accounted for.
- Provider bootstrap passes actual extension-host tests.
- No developer data, database, provider JSON or Git state is changed.
- Final diff contains no credentials or temporary test artifacts.

Post-fix measured outcome:

- Clean/build/lint: pass.
- Standalone: 1467 pass, 0 fail.
- Provider bootstrap host target: 6 pass.
- Workspace-index folder-order target: pass.
- Workspace-index full file: pass for the folder-order/fix cluster; no harness-induced project-home failure remains.
- Git target: 3 pass, 1 host-fact assertion fail.
- Agents target: 1 pass, 1 startupSelection assertion fail; the original runner produced 0 pass, 2 unsaved-settings failures in the same suite.
- Prompt Compiler target: 2 pass, 14 fail in the newly included full-suite inventory.
- Full VS Code post-fix inventory: 1074 test instances, 1073 unique full titles, 983 pass, 80 fail, 11 pending.
- No hook failures were counted as test outcomes.
- The cache suite contains one genuine source duplicate: the same title is declared twice in `cache.test.ts`.

The original detached-HEAD runner reported 156 pass, 7 pending and 27 fail for 190 outcomes. It used the old five-file `.vscode-test.js` selection, while the current suite index discovers all 85 integration files. The new full run therefore includes materially more coverage rather than proving 1074 outcomes by duplication.

The 80 remaining failures have not all been established as pre-existing. Representative original/current comparisons separated:

- Harness-induced unsaved-settings/object-merge contamination: addressed by isolated user data and explicit settings restoration.
- Harness-induced repository project database risk: removed by using an isolated project-home scratch path; database hashes and metadata remained unchanged.
- Original folder-order behavior: passes in the original runner and passes in the corrected isolated test.
- Prompt Compiler/Git suites were excluded or weakly selected by the old five-file runner and are now explicitly included; their failures require separate defect classification.

## Conditional acceptance and project completion

This implementation cycle is complete under conditional acceptance:

- Infrastructure functionality and 85-file discovery are complete.
- Ordinary provider bootstrap uses a tracked, credential-free deterministic fixture.
- Live provider use requires explicit live-mode configuration and is never the ordinary test default.
- The 80 remaining application integration failures remain discoverable and visible in structured reporting.
- No assertion was weakened and no failing test was excluded.
- Deferred application defects are recorded in the failure register and defect backlog.
- This branch is complete for merge review and must not merge itself into `main`.
- Application defect remediation is deferred to a separate development cycle.

## Progress tracking

Use the session todo table for stage status and one authoritative current/next entry. Update status after each stage and record verification evidence in the stage notes or session log. Do not add speculative cleanup counts or performance claims until measured.

## Fresh-agent handoff

1. Read this plan and the design document.
2. Confirm `git status --short --branch` and HEAD before editing.
3. Inspect `todos` for the current implementation stage.
4. Make only the next stage's changes.
5. Run the smallest relevant test gate first, then required acceptance for that stage.
6. Record exact counts, timing and artifact locations.
7. Mark the stage done only after verification.
8. Resume at the next dependent stage; do not rerun the full suite merely to observe progress.
