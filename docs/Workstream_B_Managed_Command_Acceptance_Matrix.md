# Workstream B Managed Command Acceptance Matrix

| Requirement | Evidence | Status |
|---|---|---|
| Ordered evidence events and exact byte ranges | managed-command-evidence: 18/18 passing | Implemented and verified |
| Duplicate/invalid/out-of-order event handling | evidence suite | Implemented and verified |
| Partial capture versus storage completeness | evidence/results suites | Implemented and verified |
| Repeated finalization idempotency | repeated-finalization evidence regression | Implemented and verified |
| Invalid chunk does not poison a later valid chunk | invalid-then-valid chunk evidence regression | Implemented and verified |
| Project store pending record and settlement | real ProjectEvidenceStore evidence test | Implemented and verified |
| Storage write failure reported | evidence suite storage_error tests | Implemented and verified |
| Refused invocation evidence | evidence suite | Implemented and verified |
| Model-facing bounded preview and exit facts | managed-command-results: 9/9 passing | Implemented and verified |
| Middle retained coverage range projection | middle-coverage result-range regression | Implemented and verified |
| Command policy off/recommend/enforce | managed-command-policy: 12/12 passing | Implemented and verified |
| Parent traversal and multi-target native equivalence | policy false-equivalence regression | Implemented and verified |
| Independent timeout/configuration semantics | managed-command-config: 7/7 passing | Implemented and verified |
| Delivery stable IDs, ordering and replay | managed-command-delivery: 15/15 passing | Implemented and verified |
| Closed conversation replay exclusion | closed-replay delivery regression | Implemented and verified |
| Incremental evidence append | Existing binding remains settle-at-finalize | Deferred to Stage 7 |
| Durable host-event storage | In-memory HostEventStore only | Deferred to Stage 7 |
| Complete provider/task integration | Chat/provider wiring | Deferred to Stage 7 |

## Known Limitations

- `storeEvidenceWriter` uses `settle_at_finalize`; incremental per-event append is not available from the existing project store API.
- `memoryHostEventStore` is test/host-unbound storage; production requires the unified project database.
- Detached/reparented process containment, `/proc` identity races and Workstream A cleanup obligations remain documented A limitations.
- A batch start/admission failure without an existing execution/session has no synthetic evidence record contract; explicit integration handling is required.

## Final Classification

Workstream B is ready for Stage 7 integration as a reviewed service layer. It is not itself a production persistence or provider binding.
