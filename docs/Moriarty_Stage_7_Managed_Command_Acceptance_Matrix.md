# Stage 7 Managed Command Acceptance Matrix

| Requirement | Evidence | Status |
|---|---|---|
| Combined owned suites | 34 engine, 12 session, 1 batch, 18 evidence, 9 results, 12 policy, 7 config, 16 delivery | Passing |
| Production engine construction | Chat managed sink creates/reuses ManagedExecutionEngine | Implemented |
| Native run_command production sink | Managed terminal sink dispatches through ManagedExecutionEngine; foreground and background launch options | Implemented and VS Code-verified |
| Persistent session reuse | managed sink and engine suites | Passing |
| Incremental project evidence append | ProjectEvidenceStore appendEvent + per-event store writer | Implemented and verified |
| Durable host event store | SQLite host event store and state-transition test | Implemented and verified |
| Partial capture/storage projection | evidence/results suites | Passing |
| Command policy integration | off/recommend/enforce and normalized paths | Passing |
| Host wait semantics | engine wait and timeout suites | Passing |
| Chat boundary/wait wiring | managed sink host wait and stop/cancel hooks | Implemented |
| Agent continuation/provider receipt | Production Chat native dispatch launches background commands; host wait holds provider continuation until terminal evidence and durable host event are authoritative; step-zero/inter-step request context carries actual host-event content; provider counted-request marks delivered and tool-loop end acknowledges | Implemented and production-Chat VS Code-verified; exact provider-consumption receipt remains host-observable only |
| Workstream B persistence wiring | ProjectEvidenceStore incremental append and SQLite host events | Implemented |
| Complete escaped/reparented process containment | `/proc` limitations | Architecture limitation |
| 100-command reused-session workload | 100 sequential real commands, exact outputs, one session | Passing |
| VS Code managed-command integration | Two managed-command suite tests passed, including SQLite evidence and host delivery; production Chat/provider lifecycle remains separately bounded | Passing |
| Native management operations | status/wait/read/cancel/session/batch tools | Implemented and standalone-verified |

## Remaining Integration Work

- Live provider response receipt is not cryptographically/authoritatively observable beyond the tool-loop counted-request/end callbacks; acknowledgement is therefore bounded by the provider interaction boundary available to the chat loop, not claimed as guaranteed provider consumption.
- Extension-host restart recovery for pending host-event and evidence rows has SQLite/component verification but this revision did not complete a full host process-restart VS Code acceptance run.
- Complete VS Code verification was interrupted by `SIGTERM` after 80 seconds with 0 tests selected/executed, while the focused managed-command VS Code suite passed 2/2.
