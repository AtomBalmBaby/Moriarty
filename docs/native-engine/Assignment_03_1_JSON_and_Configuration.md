# Assignment 3.1 — JSON and Native Configuration Infrastructure

**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §19.7.1 and §14
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Branch:** `feature/native-engine`
**Baseline:** `0cd93f77` — "feat: add native engine diagnostics module and host"
**Precedes:** Assignment 4

---

## 1. What was established

Reusable JSON processing and native configuration loading infrastructure, with the
native engine able to read and interpret the provider configuration JSON the
TypeScript extension actually writes and reads. The operator is not required to
maintain two provider configurations.

Four new subsystems were added:

| Component | Files |
|---|---|
| Vendored JSON parser | `engine/third_party/simpleson/{json.h,json.cpp,LICENSE.md,PROVENANCE.md}` |
| JSON processing boundary | `engine/include/moriarty/engine/json.h`, `engine/src/json.cpp` |
| Configuration loading | `engine/include/moriarty/engine/configuration.h`, `engine/src/configuration.cpp` |
| Provider configuration compatibility | `engine/include/moriarty/engine/provider_configuration.h`, `engine/src/provider_configuration.cpp` |
| Configuration lifecycle | `engine/include/moriarty/engine/configuration_loader.h`, `engine/src/configuration_loader.cpp` |
| Demonstration | `engine/src/configuration_demo.{h,cpp}` |

---

## 2. JSON library selection and provenance

Simpleson was selected, as established during the architecture review and required by
specification §19.7.1.

| Property | Value |
|---|---|
| Project | `gregjesl/simpleson` |
| Revision vendored | `master` at `5de8b8138f6f2e5f64a918d92fb37d43dbb255ee` |
| Licence | MIT, "Copyright (c) 2018 Gregory Eslinger", retained verbatim as `LICENSE.md` |
| Version | 1.1.0 |
| Dependencies | none; standard library only |
| Files | `json.h`, `json.cpp` |

The assignment's direction — prefer the small existing library with focused
corrections over a substantially larger dependency or a new parser from scratch — was
followed. `nlohmann/json` was not introduced.

Complete provenance, the remaining upstream limitations, and every local modification
are recorded in `engine/third_party/simpleson/PROVENANCE.md`.

`json.h` is **unmodified**. All modifications are in `json.cpp` and are each marked in
the source with `Local correction (Assignment 3.1)`.

---

## 3. Local library corrections

The Unicode escape deficiency identified during the architecture review was **confirmed
still present** at vendoring time:

```cpp
case 'u':
    // #todo Unicode support
    index += 4;
    break;
```

The reader validated the escape syntactically, but the decoder skipped it without
converting it, so any string containing escaped non-ASCII was **silently dropped**.

Six corrections were applied:

### 3.1 Explicit `[[fallthrough]]` annotations (five sites)

The build enables `-Werror` with `-Wimplicit-fallthrough=3`. The vendored source has
five deliberate fallthroughs, each already labelled by an upstream comment, but the
comment text is not recognised by GCC at level 3, so the build failed with five
warnings. Each site now carries the comment plus a standard `[[fallthrough]];`
annotation. **Control flow is unchanged**; the fallthrough is simply made explicit and
compiler-checked.

### 3.2 `decode_string` — Unicode escape decoding

The four hexadecimal digits are now converted to a code point and emitted as UTF-8. A
following low surrogate is combined with a preceding high surrogate into one
supplementary code point. Malformed digits are refused with
`parsing_error("Invalid unicode escape")`.

Four helpers were added above `decode_string` in an anonymous namespace:
`hexadecimalValue`, `readCodePoint`, `appendHexPair`, `appendUtf8`.

**Lone surrogate policy.** A lone surrogate has no UTF-8 representation. It is refused
explicitly rather than repaired or replaced with U+FFFD, because silently substituting
a character would alter information, which the assignment forbids. Code points above
`0x10FFFF` are likewise refused.

### 3.3 `encode_string` — control character escaping

Only `\b`, `\f`, `\n`, `\r`, `\t` were escaped upstream; every other byte below `0x20`
was passed through raw, producing text that is not valid JSON. Every remaining control
character is now escaped as `\u00XX`. Every other byte, including `0x7F`, passes
through unchanged, which JSON permits — so the rule now matches the engine's own
escaping mechanism exactly rather than diverging between the two.

### 3.4 `jobject::parse` — trailing content rejection

Upstream ignored anything after the closing brace or bracket, so
`{"a":1} trailing garbage` parsed successfully. The whole document must now be consumed;
remaining content is refused with `parsing_error("Unexpected trailing content")`.

### 3.5 `is_control_character` — the solidus escape

**Found by verification, not by reading the source.** `is_control_character` accepted
`b`, `f`, `n`, `r`, `t`, `"` and `\` but not `/` — while `encode_string` emits `/` as
`\/` and `decode_string` handles `\/`. The library therefore produced a document its own
parser could not read back. `/` is now accepted.

This is worth stating plainly: a source review alone would not have revealed it. It was
caught because a focused test asserted that the escaped-solidus case decodes.

### 3.6 Trailing separator rejection

**Confirmed by direct probing.** A comma immediately followed by the closing character
was accepted:

```text
ACCEPTED {"a":1,}
ACCEPTED [1,2,]
```

In `jobject::parse` the loop exits at the closing character before any further entry is
parsed, so the comma was never validated. A following closing character is now refused
with `parsing_error("Unexpected trailing separator")`.

---

## 4. JSON processing interface

`engine/include/moriarty/engine/json.h` is the only place the engine discusses JSON as
a format.

**Value kinds.** `json::Type` covers Null, Boolean, Number, String, Object, Array and
Invalid. Integer and floating-point forms are both Numbers; retrieval distinguishes them.

**Parsing.** `json::Document::parse(std::string_view, Document&, std::string& message)`
reads the whole document once and produces the engine tree. A failed parse leaves the
document invalid and reports a message; it never produces a partially valid tree that a
consumer could mistake for a usable one.

**Typed retrieval.** `asBoolean`, `asInteger`, `asNumber`, `asString` each return false
and write a diagnostic message when the value has another kind. A value is never coerced.
An integer retrieval refuses a number written with a fractional part or exponent, because
silently truncating it would lose information.

**Structure access.** `member`, `hasKey`, `keys`, `element`, `children`, `size`. Object
member lookup is a linear scan, matching the vendored parser's own storage; configuration
documents are small and no hashing layer was introduced.

**Serialization.** `Document::serialize()` and `Node::serialize()` produce compact JSON.
Strings go through the common escaping mechanism, so an embedded NUL or control character
produces valid JSON rather than corrupted output.

**The common escaping mechanism.** `escapeJsonString` is the single escaping
implementation required by specification §19.7.1. It was **moved from
`diagnostic.h`/`diagnostic.cpp` into the JSON boundary**, so diagnostic records,
configuration output and JSON serialization share one tested function rather than two
implementations. `diagnostic.h` now includes `json.h`; the existing diagnostic tests
continue to pass unchanged.

**Avoiding repeated parsing and excess allocation.** The vendored parser's own accessors
re-parse on every call, so the boundary converts the document into the engine tree
exactly once and decodes each string exactly once during that conversion. Later access
does not re-parse. The parser's representation is released after conversion and is never
retained. Object and array nodes do not keep a redundant copy of their own serialization.
Scalar nodes keep their serialized text so numeric retrieval does not re-parse.

**Nesting bound.** `json::maximumNestingDepth` is 64. Nesting beyond it is refused with a
message naming the bound. This bounds engine behaviour; it does **not** remove the
vendored parser's own recursive parse depth, which remains a documented upstream limit.

**Deliberately absent.** No communication protocol and no TCP framing. JSON is a
representation format, not an architectural authority.

---

## 5. Configuration loading

`engine/include/moriarty/engine/configuration.h`.

A configuration is a JSON document read from an explicitly named file and queried by
path. This is deliberately a small mechanism, not a configuration framework.

**Path addressing.** Dot-separated segments: object keys, or array indices where the
current value is an array (`evidence.storage`, `features.0`). An index that does not fit
is reported rather than thrown.

**Retrieval vocabulary.** `getString`, `getInteger`, `getNumber`, `getBoolean`,
`getStringArray`, `getIntegerArray`, `section`, `has`. Nine accessors total — no hundreds
of individual methods.

**Required versus optional.** Required retrieval reports absence and wrong type. Optional
retrieval with a defined default yields the default when the path is absent, and reports
a wrong type when the path is present. A typo in a configuration file is an error, not a
silent fallback.

**Diagnostics.** Missing values name the path and the absence. Invalid types name the
required kind and the kind actually found, for example
`"engine.limits.maxFrameBytes" is a string value where an integer is required`.

**Failure kinds.** `LoadFailure` distinguishes `FileNotFound`, `FileRead`, `Parse` and
`RootNotObject`, so a consumer can report a missing file accurately instead of collapsing
every failure into one message. A size bound of 8 MiB is reported as `FileRead`.

**Generality.** The same mechanism serves engine, database, transport and provider
settings; the demonstration exercises engine, database, evidence-storage and command
sections through it.

---

## 6. Existing provider configuration compatibility

The format was established from the existing source, not invented:

| Fact | Source |
|---|---|
| The provider list is an object keyed by provider id (`Record<string, MoriartyProvider>`) | `src/extension/providers/store.ts`, `exportProviders` |
| Written as `JSON.stringify(providers, null, 2)` | `src/extension/providers/store.ts` |
| Import also accepts a plain array | `src/extension/providers/manager.ts` `importProviders` |
| Entry fields: `id`, `label`, `modelName`, `provider`, `type`, `apiHostname`, `apiPort`, `apiProtocol`, `apiPath`, `apiKey`, `fimTemplate`, `repositoryLevel`, `deviceId`, `copilotTransport`, `copilotContextTier`, `copilotAutoLowestCost`, `reasoningEffort`, `reasoningEffortAuto`, `reasoningBudgetTokens`, `features` | `src/common/types.ts` `MoriartyProvider` |
| Roles are `chat`, `intent`, `fim`, `embedding`, carried by `type` | `src/common/provider-validation.ts` `PROVIDER_TYPES` |
| Provider identities | `src/common/constants/providers.ts` `API_PROVIDERS` |
| Hosted identities | `src/common/provider-validation.ts` `HOSTED_PROVIDERS` |

Both accepted shapes are supported: the object keyed by id, and the plain array.

**Fields read.** Provider identity, type/kind, role, endpoint hostname, protocol, port and
path, model identifier, completion template, repository level, reasoning effort and
automatic effort, reasoning budget, Copilot transport, context tier and automatic
lowest-cost, paired-device identity, and the `features` array.

**Preservation.** Properties the initial native implementation does not consume are kept
in `additionalProperties` as name and compact serialization, so no information is
silently dropped. A credential-bearing property name keeps its name only; its value is
never retained.

**Provider kinds.** `ProviderKind` mirrors the existing classification precedence:
sign-in, Copilot, paired device, gateway, hosted, otherwise a local endpoint. An
unrecognised identity is `Unknown`.

**Parsing is not communication.** Every entry carries
`nativeCommunicationSupported`, which is `false` for every entry in this assignment:
the native engine has no transport or inference integration yet. The distinction is
stated in the interface, asserted by a test and printed by the demonstration rather than
left implied.

---

## 7. Provider role resolution

The role of an entry is its `type` field. `findByRole(Role::Intent)` returns the first
entry carrying that role.

**An honest limitation, stated rather than glossed.** The extension stores the *active*
provider per role separately, in VS Code global state under `moriarty.active-<role>`,
outside the JSON file. The native engine therefore resolves **the configured entry for a
role**, not the host's current selection. Reading that selection would require the VS
Code storage facility, which is a documented future integration boundary, not something
invented here.

The demonstration fixture deliberately carries two entries with the Intent role, so role
resolution over multiple providers is actually exercised.

---

## 8. Credentials and configuration authority

**Established from the existing source.**

- Gateway tokens are stored in **VS Code secret storage** under
  `moriarty.gateway-token.<providerId>` (`src/extension/providers/credentials.ts`).
- `resolveProviderApiKey` returns the stashed gateway token only for the remote gateway,
  and otherwise the configured provider key, falling back to an environment variable.
- `_stashToken` in `src/extension/providers/manager.ts` **strips the key to an empty
  string before saving** a remote provider.

So credentials are **not** assumed to be present in the provider JSON. A saved provider
configuration normally carries no credential at all; the test asserts this on the
fixture.

**What the native engine does.** It records a **credential reference**, never a credential:

- `hasCredentialReference` — whether a non-empty key is present.
- `credentialStorageKey` — the secret-storage key it would resolve to.
- A credential-bearing unknown property name is recorded as a reference name only, with
  its value never retained.

Credential detection is case-insensitive, so `customToken` is recognised regardless of
capitalisation. A test scans every string an entry holds to prove the credential value is
not retained, printed or duplicated anywhere.

**No secret is printed, exposed, duplicated or migrated.** No new secret storage platform
is introduced. The demonstration prints `credential reference: absent` for the fixture and
names the storage key only when a reference exists.

**Documented VS Code dependency and future boundary.** Credential resolution currently
depends on `context.secrets`, on `resolveProviderApiKey` and on environment-variable
fallback. The future integration boundary is a host-supplied credential resolution
interface that the native engine calls; the native engine must not acquire its own secret
store. This is recorded here and in the interface comments rather than implemented.

**Existing configuration remains a supported input.** The native engine reads the
extension's format directly, which is precisely what removes the operator's need to
maintain two configurations.

**No operator configuration file was modified or overwritten.** The native side reads
files and never writes them. The demonstration opens configuration files read-only.

---

## 9. Lifecycle and diagnostic integration

Configuration loading is integrated into the approved lifecycle without a central
dependency manager.

**The state machine.** `ConfigurationLoader` is an ordinary registered instance in
namespace `config`, with states `LOAD`, `AWAIT_READ`, `RESOLVE`, `READY`, `FAILED` and
`SHUTDOWN` in the implementation range. It receives execution opportunities and returns
promptly.

**Blocking file reads are isolated.** In `LOAD` each read is submitted to its own
execution context; `AWAIT_READ` checks completion with `wait_for(zero)` and returns
without waiting. The read never runs inside a scheduling opportunity, so unrelated state
machines on the common processing context are not obstructed (invariants A3, A16, A18).
The loader owns its own waiting and progression.

The isolation is observable rather than asserted: in the demonstration and the lifecycle
test the loader is observed in `config:AWAIT_READ` across many passes while the diagnostic
machine and an unrelated fixture continue to receive their own opportunities on every pass.

**Readiness is published separately from the machine.** `ConfigurationStore` holds the
loaded configurations and publishes readiness under its own mutex, which is never held
across any other work. Because readiness lives in the store, it **remains observable after
the loader finishes and is retired** — a machine that is retired cannot remain the
readiness authority.

A consumer acquires a configuration and handles absence itself
(`tryAcquireEngine()`, `tryAcquireProviders()` return empty when unavailable). Published
configurations are fully initialized or not published at all, so no consumer can mistake a
failure for a partially initialized configuration. **No consumer is notified
synchronously** and there is no startup dependency resolver.

**No dashboard dependency.** Configuration loading does not depend on a connected
diagnostic consumer; the lifecycle test runs it with no consumer at all and asserts
readiness is still published.

**Diagnostics.** The existing infrastructure exposes initialization and error states
through the registered collection's diagnostic snapshot. Failure reasons name the file and
the failure kind and never carry configuration content. `describeState` names the
implementation's own states and delegates everything else to the common base, so a system
state is never reported as `unhandled-state` — a defect found during verification and
corrected.

**Not introduced.** No configuration watching and no automatic reload.

---

## 10. Demonstration

```text
engine/build/moriarty-engine --configuration-demo
engine/build/moriarty-engine --configuration-demo --engine-config=<file> --providers-config=<file>
```

Exit status 0 on success, 1 when configuration is not available.

The demonstration covers all seven required steps:

1. Loads a valid engine configuration.
2. Loads a representative existing Moriarty provider configuration.
3. Resolves the configured provider for the Intent role.
4. Retrieves representative provider settings: identity, kind, model, hostname,
   protocol, port, path, reasoning effort, repository level.
5. Handles optional values and defined defaults: `engine.region`,
   `search.rerankThreshold`, `diagnostics.verbose` are absent from the fixture and yield
   their defaults; a nested section and a string array are read.
6. Reports missing and malformed configuration through two further loader instances, each
   with its own store, showing `Failed` readiness and zero published configurations.
7. Demonstrates readiness through the diagnostic snapshot and the published readiness
   state, printing the loader's observed state sequence.

It also prints preserved provider-specific properties, showing that a credential-bearing
property is recorded as `<credential reference; value not retained>`.

**Sanitization and disclosure discipline.** The demonstration states in its own header
that it reads sanitized fixtures. It contacts no inference endpoint, discloses no
credential, and writes no configuration file. The workload identity is marked
`syntheticWorkload`, because the observed data is fixtures while the loading code is the
production implementation.

Verified output excerpt:

```text
pass 9  | loader = config:RESOLVE   | readiness = NotReady
pass 10 | loader = config:READY     | readiness = Ready
pass 11 | loader = system:FINISHED  | readiness = Ready

intent: Sanitized Intent Server [sanitized-intent-llamacpp]
provider identity: llamacpp
provider kind: local endpoint
model identifier: sanitized-intent-model
endpoint hostname: localhost
endpoint port: 8080
credential reference: absent
native communication supported: no

  customNote = "a provider-specific property the native implementation does not consume"
  customThreshold = 0.08
  customToken = <credential reference; value not retained>
```

---

## 11. Verification

### Fixtures

Sanitized fixtures under `engine/tests/fixtures/`, derived from the real formats and
containing no credentials and no production values:

| Fixture | Purpose |
|---|---|
| `engine.json` | Valid engine configuration with nested sections and an array |
| `providers.json` | Object keyed by id; eight entries covering all four roles, hosted, gateway, paired-device, Copilot, and provider-specific properties |
| `providers-array.json` | The plain-array import shape, including an entry with no id |
| `providers-invalid.json` | Missing label, unknown provider, unrecognised role, wrong-typed port, non-object entry |
| `engine-invalid-types.json` | String where an integer is required, float where an integer is required, string where a boolean is required, scalar where an array is required |
| `malformed.json` | Unterminated document |

### Coverage added

Twenty-nine new named CTest checks in four executables:

**JSON boundary (`engine/tests/json_test.cpp`, 8)**
`json-valid-parse`, `json-serialize-round-trip`, `json-unicode-and-surrogate-pairs`,
`json-escaped-strings`, `json-nested-structures`, `json-malformed-input-rejection`,
`json-control-character-escaping`, `json-nesting-depth-bound`.

**Configuration (`engine/tests/configuration_test.cpp`, 7)**
`configuration-file-access-failure`, `configuration-parse-failure`,
`configuration-root-not-object`, `configuration-required-values`,
`configuration-optional-values-and-defaults`, `configuration-invalid-value-types`,
`configuration-nested-and-array-access`.

**Provider configuration (`engine/tests/provider_configuration_test.cpp`, 9)**
`provider-object-keyed-format`, `provider-array-format`, `provider-role-resolution`,
`provider-multiple-providers-and-roles`, `provider-settings-retrieval`,
`provider-specific-option-preservation`,
`provider-credential-reference-without-disclosure`,
`provider-invalid-entry-reporting`, `provider-communication-distinction`.

**Configuration lifecycle (`engine/tests/configuration_loader_test.cpp`, 5)**
`loader-readiness-after-successful-load`, `loader-failure-reporting`,
`loader-independent-progression`, `loader-without-diagnostic-consumer`,
`loader-shutdown-settling`.

The progress counter used in the lifecycle test is a **verification fixture**, not a
capability implementation, and the test file says so.

### Results

Clean configure and build in a fresh directory:

```text
cmake -S engine -B /tmp/native-build-clean -DCMAKE_BUILD_TYPE=Debug
cmake --build /tmp/native-build-clean --parallel 4
```

**Exit code 0. Zero compiler warnings and zero errors** across the whole tree, under
`-Wall -Wextra -Wpedantic -Werror -Wimplicit-fallthrough=3` with GCC 16.2.1. The
clean build's captured stderr was empty.

```text
ctest --test-dir /tmp/native-build-clean
100% tests passed, 0 tests failed out of 62
Total Test time (real) = 1.08 sec
```

**Exit code 0.** Sixty-two entries: the thirty-three preserved Assignment 3 entries
(`engine_smoke`, twenty `state_machine_*`, twelve `diagnostics_*`) plus the twenty-nine
new checks. The existing thirty-three are unchanged in count and coverage, and the
diagnostic record serialization test continues to pass against the relocated
`escapeJsonString`.

Stability: the five lifecycle checks were re-run with
`ctest -R loader --repeat until-fail:20 --output-on-failure` — exit code 0, every check
passing twenty consecutive runs. This matters because those checks involve real threads
and real file reads.

### Defects found and fixed during verification

Verification found real defects, which is the point of doing it:

1. **Trailing separator accepted** in objects and arrays (§3.6) — found by probing.
2. **The solidus escape unparseable** (§3.5) — found by a focused assertion.
3. **`Configuration::root()` returned the wrong node**, so every nested path failed. One
   root cause explained five failing assertions across two checks.
4. **Provider vocabulary problems were never reported.** Entries with a missing label,
   unknown provider or unrecognised role loaded successfully but their problems were
   dropped, because only read *failures* were pushed. Entries that loaded but carry a
   problem are now retained **and** reported.
5. **Credential detection was case-sensitive**, so `customToken` was not recognised.
6. **`findById("")` resolved to an entry with no id.** An empty identity now resolves to
   nothing.
7. **`describeState` reported system states as `unhandled-state`**, diverging from the
   established pattern. Now delegated to the common base.
8. **Nesting-depth guard off by one**, allowing 65 levels where the documented bound is 64.
9. **Five `-Wimplicit-fallthrough` warnings** in the vendored source (§3.1).

Three test expectations were also wrong and were corrected against observed behaviour
rather than by weakening an assertion: a `\u11FFFF` case that is not actually out of
range, a raw non-UTF-8 byte that is preserved rather than normalized, and an entry without
an id, which the existing extension does not treat as a configuration error because an
import assigns one.

A one-off assertion that the loader must be in `AWAIT_READ` after a fixed number of passes
was replaced with the genuine invariant — every observed state is named and no pass is
blocked — because which state a machine occupies after a fixed number of passes is
timing-dependent.

### Verification limitations

- **Sanitizer verification not exercised.** `MORIARTY_ENGINE_SANITIZER` runtimes are not
  installed on the development host. The configuration loader introduces threads, so this
  is a genuine gap: thread-sanitizer coverage of the isolated reads was not obtained.
  Recorded as a limitation, not worked around.
- **Linux only.** No Clang, macOS or Windows verification.
- **Role resolution scope.** The active provider per role lives in VS Code global state
  outside the file and is not read (§7).
- **Credential resolution not implemented.** Only references are recorded (§8).
- **Field validation is partial.** Structural and vocabulary checks are implemented; the
  native engine does not replicate every rule of `validateProvider` (for example the
  hostname pattern rules and the Copilot model allowlist). This is stated rather than
  implied.
- **Vendored parser limits remain**: whole-document residency, linear key lookup,
  recursive parse depth, proxies that must not outlive their source (§3 of
  `PROVENANCE.md`).

---

## 12. Configuration integration points for Assignment 4 and inference

Where later work connects, without being built here:

- **Assignment 4 (SQLite).** The same `Configuration` mechanism supplies database settings:
  path, journal mode, synchronous level, busy timeout and foreign keys are already
  exercised through the fixture and the retrieval vocabulary.
- **Transport.** Framing and message settings load through the same mechanism. The JSON
  boundary provides serialization for message payloads; it deliberately implements no
  protocol and no framing.
- **Inference integration.** `ProviderConfiguration` already carries the endpoint, model,
  role, generation and sampling fields an inference client needs, plus
  `nativeCommunicationSupported` to keep parsing success distinct from communication
  support. A transport implementation consumes the resolved entry; it does not re-read the
  configuration file.
- **Credential resolution.** A host-supplied resolution interface would replace the
  recorded references. The native engine must not acquire its own secret store.
- **Readiness.** Consumers acquire from `ConfigurationStore` and handle absence. No
  dependency manager is introduced, and readiness survives machine retirement.
- **Active-role selection.** Reading the host's active provider per role is the boundary
  that would need the VS Code storage facility.

---

## 13. Repository state

Working tree on `feature/native-engine`, containing this assignment's implementation,
tests, fixtures and documentation. No production configuration file and no unrelated
TypeScript infrastructure was modified. Assignment 4 was not begun.