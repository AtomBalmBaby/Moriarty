# Mission 21 — Rejected Tool Invocation Recovery, UTF-8 Serialization Reliability and Auto-continue Default

Branch: `feature/native-engine`. Scope: `engine/`. Taken over from the native engine
(Alice) after two interruptions; the preserved working-tree implementation was reviewed
and completed rather than replaced.

## 1. State established from the working tree

The three Mission 21 features were substantially implemented in the working tree and the
engine compiled. Of Alice's recorded findings:

| Finding | State found | Action |
| --- | --- | --- |
| Original `text_sanitize` decoder rejected valid ASCII, corrupting outgoing bodies | Already corrected: `decodeAt` accepts a single ASCII byte as a complete valid character | Verified by regression checks |
| Mission Commander restart-recovery verification failing | Already corrected: all 14 commander checks pass, including `commander-restart-recovery` | Verified |
| Six required regression checks outstanding | Outstanding: the character-boundary truncation check existed but was never registered in `engine/CMakeLists.txt`, and no check covered UTF-8 validation/repair, rejected-tool interpretation, WAS rejection evidence, the rejected-tool corrective, the Auto-continue default, or the end-to-end recovery | Added and registered (see §5) |
| Latest live failure: `400 invalid request: 'utf-8' codec can't decode byte 0xc3 … invalid continuation byte` | The serialization boundary was present, but three defects below defeated the guarantee | Repaired |

Mission 20 improvements and the explicit tool-result delivery-accounting repair are
untouched and still pass.

## 2. Defects repaired in the preserved implementation

1. **Super-linear validation and repair.** `decodeAt` took `const std::string&` and both
   callers constructed `std::string(value)` per byte, making validation and sanitisation
   quadratic in the request body — the order of magnitude of the observed failing request
   (byte position 1106234). It now takes `std::string_view` and walks the body linearly.
2. **Untruthful repair count.** The provider boundary counted replacement characters by
   scanning the serialised output, which also counts replacement characters the request
   already carried validly. `sanitizeUtf8` gained a counted overload and the boundary
   reports what the sanitizer actually replaced.
3. **Split multibyte characters at truncation bounds.** `truncateAtCharacterBoundary`
   only cut before an incomplete lead when the backward walk had moved, so a bound landing
   exactly on an incomplete lead byte returned that lead as a partial character. The bound
   is now returned only when the character containing the last carried byte ends exactly at
   it; otherwise the cut moves before the lead. The unregistered filesystem check was
   corrected accordingly (its first bound was miscomputed as falling inside `é`; a bound of
   4 bytes over `héllo` is a complete boundary) and registered in CTest.
4. **Rejection notification lost its request identity.** `settle()` retires `activeRequest_`
   before `persist()` notifies, so the notified occurrence carried an empty `requestId`.
   The identity is now captured with the occurrences before retirement.
5. **Corrective provenance mislabelled.** A rejected-tool corrective was recorded and
   notified as `repetition-intervention`. Each corrective now reports its own provenance.
6. **Rejected records rendered with an unresolvable `tool_call_id`.** A committed rejection
   was rendered as a tool-role message carrying the provider's call identity, which no
   provider can resolve because the call was never announced as an assistant tool call —
   the same class of invalid request this mission repairs. It is now presented as
   supervisor information stating the provider's reported facts, without a `tool_call_id`.
7. **Rejections not reported at the inference capability boundary.** The capability now
   preserves the driver's rejected calls and reports them in the settled result
   (`rejectedToolCalls`, `rejectedToolCallCount`) alongside the reported chunk events.
8. **Pre-existing asynchronous-accounting race.** `agent-loop-tool-repetition-interception`
   and `agent-loop-tool-repetition-interleaved` asserted the durable assistant-response
   count immediately after the loop returned to waiting, before the last outcome's
   asynchronous commitment landed (observed: `assistantResponses=4` for five delivered
   requests). The durable count is now observed within its bounded window before the exact
   count is asserted; the assertion itself is unchanged and was not weakened.

## 3. Requirement verification

### 3.1 Rejected tool invocation recovery

- `strata_rejected_tool_calls` is interpreted at the provider adapter boundary into
  canonical `RejectedToolCall` form; no provider format crosses above it.
- Evidence is committed to WAS as `rejected_tool_invocation` records carrying the
  provider's own reported facts, one stable record per rejection identity, with
  `INSERT OR IGNORE` semantics so a repeated commitment reports already-committed.
- The Mission Commander records the occurrence, publishes it, and commits a
  supervisor-authored corrective `mission_instruction` naming the rejected tool and its
  reported reason; AgentLoop delivers it through the existing eligible-information path.
- Recovery is independent of Auto-continue: the corrective settles on the commander's own
  observation opportunity and never gates on the setting, establishing no continuation
  obligation, no suspension and no separate inference request.
- Duplicates coalesce on the rejection event identity: a duplicate is recorded as
  `rejected-tool-call-coalesced` and generates no second corrective instruction.
- Nothing is executed or translated: no tool-invocation record and no capability invocation
  is produced for a rejected call.

### 3.2 UTF-8 serialization reliability

- Every outgoing request body passes the serialization boundary; valid text is returned
  byte-exactly with zero reported repairs, invalid sequences become U+FFFD, and the reported
  count is the sanitizer's own fact.
- Committed WAS evidence is never rewritten, so a session whose committed history carries
  invalid sequences recovers without its history being modified or deleted.
- Byte-based truncation (filesystem reads and process output) never splits a multibyte
  character: the bound ends at a complete character boundary and the truncated flag stays
  truthful.

### 3.3 Auto-continue enabled by default

- A new session takes the documented enabled default; a persisted operator preference
  (`"true"` or `"false"`) is respected over the default and survives an engine restart.
  Absence stays absence and no persistence is invented. Pause, stop and mission disposition
  semantics are untouched.

## 4. Verification

Focused checks during development, then the parallel native suite:

```
ctest --test-dir engine/build -j32 --output-on-failure
100% tests passed, 0 tests failed out of 337   (exit 0)
```

Focused runs: `text-` 4/4, `inference-` 24/24, `session-` 30/30, `commander-` 16/16,
Focused runs: `text-` 4/4, `inference-` 24/24, `session-` 31/31, `commander-` 16/16,
`agent-loop-tool-repetition` 2/2, `agent-loop-rejected-tool-corrective` 1/1,
`native-filesystem-` all passing. No timeouts, no interrupted runs, no zero-test runs.

## 5. Regression checks added

| Check | Covers |
| --- | --- |
| `text-sanitize-valid-utf8-accepted` | ASCII, control bytes, two/three/four-byte sequences accepted; valid text byte-exact; zero reported repairs; a validly carried U+FFFD is not counted as a repair |
| `text-sanitize-invalid-sequences-repaired` | Stray continuation, truncated tail, unencodable bytes, surrogate form, overlong form, short tail: each replaced with U+FFFD, valid neighbours preserved, truthful counts, repaired text valid |
| `text-truncate-character-boundary` | Bounds inside, at and beyond multibyte characters; zero bound; a bound on an incomplete lead byte |
| `text-sanitize-large-body-linearity` | One-megabyte valid body validated and repaired within a generous bound, changing only the refused bytes |
| `native-filesystem-character-boundary-truncation` | Registered and corrected: a bounded read never carries a partial multibyte character and reports truncation truthfully |
| `inference-rejected-tool-calls-interpretation` | Canonical interpretation at the provider boundary, absence stays absence, derived event identity, settled reporting, no dispatchable call |
| `inference-invalid-utf8-request-repaired` | The observed failure shape never reaches the provider; valid neighbours preserved |
| `inference-valid-utf8-request-preserved` | Valid two/three/four-byte characters byte-exact, no replacement character introduced |
| `session-rejected-tool-call-evidence` | Rejection evidence committed once with exact facts; absence preserved; repeated commitment not duplicated |
| `commander-rejected-tool-corrective` | Corrective instruction, coalescing, provenance, independence from Auto-continue, no obligation or disposition |
| `commander-auto-continue-default` | Enabled default for a new session; persisted disabled preference respected across restart |
| `agent-loop-rejected-tool-corrective` | End-to-end: provider report → WAS evidence → commander corrective → delivered to the model, nothing executed |

## 6. Responsibility separation retained

Provider adapters interpret and sanitize at their own boundary; the Mission Commander owns
observation, coalescing and the corrective instruction; AgentLoop owns delivery through the
single outgoing queue; WAS owns durable evidence and commit-once semantics. No second
serialization, no parallel store, and no automatic execution or translation of a rejected
invocation exists anywhere above the adapter.

Stopped for operator acceptance. No commit or push was performed.