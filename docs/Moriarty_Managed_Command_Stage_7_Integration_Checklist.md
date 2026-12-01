# Managed Command Stage 7 Integration Checklist

## Engine construction

- Construct `ManagedExecutionEngine` with the validated `ManagedCommandConfig`.
- Bind `ManagedSessionManager` to the live transport factory and engine cancellation coordinator.
- Bind evidence adapter/writer and completion delivery only after project scope is available.

## Session lifecycle

- Reuse implicit sessions for ordinary commands.
- Allocate independent sessions only when experimental concurrency is enabled.
- Enforce project, conversation and global limits atomically.
- Close/reset only at verified lifecycle boundaries.
- Keep unresolved cleanup and failed close state unavailable until recovery.

## Dispatch and wait

- Validate authorization scope before session reuse or dispatch.
- Preserve invocation, execution, session, batch and sequence identities.
- Keep foreground serialization per session.
- Distinguish tool wait timeout from host wait timeout and execution timeout.
- Do not cancel an execution merely because a host wait times out.

## Evidence

- Add an incremental append transaction to `ProjectEvidenceStore`.
- Bind `storeEvidenceWriter` for pending, append, settle and read operations.
- Preserve capture partial/complete, storage partial/complete/error and exact coverage.
- Never report a blob ID for bytes not retained.
- Retain one observation per invocation and suppress repeated finalization.

## Delivery

- Bind `HostEventStore` to the unified project database.
- Persist envelopes before delivery.
- Update offered/delivered/acknowledged/expired states per event.
- Deliver only at step boundaries for active conversations.
- Keep paused, stopped and closed conversations from automatic continuation.
- Replay only queued, offered or delivered envelopes; never replay expired or acknowledged envelopes.

## Chat/provider integration

- Separate host events from user steering.
- Mark delivered only after provider dispatch reached the model.
- Acknowledge only event IDs confirmed by provider receipt.
- Continue an active wait at its satisfied boundary without re-running commands.
- Surface evidence-storage failure separately from process state.

## Resource and status integration

- Report cleanup verified/unresolved independently from capture completeness.
- Preserve bounded capture files and remove settled FIFO paths.
- Surface lifecycle/ownership state in one unified operation status system.
- Coordinate mutation concurrency and Git ownership observations.
