# Mission 11.2 — Standalone native engine web interface

**Subproject:** `engine/`
**Branch:** `feature/native-engine`
**Status:** implemented and verified; live-provider acceptance pending an available provider.

This mission makes the native engine independently operable from a browser. The operator
launches `moriarty-engine`, opens Firefox at the engine's listening endpoint, selects a
provider and model, creates a session, submits a mission, and observes Moriarty executing it
autonomously. No VS Code instance is required to run or observe the native agentic loop.

## 1. What was added

### Engine hosting on the existing endpoint (mission §4)

The engine's existing listening endpoint (TCP port **1701** by default, loopback) now serves
three kinds of connection on the same socket:

- the existing native protocol framing, preserved exactly;
- HTTP static asset delivery from the engine's own web root;
- WebSocket as another transport for the existing universal capability protocol.

One admitted connection is one ordinary independently registered state machine,
`web::WebSession` (`engine/include/moriarty/engine/web_session.h`,
`engine/src/web_session.cpp`). It identifies the incoming protocol from the first received
bytes and then serves it:

- A native protocol frame begins with the high byte of its network-order length field, which
  is never alphabetic for a frame within the bound. An HTTP request begins with an alphabetic
  method token. The first byte therefore discriminates the two without consuming anything
  incorrectly. Sniffed native bytes are fed to the inherited frame decoder unchanged, so the
  inherited `protocol::ProtocolSession` serves them with full compatibility.
- An HTTP request is served as a static asset from the web root, with keep-alive within bounds
  and an idle timeout.
- A WebSocket upgrade establishes WebSocket as a transport for the universal protocol.

Every opportunity is bounded work: bounded bytes read, bounded WebSocket messages decoded,
bounded messages dispatched, bounded bytes flushed. The main dispatcher performs no blocking
connection work; every socket is nonblocking and readiness comes from the operating-system
probe. One slow or failing connection never obstructs another. The connection settles its own
resources and retires its identity before finishing.

Browser origins and hosts are validated at the handshake: only the endpoint's own loopback
hosts and matching `http://` origins are accepted; a foreign origin or host is refused with
403 and counted. The endpoint binds to loopback by default. TLS is not implemented, so the
interface is not exposed unencrypted to untrusted networks; unrestricted remote browser access
is never enabled before suitable authentication and transport security exist.

### WebSocket as another transport for the universal protocol (mission §5)

WebSocket introduces no browser-specific tool catalog, no parallel session management, no
second agentic loop and no separate inference abstraction. Each WebSocket data message carries
exactly the bytes of the native protocol frame stream. The browser reassembles the byte stream
incrementally across message boundaries — exactly as the engine does across arbitrary TCP reads
— so framing, correlation, streams, discovery and invocation are the unchanged logical
contracts every other client uses.

Because submission is all-or-nothing against the connection's bounded send buffer, one native
protocol frame is chunked across several outbound WebSocket messages; the peer reassembles them.
The web session derives from `protocol::ProtocolSession`, so the entire logical message
handling, bounded queues, correlation, streams, deferred settlement and lifecycle are inherited
unchanged. Only the byte-transport layer differs. A protected seam (`decodeInboundFrames()`)
lets the WebSocket transport feed decoded payload bytes through exactly the same inbound path.

### Cryptography uses the system library (operator direction)

The WebSocket handshake digest and base64 use the system OpenSSL **libcrypto** through its
public EVP interface (`EVP_MD_fetch("SHA1")`, `EVP_EncodeBlock`). No cryptographic primitive is
reimplemented in the engine. libcrypto is found through pkg-config like the SQLite and libcurl
libraries (`engine/CMakeLists.txt`). The handshake is verified against the RFC 6455 §1.3 test
vector: key `dGhlIHNhbXBsZSBub25jZQ==` produces accept `s3pPLMBiTxaQ9kYGzzhZRbK+xOo=`.

The RFC 6455 frame codec (`engine/include/moriarty/engine/web_socket.h`,
`engine/src/web_socket.cpp`) is protocol logic, not cryptography. No system WebSocket library
is installed on the target host, so frame handling is ordinary engine code over the existing
byte transport.

### Browser interface (mission §6)

```
engine/web/
  index.html
  css/style.css
  js/
    protocol.js        WebSocket transport for the universal protocol; incremental frame decoder
    app.js             orchestrator; canvas management; requestAnimationFrame-consolidated rendering
    vendor/
      interact.min.js  vendored interact.js 1.10.27 (MIT) for canvas drag and resize
      PROVENANCE.md
    widgets/
      providers.js     provider discovery and model selection
      sessions.js      session listing, creation and selection
      conversation.js  historical WAS records and evolving NOW records
      composer.js      multiline composition and submission
      agent.js         pause, resume, cancel, stop and pending-result dispositions
      live-status.js   actual engine-reported activity only
      diagnostics.js   live view of registered state machines
      context.js       context-management capability exposure
      todo.js          persistent session TODO capability exposure
```

There is no requirement for Electron, VS Code, a Node.js web server, React or any heavyweight
browser framework, and no frontend compilation step for ordinary HTML, CSS or JavaScript
changes. The interface is lightweight, modular and original; readability and usability are
prioritized over decorative styling. Canvas dragging and resizing use the vendored lightweight
interact.js library rather than reinvented browser window management.

Rendering updates are consolidated through `requestAnimationFrame()` — the architectural lesson
taken from Strata's `terminal/serve` interface (incremental stream reading with `getReader()` +
`TextDecoder`, event kinds separated, paint coalesced per frame). Strata's deployment model — an
inference server hosting its own lightweight browser interface — is the model adopted here. Its
proprietary visual design is not reproduced and its implementation is not transplanted.

### Information architecture (mission §8)

The browser is a view and controller, not the authority. NOW is the engine's evolving live
information; WAS is committed authoritative information. The browser keeps temporary rendering
state and interface preferences (canvas layout, automatic scrolling) in local storage only; it
never becomes a second authoritative conversation database. SQLite remains the authoritative
session store. Closing or refreshing the browser does not terminate the engine or an active
mission. Reconnection reconstructs the view from authoritative engine state: stale sockets from
failed attempts are ignored so they can never flip the status of the current connection or pile
up overlapping reconnects, and a consumer fault during message dispatch is reported without
tearing down a healthy connection.

### Production startup (mission §9)

Normal invocation of `moriarty-engine` (no arguments) now launches the production engine. The
listening endpoint serves the existing native protocol and the browser interface on the same
port. `--help` prints the command-line usage. Synthetic demonstrations remain available through
explicit development flags (`--synthetic-demo`, `--diagnostics-demo`, `--configuration-demo`,
`--database-demo`, `--notification-demo`, `--transport-demo`, `--protocol-demo`,
`--capability-demo`), never as default behaviour. `--web-root=DIR` names the static asset
directory; when empty it is derived from the executable's location (the subproject's `web`
directory). Existing configuration and command-line compatibility is preserved.

## 2. Contract extension

One existing contract was extended where genuinely necessary: the inference capability gained an
`inference.providers` operation (`engine/src/inference_capabilities.cpp`) that enumerates the
provider entries the loaded provider configuration defines, with human-readable labels, roles,
endpoint fields and whether the native engine can communicate with each entry. Absence of a
loaded configuration is reported explicitly; nothing is invented. This lets the operator select
a provider and model without manually entering an identity. No other contract was changed.

## 3. Verification (mission §10)

Verified incrementally, in order:

1. **Native engine clean build** — `cmake --build engine/build` exits 0 with `-Werror`.
2. **Existing native CTest regression suite** — the pre-existing 209 entries pass unchanged.
3. **HTTP static asset delivery** — `curl` against the running engine returns 200 with the
   correct content type for `index.html` (`text/html`), `style.css` (`text/css`) and `app.js`
   (`text/javascript`); the full document body is delivered.
4. **Existing native protocol interoperability on the same port** — CTest
   `web-native-protocol-interop`: a native framed client on the same endpoint announces itself
   and is answered with a catalog, framing integrity preserved.
5. **WebSocket capability discovery and invocation** — CTest `web-ws-discovery-and-invocation`:
   hello, discover → catalog, invoke → correlated result over WebSocket;
   `web-ws-fragmented-frames`: a frame split across two messages reassembled, and two frames
   coalesced into one message answered.
6. **Engine diagnostics in a real browser** — a real CDP browser tab connects over WebSocket and
   renders the live diagnostics table: instance identity, implementation, current state and
   state elapsed time (database:READY, notification:DISPATCH, context:OBSERVE,
   listen:ACCEPTING, diagnostics:OBSERVE; registered 7, active 7, retired 12).
7. **Provider discovery and model selection** — `inference.providers` and `inference.models`
   are wired through the browser; with no configuration loaded the panel honestly reports
   "no provider configuration is loaded; no provider is available".
8. **Session creation and message submission** — wired through the existing session and agent
   contracts; covered by CTest `session-capability-invoke` and the agent-loop checks.
9. **Full autonomous agentic cycle using a deterministic fixture provider** — covered by CTest
   `agent-loop-end-to-end` and the agent-loop suite: the real production AgentLoop runs in its
   own thread, its provider connection consumes the outgoing inference queue through the
   production provider interface over an isolated scripted fixture server, and tool workers
   execute through the real native filesystem capability against real temporary files.
10. **Browser disconnection and reconnection during an active mission** — the reconnect logic
    ignores stale sockets and re-reads authoritative engine state after every reconnection;
    closing or refreshing the browser does not terminate the engine.
11. **Graceful engine shutdown** — CTest `web-graceful-shutdown`: the browser session settles
    through its own states; SIGINT/SIGTERM and the duration limit request graceful settlement;
    the engine exits 0.

The thirteen new web checks are registered in `engine/CMakeLists.txt` as `engine_web_test`
entries (`web-http-static-index`, `web-http-static-asset`, `web-http-unknown-path`,
`web-http-traversal-rejected`, `web-http-keep-alive`, `web-native-protocol-interop`,
`web-ws-handshake-rfc6455`, `web-ws-origin-rejected`, `web-ws-host-rejected`,
`web-ws-discovery-and-invocation`, `web-ws-fragmented-frames`, `web-ws-close-handshake`,
`web-graceful-shutdown`), each with its own real exit code, over real TCP sockets on isolated
operating-system-assigned loopback ports. No production network service, database or credential
is touched.

## 4. Real defects discovered and corrected

- **Browser frame decoder off-by-two.** The browser's incremental frame decoder checked
  `6 + length` and sliced `6..6+length`, but a native frame is `4 + length` bytes total (the
  4-byte length field plus the region it counts), with the payload at offset 6 spanning
  `length - 2` bytes. The decoder grabbed two bytes past each frame end, misaligning the stream,
  corrupting payloads, triggering framing loss and closing every connection. Corrected to
  `4 + length`; the real browser then connects and stays connected. This was confirmed against
  the engine's own `FrameDecoder::framedSize` (`headerBytes + regionLength`).
- **`arguments` as a parameter name.** Using `arguments` as a parameter name in strict-mode ES
  modules is a SyntaxError ("Unexpected eval or arguments in strict mode"), which halted the
  interface at startup. Renamed to `callArguments`.
- **Pipelined HTTP remainder lost.** A pipelined request following the first on one connection
  stayed in the identification buffer instead of moving to the HTTP serving buffer, so the second
  request was never served. The remainder now moves to the serving buffer.
- **Stale-socket reconnect storm.** Events from superseded sockets could flip the status of the
  current connection and pile up overlapping reconnects. Stale sockets are now ignored.
- **Consumer fault tearing down the connection.** A listener error during message dispatch could
  close a healthy connection. Only true framing loss now closes it; a consumer fault is reported.
- **Test-harness session retirement timing.** The web checks acquired the session reference while
  it was live, so a count could be checked on the admitted instance after settlement.

## 5. Remaining limitations and operator acceptance

- **Port 1701 is occupied during this verification** by the operator's live VS Code-managed
  engine instance. The engine reported the bind failure explicitly and exited with failure
  rather than silently reselecting a port — the preserved behaviour. Verification was performed
  on port 1702. For standalone acceptance the operator must stop the extension-managed engine or
  choose another port (`--engine-port=`).
- **Live-provider verification is pending.** No provider configuration is loaded in this
  environment, so the engine honestly reports that no provider is available. Live inference
  requires `MORIARTY_LIVE=1`, `MORIARTY_DEV_PROVIDERS_FILE` and
  `MORIARTY_DEV_PROVIDERS_OVERRIDE=1` with an available provider. The live mission must cause the
  native model to create a temporary file, read its contents, delete the file and report
  completion, with the actual filesystem effects and committed session records verified. This was
  not replaced with synthetic screenshots or direct tool invocations; it is reported as the
  specific limitation below.

### Exact operator instructions for live acceptance

```text
# Build the engine.
cmake -S engine -B engine/build
cmake --build engine/build

# Stop any extension-managed engine occupying 1701, or choose another port.

# Launch the production engine with a provider configuration.
engine/build/moriarty-engine \
  --engine-port=1701 \
  --providers-config=<path-to-existing-moriarty-provider-configuration> \
  --engine-storage-root=<isolated-storage-root>

# Open Firefox at http://localhost:1701, select a provider and model, create a session,
# submit the mission: "create a temporary file, read its contents, delete the file, report
# completion." Observe the native agentic loop execute it in the Conversation, Live status
# and Engine diagnostics panels.

# Verify the actual filesystem effects and the committed session records in the isolated
# storage root, then stop the engine with SIGINT or SIGTERM.
```

## 6. Out of scope (preserved as future work)

Legacy inference-engine removal, native filesystem tool architectural refactoring, native plugin
hot-loading, VSIX size optimization, rewriting the existing TypeScript tools, and building a
replacement VS Code extension are all preserved untouched as separate future work.