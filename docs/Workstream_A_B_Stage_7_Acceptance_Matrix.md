# Workstream A/B Stage 7 Acceptance Matrix

| Area | Verification | Status |
|---|---|---|
| Combined owned suites | engine 35, sessions 12, batches 1, evidence 18, results 9, policy 12, config 7, delivery 16 | Passing |
| Persistent shell and reuse | engine standalone suite | Passing |
| Independent output/capture | engine/evidence suites | Passing |
| Incremental evidence append | ProjectEvidenceStore appendEvent and per-event writer | Implemented and verified |
| Durable host events | SQLite host event store idempotent append/state test | Implemented and verified |
| Managed chat sink | Chat integration uses ManagedExecutionEngine and persistent sessions | Implemented |
| Policy integration | off/recommend/enforce with normalized paths | Implemented and verified |
| Background waiting | engine wait/cancel suites | Passing |
| Workstream B evidence/retrieval | Workstream B suites | Passing |
| Provider/agent continuation | Host event boundary only; no automatic provider restart | Deferred to provider/chat integration |
| Complete process containment | `/proc` limitations documented | Architecture limitation |
