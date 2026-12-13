# Moriarty: Hierarchical Tool Design and Implementation Reference

**Revision:** 3.1 — design reference, 2026-12-13  
**Scope:** Domain-independent public tool language and framework contract  
**Audience:** Moriarty implementers and maintainers

## 1. Purpose and scope

Moriarty shall expose a discoverable, composable tool language that is familiar to language models, consistent across capabilities, economical in context, and safe to execute. The preferred starting syntax resembles JavaScript method invocation and fluent method chaining, taking advantage of programming conventions models are likely to have learned already.

This document defines **how tools work, not which tools exist**. It does not prescribe a tool inventory, domain-specific functionality, implementation order, physical modules, or migration assignments. Moriarty grows its tool hierarchy by registering new capabilities and their contracts. Individual implementation assignments specify their own domain requirements and acceptance criteria.

The public language is the architectural boundary. Internal representations, algorithms, storage formats, class structure, and dispatch implementation are left to the implementer, subject to the behavioural requirements below. The design is not tied to TypeScript, JavaScript execution, or any particular future implementation language.

## 2. Fundamental rules

| Rule | Requirement |
|---|---|
| H0 | One authoritative, extensible registry defines the available hierarchy and contracts. |
| H1 | The same parameter concept has the same canonical name, type and meaning everywhere. |
| H2 | Universal `query`, `grep` and `man` are framework capabilities available throughout the hierarchy. |
| H3 | Model-facing argument and result payloads are JSON values. Never require double-encoded JSON. |
| H4 | The preferred model-facing invocation language uses familiar dotted names and JavaScript-like method chaining. |
| H5 | Discovery and detailed instructions are available on demand; do not inject every manual into every request. |
| H6 | Discovery, composition and references do not confer authorization. |
| H7 | Retain authoritative evidence; deliver only relevant information to the model. |
| H8 | Accept unambiguous representational variations; enforce semantics, authorization and mutation safety strictly. |
| H9 | One logical public identity per tool. Implementation selection and version designations are invisible to the model. |
| H10 | New internal names and settings use Moriarty, not Twinny. |
| H10 | New internal names and settings use Moriarty, not Twinny. |
| H11 | An unambiguous single-argument shorthand names the method's primary parameter directly. Shorthand and the named form reach identical validation, authorization and execution. |

## 3. Model-facing language

### 3.1 Preferred invocation syntax

The following expressions illustrate the intended public language. The names are examples only, not a required inventory.

```javascript
file.read({"path":"~/home/source","name":"filename.ext"})
file.read({"path":"~/home/source","name":"filename.ext"}).grep("string")
```

A dotted name selects a registered namespace or method. Parentheses invoke a method. A JSON object supplies named arguments. A following method operates on the previous result, if the result contract supports that method.

The second expression requests a read followed by a search of the returned content. It does not request two independent model turns, a shell pipeline, or an unrelated search of the workspace. Moriarty can execute the chain and return the matches without injecting the complete intermediate file into context.

The preferred spelling uses JSON objects for named parameters and familiar shorthand for simple arguments where the method contract makes the mapping unambiguous. For example, `.grep("string")` may be equivalent to `.grep({"pattern":"string"})`. The preferred spelling uses JSON objects for named parameters and familiar shorthand for simple arguments where the method contract makes the mapping unambiguous. For example, `.grep("string")` may be equivalent to `.grep({"pattern":"string"})`. A shorthand is a documented part of the public contract, not a second semantic parameter name. The contract names which parameter a shorthand maps to (H11), and both forms must reach identical validation, authorization and execution: shorthand never bypasses either check.

### 3.2 Familiarity rather than rigid grammar

The objective is model fluency, not JavaScript language compliance. The syntax above is the preferred public starting point and must not be silently replaced by a verbose internal execution-plan schema. Reasonable variations may be supported when they are unambiguous and empirically useful: whitespace, line breaks, optional trailing semicolons, and safe JavaScript-like literal spelling such as single-quoted strings or unquoted object keys.

Canonical named arguments and results remain JSON-compatible values. Accepted shorthand or tolerant literal notation is normalized without changing the user's intended values. Do not correct uncertain semantics by guessing. Never silently discard unknown fields, coerce ambiguous values, or reinterpret content strings as executable instructions. Document accepted forms and test them.

The reference deliberately does not specify an exhaustive grammar or internal representation. Implementers may choose a restricted parser, a typed dispatcher, an internal plan, or another safe approach. **No arbitrary JavaScript evaluation is required or authorized.** General expressions, computed property access, executable callbacks, dynamic imports, prototype traversal, and arbitrary code execution are outside the invocation language. Only registered capabilities can be executed.

### 3.3 Provider transport

Providers may impose restrictions on native function names, argument schemas or call framing. Adapters must preserve the public language and semantics as closely as the provider allows. If a provider requires a JSON argument envelope, use the smallest necessary transport wrapper for the invocation, rather than exposing the internal dispatcher representation or requiring the model to choose an implementation.

Distinguish an invocation expression from a JSON payload: the expression is the public call notation; its arguments are JSON-compatible data and its results are JSON. Native API serialization of an argument object is not an excuse to double-encode nested JSON values. Parse transport framing at the boundary and preserve argument types.

Document any unavoidable provider-specific limitation, verify the actual model-facing interface, and do not claim native chained syntax is supported when only a different interface has been implemented. Alternative public representations may be evaluated and adopted when evidence shows they better serve the design goals; they are not an invitation to replace the preferred language for implementation convenience.

## 4. Dynamic hierarchy and registration

The hierarchy consists of discoverable namespaces, callable methods, and typed results with applicable methods. Namespace containment and result composition are different relationships: the former locates a capability; the latter passes actual returned data to another capability.

Each registered capability supplies enough authoritative information to establish:

- Public name, parent, purpose and availability.
- Named parameter contracts, required/optional fields, defaults and shorthand forms.
- Result schema and compatible result operations.
- Manual text and usage examples.
- Handler binding and execution semantics.
- Side effects, authorization and mutation preconditions.
- Errors, recovery, evidence and lifecycle behaviour where applicable.

These are semantic requirements, not a mandated descriptor class or storage format. Adding a conforming capability must not require adding a domain-specific branch to the framework's discovery or generic dispatch logic. New components contribute their own registered contracts and manuals. The framework validates duplicate names, ambiguous resolution, vocabulary conflicts and invalid contracts.

Discovery reflects actual runtime availability and authorization scope. Do not advertise hypothetical capabilities, absent handlers, or operations that cannot be invoked through the current interface. Do not infer availability from UI mounting or a static documentation list. Internal contract revisions may support cache invalidation, but must not create competing model-facing implementation names.

## 5. Universal operations

`query`, `grep` and `man` are reserved, framework-provided operations. Every registered namespace, method and addressable result exposes the applicable common interface. Domain implementations must not reinvent incompatible versions of these operations.

| Operation | On a namespace or method descriptor | On an actual returned result |
|---|---|---|
| `query` | Discover children, capabilities or contract information within the selected scope. | Inspect available result fields, types, metadata or supported structured selection. |
| `grep` | Search registered names, descriptions and manuals within the selected scope. | Search the selected returned content or its documented searchable fields. |
| `man` | Retrieve the authoritative usage contract for the selected capability. | Describe the result type, fields and applicable operations. |

At the root, the same operations provide discovery of the available hierarchy. The root addressing convention must be documented and consistently exposed; no domain list is predefined by this reference.

Illustrative examples:

```javascript
file.query()
file.grep("read")
file.man()
file.read.man()
file.read({"path":"~/home/source","name":"filename.ext"}).grep("string")
```

Inspecting a method descriptor must never execute that method. In particular, `file.read.man()` does not read a file. A result-level search consumes the actual returned value, not the descriptor or an implicit live reread. If a result has no meaningful searchable data, return a truthful structured empty or unsupported outcome; the common operation remains discoverable. Query and grep must document supported selectors and matching semantics rather than assume every result is text.

Manuals describe arguments, defaults, constraints, return fields, side effects, authorization, compatible chaining, errors and relevant examples. They are authoritative and generated or maintained through registered contracts. Detailed manuals need not be present in every prompt. A minimal bootstrap teaches the model the notation, how to discover capabilities, and how to obtain help. Discovery responses are bounded, searchable and paginated as necessary.

## 6. Universal parameter vocabulary

Maintain an extensible, authoritative vocabulary of parameter concepts and reusable contracts. Before introducing a parameter, identify whether its meaning already exists. If so, reuse the existing canonical name, type, units, constraints and semantics. If not, register a new concept centrally and document it once. The vocabulary grows with the system; this reference is not an exhaustive dictionary.

For the illustrative invocation above, `path` denotes the directory and `name` the leaf name. Use these meanings consistently wherever that pair occurs. Do not introduce `filename`, `file_name`, `directory` or other interchangeable aliases as separate public parameters for the same concept. If a full pathname is required by an operation, establish a single distinct canonical contract for that concept. `pattern` denotes a search expression; its matching modes and case rules must be explicit and consistent. These examples demonstrate the standardization rule rather than requiring specific domains or a complete set of fields.

Use native JSON types. Define absent versus null, empty versus missing, numeric units, indexing conventions, path expansion, case sensitivity, defaults and limits. Related concepts must be distinguishable, including an expected fingerprint versus an observed fingerprint, or an execution identity versus an evidence identity. The same name must not acquire a different meaning in a different tool.

Prefer consistent simple names and one convention for multiword fields. Internal naming can differ where explicit adapters are needed. Existing legacy aliases may be recognized safely at migration boundaries, but do not advertise multiple spellings for one concept. Shared vocabulary does not imply every method accepts every parameter; each method publishes its actual applicable schema.

## 7. Composition, execution and recovery

A chain expresses a dependency: each following method consumes the preceding actual result. Validate receiver compatibility, parameters and known side effects before execution wherever possible. Revalidate permissions and dynamic mutation preconditions at execution time. Preserve meaningful text and argument boundaries exactly. Do not pass untrusted data into the parser as a new invocation merely because it resembles the tool language.

A chain should execute without intermediate inference turns unless authorization, missing information or a genuine recovery decision requires one. Return the final requested result by default. Retain intermediate observations and provenance internally when required by evidence policy. Do not demand the model reproduce a previous result as an argument simply to continue processing it.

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

A common response contract distinguishes success, pending, partial completion and failure. Do not claim success for a merely accepted invocation. Stable error codes and concise actionable messages should explain the actual fault. Report which stage failed, completed effects, and any necessary continuation information when relevant. No need to repeat the original request, unchanged scope fields, internal identifiers, or the entire result inventory merely to confirm an operation succeeded.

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
| Universal operations | Root, namespace, method and result discovery/search/manual semantics are correct; inspecting a method does not execute it. |
| Vocabulary | Shared concepts reuse identical contracts; conflicting names, types, units and meanings are detected. |
| JSON | Native values round-trip correctly; safe shorthand is normalized; malformed or ambiguous input is rejected with actionable errors. |
| Composition | Correct receiver binding, compatibility validation, final-only delivery, retained intermediate evidence, partial failure and cancellation. |
| Security | No arbitrary code execution, unauthorized access, scope bypass, reference-based privilege escalation or unsafe duplicate mutation. |
| Recovery | Completed effects and uncertain outcomes are distinguished; retries do not repeat completed mutations. |
| Evidence | Sparse delivered output remains truthful; retained data and valid references are usable; unavailable content is not falsely advertised. |
| Migration | Setting selects the intended implementation; public names remain stable; unselected and non-migrated functionality is preserved as assigned. |
| Provider support | Transport mapping preserves semantics and values, and limitations are explicitly reported. |

Use the established repository-local managed test harness in the assigned worktree. Report actual exit codes, measured results and unverified limitations. Preserve unrelated behaviour and do not weaken assertions to obtain a passing result. Individual domain assignments establish their own additional acceptance cases and integration authorization.

## 13. Governing principle

**The model learns one familiar tool language. Moriarty grows the capabilities behind it.**

The public syntax, consistency, discoverability, composability, truthful results and safety are the design. Internal implementation details are not. The registry, vocabulary and registered manuals evolve as capabilities are added; this reference remains independent of their inventory.
