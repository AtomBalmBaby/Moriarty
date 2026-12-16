# Moriarty Hierarchical Tools Implementation Progress

> **Document role:** Historical progress/handoff record. It preserves completed work and
> outstanding limitations from the recorded baseline, not current framework requirements.

**Branch:** `feature/hierarchical-tools`
**Base:** integrated `week50`
**Revision:** completion increment after reconciliation commit `5084c862`
**Commit target:** existing `feature/hierarchical-tools` branch

## Implemented

### Implementation isolation (this increment)

- Created `src/extension/git/hierarchical-service.ts`: the hierarchical Git implementation established by copying and adapting the original execution service. It carries the merge-aware commit inventory and the `MERGE_HEAD`/`MERGE_MSG`/`MERGE_MODE` settlement, plus the intent-claim reconciliation wiring.
- Restored `src/extension/git/service.ts` to its pre-hierarchical-tools behaviour: the merge-aware inventory change and the merge-state cleanup were reverted. Changes to the hierarchical implementation cannot alter original Git behaviour when the setting is disabled.
- `src/extension/git/v2.ts` now builds the isolated hierarchical service; `git` remains the sole public tool identity and no implementation-version name is model-visible.
- Configuration-based selection is preserved: `moriarty.hierarchicalToolsEnabled` (default `false`, machine scope) chooses between the original and the hierarchical implementation under the same public `git` identity.
- Shared infrastructure reused without compromising isolation: `baseline.ts`, `identity.ts`, `ownership.ts`, `policy.ts`, `config.ts` and `transaction.ts` are unchanged by this increment except one additive store method.

### Conflicting commit-intent reconciliation (this increment)

- Added `src/extension/git/intent-reconciliation.ts`: evidence-based reconciliation of obsolete or conflicting commit-intent claims. Rule 0 holds: a current file content hash matching a recorded successful Moriarty post-mutation hash establishes Moriarty attribution regardless of historical host, session, conversation or operation identities. A claim that ended `failed`/`refused`/`rejected`, or whose owner is no longer live while Rule 0 proves the staged work, is reconciled internally. Claims that committed, are running, or belong to a live conversation remain protected. Explicit user authorization stays on the ordinary approval path.
- Added the additive `reconcileObsoleteClaim` method to the transaction store: it settles an obsolete claim to `failed` naming its basis, preserves the record as history, never deletes it, never replays a mutation, and never touches a succeeded or running claim. The original service never calls it, so disabled-mode behaviour is unchanged.
- The hierarchical service's `git_commit_intent_claimed` refusal now reconciles obsolete claims from host evidence before refusing, so authorized Moriarty work is not blocked indefinitely.

### Universal parameter semantics (this increment)

- Added `src/extension/hierarchical/vocabulary.ts`: the central universal parameter vocabulary per design §6. `path` denotes a directory; `name` denotes the leaf name; `pathname` is the distinct canonical contract for a full pathname; `paths` is the canonical collection of pathnames (native JSON array of strings, never encoded or positional); `pattern` denotes a search expression with explicit matching modes. Concepts are reusable across future tool domains and conflicting re-registration is refused.
- `src/extension/git/v2.ts` registers the universal vocabulary instead of Git-specific interpretations of `path`/`paths`/`pattern`. Git method schemas publish their own applicable parameters (`operationId`, `repository`, `message`, `branch`, `remote`, `commitSha`, `address`) without reinterpreting universal concepts.
- Original tool compatibility when the setting is disabled is preserved: the original `git` tool is untouched.

## Verification status (actual observed results)

- Focused standalone suites, all exit 0: git-transaction 35 passing (was 30; +5 new reconciliation/isolation cases), hierarchical-tools 8 passing (was 6; +2 vocabulary/parameter cases), git-attribution 14, git-tool-dispatch 26, git-index-staging 20, git-push-recovery 15, git-stage8 36.
- New regression coverage: original keeps pre-hierarchical merge behaviour while the hierarchical implementation settles merge state; obsolete terminal claim reconciled and replacement commit proceeds; past-conversation claim reconciled from Rule 0 evidence with history preserved; genuinely concurrent running claim remains protected; intent-claim evidence decisions; universal vocabulary canonical meanings, conflict refusal, native JSON validation, alias rejection.
- Existing assertions were not weakened; the concurrent-claim protection test still asserts `git_commit_intent_claimed` for same-conversation prepared intents.
- Full standalone gate: 1681 passing, 0 failing, 9 skipped (exit 0); 1690 discovered, 1690 selected, 1690 executed. Baseline 1674 passing preserved; the 7 additional tests are this assignment's additions.
- `npm run build-tests` exit 0; `npm run lint` exit 0.

## Root causes addressed

- The hierarchical implementation imported and mutated the original Git execution service; isolation now separates them completely.
- `git_commit_intent_claimed` refused unconditionally, so an obsolete claim could block authorized work indefinitely; evidence-based reconciliation now settles obsolete claims internally.
- The registered `path`/`paths`/`pattern` concepts carried Git-specific or ambiguous meanings instead of the canonical universal vocabulary.

## Outstanding limitations

- Intent-claim reconciliation is settled in the in-memory transaction store; durable settlement of another conversation's row is not performed here (the durable store refuses cross-conversation settles by design).
- Reconciliation wiring lives only in the hierarchical implementation; the original implementation keeps its pre-branch unconditional refusal, as required.
- Live VS Code integration discovery did not discover standalone files; it was not counted as a pass.
- Live inference/provider calls require explicit live credentials and remain outside the offline harness.

## Revision 3.4 concise invocation increment

**Branch:** `feature/hierarchical-invocation-rework` (base: integrated `origin/week51`)
**Authority:** `docs/Moriarty_Hierarchical_Design.md` revision 3.4 remains the sole design authority.

### Implemented

- `src/extension/hierarchical/registry.ts` carries one deterministic grammar: bare identifiers and references, quoted strings, integers, booleans, arrays, accepted JSON objects, positional arguments, `parameter=value` named assignments, mixed lists, resource selectors and method chaining.
- Positional ordering comes only from explicitly registered `positional`/`shorthandIndex` markers, and variadic collection requires an explicitly variadic registered parameter; no ordering is inferred from internal property order.
- Scalars normalize into registered collections, so `bash.wait(id)` and `bash.wait(id1,id2)` reach one typed execution identity collection.
- Registered defaults are applied when a parameter is omitted; an unnamed resource search is literal and `regex=...` is the explicit regular-expression form.
- Duplicate, conflicting, unmappable or wrongly typed arguments are refused with a concise recovery that names the concise form instead of being silently resolved.
- JSON object argument bodies remain accepted as a compatibility representation and are never advertised in catalogs, manuals, examples or recovery guidance.
- Namespace contracts in `bash/tool.ts`, `git/v2.ts` and `browser/tool.ts` register positional ordering, variadic collection and defaults, and their manuals teach only concise invocations.
- The bundled instruction catalog teaches `bash.run("ls -l")`, `bash.run("ls -1 test-results", sessionId="sess-1")` and `bash.execution("execution-id").output.grep("moriarty")` with the shortest invocation first.
- Provider transport keeps only the serialization a provider mandates: the model-facing invocation stays `bash.wait(execution-id)` rather than a doubly encoded JSON expression, and logging-side escaping is not treated as model serialization.

### Verification

- `src/test/standalone/hierarchical-invocation.standalone.ts` verifies equivalence across positional, named and compatibility spellings, scalar and collection normalization, mixed arguments and defaults, exact preservation of quoted arbitrary text, refusal of ambiguous arguments, resource addressing and chained methods, and agreement between the production registry and the instruction catalog.
- Additional production domains are intentionally not migrated.