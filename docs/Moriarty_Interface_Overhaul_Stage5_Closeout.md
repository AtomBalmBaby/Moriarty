# Moriarty Interface Overhaul - Stage 5 Closeout

Status: complete, pending maintainer review
Branch: `interface-overhaul`
Commit: `464c850942385838ddaca6ac2f095881614d589d`

## Purpose

Stage 5 adds a host-side disposable SQLite session journal and Widget Zero foundation while preserving the existing UI and permanent project databases as separate authorities.

## Implemented

- Journal databases are created in the configured disposable session-journal directory.
- SQLite uses `FULL` synchronous mode and WAL journaling for committed batched writes.
- Chronological events, payload JSON, lifecycle, correlation, blob references and recovery metadata are retained.
- Bounded event queues use batching, latency metrics and explicit dropped/unrecorded accounting.
- Blob consolidation uses work session, source, source-session and correlation/producer identity boundaries.
- Unknown open-category values remain retainable without presentation registry changes.
- Active or corrected blobs are marked interrupted during recovery; terminal states are not inferred.
- Recovery records timing and interrupted blob count without publishing pipeline events or dispatching live requests.

## DDL rationale

- `events` is append-oriented and chronological, indexed by work/source/session/sequence and correlation fields.
- `blobs` is a derived consolidation index keyed to work/source/session identity and lifecycle state.
- `blob_events` is a reference table for chronological membership and recovery rebuilding.
- `recovery_state` records reopened work-session recovery without making presentation text authoritative.
- The schema migration preserves existing blob databases by adding `blobs.source_session_id` where absent.

## Storage policy and crash guarantees

- The journal is separate from permanent project and TODO/evidence SQLite authorities.
- Journals remain disposable; close/dispose flushes pending writes and checkpoints WAL state.
- Batches run in SQLite transactions with `FULL` synchronization; committed transactions survive abrupt process termination.
- Uncommitted queued events may remain pending and are reported through queue metrics.
- Test cleanup only removes scratch journal roots and leaves permanent/unrelated files untouched.

## Recovery evidence

- Zero-presentation capture and foreground-independent background capture pass.
- Sequential/interleaved lifecycle and interruption fixtures pass.
- Four live/history/replay/synthetic identities retain four isolated unknown-category events/blobs.
- 10,000-event throughput and resource-growth metrics pass.
- 2 MB payload and malformed/BigInt payload fixtures pass.
- Abrupt child-process termination preserves a committed event and reopens it with interrupted blob state.
- Reopen records recovery without adding pipeline publications or pending live requests.

## Measurements

- 10,000-event throughput and database/resource growth are measured in the journal benchmark.
- Queue depth, maximum queue depth, pending/unrecorded counts and write latency are reported.
- Recovery time and interrupted blob count are reported.
- Renderer heap/DOM/layout/long-task costs remain unavailable from the host-only test surface.

## Unresolved durability thresholds

- Real multi-minute or multi-hour workload durability remains to be measured under release/load conditions.
- Disk-full, host-power-loss and storage-device failure guarantees remain platform-dependent and are not claimed.
- Background queue loss thresholds and final retention-window policy remain operational configuration work.

## Verification

- TypeScript test compilation: passed.
- Direct Stage 5 standalone suite: 9 passing, 0 failing.
- Authoritative SQLite harness: 9 passing, 0 failing.
- The 10,000-event benchmark fixture passes.
- Source isolation and unknown-category retention pass.
