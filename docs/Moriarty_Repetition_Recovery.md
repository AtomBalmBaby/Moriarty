# Repetition Detection and Recovery

## Audit disposition

- Retained the existing provider-independent incremental exact/periodic detector and provider-stream guard.
- Retained tool-argument exclusion and the separate unsuccessful identical-tool-call protection.
- Retained the existing inference cancellation, tool-loop retry, time-based reasoning interruption, context reconstruction and operation status mechanisms.
- Added fuzzy reasoning and discourse corroboration in the existing detector rather than introducing a second inference controller.
- Added logical quarantine metadata at the repetition boundary and one existing tool-loop recovery retry path.

## Detection

The stream guard applies exact character/word periodicity checks and bounded recent-sentence similarity only to generated text and reasoning. Tool arguments, tool results, user input and retrieved evidence remain outside repetition analysis.

Fuzzy detection uses normalized word sets and multiset similarity over at most 32 recent substantive reasoning units. Numeric `line`, `item` and `step` counters are excluded from fuzzy similarity and remain handled by exact periodic mechanisms. Compression monitoring is configured but disabled by default.

Strong exact cycles independently trigger the existing cancellation mechanism. Fuzzy and discourse signals are combined by the detector and require the configured occurrence threshold.

## Quarantine and recovery

A repetition interruption:

1. records the assessment and probable onset;
2. cancels the active inference request through its AbortController;
3. rejects late stream content;
4. removes the quarantined reasoning span from the next logical tool-loop context;
5. preserves valid prefix reasoning and completed tool/evidence state;
6. adds the configured steering instruction once;
7. retries the same operation, with no completed tool replay.

Recovery adjustments are temporary. Temperature and reasoning-budget overrides are restored after genuine successful tool progress or when normal operation resumes. Provider presence penalties are not reported as applied unless a provider adapter explicitly supports them.

## Configuration

Registered `twinny.repetition.*` controls cover master enablement, detector families, sensitivity, similarity and occurrence thresholds, automatic recovery, recovery instruction, consecutive attempt bounds, and optional temporary temperature/reasoning-budget adjustments.

## Verification

- Focused standalone repetition suite: 10 passing, 0 failing.
- Standalone repository baseline: 1682 passing, 0 failing, 9 skipped.
- Numeric, SQL, tool-result and source-structure false-positive coverage is retained.
- Provider-side forced reasoning-end, KV rollback and dynamic logit masking remain unsupported unless a provider explicitly implements them.
