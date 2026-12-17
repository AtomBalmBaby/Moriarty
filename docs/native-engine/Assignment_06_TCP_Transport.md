# Assignment 6 — Native TCP Transport Infrastructure

Assignment 6 establishes the Moriarty native engine's bidirectional TCP communication
infrastructure.

TCP is the transport. It is not the application protocol, the message representation,
the invocation mechanism or the agentic execution architecture. This assignment
establishes reliable transport infrastructure without prematurely implementing those
later layers.

## 1. What was built

| Component | File | Responsibility |
| --- | --- | --- |
| Socket boundary | `engine/include/moriarty/engine/transport.h`, `engine/src/transport.cpp` | RAII socket ownership, address resolution, bind/listen, accept, outbound connect, nonblocking send/receive, readiness probing, shutdown, network error reporting |
| Transport settings | `engine/include/moriarty/engine/tcp_transport.h` | Configuration-driven transport parameters and their documented defaults |
| Connection transport and identity | `engine/include/moriarty/engine/tcp_transport.h`, `engine/src/tcp_transport.cpp` | Bidirectional byte transport, bounded send/receive buffering, backpressure, connection identity, connection directory |
| Listening endpoint | `TcpListener` | Bind, admit accepted connections, listener shutdown |
| Accepted connection | `AcceptedConnection` | Independent lifecycle of an accepted connection |
| Outbound connection | `OutboundConnection` | Independent lifecycle of an outbound connection, including establishment |
| Listener readiness | `ListenerReadinessStore` | Published listening readiness and failure |
| Demonstration | `engine/src/tcp_demo.h`, `engine/src/tcp_demo.cpp` | Sustained demonstration over real sockets, plus a separate-process peer mode |
| Verification | `engine/tests/transport_test.cpp` | 25 focused checks over real TCP |

## 2. Transport architecture

The operating system already provides TCP, so the native socket interface is used
directly rather than reproduced. No networking framework was introduced: no
demonstrated requirement in this assignment cannot be satisfied by ordinary C++20 and
POSIX networking facilities.

Three independently managed state machine instances exist:

- **`TcpListener`** — a listening endpoint. It resolves its configured address, binds
  and listens, admits accepted connection instances into the existing registered
  instance collection, and manages its own lifecycle.
- **`AcceptedConnection`** — one connection accepted by a listening endpoint.
- **`OutboundConnection`** — one connection established outbound by this engine.

Each connection independently manages its own state, timing, buffers, errors and
shutdown. Several instances of the same implementation coexist simultaneously, and one
slow or failing connection never obstructs another.

There is **no central execution controller, no separate connection scheduler and no
centralized connection execution loop**. `ConnectionDirectory` is identity and
observation bookkeeping only: it admits no execution pass, arbitrates no resource and
schedules no connection.

The governing specification already describes a TCP connection as "itself a state
machine or a service implemented by state machines", so `TcpConnection` is a state
machine and the two concrete implementations differ only in how establishment happens.

## 3. Public interfaces and usage

### 3.1 Socket boundary

```cpp
transport::NetworkError error;

// RAII ownership: the descriptor is released on destruction, so no error path leaks it.
transport::Socket socket = transport::Socket::createStream(AF_INET, error);
socket.setNonblocking(true, error);

// Exactly one operating-system call each. A partial transfer is reported as a
// partial count; one send does not correspond to one receive.
std::size_t sent = transport::sendBytes(socket, payload.data(), payload.size(), error);
std::size_t got  = transport::receiveBytes(socket, buffer, sizeof(buffer), error);

// A zero-timeout readiness probe. It never blocks, so no blocking wait is ever
// performed on the common processing context.
transport::Readiness readiness = transport::readinessOf(socket, true, false, error);
```

`NetworkError` carries the operating-system code and a description, and classifies the
ordinary TCP conditions:

- `isTransient()` — `EAGAIN`, `EWOULDBLOCK`, `EINTR`, `EINPROGRESS`, `EALREADY`. The
  operation may be retried and nothing about the connection is lost.
- `isTerminated()` — `EPIPE`, `ECONNRESET`, `ECONNABORTED`, `ENOTCONN`, `ESHUTDOWN`,
  `EBADF`, `ENOTSOCK`, `ECONNREFUSED`. Ordering can no longer be preserved.
- `isInProgress()` — establishment is underway on a nonblocking connect.

Resolved addresses are held opaquely as ordinary bytes, so the header names no
platform-specific socket structure. Platform details are confined to
`transport.cpp`, which permits a future platform implementation without changing any
consumer and without a speculative portability framework.

### 3.2 Configuration-driven settings

```cpp
transport::TcpTransportSettings settings;
std::string message;

transport::TcpTransportSettings::loadFromConfiguration(engineConfiguration, settings, message);
```

An absent `transport` section yields every documented default. A present value of the
wrong kind is reported rather than coerced. Out-of-range values are reported
explicitly rather than clamped.

### 3.3 Listening endpoint

```cpp
transport::ConnectionDirectory directory;
transport::ListenerReadinessStore readiness;

auto listener = machines.create<transport::TcpListener>(settings, machines, directory, readiness);

// Drive ordinary processing opportunities. The listener returns promptly while it
// has nothing to do; there is no blocking wait and no busy-wait.
machines.processOnce();

if (readiness.isReady())
    std::cout << listener->boundEndpoint().describe();
```

### 3.4 Outbound connection and byte transport

```cpp
transport::Endpoint remote;
remote.address = "127.0.0.1";
remote.port = 1701;

const transport::ConnectionId id = directory.adopt(transport::ConnectionKind::Outbound,
                                                 transport::Endpoint(), remote);

auto connection = machines.create<transport::OutboundConnection>(id, remote, settings, &directory);
directory.attach(id, connection);

// Submission is all-or-nothing and never blocks.
transport::SubmitOutcome outcome = connection->submit(binaryPayload);

// Observation of received bytes, preserving their exact contents.
std::vector<char> received;
connection->takeReceived(received, 4096);

// Graceful shutdown: buffered sends are flushed within a bounded drain window.
connection->requestState(transport::system::SHUTDOWN);
```

### 3.5 Accepted connections

Accepted connections are created and admitted by the listener. A consumer acquires one
through its identity:

```cpp
auto connection = directory.tryAcquire(id);   // null when retired, unknown or expired
```

## 4. Socket resource ownership

`Socket` is move-only and owns one descriptor. An invalid `Socket` holds no descriptor
and is safe: every operation on it fails and reports rather than crashing. Explicit
`close()` is idempotent, and the destructor performs it automatically, so no error path
can leak a descriptor.

The socket resource lifecycle is verified directly: two hundred create-and-destroy
cycles leave the process's open descriptor count unchanged, measured through
`/proc/self/fd`.

## 5. Listening and connection state machines

Implementation-specific states begin at `0x0100` in every implementation, per the
Assignment 2 convention.

**`listen`** — `RESOLVE`, `AWAIT_RESOLUTION`, `BIND`, `ACCEPTING`, `SHUTDOWN`.

**`accepted`** — `ESTABLISHED`, `DRAINING`, `CLOSING`.

**`outbound`** — `RESOLVE`, `AWAIT_RESOLUTION`, `CONNECTING`, `ESTABLISHED`, `DRAINING`,
`CLOSING`.

Each machine settles its own resources before reaching `system::FINISHED`. Listener
shutdown releases the listening socket and withdraws the readiness publication; it is
distinct from engine shutdown, which asks every remaining instance to settle
independently. No centralized dependency manager was introduced.

## 6. Connection identity

A connection identity is a monotonic 64-bit value that is **never reused**, so a stale
reference naming a retired connection can never accidentally address a subsequently
created connection.

Identities are deliberately not socket descriptor numbers, which the operating system
may reuse. Verification records the actual reuse on this host (descriptor 6 handed out
again after release) while the identities remain distinct.

`ConnectionDirectory` distinguishes:

- listening endpoint identity versus individual connection identity;
- `ConnectionKind::Accepted` versus `ConnectionKind::Outbound`;
- the local endpoint and the remote endpoint;
- the current lifecycle state, resolved through the implementation's own namespace.

Connections hold **shared ownership** of the directory, so a settling or destroyed
connection can never publish against a directory that has already been released. The
directory holds weak references for acquisition, so it never becomes a second owner and
never extends a connection's lifetime.

Retirement happens when a connection **settles**, not when its last reference happens to
be released, so retirement does not depend on destruction order.

## 7. Nonblocking execution and operating-system readiness

Potentially blocking network operations must not block the common state machine
processing context. The chosen approach is the simplest one that satisfies the
requirements:

- every connection socket is **nonblocking**;
- readiness comes from a **zero-timeout `poll()` probe**, which reports what is ready
  now and returns;
- each state machine performs **bounded work per opportunity** and returns promptly;
- **no busy-wait loop** exists anywhere;
- **no blocking wait** for incoming network activity occurs inside a state body — the
  readiness API deliberately offers no blocking-timeout variant, so a state machine
  cannot accidentally obstruct the processing context with one;
- **no thread per connection** is required.

Address resolution can block, so `resolveEndpointAsync()` arranges it on its own
execution context and the state machines consume the result through their own waiting
states. The synchronous `resolveEndpoint()` remains available only for contexts that
legitimately block.

Establishment completion is observed by polling for writability and then reporting the
socket's own outstanding error. The establishment deadline is **state-owned**: expiry is
measured from state entry, not from pass count, per invariants A29 and A31.

## 8. Threading decisions

Threads are used only where blocking work genuinely exists:

- asynchronous address resolution (one short-lived execution per resolution);
- the demonstration's verification peers, which are test fixtures.

No thread per connection exists. Network readiness is polled nonblockingly on the common
processing context, so connection activity never requires its own thread. This is
deliberate rather than an omission: a thread per connection would add contention and
locking without removing any blocking call, because every socket operation here already
returns immediately.

## 9. Send and receive semantics

The semantics are stated explicitly, because conflating them would create false
assurances:

- **A successful submission** means the bytes were accepted into this connection's
  ordered send stream — written to the socket, or buffered because the socket was
  temporarily unavailable. It establishes nothing about the remote side.
- **A successful local transmission** means every submitted byte was handed to the local
  kernel. The kernel may still hold bytes.
- **Neither establishes** that any remote application received, processed or committed
  anything. No application-level delivery acknowledgement exists at this layer, and none
  is invented.

Received bytes are appended to a bounded receive buffer in order and taken by an
application consumer through `takeReceived()`. Contents are preserved exactly, including
binary data and embedded null bytes. There is no framing, no interpretation and no
assumption that one read corresponds to one send.

A zero-byte receive with no error is the operating system's report of an **orderly peer
shutdown** of its send side. Reading stops; sending may continue until the buffered stream
is drained. Temporary unavailability (`EAGAIN`) is ordinary TCP behaviour and is
deliberately **not** recorded as an error, so an idle connection reports nothing.

## 10. Buffering and backpressure

Both send and receive buffering is bounded by configuration.

**Send.** Submission is all-or-nothing. When the bounded capacity cannot hold a whole
submission, the submission is **refused explicitly** with its rejected size and a reason,
and nothing is accepted. Bytes are therefore never silently discarded while the connection
continues to be treated as a valid ordered stream. A refusal is counted, and
`discardedBytes` remains zero.

**Receive.** When the receive buffer is at capacity, no further bytes are read from the
socket. The operating system's receive window therefore shrinks and backpressure reaches
the peer. A slow consumer slows only its own connection and never obstructs unrelated
connections, database scopes or state machines.

**Closure with pending data.** When a connection settles with bytes that can no longer be
transmitted, those bytes are counted in `discardedBytes` and the reason is reported. A
stream loss is therefore explicit, never silent.

**Bounded drain window.** Graceful shutdown flushes buffered sends within
`transport.shutdownTimeoutMs`. A peer that never reads cannot stall shutdown: the window
expires, the loss is reported and the connection settles.

The accounting invariant `submittedBytes == transmittedBytes + discardedBytes` holds after
settlement, so nothing is unaccounted for.

## 11. Error and shutdown behaviour

| Condition | Reported behaviour |
| --- | --- |
| Bind failure (port in use) | `ListenerReadiness::Failed` with the failing operation and errno description. Another port is **never** selected silently. |
| Address resolution failure | Reported through the machine's error and settled. |
| Establishment refused (`ECONNREFUSED`) | Classified as a terminated connection; the machine settles and reports the failing operation. |
| Establishment deadline expiry | Reported with the configured deadline in milliseconds. |
| Orderly peer shutdown | Observed as `peerClosed()`, not an error. The connection drains and settles. |
| Unexpected failure (`ECONNRESET` and similar) | Reported as an error; `peerClosed()` stays false; the connection settles. |
| Submission on a settled connection | Reported as refused because the connection is closed. |

Closing one client connection does not terminate the engine or unrelated connections: the
listener remains ready and keeps admitting afterwards.

## 12. Configuration

All transport parameters come from the Assignment 3.1 configuration infrastructure. No
second configuration mechanism exists.

| Path | Default | Meaning |
| --- | --- | --- |
| `transport.address` | `127.0.0.1` | Listening address. Loopback by default. |
| `transport.port` | `1701` | Moriarty's default listening port. |
| `transport.connectTimeoutMs` | `5000` | Establishment deadline. |
| `transport.sendBufferBytes` | `65536` | Bounded send capacity. |
| `transport.receiveBufferBytes` | `65536` | Bounded receive capacity. |
| `transport.maxConnections` | `64` | Explicit simultaneous-connection resource policy. |
| `transport.acceptBatchLimit` | `8` | Bounded acceptance work per listening opportunity. |
| `transport.transferChunkBytes` | `32768` | Bounded byte transfer per opportunity. |
| `transport.shutdownTimeoutMs` | `2000` | Bounded graceful drain window. |
| `transport.socketSendBufferBytes` | `0` | Operating-system send buffer bound; `0` leaves the default. |
| `transport.socketReceiveBufferBytes` | `0` | Operating-system receive buffer bound; `0` leaves the default. |

**Port 0** requests an operating-system-assigned ephemeral port for isolated testing and
demonstration. A port conflict is reported explicitly rather than silently reselected.

**Binding to another interface requires deliberate configuration** of
`transport.address`. The default is loopback.

Nothing here modifies the operator's firewall, production configuration or existing
network services.

## 13. Security boundary

This assignment implements TCP transport, **not** an authentication or authorization
platform.

- An established network connection is **not** an authenticated or authorized application
  participant. The distinction is preserved for future transport security and application
  authorization.
- The demonstration listener exposes **no** functional invocation, filesystem access,
  inference operation or database mutation.
- The only byte movement the demonstration performs is a byte-preserving echo, which is a
  demonstration fixture and not framing, correlation or an invocation mechanism.
- **Unencrypted TCP is unsuitable for transmitting credentials or sensitive information
  over untrusted networks.** This is documented rather than papered over.
- TLS, OIDC, Authentik integration and any other authentication system are deliberately
  not implemented.

## 14. Diagnostics integration

The existing Assignment 3 diagnostic infrastructure is used unchanged.

`TcpListener`, `AcceptedConnection` and `OutboundConnection` appear in the diagnostics
widget through **ordinary state machine registration**, with implementation names
`tcp-listener`, `tcp-accepted-connection` and `tcp-outbound-connection`, and state names
resolved per implementation (`listen:ACCEPTING`, `accepted:ESTABLISHED`,
`outbound:ESTABLISHED`, and the common `system:*` names).

The existing diagnostic **record contract is unchanged**. Relevant accounting is exposed
through the connection directory observation rather than by extending that contract:

- listening readiness (`ListenerReadinessStore`);
- active connection count (`liveCount()`, plus admitted, refused and retired counts);
- bytes sent and received;
- buffered bytes, with the configured bound;
- backpressure state;
- connection errors;
- connection admission and retirement.

**No transmitted payload contents or sensitive information is exposed through general
diagnostics.** Verification asserts this directly: a distinctive marker embedded in a
transmitted payload never appears in any emitted diagnostic record.

The interim standard-output diagnostic transport is **not** replaced here. Its eventual
migration to TCP requires the application protocol established in Assignment 7. No new
dashboard framework was created.

## 15. Demonstration instructions

```bash
cmake -S engine -B engine/build
cmake --build engine/build

# Isolated ephemeral port (the default).
engine/build/moriarty-engine --transport-demo

# The documented default listening port, on deliberate configuration.
engine/build/moriarty-engine --transport-demo --transport-port=1701

# A separate operating-system process communicating over TCP.
engine/build/moriarty-engine --transport-peer=127.0.0.1:1701
```

The demonstration (`engine/src/tcp_demo.cpp`) covers, in order:

1. Listening endpoint initialization, reporting the bound endpoint and the actual
   operating-system-assigned port.
2. Correct operation with **no connected client**.
3. Multiple independent client connections, acceptance and registration, bidirectional
   byte transmission and exact binary preservation across embedded nulls and high bytes.
4. Transmission across multiple partial reads and writes, forced deterministically by a
   small transfer chunk rather than by timing.
5. A slow consumer with bounded receive buffering and visible backpressure, and independent
   progress of unrelated state machines throughout the stall.
6. Connection closure, retirement and admission of a replacement afterwards.
7. A **genuinely separate operating-system process** communicating over real TCP, started
   with `fork` and `exec`, which verifies an exact binary echo and exits.
8. Listener shutdown, then engine shutdown — demonstrated as distinct operations.

Accounting is reported at the end: opportunities driven, identities adopted and retired,
connections admitted, refusals by the resource policy, accept failures, echoed bytes, echo
rounds and instances retired.

The transport is **not** simulated with in-memory queues; every phase uses real TCP sockets
on loopback with isolated ports.

## 16. Verification evidence

`engine/tests/transport_test.cpp` adds 25 named checks, each with its own CTest entry and
its own real exit code:

```
transport-socket-resource-lifecycle
transport-listener-initialization
transport-bind-failure-and-error-propagation
transport-outbound-connection-success
transport-outbound-connection-failure
transport-multiple-independent-connections
transport-bidirectional-data-transfer
transport-binary-payload-preservation
transport-partial-reads-and-writes
transport-temporary-unavailability
transport-establishment-timeout
transport-bounded-send-buffering
transport-bounded-receive-buffering
transport-slow-peer-isolation
transport-backpressure
transport-orderly-peer-closure
transport-unexpected-peer-closure
transport-connection-identity-and-stale-reference
transport-dynamic-admission-and-retirement
transport-independent-state-machine-progression
transport-graceful-shutdown-with-pending-activity
transport-separate-process-communication
transport-operation-without-clients
transport-settings-from-configuration
transport-diagnostics-visibility
```

Results on this host:

- `cmake --build engine/build` — **zero compiler warnings** under
  `-Wall -Wextra -Wpedantic -Werror`; exit code 0.
- `ctest --test-dir engine/build --output-on-failure` — **128 entries, 100% passed,
  0 failed, exit code 0**, total 4.95 sec. All **103 pre-existing native tests are
  preserved** and pass unchanged.
- `engine/build/moriarty-engine --transport-demo` — exit code 0,
  `PASSED: every demonstrated behaviour was observed`.
- `engine/build/moriarty-engine --transport-demo --transport-port=1701` — bound to
  `127.0.0.1:1701`, exit code 0.

Explicit synchronization and controlled socket conditions are used rather than fragile
timing assumptions wherever practical:

- **Establishment timeout** uses a listening socket with a zero accept backlog that is
  never accepted. Once its accept queue holds one completed connection, further
  establishments stay genuinely in progress, so the state-owned deadline is exercised
  deterministically rather than by waiting on an unpredictable network.
- **Partial reads and writes** are forced by `transport.transferChunkBytes`, so a payload
  necessarily spans many bounded opportunities.
- **Backpressure** is produced by a bounded receive buffer with no consumer draining it,
  and the check asserts that no byte is lost or reordered once draining resumes.
- **Unexpected closure** uses an operating-system reset (`SO_LINGER` with a zero linger),
  which is a genuine unexpected failure rather than an orderly shutdown.

Focused TypeScript verification was **not** required: no existing diagnostic integration
was modified, and the diagnostic record contract is unchanged.

## 17. Current limitations

- **Sanitizer coverage remains an outstanding limitation.** No sanitizer runtime is
  available on this host, so the transport has not been exercised under AddressSanitizer,
  UndefinedBehaviorSanitizer or ThreadSanitizer. This is acknowledged rather than assumed
  away.
- **Kernel socket-buffer sizing is not a reliable control on this host.** Measured
  behaviour: `SO_SNDBUF=1024` is reported as 4608, and a peer with `SO_RCVBUF=1024` that
  never reads still absorbed a 32 KiB submission, because `tcp_rmem` permits up to
  33554432 bytes. Backpressure through the kernel therefore cannot be forced
  deterministically here. The verification accordingly asserts the transport-layer
  contract (bounded buffers, suspended reading, no loss, and the accounting invariant)
  rather than a kernel-dependent stall. The socket buffer configuration paths remain
  available as deliberate resource policy.
- **Backpressure at the peer is inferred from the receive window**, not directly measured.
  The transport suspends reading when its buffer is full, which shrinks the kernel's
  receive window; the peer's own transmission is impeded by that mechanism rather than
  asserted by a controlled stall.
- **The `transport.socketSendBufferBytes` and `transport.socketReceiveBufferBytes` bounds
  are best-effort.** The operating system clamps and rounds them; the reported size is an
  operating-system fact, not a portable guarantee.
- **IPv6 and multi-address resolution are supported by the boundary but not exercised** by
  verification, which uses IPv4 loopback.
- **No reconnection or re-establishment policy exists.** A failed connection settles.
  Retry and re-establishment belong to later assignments, and an ambiguous external action
  must not be automatically repeated on reconnection.
- **`ConnectionDirectory` grows monotonically.** Identities are never reused, so retired
  entries accumulate. This is deliberate for stale-reference safety; a production
  deployment will want bounded retention.
- **The demonstration's echo fixtures are verification and demonstration code**, not
  production components. They implement no application protocol.

## 18. Integration points for Assignment 7

Assignment 7 supplies application message framing, JSON network encoding and decoding,
universal message envelopes, correlation and invocation semantics, application-level
acknowledgement and replay, remote capability discovery, the TypeScript functional
capability bridge, migration of diagnostics to the production protocol, inference
communication, NOW/WAS processing and the agentic execution loop.

The transport exposes the following for that work:

- **Identify a connection** — `ConnectionId`, `ConnectionKind`, local and remote endpoints,
  and the current lifecycle state.
- **Submit bytes for transmission** — `submit()`, with an explicit all-or-nothing outcome
  that reports refusal rather than silent loss.
- **Observe received bytes** — `takeReceived()`, preserving exact contents and order.
- **Observe readiness and lifecycle changes** — state machine state and the directory
  observation.
- **Detect transmission failure or closure** — `SubmitStatus`, `peerClosed()`, `lastError()`
  and the settled lifecycle.

Assignment 7 must add framing on top of this ordered byte stream, because one read does not
correspond to one message and one send does not correspond to one receive. It must not
assume that a TCP connection corresponds to an agent, a conversation or a provider.

The interim standard-output diagnostic transport migrates to this TCP transport in
Assignment 7, once the application protocol exists. Until then the existing
standard-output contract is preserved unchanged.

Deferred and deliberately not implemented here: message framing, JSON network encoding,
universal envelopes, correlation and invocation semantics, application-level acknowledgement
or replay, remote capability discovery, the TypeScript bridge, diagnostics migration,
inference communication, NOW/WAS processing, context management implementation, the agentic
execution loop, production application database schemas, TLS and authentication platforms,
native Git integration, and any dashboard framework replacement.

## 19. Architectural amendments recorded

Two operator-approved amendments were recorded in the governing specification during this
assignment, as documentation only:

1. **Continuous context optimization** (Assignment 6 §16, items A–F): durable history and
   context projection, mandatory context budget enforcement, independent active and
   candidate contexts, economic automatic compaction, context promotion, and observability.
   None of it is implemented in Assignment 6.
2. **Universal capability registration and language independence**: capabilities are
   registered, discovered and invoked through the language-independent control contract,
   independently of the language that implements them.

Neither amendment alters any unrelated established requirement.