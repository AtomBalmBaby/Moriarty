# Moriarty Interface Overhaul - Stage 6 Closeout

Status: complete, pending maintainer review
Branch: `interface-overhaul`
Implementation commit: `a70c34133d70918762fd3dab0d8819ccafedaffd`

## Purpose

Stage 6 adds read-only reactive SQL subscriptions over the disposable Stage 5 session journal and establishes the minimum Widget One/Widget Flex type and instance registry foundations.

## Implemented

- Parameterized journal queries for events, foreground state, blobs, blob detail, chronological ranges and latest activity.
- Initial, changed/delta, empty-result and cursor/pagination result semantics.
- Parameter updates re-evaluate immediately, with duplicate-query sharing and subscriber fan-out.
- Reattachment snapshots current journal state and resumes at the latest revision.
- Journal revision tracking survives writes and remains separate from the permanent project databases.
- SQL/payload decoding failures are isolated to the relevant subscription; slow or throwing subscribers cannot block the journal pipeline.
- Read-only Widget One and Widget Flex type registrations and read-only instance registrations are available in a small in-memory registry.

## Acceptance evidence

- Initial and changed-only subscriptions: pass.
- Empty-result transitions: pass.
- Parameter changes: pass.
- Reattachment/current-state resumption: pass.
- Missed/out-of-order revisions cannot hide relevant current changes: pass.
- Journal and permanent storage remain unchanged by widget subscriptions: pass.
- Foreground, blob detail, chronological range and latest-activity queries: pass.
- Duplicate fan-out, pagination and identical-query sharing: pass.
- Malformed payload isolation: pass.

## Measurements

- Query evaluation uses bounded result limits, defaulting to 100 entries and capped at 1,000.
- Subscription metrics report journal revision, active subscription count and shared-query count.
- Per-subscription payload/SQL evaluation cost, result bytes and subscriber wall-clock lag remain available for future instrumentation; no renderer measurements are claimed.

## Deferred

- Public SDK and general capability freezing are deferred.
- Widget One and Widget Flex runtime rendering remains in Stage 7.
- General query language, arbitrary SQL exposure and cross-instance placement are intentionally not added.

## Verification

- TypeScript test compilation: passed.
- Touched-file ESLint: passed with `--quiet`.
- Direct Stage 6 standalone suite: 8 passing, 0 failing.
- Authoritative SQLite harness Stage 6 selection: 10 selected, 10 passing, 0 failing.
