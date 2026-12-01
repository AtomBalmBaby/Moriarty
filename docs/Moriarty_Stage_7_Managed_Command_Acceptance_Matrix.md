# Stage 7 Managed Command Acceptance Matrix

| Requirement | Evidence | Status |
|---|---|---|
| Combined owned suites | 34 engine, 12 session, 1 batch, 18 evidence, 9 results, 12 policy, 7 config, 16 delivery | Passing |
| Production engine construction | Chat managed sink creates/reuses ManagedExecutionEngine | Implemented |
| Native run_command production sink | Managed terminal sink dispatches through ManagedExecutionEngine | Implemented |
| Persistent session reuse | managed sink and engine suites | Passing |
| Incremental project evidence append | ProjectEvidenceStore appendEvent + per-event store writer | Implemented and verified |
| Durable host event store | SQLite host event store and state-transition test | Implemented and verified |
| Partial capture/storage projection | evidence/results suites | Passing |
| Command policy integration | off/recommend/enforce and normalized paths | Passing |
| Host wait semantics | engine wait and timeout suites | Passing |
| Chat boundary/wait wiring | managed sink host wait and stop/cancel hooks | Implemented |
| Agent continuation/provider receipt | HostEventStore + lifecycle tests; provider dispatch binding | Partially implemented; provider wiring remains |
| Workstream B persistence wiring | ProjectEvidenceStore incremental append and SQLite host events | Implemented |
| Complete escaped/reparented process containment | `/proc` limitations | Architecture limitation |
| 100-command reused-session workload | 100 sequential real commands, exact outputs, one session | Passing |
| VS Code managed-command integration | VS Code suite selected and passed 1/1 | Passing |
| Native management operations | status/wait/read/cancel/session/batch tools | Implemented and standalone-verified |

## Remaining Integration Work

- Bind one live `SqliteHostEventStore` instance to the chat/extension host database lifecycle.
- Bind a live `CompletedDelivery` instance to provider dispatch and acknowledgement callbacks.
- Add status/wait/cancel/read/session native tool operations if the frozen tool inventory calls for them.
- Verify provider step-zero and inter-step event delivery in VS Code integration tests.
- Verify extension-host restart reopens pending evidence and host event rows.
