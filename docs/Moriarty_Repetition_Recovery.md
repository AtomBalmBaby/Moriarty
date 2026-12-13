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

Registered `moriarty.repetition.*` controls cover master enablement, detector families, sensitivity, similarity and occurrence thresholds, automatic recovery, recovery instruction, consecutive attempt bounds, and optional temporary temperature/reasoning-budget adjustments.

## Verification

- Focused standalone repetition suite: 14 passing, 0 failing.
- Standalone repository baseline: 1686 passing, 0 failing, 9 skipped.
- Production-path coverage verifies stream abort, quarantine exclusion in the actual next provider payload, valid-prefix preservation, one-shot recovery steering, successful tool progress, and the consecutive recovery limit.
- Fragment-size coverage passed for 1, 3, 11, and 79-character reasoning feeds.
- SQL, tool-result, numeric-counter, source-structure and varied-technical-reasoning false-positive coverage passed.
- Provider-side forced reasoning-end, KV rollback, dynamic logit masking and presence penalties remain unsupported unless a provider explicitly implements them.

## Acceptance reconciliation

| Area | Status | Evidence |
| --- | --- | --- |
| Exact and periodic detection | Verified | Incremental character/word/block detector and 14-test focused suite. |
| Fuzzy and discourse detection | Verified | Production paraphrase fixture plus 1/3/11/79-character fragmentation. |
| Unified assessment | Verified | Exact independently triggers; fuzzy/discourse require configured corroboration. |
| Progress-aware reset | Verified | Successful newly executed tools reset recovery; repeated/cached results do not. |
| Quarantine lifecycle | Verified | AbortController cancellation plus valid-prefix-only next payload. |
| Tool replay protection | Verified | Productive recovery runs completed tools once; existing repeat guards remain separate. |
| Recovery limit/suspension | Verified | Consecutive limit and post-progress reset fixture. |
| Temporary temperature/budget | Verified | Recovery payload applies supported budget/temperature and restores normal state after progress. |
| Presence penalty | Blocked | No repository provider adapter verifies support, so it is not applied or reported. |
| Compression/Spectral | Not implemented by design | Compression is disabled; spectral detection remains future investigation. |
| Reload/Pause/Stop persistence | Partially verified | Repeated reasoning is never added to logical context; outer AbortController precedence is covered. |
| Provider-side capabilities | Blocked | No verified provider capability contract exists for forced tokens, logit masking or KV rollback. |
