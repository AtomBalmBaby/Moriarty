# Assignment 7 — Universal Communication Protocol and Extension Connectivity

## Scope delivered

The native engine and the existing extension communicate over TCP through a permanent,
bidirectional, representation-independent communication architecture. Both participants originate
and receive logical requests, multiple requests remain outstanding independently, registered
capabilities are described and discovered, logical invocation and result contracts are
independent of transport, encoding and model-facing invocation syntax, native diagnostic
information reaches the existing extension dashboard over TCP, and the extension remains
functional.

The authoritative protocol specification is `engine/protocol/README.md`. Implementation details
are in the native and TypeScript sections below.

## Baseline and final identities

- Baseline: `4e46b36b682e926706dbee07ccfa6a0e6b6a7e39` on `feature/native-engine`, clean tree.
- Baseline native suite: 128/128 passed, exit 0, 1.35 s real, zero compiler warnings.
- Final: see Verification results.

## Assignment 6 corrective review

### A. Retired connection accounting

Confirmed as a real defect. `ConnectionDirectory::retire` only cleared a liveness flag, so every
retired `Entry` remained in `entries_` indefinitely, retaining two endpoint strings, a status copy
and an owning reference. Across many connect and disconnect cycles this grew without bound.

Corrected by erasing the retired entry. Identity uniqueness is unaffected: identities are
allocated monotonically and never reused, and `isLive()` already reports false for a never-adopted
identity, so a stale reference still cannot address a subsequently created connection. Observable
accounting is preserved through `adoptedCount_` and `retiredCount_`. A new observation,
`retainedRecordCount()`, makes the bound visible.

Regression: `transport-retired-identity-bookkeeping-released`. 200 adopt-and-retire cycles retain
no record; an erased identity is neither live, observable nor acquirable; a repeated or unknown
retire is idempotent and is not recounted.

### B. Address resolution lifecycle

Confirmed as a real defect. `resolveEndpointAsync` used `std::async(std::launch::async, ...)`, and
a `std::future` produced that way **blocks in its destructor** until its task finishes. Both
`TcpListener` and `OutboundConnection` hold it as a member, and retirement runs on the common
processing context, so shutdown, retirement, an establishment timeout and reinitialization could
each join `getaddrinfo()` there.

Corrected by arranging resolution on a detached thread that settles a `std::promise` held by a
`shared_ptr`. A promise's future carries no destructor obligation, so a resolution may be abandoned
freely. Documented as a destruction guarantee in `transport.h`.

Bounding of detached workers, including abandoned attempts: a file-local outstanding counter with
`maximumResolutionWorkers = 64`. A detached worker cannot be cancelled, so an abandoned attempt
still runs to completion and the count is what bounds them. Submission beyond the bound is refused
and delivered as an ordinary settled result, so no consumer must distinguish it from a failed
resolution. Every worker releases its slot on settling, so an abandoned attempt releases its slot
too. `outstandingResolutionCount()` exposes the accounting.

Regression: `transport-resolution-abandonment-does-not-block`. A `std::async` future holding a
200 ms workload blocked for that long on destruction, demonstrating the hazard is real and that the
measurement detects it. The production future was dropped in 0 ms. 200 submitted-and-abandoned
resolutions peaked at 2 outstanding and returned to 0, and a later resolution still succeeded.

## Protocol decisions and their justification

**Frame layout.** Fixed-width unsigned 32-bit region length in network byte order, then one version
byte and one encoding identifier byte, then the payload. The length counts everything after it, so
the frame is `4 + length` bytes and the payload is `length - 2`. This is the simplest layout that
carries version and encoding identification at an unambiguous defined location without duplicating
them in the payload.

**Version and encoding.** Version `1` only. Encoding `1` is UTF-8 JSON; `0` and `255` are never
valid and `2`–`254` are reserved and reported rather than guessed. Nothing is negotiated, because
negotiation machinery is not required by any demonstrated requirement.

**One message vocabulary.** Ten kinds in a single envelope, discriminated by `kind`. No message type
per subsystem, because Register, Invoke, Respond and Notify are sufficient conceptual operations
and a new wire command per capability would be speculative.

**Correlation by participant prefix.** A participant allocates its own identities prefixed with its
participant identity, so two participants can originate requests concurrently without collision and
without coordination. This satisfies bidirectional origination with no handshake negotiation.

**Codec-independent value tree.** Argument, result and notification content is carried by a value
representation defined in the protocol layer, not by any codec's type. The JSON boundary converts
between them. This keeps the logical contract independent of JSON without introducing a second
parser and without adding a binary format merely to demonstrate extensibility.

**Identifier strings.** Identifiers are strings on the wire. Integers beyond the exact-integer limit
are refused with `INTEGER_PRECISION`. The TypeScript side checks the raw payload text before
parsing, because `JSON.parse` has already rounded such a value.

**Routing of remotely registered capabilities.** An invocation targeting a capability registered by
a peer is routed to that participant's connection and answered there, correlated back to the
requester. This makes native invocation of a TypeScript capability work over the same logical
infrastructure, and the implementation never learns which invocation language started the request.

**Diagnostic delivery as a stream.** `diagnostics.subscribe` is an ordinary logical invocation that
begins a stream. Several consumers receive information independently through their own stream
identities, with bounded per-consumer storage. This reuses the existing stream machinery rather
than adding a notification channel.

## Native implementation

- `engine/include/moriarty/engine/protocol.h`, `engine/src/protocol.cpp` — incremental framing, the
  codec boundary, the logical message contract and validation.
- `engine/include/moriarty/engine/protocol_capabilities.h`, `engine/src/protocol_capabilities.cpp` —
  capability registration, discovery and invocation, with shared argument validation.
- `engine/include/moriarty/engine/protocol_session.h`, `engine/src/protocol_session.cpp` — the
  protocol session as an ordinary independently registered state machine over the existing TCP
  transport, plus `ProtocolContext` and `ProtocolDiagnosticHub`.
- `engine/src/protocol_demo.h`, `engine/src/protocol_demo.cpp` — the labelled demonstration
  capability and the sustained demonstration mode.

The listener's connection admission became a factory defaulting to `AcceptedConnection`, so a
higher layer runs over the same byte transport without redesigning functioning infrastructure. All
128 original native tests continue to pass unchanged.

The protocol layer never performs arbitrary capability execution inside network-processing code.
One opportunity decodes and dispatches a bounded batch. There is no centralized procedural
execution controller and no second scheduler.

## TypeScript implementation

`src/native-protocol/{frame,messages,capabilities,client,index}.ts`, deliberately separate from the
existing `src/protocol/` gateway, which remains independent and untouched.

It is a client, not a framework: no large networking or RPC library is introduced. It depends on
neither the chat webview nor any individual IDE capability, so the existing extension integrations
reuse it directly. Establishment is retried within a bounded window and then reported explicitly;
a connection lost after establishment is reported as such and not silently re-established.

## Diagnostic transport migration

`src/extension/native-engine/native-engine-host.ts` now uses `NativeProtocolClient` over TCP,
defaults to `127.0.0.1:1701` and is configurable. It subscribes through the ordinary logical
invocation `diagnostics.subscribe` and feeds each record into the existing
`NativeEngineDiagnosticModel` unchanged through the established framed record contract.

No standard-output fallback, no second diagnostic subsystem, and no parsing of ordinary engine logs
to reconstruct diagnostic records. The record contract, the model and the diagnostic widget are
reused as they are; the dashboard is not redesigned.

Five lifecycles are kept distinct: engine process, TCP connection, protocol participant readiness,
extension lifecycle and dashboard lifecycle. Closing a dashboard, editor panel or chat view never
terminates the engine. `manageEngine` false connects to an independently running engine without
assuming ownership of that process, and disconnecting never terminates it. No additional engine
process is launched because an endpoint is temporarily unavailable.

Endpoint configuration: `moriarty.nativeEngine.host`, `moriarty.nativeEngine.port` and
`moriarty.nativeEngine.manageEngine`, through the existing configuration mechanism.

## Verification results

Native: clean configure and build, `-Wall -Wextra -Wpedantic -Werror -Wimplicit-fallthrough=3`,
zero compiler warnings. CTest **143/143 passed, exit 0**, 2.70 s real at `-j 2`. All 128 original
tests pass unchanged; 2 Assignment 6 regression checks and 13 protocol checks are new.

Protocol checks: golden frame encoding, incremental framing, invalid and oversized frames,
identifier precision and Unicode, message validation, capability registration and discovery, local
invocation, session interoperability, correlation handling, connection loss with outstanding
requests, bounded storage and backpressure, independent progression and no clients, and diagnostics
visibility.

TypeScript: `npx tsc --noEmit` exit 0. `npm run lint` reports 1 error and 2291 warnings, **all
pre-existing**; the single error is in `src/extension/inference/errors.ts`, which Assignment 7 does
not modify, and the new files produce no lint findings.

- `src/test/standalone/native-protocol.standalone.ts`: **8/8 passed, exit 0**, 1548 ms.
- `src/test/standalone/native-engine-diagnostics.standalone.ts`: **11/11 passed, exit 0**, 19.3 s.

### Actual interoperability evidence

`protocol-session-interoperability` spawns the actual native engine development executable in a
separate operating-system process and communicates with it over real TCP using the TypeScript
protocol implementation. It demonstrates:

- Native capability registration and TypeScript capability registration.
- Discovery of native capabilities by the extension, and discovery of TypeScript capabilities by
  the engine.
- Extension invocation of a native capability, with Unicode and a wide identifier preserved.
- Native origination of an invocation on the extension connection, answered by the extension's
  implementation.
- Multiple simultaneous requests, with answers collected without assuming arrival order.
- Structured invocation failure, reporting that nothing was executed.
- Streamed results: initiation, three increments and terminal settlement.
- Actual native diagnostic records reaching the extension over TCP.
- Disconnect not terminating the engine, and reconnection working.
- Clean shutdown.

An isolated diagnostic run reported `diagnostic publications reached: 8` and `diagnostic records
emitted: 18` on the engine side, confirming live delivery to a real consumer.

### Defects found and corrected during this assignment

Reported rather than concealed, because they were real:

1. `ProtocolSession::pumpInbound` declared a **sized** receive buffer, so `takeReceived` appended
   after 8192 zero-filled bytes and the decoder was fed filler ahead of every real frame. Every
   inbound message in four checks was destroyed this way. This was one defect behind four failures,
   not four independent defects.
2. A **self-deadlock**: `handleResult` held the session mutex and then forwarded a routed result,
   which enqueues on the same non-recursive mutex. When the requester was the same session, the
   processing context blocked forever — which is why the engine hung and never flushed output.
3. The protocol session never called the transport's `pump()`, so the receive buffer was never
   filled from the socket and no inbound message was ever decoded.
4. The protocol session never retired its identity at settlement, so the directory kept reporting
   retired connections as live.
5. On disconnect the session retired only its own participant's registrations, leaving a
   disconnected participant's capabilities live.
6. Peer participants were not attached for routing, so an invocation targeting a peer-registered
   capability could not be routed back.
7. The diagnostic hub published to a fixed stream identity while subscriptions registered
   per-subscriber identities, so chunks could not be attributed.
8. The TypeScript `readDeclarations` returned a union, and the caller tested it for a `code` field.
   An array has no `code`, so every successful catalog was misread as a failure.
9. The TypeScript client made exactly one connection attempt and permanently failed on the first
   `ECONNREFUSED`, before the engine finished starting.
10. The TypeScript `findOperation` and `invoke` split the address on its first dot, which breaks
    namespaces containing dots.
11. The engine demonstration requested shutdown on the listener and diagnostics but not on admitted
    sessions, so graceful shutdown burned its whole settlement window instead of settling.
12. `--protocol-port=` used a 17-character offset for a 16-character prefix, so the requested port
    was misparsed.

Test-harness defects were corrected rather than accommodated by weakening assertions:

- `hexToBytes` read two characters for the low nibble instead of one.
- Two answer payloads were built without their `"id"` key, producing invalid JSON.
- `FramePeer` recreated its decoder per read, silently discarding the coalesced frames of a receive,
  and never re-drained buffered frames once the socket fell silent.
- The independent-progression check assumed which session owned which descriptor, though the
  directory reports statuses in no defined order. It now asserts that exactly one settles.
- A stream-content search dereferenced null content from stream initiation and completion.
- Invocations and discovery are bounded by explicit windows, so a run always terminates and names
  what happened instead of hanging.

The golden-vector fixture initially carried hand-written region lengths that disagreed with their
payloads. Region lengths are now computed, and
`scripts/inspect-protocol-golden-vectors.mjs` verifies them independently. A hand-written length
that disagrees produces a merely incomplete frame, which is reported as needing more bytes rather
than rejected — a different condition, which is why the mismatch was not caught by the decoder.

## Operator acceptance demonstration

Build:

```
cmake -S engine -B engine/build
cmake --build engine/build -j 8
```

Launch the engine in sustained protocol demonstration mode:

```
engine/build/moriarty-engine --protocol-demo --protocol-port=1701
```

Connect the extension: set `moriarty.nativeEngine.host` to `127.0.0.1`,
`moriarty.nativeEngine.port` to `1701` and `moriarty.nativeEngine.manageEngine` to `false` so the
extension connects to this engine rather than owning it. Then run the command that starts the
native engine diagnostics, and open the **Native Engine Diagnostics** widget from the canvas widget
selection menu.

Observe live native state machine activity: instance rows with implementation names and state names,
elapsed state time, and registered/active/retired counts, refreshed as records arrive.

Disconnect and reconnect: stop the extension's connection, then re-establish it. Observe that the
independently running engine continued operating — the engine process stays alive, and on
reconnection it serves the participant again.

Shut down cleanly with `SIGINT` or `SIGTERM`; the engine settles through its own states and prints
its accounting.

The experimental extension is **not** installed or deployed automatically. The operator controls
deployment and visual acceptance.

## Visual acceptance status

Automated graphical verification of the live dashboard was **not** performed. The widget rendering
path is covered by automated tests using a JSDOM document and dispatched state envelopes, and the
TCP delivery path is covered by tests against the real engine, but no operator-visible dashboard was
observed. Visual acceptance remains outstanding and is for the operator.

No sanitizer coverage was exercised. `MORIARTY_ENGINE_SANITIZER` was not enabled for any run
reported here.

## Known limitations

- No authentication and no TLS. An established TCP connection is not proof of authorization.
- Loopback by default. Binding to another interface requires deliberate configuration.
- No production tool migration. The demonstration namespace is labelled synthetic and grants no
  filesystem, shell, database, inference or credential access.
- No durable invocation recovery. After a loss, only known facts are reported; nothing is replayed
  and no outcome is inferred.
- No production model-facing invocation-language adapters.
- `database-bounded-submission` was observed to fail once under `-j 4` parallel load and passes
  standalone and serially. It is timing-sensitive load flakiness in the Assignment 4 database
  subsystem, which Assignment 7 does not modify. It is reported rather than dismissed.

## Assignment 8 integration points

- Native inference provider communication over the same protocol, using streamed output.
- NOW/WAS processing as incremental stream information with explicit ordering.
- Production context management, with candidate construction progressing independently.
- The agentic execution loop, driven through registered capabilities rather than reproduced inside
  the bridge.
- Production conversation and invocation database schemas, and durable invocation recovery.
- Production model-facing invocation-language adapters over the existing capability contract.
- Capability authorization boundaries, replacing the current "connection is not authorization"
  limitation with an explicit participant authentication decision.
- The future extension demobilization recorded in specification §21.2.