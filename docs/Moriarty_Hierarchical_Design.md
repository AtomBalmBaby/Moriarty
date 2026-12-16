# Moriarty: Hierarchical Tool Design and Implementation Reference

**Revision:** 3.4 — approved concise invocation grammar and transport simplification, 2026-12-15
**Scope:** Domain-independent public tool language and framework contract  
**Audience:** Moriarty implementers and maintainers

**Status:** Approved replacement for revision 3.3. This revision authorizes implementation of the concise invocation grammar, canonical normalization and provider transport simplification within its approved domain-independent contract, and freezes further hierarchical tool expansion until it is accepted and integrated.

## 1. Purpose and scope

Moriarty shall expose a discoverable, composable tool language that is familiar to language models, consistent across capabilities, economical in context, and safe to execute. The preferred starting syntax resembles JavaScript method invocation and fluent method chaining, taking advantage of programming conventions models are likely to have learned already.

This document defines **how tools work, not which tools exist**. It does not prescribe a tool inventory, domain-specific functionality, implementation order, physical modules, or migration assignments. Moriarty grows its tool hierarchy by registering new capabilities and their contracts. Individual implementation assignments specify their own domain requirements and acceptance criteria.

### 1.1 Document authority

This document is the sole authority for the public hierarchical language and common framework semantics. A domain design owns its domain capabilities, resource identities, lifecycle, mutation and recovery guarantees; it references this framework instead of defining a parallel public language. The applicable implementation plan owns stages, assignments and migration sequencing. Acceptance matrices own test obligations and evidence mapping, not new architecture. Historical audits, debugging reports, progress logs and completed implementation reports record what was found or delivered at their recorded baseline; they do not override current specifications.

Resolve conflicts explicitly in the owning document, obtain approval where required, and update references. Never treat an implementation report or an older plan as a competing current specification. Preserve historical evidence rather than rewriting it to appear compliant with a later revision. The current effective instruction catalog and registered contracts describe the implemented interface; a discrepancy between those and the approved specification is a conformance defect, not permission to silently revise the design.

The public language is the architectural boundary. Internal representations, algorithms, storage formats, class structure, and dispatch implementation are left to the implementer, subject to the behavioural requirements below. The design is not tied to TypeScript, JavaScript execution, or any particular future implementation language.

## 2. Fundamental rules

| Rule | Requirement |
|---|---|
| H0 | One authoritative, extensible registry defines the available hierarchy and contracts. |
| H1 | The same parameter concept has the same canonical name, type and meaning everywhere. |
| H2 | `man()` is the sole framework discovery and instruction-retrieval mechanism throughout the hierarchy. Resource-addressed `grep()` is a common search operation; it does not search manuals or namespace descriptions. |
| H3 | Model-facing argument and result payloads are JSON values. Never require double-encoded JSON. |
| H4 | The preferred model-facing invocation language uses familiar dotted names and JavaScript-like method chaining. |
| H5 | Discovery and detailed instructions are available on demand; do not inject every manual into every request. |
| H6 | Discovery, composition and references do not confer authorization. |
| H7 | Retain authoritative evidence; deliver only relevant information to the model. |
| H8 | Accept unambiguous representational variations; enforce semantics, authorization and mutation safety strictly. |
| H9 | One logical public identity per tool. Implementation selection and version designations are invisible to the model. |
| H10 | New internal names and settings use Moriarty, not Twinny. |
| H11 | An unambiguous single-argument shorthand names the method's primary parameter directly. Shorthand and the named form reach identical validation, authorization and execution. |
| H12 | Tool invocations are asynchronous; dependent operations are ordered and unrelated services must not indefinitely block execution settlement or result delivery. |

## 3. Model-facing language

### 3.1 Preferred invocation syntax

The following expressions illustrate the intended public language.

```javascript
man()
bash.man()
git.man()
bash(sessId).run("ls -l")
bash(sessId).output.read()
bash(sessId).output.grep({"regex":"error"})
bash(sessionId).executions(executionId).output.grep({"literal":"needle","limit":100})
```

A hierarchy address selects a namespace, optional selected instance and zero or more subordinate resources. A selector at an address selects an instance; a method invocation at an address executes an operation on that receiver. The registry must distinguish selectors, resources and methods without guessing. A JSON object supplies named arguments.

In these examples, `bash(sessId)` identifies a persistent Bash session. Newly created sessions use the concise `sess-` prefix; existing `session-` identifiers remain valid. `.run()` operates within that session. `.output` addresses session-wide retained output, while a selected execution addresses only that execution's output. The hierarchy, not unrelated repeated arguments, carries ownership and address identity. The approved Bash contract supports both `bash(sessionId).executions(executionId)` and `bash.execution(executionId)`; both resolve to the same authoritative execution record and preserve authorization and retained-output access after a session closes.

The preferred spelling uses JSON objects for named parameters and familiar shorthand for simple arguments where the method contract makes the mapping unambiguous. A shorthand is a documented part of the public contract, not a second semantic parameter name. The contract names which parameter a shorthand maps to (H11), and both forms must reach identical validation, authorization and execution: shorthand never bypasses either check.

### 3.2 Familiarity rather than rigid grammar

The objective is model fluency, not JavaScript language compliance. The syntax above is the preferred public starting point and must not be silently replaced by a verbose internal execution-plan schema. Reasonable variations may be supported when they are unambiguous and empirically useful: whitespace, line breaks, optional trailing semicolons, and safe JavaScript-like literal spelling such as single-quoted strings or unquoted object keys.

Canonical named arguments and results remain JSON-compatible values. Accepted shorthand or tolerant literal notation is normalized without changing the user's intended values. Do not correct uncertain semantics by guessing. Never silently discard unknown fields, coerce ambiguous values, or reinterpret content strings as executable instructions. Document accepted forms and test them.

The reference deliberately does not specify an exhaustive grammar or internal representation. Implementers may choose a restricted parser, a typed dispatcher, an internal plan, or another safe approach. **No arbitrary JavaScript evaluation is required or authorized.** General expressions, computed property access, executable callbacks, dynamic imports, prototype traversal, and arbitrary code execution are outside the invocation language. Only registered capabilities can be executed.

### 3.4 Approved address and stream-navigation decisions

The following decisions are approved for implementation:

- Bash execution addressing supports both `bash(sessionId).executions(executionId)` and
  `bash.execution(executionId)`. Both forms resolve to the same authoritative execution record.
- Retained stream navigation uses signed integer byte offsets and conventional
  `SEEK_SET`, `SEEK_CUR` and `SEEK_END` semantics. `tell()` returns the current
  byte position; `read()` advances that position. `grep()` searches the whole
  addressed resource without changing reader positions.
- `grep()` accepts mutually exclusive `regex` and `literal` parameters. A call supplying both
  forms is invalid.
- Git merge lifecycle addressing uses `git.merge()`, `git.merge.continue()`,
  `git.merge.abort()` and `git.merge.status()`. The merge resource represents Git's existing
  merge state and is not separately maintained.
- Session-wide Bash output and execution-specific Bash output are both supported. Session-wide
  output is a view over existing execution records, not duplicate retained capture.

### 3.3 Provider transport

Providers may impose restrictions on native function names, argument schemas or call framing. Adapters must preserve the public language and semantics as closely as the provider allows. If a provider requires a JSON argument envelope, use the smallest necessary transport wrapper for the invocation, rather than exposing the internal dispatcher representation or requiring the model to choose an implementation.

Distinguish an invocation expression from a JSON payload: the expression is the public call notation; its arguments are JSON-compatible data and its results are JSON. Native API serialization of an argument object is not an excuse to double-encode nested JSON values. Parse transport framing at the boundary and preserve argument types.

Document any unavoidable provider-specific limitation, verify the actual model-facing interface, and do not claim native chained syntax is supported when only a different interface has been implemented. Alternative public representations may be evaluated and adopted when evidence shows they better serve the design goals; they are not an invitation to replace the preferred language for implementation convenience.

### 3.5 Approved concise invocation grammar and transport simplification

The following decisions are approved for implementation at revision 3.4:

- The shortest unambiguous invocation is the preferred model-facing spelling. Named
  arguments use `parameter=value`. A JSON object argument body remains an accepted
  compatibility representation but is never advertised in catalogs, manuals, examples
  or recovery guidance, and a valid invocation is never refused for using it.
- Positional arguments follow the explicitly registered positional ordering of the method
  contract. Ordering is never inferred from arbitrary internal object property order, and
  variadic positional collection requires an explicitly variadic registered parameter.
- Optional quoting is accepted for unambiguous identifiers, execution identities, branch
  names, revisions, refs and paths. Quoted arbitrary text is preserved exactly, including
  whitespace, punctuation, escapes and text intended for eventual file operations.
- Scalar arguments normalize into a registered collection when the contract permits it, so
  `bash.wait(id)` and `bash.wait(id1,id2)` reach one typed execution identity collection.
- Registered defaults are applied when the model omits a parameter whose default satisfies
  its intention. An unnamed resource search means literal matching; explicit
  regular-expression matching uses `regex=...`.
- The accepted grammar may be broader than the advertised grammar. Conflicting, duplicate
  or unmappable arguments are refused with concise actionable recovery instead of being
  silently resolved.
- One deterministic grammar serves every namespace. No namespace-specific parser exception
  is permitted where a common rule expresses the intended behaviour, and the invocation
  language is never interpreted as executable JavaScript or shell code.
- Provider transport carries only the smallest necessary envelope. The model-facing
  invocation is `bash.wait(execution-id)`, not a doubly encoded JSON expression. Where a
  provider mandates a JSON argument envelope, only that serialization is retained;
  language semantics are identical across providers while adapters may differ.
- Serialization introduced by logging or internal representation is not model-generated
  serialization and must not be compensated for by nested encode/decode cycles. ABE
  compatibility is preserved without modifying its encoding specification.
- All accepted representations converge on one canonical typed invocation before
  authorization and dispatch, reusing the registry, universal parameter vocabulary,
  method and resource contracts, typed validation, scope policies, execution
  infrastructure, result contracts and evidence infrastructure. No parallel parser,
  dispatcher, execution engine or documentation authority is introduced.

## 4. Dynamic hierarchy and registration

The hierarchy consists of namespaces, selected instances, subordinate resources, callable methods and typed results. Namespace containment, instance selection, resource traversal and result composition are distinct relationships:

- A namespace locates a subsystem.
- A registered instance selector resolves an identified domain instance.
- A dotted resource selects data or lifecycle owned by the addressed instance or resource; traversal may continue through further registered resources.
- A method invokes an operation on the addressed namespace, instance or resource.
- A chain may pass an actual typed result to a compatible method.

The expression itself carries subsystem, ownership and resource identity. Flat command arguments must not redundantly repeat identity or resource fields that the hierarchy address already establishes. Resolve each segment against its receiver's registered contract, validate ownership, and preserve resolved identity throughout authorization, dispatch, result delivery and evidence. Never fall back to an unrelated default instance when an explicit selector fails. Traversal must not itself execute an operation unless that operation is explicitly invoked.

An expression can navigate resources without executing intermediate methods, or compose actual method results as described in Section 7. These are distinct semantics, not two spellings of a flat operation name.

Each registered capability supplies enough authoritative information to establish:

- Public name, parent, purpose and availability.
- Named parameter contracts, required/optional fields, defaults and shorthand forms.
- Result schema and compatible result operations.
- Instruction subset and usage information obtained from the bundled tool-instruction authority.
- Handler binding and execution semantics.
- Side effects, authorization and mutation preconditions.
- Errors, recovery, evidence and lifecycle behaviour where applicable.

These are semantic requirements, not a mandated descriptor class or storage format. Adding a conforming capability must not require adding a domain-specific branch to framework instruction retrieval or generic dispatch. New components contribute registered capability and result contracts. The framework validates duplicate names, ambiguous resolution, vocabulary conflicts and invalid contracts.

Discovery reflects actual runtime availability and authorization scope. Do not advertise hypothetical capabilities, absent handlers, or operations that cannot be invoked through the current interface. Do not infer availability from UI mounting or a static documentation list. Internal contract revisions may support cache invalidation, but must not create competing model-facing implementation names.

## 5. Common operations

### 5.1 `man()`: discovery and instructions

`man()` is the one framework instruction-retrieval operation. It must not have namespace-specific implementations. It is a scoped retrieval of existing effective tool instructions, not a separate manual authoring or search system. Root and namespace calls are the required minimum; any further supported scope follows the same mechanism. Inspection must not execute the capability being described.

| Invocation | Result |
|---|---|
| `man()` | Root hierarchy, invocation conventions, available namespaces and common operations |
| `bash.man()` | Bash namespace capabilities and the applicable subset of existing bundled Bash instructions |
| `git.man()` | Git namespace capabilities and the applicable subset of existing bundled Git instructions |
| `browser.man()` | Browser namespace capabilities and the applicable subset of existing bundled Browser instructions |
| `bootstrap.man()` | Bootstrap namespace capabilities and the applicable subset of existing bundled Bootstrap instructions |

The common implementation resolves the hierarchy scope, obtains instructions from `bundled-tool-instructions.json` and the effective tool-instruction catalog, merges argument/result information from the registered capability contracts, and returns a common result.

Moriarty shall not maintain separate manually written namespace manuals, documentation-search code or duplicate tool descriptions. Tool instructions remain authoritative in the bundled instruction catalog, with user/project/provider/model overrides applied by the existing instruction service. Contract registration supplies actual arguments, result fields, examples and constraints.

Detailed instructions are selectively disclosed. They are not injected for every namespace in every request.

### 5.2 `grep()`: resource search

`grep()` means searching the data addressed by the hierarchy expression. It never means searching names, descriptions or manuals.

Examples:

```javascript
bash(sessionId).output.grep({"regex":"error","limit":100})
bash(sessionId).executions(executionId).output.grep({"literal":"needle","limit":100})
bash(sessionId).output.seek({"stream":"stdout","offset":0,"origin":"SEEK_SET","readerId":"main"})
bash(sessionId).output.tell({"stream":"stdout","readerId":"main"})
bash(sessionId).output.read({"stream":"stdout","limit":5000,"readerId":"main"})
```

Literal and regular-expression matching, bounded results and stream selection are properties of the addressed resource. By default, `grep()` returns a JSON array of complete matching lines and does not expose pagination metadata or require continuation. Absolute line positions remain internal or evidence-facing when explicitly needed, while no model-facing delivery is required merely to navigate grep results. `grep()` searches the entire resource and does not change read positions. Resource implementations may delegate to the existing execution, evidence or native search subsystems.

Domain-specific `query` operations remain permitted only when querying data is the actual purpose. `query` and `grep` shall not be retained as documentation-oriented capabilities.

## 6. Universal parameter vocabulary

Maintain an extensible, authoritative vocabulary of parameter concepts and reusable contracts. Before introducing a parameter, identify whether its meaning already exists. If so, reuse the existing canonical name, type, units, constraints and semantics. If not, register a new concept centrally and document it once. The vocabulary grows with the system; this reference is not an exhaustive dictionary.

For the illustrative invocation above, `path` denotes the directory and `name` the leaf name. Use these meanings consistently wherever that pair occurs. Do not introduce `filename`, `file_name`, `directory` or other interchangeable aliases as separate public parameters for the same concept. If a full pathname is required by an operation, establish a single distinct canonical contract for that concept. For search operations, the common matching vocabulary uses mutually exclusive `regex` and `literal` parameters and defines case rules consistently. A contract must not advertise one search argument and require another. Supplying both modes is invalid; per-namespace aliases are not permitted.

Use native JSON types. Define absent versus null, empty versus missing, numeric units, indexing conventions, path expansion, case sensitivity, defaults and limits. Related concepts must be distinguishable, including an expected fingerprint versus an observed fingerprint, or an execution identity versus an evidence identity. The same name must not acquire a different meaning in a different tool.

Prefer consistent simple names and one convention for multiword fields. Internal naming can differ where explicit adapters are needed. Existing legacy aliases may be recognized safely at migration boundaries, but do not advertise multiple spellings for one concept. Shared vocabulary does not imply every method accepts every parameter; each method publishes its actual applicable schema.

Stream navigation is a common concept. Public positions are signed integer byte offsets.
`seek()` applies SEEK_SET, SEEK_CUR or SEEK_END semantics; `tell()` reports the
current position; `read()` reads a bounded quantity and advances it. Positions
are independently maintained per addressed resource, stream and reader identity.
`grep()` is independent of read positions and searches the entire addressed
resource; it returns complete matching lines and does not paginate.

## 7. Composition, execution and recovery

A chain expresses a dependency: each following method consumes the preceding actual result. Validate receiver compatibility, parameters and known side effects before execution wherever possible. Revalidate permissions and dynamic mutation preconditions at execution time. Preserve meaningful text and argument boundaries exactly. Do not pass untrusted data into the parser as a new invocation merely because it resembles the tool language.

A chain should execute without intermediate inference turns unless authorization, missing information or a genuine recovery decision requires one. Return the final requested result by default. Retain intermediate observations and provenance internally when required by evidence policy. Do not demand the model reproduce a previous result as an argument simply to continue processing it.

Execution, evidence retention, notification and model-result delivery have distinct lifecycle responsibilities. Await only genuine dependencies; asynchronous invocation does not imply unordered execution. Preserve authoritative outcomes and recoverable delivery without holding an operation open solely because a downstream consumer is delayed. Do not hold an authority or transaction across an await that requires that same authority. An asynchronous function declaration alone is not evidence of non-blocking behaviour.

A chain is not implicitly atomic. If a later operation fails, dependent stages must not proceed, and previously completed effects must not be misreported as rolled back. Report partial completion and relevant recovery references. Only a capability with an explicit transactional guarantee may promise atomicity. Bound chain length, execution resources, result size and reference lifetime, and support cancellation. Enforce permissions at every access, independently of discovery and previous successful operations.

A host-issued reference may permit later operations on a retained observation or versioned result without resending its contents. Validate its identity, scope, version, availability and authorization. It is not a permission token. Report stale or missing data truthfully; never substitute a current live result for a historical observation without explicit semantics.

Recover internally from unambiguous formatting errors and transient failures where safe. Distinguish invalid arguments, rejected requests, uncertain outcomes, interrupted execution and completed effects. Preserve operation continuity and do not replay successful mutations. Reconcile uncertainty before retrying a side effect. The framework must accommodate future centralized fault management without making that entire system a prerequisite for the first tool implementation.

## 8. JSON responses and sparse delivery

All model-facing result, error, discovery, manual and status payloads are structured JSON. Inherently textual content is a JSON string value, not an independently parsed protocol. Do not embed serialized JSON in another JSON string where a native object or array can be used.

Illustrative successful and failed responses (field vocabulary and concrete schemas are established through registration):

```json
{"ok":true,"result":{"matches":[]}}
```

```json
{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"Expected a string","field":"pattern","retryable":false}}
```

A common response contract distinguishes success, pending, partial completion and failure. Shared contracts are registered once by their owning framework authority and referenced by capabilities. Namespace or resource identity is already carried by the address; do not duplicate it in public method or result names merely to mimic flat dispatch. Internal globally unique identifiers may exist when required but must not leak into the public vocabulary without semantic purpose. A running invocation and a completed invocation must have explicitly valid response shapes; neither may omit required fields from its declared contract. Do not claim success for a merely accepted invocation. Stable error codes and concise actionable messages should explain the actual fault. Report which stage failed, completed effects, and any necessary continuation information when relevant. No need to repeat the original request, unchanged scope fields, internal identifiers, or the entire result inventory merely to confirm an operation succeeded.

Use stable references where they enable a genuine follow-up. Describe delivered coverage, filtering or truncation whenever the model could otherwise mistake partial data for a complete observation. Never advertise a retrieval method that is unavailable. Return requested data rather than unrelated inventories or repeated host diagnostics. The host retains complete authoritative outcomes as required by existing evidence and retention policies; sparse model delivery does not imply discarding evidence.

## 9. Integration with context and evidence

Use existing authoritative execution, evidence, context, authorization and lifecycle services rather than creating competing systems. Record original and normalized invocations, outcomes, intermediate observations, source identity, validity and delivered coverage as applicable. Retain necessary identifiers internally even when they are not useful to the model.

Expose enough structured relationship metadata for context management to group a chain and its related observations as a logical unit. Individual evidence remains identifiable and retrievable. Distinguish verified outcomes, provisional data, resolved errors and historical or invalidated information. Tool response formatting is not itself a context compaction policy. Do not send internal metadata merely because it exists.

Repeated identical failures and redundant intermediate content should not contaminate the working prompt. Provide concise, actionable recovery information without losing the authoritative historical record. Model-specific manual explanations or examples may be calibrated against actual model behaviour; such overlays must not change registered semantics, permissions or guarantees. Keep contract provenance and invalidate incompatible explanations when the contract changes.

## 10. Implementation transparency and migration

An opt-in setting may select a new implementation of a logical capability. Existing implementations remain available according to the assigned migration scope and need not maintain feature parity. Non-migrated tools remain accessible through their established interfaces unless explicitly directed otherwise.

**The model must see exactly one public identity for each logical tool.** Names indicating V1, V2, classic, legacy or experimental implementations must never be exposed in advertised capabilities, manuals, schemas, model-facing errors or result payloads. The model must not choose between alternative implementations, reason about their versions, or guess alternate names to dispatch around the selected route. Selection, registration and dispatch are Moriarty responsibilities. Internal diagnostics and administrative settings may identify implementations.

New internal identifiers, settings and diagnostic names use Moriarty naming. Preserve existing compatibility identifiers and persistent data where needed. This does not authorize a global branding migration.

## 11. Empirical design refinement

The public language is intended to exploit model familiarity, not to maximize adherence to a particular programming language. JavaScript-like syntax is the preferred starting point; its effectiveness is a hypothesis to measure, not a claim of proven superiority for every model.

Evaluate equivalent operations across representative models and providers, using controlled tasks with the same semantics, permissions, source data and expected outcomes. Measure:

- First-attempt valid invocation and correct execution rates.
- Argument errors, normalization success, semantic errors and recovery attempts.
- Generated invocation tokens, advertised contract size and manual/discovery overhead.
- Intermediate content withheld, final delivered tokens and inference round trips.
- Correct task completion, evidence retrieval and continuation behaviour.
- Wall-clock time, separating inference, tool execution and recovery where measurable.

Distinguish measured values from estimates, synthetic fixtures from live runs, and model failures from framework failures. A shorter notation is not an improvement if it causes more incorrect mutations, repeated calls, or context pollution. Syntax variants may be accommodated when they preserve the same semantic contract and show a real benefit. Do not require a new benchmarking project before implementing the initial reference slice.

## 12. Implementation and acceptance discipline

Each assignment selects the capabilities to implement. Establish the authorized worktree and baseline, inspect existing infrastructure, implement the common machinery needed by the assigned slice, register the assigned capabilities, and document their actual contracts separately. Extend the registry and vocabulary rather than editing a hardcoded inventory in this reference. Avoid speculative migration of additional tools.

The framework acceptance matrix is domain-independent:

| Area | Required evidence |
|---|---|
| Public language | Preferred dotted calls and chained calls reach the intended registered methods; actual provider-facing representation is verified. |
| Registration | A new conforming component becomes discoverable and callable without adding domain-specific dispatcher branches; collisions are rejected. |
| Common operations | Root and namespace `man()` return the correct instructions; resource-addressed `grep()` searches the addressed data; no documentation-oriented `query` or `grep` remains. |
| Vocabulary | Shared concepts reuse identical contracts; conflicting names, types, units and meanings are detected. |
| JSON | Native values round-trip correctly; safe shorthand is normalized; malformed or ambiguous input is rejected with actionable errors. |
| Composition | Correct receiver binding, compatibility validation, final-only delivery, retained intermediate evidence, partial failure and cancellation. |
| Security | No arbitrary code execution, unauthorized access, scope bypass, reference-based privilege escalation or unsafe duplicate mutation. |
| Recovery | Completed effects and uncertain outcomes are distinguished; retries do not repeat completed mutations. |
| Evidence | Sparse delivered output remains truthful; retained data and valid references are usable; unavailable content is not falsely advertised. |
| Migration | Setting selects the intended implementation; public names remain stable; unselected and non-migrated functionality is preserved as assigned. |
| Provider support | Transport mapping preserves semantics and values, and limitations are explicitly reported. |

Use the established repository-local managed test harness in the assigned worktree. Report actual exit codes, measured results and unverified limitations. Preserve unrelated behaviour and do not weaken assertions to obtain a passing result. Individual domain assignments establish their own additional acceptance cases and integration authorization.

## 13. Framework conformance and packaging

A conforming implementation must provide one common parser and resolver supporting namespace, instance selection, multilevel resource traversal, method invocation and result composition. These are address relationships, not special cases in a domain dispatcher. Namespace-qualified flat calls alone are insufficient to establish conformance. Preserve domain execution, storage and authorization authorities; the framework delegates to them rather than replacing them.

The same registered contract must govern instruction retrieval, argument normalization, authorization, dispatch and response validation. All supported transport forms must reach equivalent semantics. Common instruction retrieval, vocabulary and result contracts must not be recreated by each namespace.

### 13.1 Complete production assembly

Verification must exercise the actual production registry construction and provider-facing definition generation, with all available namespaces and relevant configuration combinations. Use the same production registration path and instruction application; a second, synthetic inventory that duplicates it is not an acceptable substitute. Exercise repeated construction and permitted registration order variations.

Verify at minimum:

- Every registered capability has a reachable handler and the applicable instruction and argument/result contracts.
- Shared parameter concepts and result contracts resolve to their canonical definitions, with no conflicting types, names, units, meanings or schemas.
- Provider-facing definitions accurately describe the actual accepted arguments, including nested data and supported shorthand and structured forms.
- Every advertised operation is resolvable under its correct receiver and resource ownership; invalid addresses and incompatible receivers fail safely.
- Root and namespace `man()` return the effective instructions for exactly the applicable scope; data search does not search tool descriptions.
- All result variants, including pending, partial and error outcomes, conform to their registered schemas. Bounded data delivery and continuation remain usable without exposing private storage.
- Model-visible identities do not expose competing implementations or obsolete flat aliases.

### 13.2 Packaging gate and runtime acceptance

Before any distributable VSIX is produced, the build must pass a deterministic complete-registry and provider-definition conformance gate using production assembly. Apply the gate to every packaging variant and relevant supported configuration. A contract or registration conflict must fail packaging. The gate must be inexpensive: no inference-provider calls, actual domain mutations, full integration-suite execution or unnecessary editor launch merely to validate schemas. Stub external dependencies only at their boundaries; do not stub away the registration path being verified.

A successful gate establishes interface consistency, not functional completion. Domain acceptance still requires focused tests through the actual production dispatcher and live verification through the installed extension's ordinary agent interface. Verify the original failure reproductions, model use without operation-by-operation coaching, and continuation after delivery. Report unexecuted or blocked checks as such. Do not substitute a passing engine or synthetic registry test for production conformance.

## 14. Governing principle

**The model learns one familiar tool language. Moriarty grows the capabilities behind it.**

The public syntax, consistency, discoverability, composability, truthful results and safety are the design. Internal implementation details are not. The registry, vocabulary and effective tool instructions evolve as capabilities are added; this reference remains independent of their inventory.
