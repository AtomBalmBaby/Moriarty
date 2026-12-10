# Moriarty test harness

Run tests from `/home/stark/source/moriarty-inference` on `test-harness-overhaul`.

- Ordinary standalone tests: `npm run test:sqlite`.
- Ordinary VS Code integration tests: `npm test` or `npm run test:vscode`.
- List inventory: `npm run test:list`.
- Target a file: `npm test -- --file=<test-file>`.
- Target a suite/title pattern: `npm test -- --grep=<pattern>`.
- Inspect latest progress/results: `npm run test:status --`.
- Cancel latest run: `npm run test:cancel --`.
- Worker count: set `TWINNY_TEST_WORKERS=<n>` or use `npm test -- --workers=<n>`.
- Scratch/report roots: `TWINNY_TEST_SCRATCH_ROOT=<dir>` and `TWINNY_TEST_REPORT_ROOT=<dir>`.
- Retain failed-run artifacts: `TWINNY_TEST_RETAIN_FAILED=1 npm test`.
- Timeout: `npm test -- --timeout=<ms>`.
- Structured report: `<report-root>/<run-id>/run.json`; JSONL: `<report-root>/<run-id>/integration-results.jsonl`.

Harness runs use isolated scratch, user-data, extension, workspace, storage and project-home paths. Do not pass or inspect provider credentials. Live inference requires explicit `TWINNY_LIVE=1`, `TWINNY_DEV_PROVIDERS_FILE`, and `TWINNY_DEV_PROVIDERS_OVERRIDE=1`. Do not modify provider JSON fixtures.
