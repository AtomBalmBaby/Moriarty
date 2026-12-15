# Moriarty: Hierarchical Tool Framework — Runtime Debugging and Conformance

> **Document role:** Historical debugging and conformance record. It preserves defect
> classifications, root causes, observations and remaining limitations at the recorded baseline.
> It is not a current specification.

**Revision:** 1.0 — 2026-12-13
**Baseline:** `week50` at `4b4c8a96`
**Branch:** `feature/hierarchical-runtime-debugging`
**Reference:** `docs/Moriarty_Hierarchical_Design.md` (revision 3.0)

This assignment debugged the runtime behaviour of the hierarchical tool framework. No part of the public tool
language was redesigned and no additional tools were migrated. Git is the reference implementation; browser and
Bootstrap were exercised as additional hierarchical namespaces to confirm the common corrections did not regress
them.

## 1. Confirmed defects and their root causes

Each defect was reproduced through the native tool channel before any code changed.

### D1 — A valid invocation was reported as an invalid invocation

`git.prepare_commit({"paths":["src/a.ts"]})` returned
`{"code":"INVALID_INVOCATION","message":"Hierarchical invocation failed"}` even though the arguments were valid
and the real cause was an authorization refusal.

**Root cause.** The registered handler adapters in `git/v2.ts` collapsed a service refusal into
`{ ok: false, resultType, result }` — the refusal object was placed in `result` and **no `error` payload was
attached**. `MoriartyHierarchyRegistry.invokeChain` passed that envelope through untouched, and the expression
route then read `result.error?.code ?? "INVALID_INVOCATION"` and
`result.error?.message ?? "Hierarchical invocation failed"`. With no `error` present, every refusal became a
generic malformed-invocation report and the authoritative code was discarded.

The typed compatibility route in the same file already normalised refusals correctly, which located the
divergence precisely at the expression route.

**Correction.** One common boundary normalisation (`envelope` in `git/v2.ts`) converts a service refusal into a
failure envelope carrying its own `code`, `summary` as `message`, and its guidance as `recovery`, plus
`executed`. The expression route preserves whatever authoritative code arrives and only reports
`INVALID_INVOCATION` for an invocation the parser genuinely could not read.

### D2 — Argument-repair machinery was offered for a refusal

The refusal came back with `repair_call_id` and `repair_instructions` telling the model to call
`repair_tool_call`, although its arguments were valid, and repeating the call without the message produced the
identical failure.

**Root cause.** `jsonError` in `git/v2.ts` hard-coded `error.code: "invalid_argument_type"` in the `ToolResult`
for **every** failure, using the supplied code only in the JSON payload. The dispatcher
(`tools/workspace.ts`) attaches repair machinery for the codes `missing_argument`, `invalid_argument_type`,
`malformed_arguments`, `invalid_hash`, `stale_hash`, `hash_mismatch`, `hash_unproven` and `hash_not_found`, so an
authorization refusal or an execution failure was classified as an argument fault and offered repair.

**Correction.** `jsonError` now carries the real code in the `ToolResult` error through `hostCodeOf`, which reuses
the existing `toolCodeOfGitRefusal` mapping. Authorization refusals map to `permission_denied` — not repairable —
so no repair route is offered. Argument-level faults keep theirs, so the distinction is real rather than a
blanket suppression. `executed` is now propagated, so a failure that ran something is not presented as
repairable either.

### D3 — A mutating hierarchical call was treated as a read, so no authorization could ever cover it

**Root cause.** Both `gitCallIsReadOnly` and `gitRequestsForCall` read only `args.operation`. A hierarchical
expression carries no `operation`, so:

- `gitCallIsReadOnly({ expression: "git.prepare_commit(...)" })` returned `true` — a mutation classified as a
  read, so the dispatcher neither serialised it nor asked for write access.
- `gitRequestsForCall({ expression: ... })` returned **zero** typed requests, so the preflight issued an
  authorization covering nothing git-specific, and `claimGitRequests` refused with `git_commit_not_authorized`.

This is why the native commit workflow could not complete and why push had no functional route: the approval the
service requires was never requested.

**Correction.** `gitCallShape` in `tools/operation-authorization.ts` derives the operation and its arguments from
either spelling by reusing the registered parser (`moriartyHierarchy.parseExpression`) — no duplicated grammar.
`gitRequestsForCall` builds its requests from that derivation, and both `gitCallIsReadOnly` implementations
(legacy and hierarchical) use it. One call now names the same requests under either spelling.

### D4 — Parser normalization rewrote characters inside string values

`parseBody` applied `/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g` to the whole argument body, including string content.
A probe confirmed all four constructed cases were mangled and then failed to parse:

| Body | Normalized to | Result |
|---|---|---|
| `{"paths":["a.ts"],"message":"a, key: value"}` | `"a, "key": value"` | PARSE_FAILED |
| `{"expression":"git.status()","note":"one, two: three"}` | `"one, "two": three"` | PARSE_FAILED |
| `{"message":"{paths: [\"a.ts\"]}"}` | `"{"paths": ["a.ts"]}"` | PARSE_FAILED |
| `{"pattern":"x","message":"see {a: b}"}` | `"see {"a": b}"` | PARSE_FAILED |

An otherwise-valid invocation with quoted content containing a comma-then-key spelling or braces was therefore
reported as `INVALID_INVOCATION` — the same symptom as D1, from a different cause.

**Correction.** `normalizeArguments` walks the body as a scanner, tracking string state, and quotes bare object
keys and single-quoted strings **only outside string literals**. An unterminated string is returned verbatim so
the call is refused rather than silently changed. Bare object keys and single-quoted strings remain accepted, so
the supported representational variations are kept.

### D5 — A failed chain stage let dependent stages run

`invokeChain` continued to the next invocation even when a stage returned `ok: false`, and applied result
composition to a failed receiver, replacing the stage's own cause with `UNSUPPORTED_COMPOSITION`.

**Correction.** A stage that fails terminates the chain and its own envelope is delivered, so no dependent stage
executes on a failure it cannot see through. A successful chain still composes.

### D6 — A commit the settings decide publishes could never satisfy its own approval

When the settings decide that an ordinary commit also publishes, one call names **two** typed requests of
itself — the commit and the send — so the preflight issues a single authorization covering both.
`OperationAuthorization.take` matches one for one, and the typed dispatch route in `tools/more.ts` claims that
whole set once before the commit runs, so each phase answers against what the claim covered.

The hierarchical route never claimed it. It answered for the commit alone, whose length differs from the
approved pair, so the claim failed and every publishing commit was refused as `git_commit_not_authorized` — a
refusal that named an approval the call had in fact been given. The hierarchical commit now claims the whole set
once at the common boundary before the commit phase, mirroring the typed route. A grant covering the commit
alone still answers for the commit, and nothing here infers a permission from what a model wrote.

## 2. Conformance verification against the design reference

| Design area | Observation |
|---|---|
| H3 native JSON values | Arrays and objects round-trip; a collection is never an encoded string. |
| H4 dotted and chained calls | Dotted calls dispatch; `first().man()` composes; the failure path terminates. |
| H7 authoritative evidence, relevant delivery | The refusal's own code, summary and guidance are delivered; no internal identifiers reach the model. |
| H8 representational variations | Bare keys, single-quoted strings, whitespace and trailing semicolons accepted; quoted content preserved. |
| H9 one public identity | The model sees `git` only; no implementation version appears in schemas, manuals or errors. |
| §8 sparse delivery | Failure payloads carry code, message, recovery and `executed` — nothing else. |
| §7 chain recovery | Completed effects and refusals are distinguished; `executed` says which. |

**Documented inconsistency, not corrected.** The typed compatibility form of `prepare_commit` delivers a sparse
projection (`operationId`, `selectedFiles`, `selectedDiffSha256`, `nextAction`), while the expression form
delivers the registered result reading. Both use the same envelope shape (`{ok:true, result: ...}`); the field
sets differ. Aligning them would change an existing contract that established tests depend on, so it is recorded
rather than changed here.

## 3. Verification

Focused suite `src/test/standalone/hierarchical-runtime.standalone.ts` — 9 cases, each converting a reproduced
defect into a regression test through the real tool dispatcher on scratch repositories:

- quoted content preserved exactly, including escaped quotes and single-quoted strings
- a string argument holding commas, braces and a colon is accepted, not malformed
- a failed chain stage terminates the chain; a successful one still composes
- an authorization refusal keeps `git_commit_not_authorized`, is classed `permission_denied`, and carries no repair route
- argument faults keep their repair route, so the distinction is not a blanket suppression
- both spellings name the same typed requests
- a commit the settings decide publishes claims its whole approval set once, and the repository holds exactly one new commit
- a persistent approval is reused instead of asked for again
- the native prepare-and-commit workflow completes and the repository holds the reported commit

The publishing case was also checked with the correction reverted: it fails with `git_commit_not_authorized`, so
it reproduces the defect rather than merely asserting the corrected behaviour.

Regression gates run at the corrected revision:

| Check | Result |
|---|---|
| `build-tests` | exit 0 |
| `lint` (changed files) | exit 0, 0 errors |
| `hierarchical-runtime.standalone.ts` | 9 passing, 0 failing, exit 0 |
| `hierarchical-tools.standalone.ts` | 14 passing, 0 failing, exit 0 |
| `git-tool-dispatch.standalone.ts` | 26 passing, 0 failing, exit 0 |
| `git-transaction.standalone.ts` | 35 passing, 0 failing, exit 0 |
| `git-push-recovery.standalone.ts` | 15 passing, 0 failing, exit 0 |
| `git-index-staging.standalone.ts` | 20 passing, 0 failing, exit 0 |
| `git-stage8.standalone.ts` | 36 passing, 0 failing, exit 0 |
| `access-preflight.standalone.ts` | 23 passing, 0 failing, exit 0 |
| `access-dispatch.standalone.ts` | 9 passing, 0 failing, exit 0 |
| `access-writes.standalone.ts` | 10 passing, 0 failing, exit 0 |

These are simulation-verified results from the repository-local harness. Runtime acceptance through Bootstrap —
building, installing and reloading a corrected candidate — is recorded separately once performed.

## 4. Files changed

| File | Change |
|---|---|
| `src/extension/hierarchical/registry.ts` | String-aware argument normalization; failure envelope type; chain stops at a failed stage. |
| `src/extension/tools/operation-authorization.ts` | `gitCallShape` derivation; requests built from either spelling. |
| `src/extension/git/hierarchical-service.ts` | `gitCallIsReadOnly` understands the expression spelling; a publishing commit claims its whole approval set once at the common boundary. |
| `src/extension/git/service.ts` | The same, for the shared consumer `access-preflight.ts`. |
| `src/extension/git/v2.ts` | Common-boundary refusal normalization; authoritative error preservation; repair classification. |
| `src/test/standalone/hierarchical-runtime.standalone.ts` | New focused regression suite. |

## 5. Recorded limitations

- The typed compatibility form and the expression form of `prepare_commit` deliver different field sets under the
  same envelope shape (see §2). Aligning them would change a contract existing tests depend on.
- A staging authorization grant must cover exactly the repository and the exact paths the call named; a grant
  taken for a status read or for another call does not carry staging. This is intentional and unchanged.
- Conversation activity restoration is incomplete after a reload. That is a known separate defect and is not
  addressed here.
- While correcting D6, `build-tests` reported exit 0 for a revision of `hierarchical-service.ts` that referenced
  an identifier which was not imported; the failure surfaced only at runtime as `gitRequestsForCall is not
  defined`. The type-check gate did not catch it, so the runtime assertions in this suite are what proved the
  correction.

## 6. Runtime acceptance evidence

Every observation in this section was produced through the native tool channel inside the editor running the
corrected build. Harness results are simulation-verified and are deliberately not restated here as runtime
observations.

### 6.1 Bootstrap lifecycle and installation identity

- After the reload, `bootstrap.query()` reported matching running and installed hashes with `pending:false`, so
  the running host is the newly installed build and the one-shot continuation flag was consumed.
- Before that reload the installed hash differed from the running hash, which shows the two identities are
  genuinely independent and that the running hash stays fixed for the lifetime of one host.

### 6.2 Discovery and manuals

- `git.man()` returned the whole registered surface: purposes, parameters with optionality and types, result
  types, and per-method manuals. No internal implementation version is advertised to the model.
- `git.grep("commit")` matched and returned the namespace contract.

### 6.3 D1 and D2 — refusal classification with no repair advice

- `git.prepare_commit({"paths":["docs/Moriarty_Hierarchical_Runtime_Debugging.md"]})` with valid arguments
  returned `git_commit_empty` — the authoritative staging refusal — with its own recovery text, `executed:false`
  and no `repair_call_id`. It did not report `INVALID_INVOCATION`.

### 6.4 D4 — quoted content preserved verbatim

- `git.grep("foo, key: bar")` parsed to a clean empty discovery result. The comma and colon inside the string
  were not rewritten into object syntax, which is the mangling the pre-fix normalisation produced.
- An undeclared argument (`path` on `grep`) was refused as `UNKNOWN_ARGUMENT` naming that argument: argument
  validation, not a parse failure and not an argument-repair route.

### 6.5 D5 — chain termination and real composition

- `git.prepare_commit({...}).grep("commit")` returned the first stage's own refusal `git_commit_empty`. The chain
  stopped, `.grep` did not execute, and the cause was not replaced by `UNSUPPORTED_COMPOSITION`.
- `git.status().grep("head")` returned `{matches:["head"]}`, so composition consumed the actual preceding
  result rather than asking the model to reproduce it as an argument.

### 6.6 D7 — an existing capability reachable through either spelling

- Passing `explicitChoice` to `git.prepare_commit` through the hierarchical form was refused as
  `UNKNOWN_ARGUMENT`, while the typed compatibility form accepted the same argument. One supported capability
  therefore had two different execution semantics depending on which form the model used.
- The registry validates arguments against the method's published parameter list, and `prepare_commit`
  published only `paths` and `message` although its handler already read the argument. It was reachable in code
  but unreachable through the hierarchical form.
- Correction: `explicitChoice` is registered as a parameter concept and published on `prepare_commit`, so both
  spellings reach the same execution semantics, and the manual advertises a parameter the method accepts.

### 6.7 D8 — a send reports the ref it actually observed

- `move()` passed its extra values only to the durable operation table; the transaction record the reading is
  built from was never patched. `pushReadingOf` re-reads that record, so a fresh send reported its observed ref
  as unset while its own inspected text named the ref it had just read.
- Correction: the observed ref is recorded on the operation through the store's existing `setRemoteSha`, so this
  answer and any later reading report the ref as it was read. The duplicate-call path already conveyed it
  through its own extra values and is unchanged.

### 6.8 Why an agent's own change to an existing file read as mixed ownership

Investigated rather than assumed, because the earlier session resorted to creating a different file to work
around the refusal.

- The `git_mixed_ownership` refusal itself was correct. The index held a baseline part this conversation cannot
  own plus the agent's own part, and the index reads more than one distinct owner as mixed. That is accurate
  reporting of a path whose recorded ownership is genuinely mixed.
- The defect was that the established remedy for it, the explicit authorship choice, could not be sent through
  the hierarchical form at all (D7). With that route unreachable, the only way to complete the commit was to
  avoid the file and create another one, which is exactly the workaround the ownership rules exist to make
  unnecessary.
- With D7 corrected, the named scope stages and commits as stated and the recorded ownership is retained for
  inspection. No new ownership mechanism, restriction or approval requirement was introduced.

### 6.9 Verification of the corrections

Each new case was run against the uncorrected source as well as the corrected source, so the tests are known to
detect the defects rather than merely pass:

- Without the publication of `explicitChoice` the case fails with `UNKNOWN_ARGUMENT` naming that argument.
- Without the recorded ref the send case fails with an undefined observed ref against the ref the remote holds.
- Both source files were returned to their exact pre-correction fingerprints for that run and then restored to
  their corrected fingerprints, so the comparison is against the real baseline rather than an approximation.