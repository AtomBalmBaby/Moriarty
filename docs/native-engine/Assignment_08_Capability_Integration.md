# Assignment 8 — Capability Integration

## Scope delivered

The existing Moriarty tool inventory is available to the native engine through the universal
capability registration and invocation infrastructure established in Assignment 7, and the
first useful engine-native capabilities operate against the filesystem of the machine hosting
the engine. Native, extension-hosted capabilities use the same registration, discovery and
invocation interfaces, and actual capability execution is visible through the existing native
diagnostic infrastructure and the existing dashboard.

This is functional integration, not another isolated demonstration: the interoperability check
spawns the actual native engine development executable in a separate operating-system process,
communicates with it over real TCP, invokes real native filesystem operations, and has the
engine originate an invocation answered by a real production TypeScript tool.

The authoritative protocol specification remains `engine/protocol/README.md`.

## Baseline and final identities

- Baseline: `2894fe09c7a23c05407d7fb9356e4dc9d0a25262` on `feature/native-engine`, clean tree,
  after `git.fetch(origin, prune=true)`.
- Baseline native suite: 143/143 passed, exit 0, 4.36 s real at `-j 4`.
- Baseline TypeScript: `npx tsc --noEmit` exit 0.
- Final: see Verification results.

## Canvas hotfix status

The canvas hotfix is already integrated on this branch. `origin/hotfix/native-engine-diagnostics-canvas`
carries `675ec17d`, and the same change is present on `feature/native-engine` as `2894fe09`
("fix: isolate native diagnostics widget canvas failures"). The two diffs are identical apart
from the base blob of the touched diagnostics test, because the hotfix was re-applied after
Assignment 7 during attribution correction. Its original hash `fa2fbf68…` no longer exists on
any branch; the integrated commit is `2894fe09`. Nothing further was required, so Assignment 8
proceeded with it available.

## Protocol decisions and their justification

**Deferred settlement.** An invocation whose work cannot be bounded within one opportunity
claims its correlation identity through the serving emitter and returns an outcome marked
`deferred`. Its terminal response is sent later, correlated to the identity that produced it,
from whatever execution context the capability's own work runs in. This is what makes the
existing asynchronous TypeScript capabilities usable and what keeps blocking filesystem work
out of the network dispatch path.

A deferred invocation is not a refusal, and it is not evidence that anything was executed. A
repeated claim of one identity, a settlement for an identity never claimed, and a claim beyond
the bounded capacity are each reported explicitly rather than accommodated.

**Cancellation.** A capability supplies a cancellation request when it claims an identity, so a
cancellation reaches its own execution rather than any transport. A cancellation request
establishes nothing about the outcome; the settlement reports what actually happened.

**`NOT_FOUND`.** A requested thing that does not exist where the operation was performed is a
real operating-system result of a capability execution, not a refusal of the request. Folding
it into `INTERNAL` would be dishonest, so one stable code is added and shared by both
implementations. `executed` is false: nothing was deleted, read or inspected.

**Hosting discoverability.** `origin` states where a capability is implemented and which
environment its operations act against. It is reporting information, so it is never part of the
functional contract and no consumer's behaviour depends on it. Native capabilities report
`native-engine-c++`; bridged extension capabilities report `typescript-extension-host`. No new
protocol field was introduced, because the existing reporting field already carries the
distinction and adding a second one would duplicate it.

**No new wire command.** Every capability is a declaration under an existing or new namespace.
Registration, discovery, invocation, response, streaming and cancellation are unchanged.

## Native implementation

- `engine/include/moriarty/engine/native_capabilities.h`, `engine/src/native_capabilities.cpp`
  — the native filesystem capability and its independent execution state machines.
- `engine/src/capability_demo.h`, `engine/src/capability_demo.cpp` — the `--capability-demo`
  sustained mode, labelled real capability execution rather than synthetic workload.
- `engine/protocol_capabilities.h/.cpp`, `engine/protocol_session.h/.cpp` — deferred settlement,
  cancellation delivery and deferred accounting on the serving session.

`filesystem.read`, `filesystem.write`, `filesystem.delete`, `filesystem.list` and
`filesystem.stat` use standard C++ and operating-system facilities directly. No VS Code
file-operation restriction is reproduced: an absolute path is used exactly as supplied, and a
relative path resolves against the engine's working directory. Every actual operating-system
result is returned.

Each invocation admits one independent execution state machine
(`filesystem:VALIDATE` → `EXECUTE` → `PROGRESS` → `SETTLE`). It owns its identity, state,
monotonic timing, timeout, result and cleanup. Blocking read and write work is progressed in
bounded increments across ordinary scheduling opportunities and published as stream increments,
so it never obstructs unrelated state machines and never blocks the processing context. The
concurrency bound, the transfer increment, the read and write bounds, the entry bound and the
execution timeout are explicit boundaries that are reported rather than accommodated.

## TypeScript bridge implementation

`src/extension/native-engine/tool-bridge.ts` is one generic dispatcher over the existing
hierarchical tool registry:

- Declarations are **derived** from the contracts already registered there, so there is no second
  catalog and no manual synchronization. A newly registered method becomes available without
  touching the bridge, the transport or the controller.
- Descriptions, parameter schemas, required/optional distinction, registered defaults, resource
  selectors and hierarchical names are exposed. Hierarchical semantics are not flattened into
  function names.
- One generic dispatch translates a canonical logical invocation into the registry's own
  invocation, including receiver-dependent resource operations whose receiver is carried through
  the registered selector parameter.
- Existing asynchronous execution is preserved: the invocation is awaited, so several invocations
  remain outstanding independently and the dispatch opportunity returns promptly.
- Existing result envelopes are reused unchanged; a plain value is carried as it was produced.
  Tool failure codes are translated into stable protocol codes with the tool's own code, message
  and recovery preserved in the message, and an unmappable code is reported as an internal
  condition rather than invented as something else.
- The bridge takes a registry **instance**, so reusable registry functionality is separated from
  the production-bound singleton.

The serving client now provides an emitter to each served invocation, so incremental
information and later settlement travel through the ordinary stream and response contract.
Served identities are claimed under a bounded capacity, cancellations of in-flight served
invocations are recorded, and a settlement for an identity never claimed is counted rather than
misattributed.

`src/extension/native-engine/native-engine-host.ts` registers the bridged inventory through the
universal contract while the participant is connected and retires it when the connection ends, so
obsolete registrations from an earlier disconnected participant are never reintroduced. The
toggle is `moriarty.nativeEngine.exposeExtensionTools` through the existing configuration
mechanism.

## Verification results

Native: `cmake -S engine -B engine/build`, `cmake --build engine/build -j 8` exit 0 with
`-Wall -Wextra -Wpedantic -Werror -Wimplicit-fallthrough=3`, zero compiler warnings.
CTest **155/155 passed, exit 0**, 4.36 s real at `-j 4`. All 143 original tests pass unchanged;
the 12 new checks are Assignment 8 native capability checks.

Native capability checks: real write and read with exact Unicode preservation, incremental
publication and terminal settlement, appending, deletion of a real temporary file, deletion of a
nonexistent file reported as `NOT_FOUND` with `executed` false, deletion failure against a real
non-empty directory reported as an executed internal condition, listing and stat of real files
including a directory and a nonexistent path, structured errors for an unknown operation, an
unregistered argument, a missing path and a missing file, three concurrent invocations each
answered with its own correlated result, independent progression of an unrelated state machine
during a 200 000-byte incremental read, deferred settlement with duplicate-claim refusal,
cancellation reaching the execution and unmatched settlement counting, the explicit concurrency
bound, capability registration and discovery including the discoverable hosting distinction,
diagnostic visibility during real capability execution and correct operation with no diagnostic
consumer at all, and end-to-end native capability execution over real TCP through a protocol
session.

TypeScript: `npx tsc --noEmit` exit 0. `package.json` remains valid JSON.

- `src/test/standalone/native-capability-bridge.standalone.ts`: **6/6 passed, exit 0**, 17.681 s.
- `src/test/standalone/native-protocol.standalone.ts`: **8/8 passed, exit 0**, 16.742 s.
- `src/test/standalone/native-engine-diagnostics.standalone.ts`: **14/14 passed, exit 0**, 20.103 s.

### Actual interoperability evidence

`native-capability-bridge.standalone.ts` spawns `engine/build/moriarty-engine` in a separate
operating-system process with `--capability-demo`, an isolated operating-system-assigned port and
an isolated storage root, and communicates with it over real TCP using the TypeScript protocol
implementation and the universal tool bridge. It demonstrates:

- Discovery of native capabilities by the extension, with the native hosting origin
  `native-engine-c++` distinguishable from the bridged `typescript-extension-host`.
- Bridged discovery of the extension inventory by the engine.
- Native `filesystem.write`, `filesystem.read`, `filesystem.stat`, `filesystem.list` and
  `filesystem.delete` against the engine host's filesystem, with the file verified on disk by
  the test process and its content preserved exactly through the protocol.
- Incremental publication reaching the extension participant, and terminal stream settlement.
- Structured failures: `NOT_FOUND` for a missing read and a missing delete, and
  `UNKNOWN_OPERATION` for an unregistered operation, each stating that nothing was executed.
- Three simultaneous invocations, answered without assuming arrival order.
- Native origination of `bash.sessions` — an existing production TypeScript tool registered with
  a real managed execution engine and an isolated scope — routed to the extension participant and
  answered by the existing tool implementation, which never learns which invocation language
  started the request.
- Live native diagnostic records reaching the extension over TCP, carrying the engine identity
  and `syntheticWorkload: false` because this is real capability activity.
- Disconnect not terminating the engine, reconnection working, and the locally implemented
  capability unaffected by the peer's disconnection.
- Clean shutdown through the executable's own stop semantics.

## Pre-existing failures observed, not caused by this assignment

Two standalone checks fail on this branch independently of Assignment 8. Neither of their files
is modified by this assignment, and both failures were investigated rather than dismissed:

1. `hierarchical-invocation.standalone.ts` — "the production registry and the instruction
   catalog agree on the concise syntax" fails because the bundled instruction catalog's `bash`
   guidance and first example no longer carry `bash.run("ls -l")`; the catalog teaches
   `bash(sessId).run("ls -l")` instead. The assertion and the catalog disagree in the committed
   tree. This belongs to the tool-instruction workstream, not to capability integration, so it is
   reported rather than silently repaired here.

2. `hierarchical-tools.standalone.ts` — "hierarchical availability is read from the root
   configuration" fails with `ENOENT` opening `package.json` at a path resolved relative to the
   compiled output. The repository-local harness compiles into an isolated scratch build whose
   parent directories contain no `package.json`, so the check reads a path outside the
   repository. The failure occurs before any manifest content is examined, so it is a
   check-location defect rather than a configuration defect. It is reported rather than worked
   around by weakening the assertion.

The complete standalone suite was started once and was cancelled by the execution window before
it completed (exit 143, zero tests executed). That is **not** a pass and is not reported as one.
The focused runs above are the reported evidence.

## Defects found and corrected during this assignment

Reported rather than concealed, because they were real:

1. `CapabilityRegistry::invoke` lost its `output = outcome;` assignment while the deferred
   comment was being inserted. Every successful local invocation returned an empty outcome, which
   broke eight assertions in the existing `protocol-local-invocation` check and five in
   `protocol-session-interoperability`. This was one defect behind thirteen failures.
2. The native capability reported its structured failure only in the returned outcome and left the
   caller's `error` argument empty, so a refusal was stated at one surface only. Corrected so both
   surfaces report the same cause.
3. The native write settled after its **first** bounded increment instead of when the whole content
   was written, reporting an incomplete transfer as a completed result. Corrected so bounded
   increments continue and only a completed transfer settles.
4. The filesystem capability's own error path built the failure without assigning it to the
   caller's error, which made the repeated-claim and concurrency-bound refusals unreadable.
   Corrected through one shared refusal helper.
5. `NativeCapabilitySettings::validate` tested `maximumConcurrentExecutions`, a name that does
   not exist, so the concurrent-execution bound was never validated. Corrected.
6. The native capability declared a `limit` parameter for read and list but ignored it, so a
   requested bound was silently replaced by the configured maximum. Corrected: the requested
   bound is limited by the configured maximum rather than ignored.

Test-harness defects were corrected rather than accommodated by weakening assertions:

- The session-integration write invocation was transmitted as **invalid JSON** — its second raw
  string literal omitted the outer closing brace. The engine correctly reported
  `MALFORMED_MESSAGE` and answered nothing, which is why four assertions failed for one cause.
  Corrected, and the exact transmitted payload is now printed so a malformed report names its own
  cause.
- The deletion-failure check used an **empty** directory, which `std::filesystem::remove` removes
  successfully, so it asserted a failure that could not occur. Corrected to a real non-empty
  directory.
- Two bridge checks called `registerMethod` for a method their own registry already declared, which
  the registry refuses. Corrected to register contracts and handlers together on a fresh instance.
- The concurrent-read check read a file whose concurrent write had not finished, so it asserted a
  value that could not be present yet. Corrected to read an already written file.
- `nextResultFor` assumed answers arrive in request order. A synchronous refusal is answered
  immediately while a deferred invocation is answered later, so the later-issued request can be
  answered **first**. The original loop discarded that answer while waiting for another identity.
  Corrected: observed answers are retained and correlated by identity, which is what the protocol
  actually requires.

Two verification observations that were **not** defects:

- A frame that arrives but cannot be read is now reported with its cause rather than silently
  discarded, and an unreadable frame is counted.
- The engine's refusal of an invalid message is a `continue` with no response, which is correct:
  a rejected message creates no reply obligation.

## Known limitations

- No authentication and no TLS. An established TCP connection is not proof of authorization.
- Loopback by default. Binding to another interface requires deliberate configuration.
- Bridged capabilities are declared when the participant announces itself and when it connects.
  A tool registered into the registry afterwards is not announced until the next connection,
  because the protocol has no inventory-change notification. This is reported rather than papered
  over with a polling subscription.
- Native filesystem capability execution has no durable record. A lost connection reports only
  the known facts; nothing is replayed and no outcome is inferred. Durable invocation recovery
  belongs to the SQL model in a later assignment.
- The native capability's concurrency accounting is single-context: admission and settlement
  happen on the processing context. A future multi-context deployment needs an explicit
  synchronization decision, which is not invented here.
- No production model-facing invocation-language adapters.
- `database-bounded-submission` remains timing-sensitive under parallel load, as recorded in
  Assignment 7. It is unaffected by this assignment.
- No sanitizer coverage was exercised; `MORIARTY_ENGINE_SANITIZER` was not enabled for any run
  reported here.
- Automated graphical verification of the live dashboard was not performed. The widget rendering
  path is covered by automated tests using a JSDOM document, and the TCP delivery path by tests
  against the real engine, but no operator-visible dashboard was observed. Visual acceptance
  remains for the operator.

## Assignment 9 integration points

- Native inference provider communication over the same protocol, using streamed output.
- NOW/WAS processing with explicit ordering and coherent resolution before dispatch.
- Production context management with independently progressing candidate construction.
- The agentic execution loop, driven through registered capabilities rather than reproduced
  inside the bridge.
- Production conversation and invocation database schemas and durable invocation recovery, so a
  lost connection reports recorded facts rather than absence.
- Inventory-change notification for bridged capabilities, so a newly registered tool is announced
  without waiting for the next connection.
- Production model-facing invocation-language adapters over the existing capability contract.
- Capability authorization boundaries, replacing "connection is not authorization" with an
  explicit participant authentication decision.
- Native Bash capability migration and native Git integration.
- The future extension demobilization recorded in specification §21.2.