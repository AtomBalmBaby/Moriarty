# Moriarty Hierarchical Runtime — Native Tool-Channel Acceptance

> **Document role:** Historical live acceptance evidence. It records a prior runtime baseline and
> measured observations, not acceptance of revision 3.3 or a later hierarchy revision.

**Branch:** `feature/hierarchical-runtime-debugging`
**Baseline:** `week50` at `4b4c8a96`
**Installed build:** `rjmacarthy.twinny-4.3.18` in `~/.vscode-moriarty-two/extensions/`
**Candidate VSIX:** `~/source/moriarty-hierarchical-debug.vsix`, sha256 `41f9fedd2f99fff3d598aef1fa325c2cbf35c365064714bc2499fe1bbbedcde1`

Version numbers are unchanged throughout this exercise: the extension remains 4.3.18.

This record separates two kinds of evidence. Harness results are simulation-verified; the observations below were
produced through the native tool channel inside the editor running the corrected build.

## Bootstrap lifecycle identity

`bootstrap.query()` reported matching running and installed hashes with the pending continuation flag consumed,
so the running host is the installed corrected build. The running hash is computed once at activation and held for
the lifetime of that host, so a changed running hash across a replacement install can only mean a new activation.

## Confirmed defect classes, observed natively

- **Refusal classification.** A prepared commit whose arguments were valid returned an authoritative refusal code
  with its own recovery text and `executed:false`, and no `repair_call_id`. The pre-fix behaviour reported
  `INVALID_INVOCATION` and offered argument repair for an authorization or ownership refusal.
- **Quoted content.** A discovery call carrying a comma and colon inside a string parsed cleanly; the characters
  were not rewritten into object syntax.
- **Undeclared argument.** An argument the method does not declare was refused as `UNKNOWN_ARGUMENT` naming that
  argument — argument validation, not a parse failure and not an argument-repair route.
- **Chain termination.** A chain whose first stage failed returned that stage's own cause and stopped; the
  dependent stage did not execute and the cause was not replaced by a generic composition error.
- **Real composition.** A chained discovery call consumed the actual preceding result.

## Known divergence recorded, not silently repaired

`git.prepare_commit` accepts an `explicitChoice` argument on the typed compatibility route (`git/v2.ts`) while the
hierarchical expression route refuses it as `UNKNOWN_ARGUMENT`, and the registered manual advertises neither it nor
the authorship-policy route its own refusal recovery names. The two supported forms therefore do not reach the same
execution semantics. This is a contract inconsistency in the existing surface rather than a missing capability, and
aligning the forms changes a contract that existing tests depend on. It is recorded here instead of being resolved
by adding instructions or a new parameter.


## Latest Bash grep acceptance defects (recorded 2026-12-15)

- **Result shape:** `bash.output.grep` returns only a JSON array of matching line strings; the latest transcript did not expose a stable result object with `executionId`, `stream`, `matches`, `matchCount`, `deliveredComplete`, or `hasMore`.
- **Default limit:** grep defaults to 1000 delivered matches, which is implementation state rather than a clearly preserved result-contract field. It must be recorded and bounded explicitly in acceptance contracts.
- **Quoted regex parsing:** shorthand and quoted regex expressions in chained calls were not consistently parsed by the latest acceptance transcript; quoted patterns remain a parsing defect until a conformance test proves exact preservation.
- **Efficiency:** the five-call acceptance sequence remains outstanding. The transcript's repeated 50/1000 and date-range searches do not substitute for a measured, bounded five-call acceptance run.
- **Presentation:** hierarchical tool steps must use resolved method names and meaningful arguments rather than `bash · hierarchical invocation`; complete invocation and result access remains preserved by the tool-step envelope.