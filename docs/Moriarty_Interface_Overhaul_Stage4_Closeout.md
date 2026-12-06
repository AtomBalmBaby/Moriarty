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
- Final managed-command adapter suite: 37 passing.
- Final tool-loop suite: 94 passing.
- Final full standalone harness: 1380 passing.
- Final targeted VS Code UI Lab integration: 3 passing.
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
