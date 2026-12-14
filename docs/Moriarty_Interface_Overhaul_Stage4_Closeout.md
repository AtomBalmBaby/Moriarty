# Moriarty Interface Overhaul - Stage 4 Closeout

Status: complete, pending maintainer review
Branch: `interface-overhaul`
Implementation: uncommitted

## Purpose

Stage 4 established the independent, additive bidirectional pipeline foundation.
No SQLite journal, Widget Zero, reactive SQL subscription or widget framework
was implemented.

## Implemented

- A versioned `UiFrameworkEnvelope` with open category strings.
- Live, history, replay and synthetic source identities.
- Work-session, source-session, sequence, timestamp and correlation fields.
- Notification, fragment, request, response, lifecycle and correction roles.
- Bounded in-memory event retention and delivery queue.
- Duplicate producer identity suppression.
- Credential-field payload sanitization.
- Independent asynchronous subscriber delivery.
- Snapshot and metrics services through the existing Agent Bench host bridge.
- Request/response correlation with timeout and duplicate-safe replies.
- Live compatibility publication through `LiveObservationHub`.
- Replay, history and synthetic source publication adapters.
- Upstream pipeline publication for:
  - inference request, progress, reasoning and response;
  - tool-call composition and tool results;
  - managed command lifecycle and output;
  - Git operation facts;
  - evidence acquisition/outcome/reconciliation;
  - evidence retrieval and source validity;
  - operation notification facts;
  - operation lifecycle and tool timeline presentation;
  - approval requests and responses;
  - TODO snapshots;
  - context usage/search diagnostics;
  - edit verdicts.

Existing `ExtensionBridge.emit()` and legacy server events remain active. Pipeline
facts are additive and do not replace or execute legacy presentation channels.

## Source isolation

- Live pipeline data is published only by live host adapters.
- Historical adapter data is published with the `history` source.
- Replay fixture delivery is published with the `replay` source.
- Synthetic generation/import is published with the `synthetic` source.
- Synthetic clearing removes synthetic pipeline retention and fixtures.
- Replay/synthetic pipeline envelopes cannot use live request handlers.

## Dropped and unrecorded event accounting

The pipeline exposes `droppedCount`, `undeliveredEnvelopeCount` and
`unrecordedEnvelopeCount` in its metrics. A queue overflow increments
`droppedCount` and removes the oldest queued envelope before adding the newest.
The dropped event is counted and can be observed by metrics; it is not silently
lost. Retained history and live replay remain separate from queued delivery:
dropping a webview delivery queue entry does not claim to drop or reconcile the
producer fact at its source.

Subscriber exceptions increment `slowSubscriberCount`; they do not interrupt
other subscribers or producer callbacks. The event remains retained in the
in-memory snapshot, subject to the bounded 10,000-envelope retention limit.
- Pipeline requests require explicit correlated responses.

## Measurements

The pipeline records:

- published count;
- delivered count;
- retained envelope count;
- queue depth and maximum queue configuration;
- dropped count;
- subscriber count and lag/exception count;
- serialized payload bytes;
- estimated copied payload bytes;
- pending request count.

The Stage 4 suite includes a 10,000-event benchmark publish and source isolation,
duplicate delivery, request correlation and slow-subscriber tests.

### Numerical benchmark run

Measured with the host Node pipeline benchmark on a 10,000-event, 128-byte payload
fixture. The serialized payload size is 1,548,890 bytes per run.

| Run | Publisher elapsed | Publisher throughput | Peak/current queue | Serialized bytes | Estimated copied bytes | Subscriber lag |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 31.95 ms | 312,971 events/s | 4096/4096 | 1,548,890 | 1,548,890 | 0 |
| 2 | 502.10 ms | 19,916 events/s | 4096/4096 | 1,548,890 | 1,548,890 | 0 |
| 3 | 593.72 ms | 16,843 events/s | 4096/4096 | 1,548,890 | 1,548,890 | 0 |

These values are measured Node-host results. Throughput varied substantially
because repeated queue-saturation runs compete with timer and event-loop
scheduling. The serialized and copied values are measured or directly derived
from JSON serialization, respectively. Copied payload bytes are an estimate,
not a runtime heap measurement.

Browser DOM node count, browser heap, layout/long-task cost, subscriber
wall-clock delivery latency and renderer frame latency remain unavailable from
this host-only benchmark. They are not estimated in this report.

Browser DOM, heap, layout and real 10-minute workload measurement remain Stage
10 work. No renderer selection was made.

## Verification

Completed verification targets:

- TypeScript test compilation.
- Production build.
- Lint with no errors.
- Focused UI Lab/pipeline standalone tests.
- Tool-loop standalone regressions.
- Managed-command engine and upstream adapter regressions.
- Git attribution and approval attribution regressions.
- Full standalone harness.
- Final focused UI Lab/pipeline suite: 37 passing.
- Final upstream-coverage/pipeline suite: 39 passing.
- Final managed-command adapter suite: 37 passing.
- Final tool-loop suite: 94 passing.
- Final full standalone harness: 1380 passing.
- Final targeted VS Code UI Lab integration: 3 passing.
- Git attribution: 14 passing.
- Git approval attribution: 6 passing.
- Git Stage 8: 36 passing.
- Clean rerun of the full standalone harness: 1382 passing.

The clean rerun is the final full-harness result. Two prior full-run
failures reproduced in neither focused rerun nor the clean rerun:
`ToolSteps suppresses duplicate unchanged snapshots` and
`the rendered view is moved by one authority, and only when it must`.
- Git attribution: 14 passing.
- Git approval attribution: 6 passing.
- Git Stage 8: 36 passing.
- Targeted VS Code UI Lab integration.

## Limitations

- No SQLite session journal is active.
- No Widget Zero consolidation or blob registry is active.
- No reactive SQL subscription engine is active.
- No widget type/instance framework is active.
- Pipeline request dispatch is an extensible response boundary, not yet a
  registered widget/request handler framework.
- Delivery currently retains a bounded in-memory snapshot only.
- Subscriber timing and overload strategies remain implementation evidence.

## Architectural implications

- `LiveObservationHub` remains a compatibility and replay adapter, not the
  authoritative upstream pipeline.
- Existing chat and Agent Bench presentation delivery remains operational.
- The pipeline can receive additional producer categories without changing the
  envelope or central event switch.
- Stage 5 can add SQLite persistence and replay reconstruction without moving
  execution authority into display consumers.

## Next stage

Stage 5, Recoverable SQLite Session Journal and Widget Zero, may start only after
maintainer review and separate authorization.
