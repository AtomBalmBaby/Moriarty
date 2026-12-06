# Stage 7 Managed Command Progress

## Integrated source

- Workstream A merged at `ac0d37a` and Workstream B accepted revision `6c7e6f8`.
- Week49 base: `da07eedb3541d4becb19f1a9a224a3cbec263cf0`.
- Integration branch: `run-command-integration`.

## Production wiring

- `ManagedExecutionEngine` is constructed and reused by the chat command sink.
- `ManagedSessionManager`, persistent shell transport and execution registry remain engine-owned.
- `managedTerminalCommands` replaces the old one-shot chat command sink for run_command.
- `CommandEvidenceAdapter` binds `storeEvidenceWriter` to `TodoRepository.projectEvidenceStore()`.
- `ProjectEvidenceStore.appendEvent()` provides per-event incremental chunk/event append; finalization settles the record.
- `sqliteHostEventStore` persists host delivery state in the unified project database.
- Chat lifecycle options still govern pause, stop, lifetime and output progress.

## Remaining limitations

- Provider/chat automatic continuation is not started by host events.
- The production host store binding must be injected by the extension host before release; no provider request is treated as exactly-once receipt.
- Complete escaped/reparented process containment remains a Linux `/proc` limitation.
- Batch admission without an existing session remains unresolved without a synthetic evidence identity.
- MCP/native tool operation inventory beyond run_command remains outside this Stage 7 implementation.

## Verification

- Combined owned suites: engine 34, sessions 12, batches 1, evidence 18, results 9, policy 12, config 7, delivery 16.
- SQLite host-event append/state transition test passes.
- Per-event project evidence append test passes.
- Production build compiles; lint has warnings only and no lint errors.
- Complete standalone gate: 1622 passing, 0 failing.
- VS Code managed-command suite: 1 passing, 0 failing.
- Native management tools: status/wait/read/cancel/session/batch implemented and tested in chat-tools standalone.
- Complete standalone gate: 1622 passing, 0 failing.
- VS Code managed-command grep: no tests selected, exit 1; no managed-command integration test file matched.
