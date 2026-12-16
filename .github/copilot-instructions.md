# Moriarty test harness

Run all tests in the **current working tree and branch** using the repository-local harness. Never assume a checkout path, switch worktrees or switch branches to run tests.

- Standalone: `npm run test:sqlite`
- VS Code integration: `npm test` or `npm run test:vscode`
- Inventory: `npm run test:list`
- Target a file: `npm test -- --file=<test-file>`
- Target a suite/title: `npm test -- --grep=<pattern>`
- Status/results: `npm run test:status --`
- Cancel own run: `npm run test:cancel --`
- Worker count: `MORIARTY_TEST_WORKERS=<n>` or `--workers=<n>`
- Timeout: `--timeout=<ms>`
- Storage: `MORIARTY_TEST_SCRATCH_ROOT`, `MORIARTY_TEST_REPORT_ROOT`
- Retain failures: `MORIARTY_TEST_RETAIN_FAILED=1`
- Structured reports: `<report-root>/<run-id>/run.json` and `integration-results.jsonl`

Run focused tests before full suites. Respect the host-wide harness lock. Never cancel or interfere with another agent's test run. Reuse retained results where applicable to the current source revision and test configuration instead of unnecessarily repeating tests.

Report actual exit codes and test counts. Timeouts, interrupted runs and zero-test runs are not passes. Never weaken assertions to obtain a pass.

Preserve isolated scratch, user-data, extension, workspace, storage and project-home paths. Do not modify development databases, provider fixtures or credentials.

## Mandatory command execution rules

- NEVER use `sleep` in `run_command`. EVER.
- NEVER use output redirection in `run_command`. This includes `>`, `>>`, `2>`, `2>&1`, and redirection to `/dev/null`.  run_comand already preserves stdout, stderr and exit codes.
- NEVER chain commands within an individual `run_command`. This includes chaining using `;`, `&&`, `||`, pipes, or multiline command sequences. Execute individual commands sequentially within a persistent shell session.
- NEVER circumvent these restrictions using shell wrappers, subshells, scripts or equivalent artificial waiting mechanisms.
- Execute dependent commands only after the preceding command's result has been received and evaluated.
- Use managed execution facilities for long-running operations. Do not manufacture waiting periods or polling loops.

These are unconditional requirements, not preferences. Convenience does not justify exceptions.

When live (bootstrap) testing the extension, always test the full build.

Live inference requires explicit `MORIARTY_LIVE=1`, `MORIARTY_DEV_PROVIDERS_FILE` and `MORIARTY_DEV_PROVIDERS_OVERRIDE=1`.