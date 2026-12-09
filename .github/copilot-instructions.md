# Moriarty test harness

Run commands directly without piping output through `grep`, `head`, `tail`, or other output-filtering utilities. Moriarty captures stdout and stderr separately. Use `query_evidence` with the returned `observation_id`, `query`, and `stream` (`stdout` or `stderr`) to search retained output without rerunning the command. Use `context_lines` for surrounding context and `cursor` for further matches.

Run all tests in the **current working tree and branch** using the repository-local harness. Never assume a checkout path or switch worktrees.

- Standalone: `npm run test:sqlite`
- VS Code integration: `npm test` or `npm run test:vscode`
- Inventory: `npm run test:list`
- Select tests: `--file=<file>` or `--grep=<pattern>`
- Status/results: `npm run test:status --`
- Cancel own run: `npm run test:cancel --`
- Options: `--workers=<n>`, `--timeout=<ms>`
- Storage: `TWINNY_TEST_SCRATCH_ROOT`, `TWINNY_TEST_REPORT_ROOT`
- Retain failures: `TWINNY_TEST_RETAIN_FAILED=1`

Run focused tests before full suites. Respect the host-wide harness lock. Reuse retained results (`run.json`, `integration-results.jsonl`) instead of unnecessarily repeating tests.

Report actual exit codes and test counts. Timeouts, interrupted runs and zero-test runs are not passes. Never weaken assertions to obtain a pass.

Preserve scratch isolation. Do not modify development databases, provider fixtures or credentials. Live inference requires explicit `TWINNY_LIVE=1`, `TWINNY_DEV_PROVIDERS_FILE` and `TWINNY_DEV_PROVIDERS_OVERRIDE=1`.

When a test contradicts an explicitly approved architectural decision, investigate the test before modifying production code. Never resurrect retired functionality merely to satisfy historical assertions.