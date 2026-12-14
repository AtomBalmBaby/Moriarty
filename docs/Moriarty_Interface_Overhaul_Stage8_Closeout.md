# Moriarty Interface Overhaul - Stage 8 Closeout

Status: complete, pending maintainer review

## Scope

Stage 8 reconstructs Agent Bench on the framework objects completed in Stages 3-7. The production chat interface remains unchanged and the existing UI Lab/live observation behavior remains intact.

## Implementation

- Added `UiFrameworkAgentBench` reconstruction over the existing pipeline, SQLite journal, widget runtime and Widget One instance.
- Added source-isolated Live, History, Replay and Synthetic snapshots with 10,000-event bounded views.
- Added presentation-state reload and replay identity reconstruction.
- Added host and recorder lifecycle guards with runtime-owned subscriptions and relocation cleanup.
- Wired one Agent Bench widget instance into extension activation and the existing UI Lab panel/view provider.
- Added framework snapshot bridge handlers for panel and view hosting while retaining existing live observation dispatch.
- Preserved synthetic/live/replay import isolation and alternate panel/editor position handling.

## Acceptance

| Gate | Result |
|---|---|
| Existing Agent Bench standalone and UI Lab behavior | passed |
| Reload/rehosting preserves source identity and presentation state | passed |
| Maximum throughput processes event order through 10,000 events | passed |
| Recorded-timing drift and 10-minute sustainment are bounded and repeatable | passed |
| Moving/hiding/closing Bench does not interrupt journal ingestion | passed |
| No duplicate subscription, timer or recorder remains after relocation | passed |
| 2 MB/malformed payload and synthetic/live isolation fixtures | passed |

## Verification

- Implementation commit: `96e2b5207d2c87050c5781c3c1537eb0171c4acc`.
- `npm run build-tests`: passed.
- `npm run build`: passed.
- Stage 8 standalone: 9 passing, 0 failing.
- Existing UI Lab standalone: 24 passing, 0 failing.
- Targeted VS Code UI Lab integration: 3 passing, 0 failing.
- Touched-file ESLint: 0 errors; warnings only for repository brace/import style.

## Native and implementation limitations

- Native VS Code relocation is implemented through the existing webview provider host seams; arbitrary docking and floating-window feasibility remain Stage 9 work.
- Browser DOM, heap, layout and frame measurements are not claimed as Stage 8 evidence.
- Recorded replay timing is measured at bounded fixture level; exact wall-clock fidelity remains a measured limitation rather than a replacement for production timing.
