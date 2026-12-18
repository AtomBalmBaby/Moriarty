# Moriarty Universal Communication Protocol

This is the authoritative protocol specification for the Moriarty native engine and its
TypeScript counterpart. It is the shared authority for both implementations, and
`fixtures/golden-vectors.json` proves that both interpret the same bytes identically rather
than letting either define the layout by asserting its own output.

Implementations:

- Native C++: `engine/include/moriarty/engine/protocol.h`,
  `engine/src/protocol.cpp`, `engine/src/protocol_capabilities.cpp`,
  `engine/src/protocol_session.cpp`.
- TypeScript: `src/native-protocol/frame.ts`, `messages.ts`, `capabilities.ts`, `client.ts`.

## Governing architectural separation

These layers are independent and are never conflated:

1. **Transport** — TCP. Bytes only. One transport, not the protocol.
2. **Framing** — length-prefixed frames with version and encoding tags.
3. **Codec** — UTF-8 JSON is the initial representation. It is one encoding, not the
   message definition.
4. **Logical semantics** — the message contract below, which names no encoding.
5. **Capability registration, discovery and invocation.**
6. **Model-facing invocation languages** — adapters over the capability contract. Not
   implemented here; they belong to the inference subsystem.
7. **Capability implementations** — ordinary handlers in any language.

TCP is one transport. JSON is one message representation. Conventional JSON function calling
is one model-facing invocation interface, and Moriarty hierarchical invocation is another.
None of these defines the underlying capability implementation. JSON network encoding is not
JSON model tool calling, and JSON-RPC is not the internal architectural authority merely
because some existing providers or capabilities use it.

## Frame representation

```text
bytes 0..3   region length, unsigned 32-bit, network byte order (most significant byte first)
byte  4      protocol version
byte  5      encoding identifier
bytes 6..    encoded message payload
```

The length field counts everything after it: the version byte, the encoding identifier byte
and the payload. So the whole frame is `4 + length` bytes and the payload is `length - 2`
bytes.

Version identification occupies exactly one defined location per frame and is **not** repeated
inside any message payload. The same is true of the encoding identifier.

Binary payload bytes are preserved exactly. The framing layer measures and segments bytes; it
never interprets them.

## Byte ordering

The length field is network byte order. The version and encoding identifiers are single bytes
and have no ordering concern. The payload is UTF-8 text whose internal ordering is textual.

## Protocol version identification

Version `1` is the only supported version. A frame carrying any other version is rejected with
`VERSION_UNSUPPORTED`. There is no negotiation: the version is stated, checked, and rejected
if unsupported. Version identification is not duplicated elsewhere in the protocol.

## Message encoding identification

| Identifier | Meaning |
|---|---|
| `0` | Never valid. Reported as unsupported. |
| `1` | UTF-8 JSON. The initial and only implemented encoding. |
| `2`–`254` | Reserved for future encodings. Reported as `ENCODING_UNSUPPORTED`, never guessed. |
| `255` | Never valid. |

A future encoding implements the same encode and decode functions at the codec boundary and no
consumer of the logical contract changes. No binary serialization format is introduced merely
to demonstrate extensibility.

## Message size limits

- Default maximum frame: `4 MiB`. Allowed range `64 bytes` to `64 MiB`.
- The bound is checked **before** any allocation is attempted from an untrusted length, so an
  oversized declared length is rejected rather than accommodated.
- Exceeding it is reported as `FRAME_TOO_LARGE`.

## Logical message vocabulary

One envelope, discriminated by `kind`. There is no distinct message type per subsystem.

| Kind | Meaning |
|---|---|
| `hello` | A participant announces its identity and readiness. |
| `register` | A participant declares the capabilities it now provides. |
| `unregister` | A participant retires capabilities. An empty operation retires every capability that participant registered. |
| `discover` | A participant requests the peer's capability catalog. |
| `catalog` | The catalog responding to a `discover` request. |
| `invoke` | Request one exposed operation. |
| `result` | The correlated terminal response to an `invoke`. |
| `notify` | Indicate an occurrence. It creates no reply obligation, so it is not an invocation. |
| `stream` | Incremental information associated with an operation or a subscription. |
| `cancel` | Request cancellation. It does not establish that cancellation succeeded. |

Common fields: `id` (correlation identity), `participant`, `operation` (dotted hierarchical
address), `receiver`, `topic`, `streamId`, `phase`, `ok` (settlement), `resultType`, `error`,
`content`, `declarations`.

**Absent versus explicitly null** is recorded, not inferred. A transmitted field carries a
presence flag, so a consumer never infers presence from a default value.

## Capability declaration representation

One registration is sufficient for every supported invocation interface.

```jsonc
{
  "namespace": "demo",              // stable capability identity; hierarchical, not a flat name
  "description": "...",             // human-readable
  "origin": "native-demonstration", // reporting information, not part of the functional contract
  "operations": [{
    "name": "echo",
    "description": "...",
    "resultType": "demo_echo",
    "streamed": false,              // relevant execution characteristic
    "receiverDependent": false,
    "parameters": [{
      "name": "text", "type": "string", "description": "...", "required": true,
      "requiresReceiver": false,
      "default": null               // present only when a default is defined
    }]
  }],
  "resources": [{
    "name": "session",
    "selectorParameter": "sessionId",   // discriminates a receiver instance
    "operations": [{ "name": "read", "receiverDependent": true, "...": "..." }]
  }]
}
```

This accommodates ordinary function-like tools, hierarchical namespaces, resources and
receivers, receiver-dependent operations, chained logical operations, locally implemented
capabilities, remotely registered capabilities, bridged TypeScript capabilities and MCP
capabilities. A simple capability leaves `resources` empty, so it need not implement resource
semantics unnecessarily. Hierarchical semantics are not reduced to flat JSON function names.

Concepts are reused from the existing Moriarty hierarchical registry — namespace, resource,
selector, operation, parameter type, required/optional, default and result contract — without
reproducing its implementation.

`origin` states where the capability is implemented and which environment its operations act
against. It is reporting information, so it is never part of the functional contract, and no
consumer's behaviour depends on it. Native capabilities report `native-engine-c++` and act
against the filesystem of the machine hosting the engine; bridged extension capabilities
report `typescript-extension-host` and act against the environment of their own host. The
distinction is therefore discoverable without any consumer having to know it.

## Invocation and response correlation

- **Correlation identity allocation.** A participant allocates its own identities and prefixes
  them with its participant identity, e.g. `engine-1:7`. Two participants can therefore originate
  requests concurrently without collision and without coordination.
- **Correlation scope.** Unique within the sending participant's scope on one connection.
- **Outstanding request ownership.** The originating participant owns the identity until a
  terminal response settles it.
- **Duplicate or conflicting identities.** Reported as `DUPLICATE_CORRELATION`.
- **Unrecognized responses.** Counted and dropped. Never mistaken for a different execution.
- **Terminal response semantics.** A `result` retires the identity, so a repeat is unrecognized.
- **Request retirement.** A settled identity is removed from outstanding storage.
- **Bounded outstanding storage.** Default `256`. Beyond it, `OUTSTANDING_LIMIT` is reported.

Responses need not arrive in request order. TCP byte order is **not** logical request
completion order, and no participant waits synchronously for one response before handling
another request.

## Notification semantics

A `notify` carries a `topic` and content. It creates no reply obligation, carries no correlation
identity, and is answered by nothing. It is not an invocation unless this contract says
otherwise, and it does not.

- **Deferred settlement.** An invocation whose work cannot be bounded within one
  opportunity claims its correlation identity and returns a deferred outcome. Its terminal
  response is sent later, correlated to the identity that produced it, from whatever
  execution context the capability's own work runs in. A deferred invocation is not a
  refusal, and it is not evidence that anything was executed. A cancellation request for a
  deferred identity reaches the capability's own execution and establishes nothing about
  the outcome; the settlement reports what actually happened.
  A repeated claim of one identity, a settlement for an identity never claimed, and a claim
  beyond the bounded capacity are each reported explicitly rather than accommodated.
## Stream semantics

| Phase | Meaning |
|---|---|
| `begin` | The stream begins. Not terminal. |
| `chunk` | One increment of information. Not terminal. |
| `end` | The stream completed successfully. **Terminal.** |
| `fail` | The stream failed. **Terminal.** |

A stream carries a `streamId` and a `topic`, and may carry the correlation identity of the
operation it belongs to. Stream initiation, incremental information, completion, failure,
cancellation request and confirmed terminal settlement are distinguished. Terminal phases
settle the stream; anything after a terminal phase is unrecognized.

The protocol eventually carries inference output, reasoning output, tool invocation
construction, tool execution output, diagnostics and other incremental information. Those
production subsystems are **not** implemented in this assignment.

## Error representation

```jsonc
{ "code": "...", "message": "...", "retryable": false, "executed": false }
```

`executed` states whether the operation was actually executed. A refusal before execution is not
evidence that nothing happened remotely, and a lost response is not evidence either.

Stable codes shared by both implementations: `NONE`, `FRAME_TOO_LARGE`, `INVALID_LENGTH`,
`VERSION_UNSUPPORTED`, `ENCODING_UNSUPPORTED`, `MALFORMED_MESSAGE`, `INVALID_MESSAGE`,
`UNKNOWN_OPERATION`, `INVALID_ARGUMENT`, `DUPLICATE_CORRELATION`, `OUTSTANDING_LIMIT`,
`CAPACITY_EXHAUSTED`, `INTEGER_PRECISION`, `CANCELLED`, `NOT_FOUND`, `PARTICIPANT_GONE`,
`INTERNAL`.

`NOT_FOUND` reports that the requested thing does not exist where the operation was
performed. It is a real result of a capability execution, not a refusal of the request,
so it is stated distinctly rather than folded into an internal condition.

## Connection and participant identity

A connection has a stable identity allocated monotonically by the transport and never reused, so
a stale reference can never address a subsequently created connection. A participant has its own
identity, announced by `hello`. TCP connection establishment roles do not determine application
invocation roles: there is no permanent distinction between a participant that originates
requests and one that receives them, and either participant may originate requests over an
established connection.

An established network connection is **not** an authenticated or authorized application
participant.

## Unsupported versions and encodings

Rejected at their single defined location, with `VERSION_UNSUPPORTED` or
`ENCODING_UNSUPPORTED`. Nothing is negotiated and nothing is coerced.

## Malformed input handling

- An unreadable payload is `MALFORMED_MESSAGE`.
- An acceptable but unusable message is `INVALID_MESSAGE`.
- Neither is coerced into something usable, and a partially valid message is never produced.
- A diagnostic record whose root is not an object is counted malformed rather than published as
  though it were one.

**Framing integrity is explicit.** A rejected frame does not resume framing at the next byte.
Once rejected, no further frame is produced, because continuing would mean silently discarding
arbitrary bytes of a stream whose integrity is gone. The connection settles instead.

## Disconnect behaviour

On connection loss, only the facts that are actually known are reported:

- Outstanding requests are settled by settlement, not by inference. Nothing is invented about
  their outcome.
- No potentially mutating invocation is replayed.
- Successful cancellation is **not** inferred from the loss of communication.
- Remote capability registrations of that connection are retired, so obsolete registrations from
  an earlier disconnected participant are never reintroduced.
- Diagnostic subscriptions of that connection are withdrawn.
- Buffered frames and queued messages are released.

A reconnecting participant establishes its current registration and communication state through
the protocol. Durable invocation recovery and production operation accounting belong to later
assignments using the authoritative SQL model.

## Cross-language value rules

| Category | Rule |
|---|---|
| Strings and Unicode | UTF-8 text, preserved exactly, never repaired silently. |
| Booleans | JSON `true`/`false`, never `0`, `1` or an empty string. |
| Null values | JSON `null`, distinguishable from an absent field. |
| Numeric values | JSON numbers. An integer outside the exact-integer range is refused with `INTEGER_PRECISION` rather than rounded. |
| Arrays and objects | Order preserved. |
| Identifiers | Always strings on the wire, never numbers. |
| Missing versus null | Recorded, not inferred. |
| Invalid or unsupported | `MALFORMED_MESSAGE` or `INVALID_MESSAGE`, never coerced. |

The exact-integer limit is `9007199254740955`. A native 64-bit identifier must survive
communication without precision loss, so identifiers are strings and integers outside the limit
are refused. The TypeScript implementation checks the **raw payload text** before parsing,
because `JSON.parse` has already rounded an out-of-range integer before any validation could see
it.

## Invocation-language independence

The canonical logical invocation representation is separate from the syntax through which a
model requests it. An invocation-language adapter presents capability declarations, interprets
model-generated invocation expressions, preserves operation and receiver semantics, produces
canonical logical invocation requests, and presents results in the appropriate model-facing
representation.

Capability implementations remain unaware of which invocation language originated a request.
Common argument validation, authorization, execution and result accounting are defined once and
are not duplicated per invocation language. A local capability invocation performs no TCP
transmission and no unnecessary JSON serialization: it resolves and calls the implementation
directly.

Production model-facing adapters are **not** implemented in this assignment.

## Resource boundaries

| Boundary | Default |
|---|---|
| Maximum frame | 4 MiB |
| Inbound queued messages | 256 |
| Outbound queued messages | 256 |
| Outstanding requests | 256 |
| Registered capabilities | 1024 |
| Active streams | 64 |
| Diagnostic subscriptions | 64 |
| Dispatch batch per opportunity | 16 |

Each is an explicit boundary. Exceeding one is reported rather than accommodated, so malformed,
unauthorized or unsupported operations are rejected explicitly and storage never accumulates
without bound. Bounded work per execution opportunity applies to bytes read, frames decoded,
messages dispatched and bytes flushed.

## Protocol extension rules

- A new encoding implements the same codec boundary functions. No consumer changes.
- A new capability is a new declaration under an existing or new namespace. No new wire command
  is created per capability.
- A new model-facing invocation language is an adapter over the same capability contract.
- Reserved identifier ranges exist so extension does not require reinterpretation of existing
  values.
- Speculative message types, negotiation machinery and elaborate abstraction frameworks are not
  introduced. Only the minimum coherent protocol the demonstrated requirements need is defined.

## Security limitations of the current development deployment

- The transport is loopback by default. Binding to another interface requires deliberate
  configuration.
- An established TCP connection is **not** proof of authorization. No authentication platform and
  no TLS are implemented.
- Demonstration capability exposure grants no unrestricted production filesystem, shell, database
  or inference access. The demonstration namespace is labelled synthetic and performs none of
  those operations.
- No production secrets or credentials appear in demonstration traffic or diagnostics.
- General diagnostics expose connected participants, readiness, capability counts, outstanding
  request counts, stream counts, malformed and rejected message counts, and disconnect and
  retirement accounting. They never expose arbitrary invocation arguments or sensitive result
  contents.

These limitations are documented rather than mitigated, because a full authentication platform is
explicitly deferred.

## Fixtures

`fixtures/golden-vectors.json` carries message vectors with their exact stored frame bytes and
invalid frames with their expected failure codes. Regenerate with:

```
node scripts/gen-protocol-golden-vectors.mjs
```

Inspect with:

```
node scripts/inspect-protocol-golden-vectors.mjs
```

Region lengths in the fixture are computed rather than hand-written, because a hand-written
length that disagrees with the payload produces a frame that is merely incomplete, which is
reported as needing more bytes rather than rejected — a different condition.