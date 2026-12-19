# Moriarty Mission 11.2 — Handoff

**Mission:** Standalone native engine web interface.
**Branch:** `feature/native-engine` (base: Mission 11.1 committed at `3b462f6a`, preserved).
**Status:** implemented and verified at the engine and protocol level; committed and pushed. Remaining work is operator-level live acceptance.

This handoff lets a fresh chat resume Mission 11.2 without re-deriving the architecture. Read
`docs/native-engine/Mission_11.2_Web_Interface.md` for the full implementation record and
`docs/native-engine/Native_Coding_Conventions.md` for the governing conventions.

## 1. What the mission required

The operator launches `moriarty-engine`, opens Firefox at the engine's listening endpoint,
selects a provider and model, creates a session, submits a mission, and observes Moriarty
executing it autonomously — with no VS Code instance required. One listening endpoint (TCP
port 1701 by default, loopback) serves the existing native protocol, HTTP static assets, and
WebSocket as another transport for the existing universal capability protocol. No browser
framework, no frontend build step, no parallel agentic loop, no browser-specific tool catalog.

## 2. What is implemented (all committed)

### Engine hosting — `engine/src/web_session.cpp`, `engine/include/moriarty/engine/web_session.h`

`web::WebSession` derives from `protocol::ProtocolSession` and is the connection state machine
the listener admits for every incoming connection. It identifies the protocol from the first
received bytes:

- A native protocol frame begins with the high byte of its network-order length field (never
  alphabetic within the bound); an HTTP request begins with an alphabetic method token. The
  first byte discriminates them without mis-consumption. Sniffed native bytes feed the inherited
  `FrameDecoder` unchanged, so native clients keep full compatibility.
- HTTP requests are served as static assets from the engine web root (keep-alive within bounds,
  idle timeout, traversal refused, correct content types).
- A WebSocket upgrade establishes WebSocket as a transport for the universal protocol. Each
  WebSocket data message carries exactly the bytes of the native frame stream; the peer
  reassembles incrementally across message boundaries. Outbound native frames are chunked across
  WebSocket messages because submission is all-or-nothing against the bounded send buffer.

Browser origins and hosts are validated at the handshake (only the endpoint's own loopback hosts
and matching `http://` origins; foreign origin/host refused with 403 and counted). Loopback bind
by default; TLS not implemented, so no unrestricted remote access. Every opportunity is bounded
work; the main dispatcher performs no blocking connection work; one slow connection never
obstructs another.

### WebSocket codec — `engine/src/web_socket.cpp`, `engine/include/moriarty/engine/web_socket.h`

RFC 6455 frame codec (incremental decode, masking, fragmentation, control frames, size bounds)
plus the handshake accept key. **The handshake digest and base64 use the system OpenSSL libcrypto**
(`EVP_MD_fetch("SHA1")`, `EVP_EncodeBlock`) — no cryptographic primitive is reimplemented. libcrypto
is found through pkg-config in `engine/CMakeLists.txt`. Verified against the RFC 6455 §1.3 vector:
key `dGhlIHNhbXBsZSBub25jZQ==` → accept `s3pPLMBiTxaQ9kYGzzhZRbK+xOo=`.

### ProtocolSession seam — `engine/include/moriarty/engine/protocol_session.h`, `engine/src/protocol_session.cpp`

`ProtocolSession` is no longer `final`; transport-adjacent members and helpers are `protected`, and
`decodeInboundFrames()` was extracted so a WebSocket transport feeds decoded payload bytes through
exactly the same inbound path. The logical message handling, bounded queues, correlation, streams,
deferred settlement and lifecycle are inherited unchanged.

### Production startup — `engine/src/main.cpp`, `engine/src/production_startup.{h,cpp}`

Normal invocation (no arguments) launches the production engine. `--help` prints usage.
`--web-root=DIR` names the static asset directory (derived from the executable's location when
empty). Every synthetic demonstration is behind an explicit dev flag (`--synthetic-demo`,
`--diagnostics-demo`, `--configuration-demo`, `--database-demo`, `--notification-demo`,
`--transport-demo`, `--protocol-demo`, `--capability-demo`). Existing configuration and CLI
compatibility preserved. The production factory admits `web::WebSession` on the same listener.

### Contract extension — `engine/src/inference_capabilities.cpp`

One existing contract extended where genuinely necessary: the inference capability gained an
`inference.providers` operation enumerating configured provider entries with human-readable
labels, roles, endpoint fields and native-communication support. Absence is reported explicitly;
nothing invented. This lets the operator select a provider/model without entering an identity.

### Browser interface — `engine/web/`

```
engine/web/
  index.html
  css/style.css
  js/protocol.js          WebSocket transport for the universal protocol; incremental frame decoder
  js/app.js               orchestrator; canvas management; requestAnimationFrame-consolidated rendering
  js/vendor/interact.min.js   vendored interact.js 1.10.27 (MIT) for canvas drag/resize
  js/vendor/PROVENANCE.md
  js/widgets/{providers,sessions,conversation,composer,agent,live-status,diagnostics,context,todo}.js
```

No Electron, VS Code, Node web server, React, or build step. Canvas dragging/resizing uses the
vendored lightweight interact.js rather than reinvented window management. Rendering is
consolidated through `requestAnimationFrame()` (the Strata `terminal/serve` lesson). The browser
is a view/controller, not the authority; NOW is evolving live information, WAS is committed
authoritative information; local storage holds only interface preferences (canvas layout,
automatic scrolling), never a second conversation database. Reconnection ignores stale sockets and
re-reads authoritative engine state.

### Tests — `engine/tests/web_test.cpp` (registered in `engine/CMakeLists.txt`)

Thirteen `engine_web_test` checks, each with its own real exit code over real TCP sockets on
isolated OS-assigned loopback ports: `web-http-static-index`, `web-http-static-asset`,
`web-http-unknown-path`, `web-http-traversal-rejected`, `web-http-keep-alive`,
`web-native-protocol-interop`, `web-ws-handshake-rfc6455`, `web-ws-origin-rejected`,
`web-ws-host-rejected`, `web-ws-discovery-and-invocation`, `web-ws-fragmented-frames`,
`web-ws-close-handshake`, `web-graceful-shutdown`. The smoke test was updated to exercise the new
default production startup explicitly (ephemeral port, isolated storage root, duration limit).

### Documentation

- `docs/native-engine/Mission_11.2_Web_Interface.md` — full implementation record, verification,
  defects corrected, limitations, exact operator instructions.
- `docs/native-engine/Native_Build_and_Test.md` — updated requirements (libcrypto), production
  startup (default launch, `--help`, `--web-root`), and the test count.
- `.gitignore` — `moriarty-native-databases/` (runtime database data) excluded.

## 3. Verification results (actual)

- **Build:** `cmake --build engine/build` exits 0 with `-Werror`.
- **Full native CTest:** 222 entries, 100% passed, 0 failed (209 pre-existing + 13 new web checks).
- **HTTP static delivery:** `curl` against the running engine returns 200 with correct content
  types for `index.html`, `style.css`, `app.js`; full document body delivered.
- **Native protocol interop on the same port:** CTest `web-native-protocol-interop` — a native
  framed client announces itself and is answered with a catalog; framing integrity preserved.
- **WebSocket discovery/invocation:** CTest `web-ws-discovery-and-invocation` and
  `web-ws-fragmented-frames` — hello, discover → catalog, invoke → correlated result; a frame
  split across two messages reassembled; two frames coalesced into one message answered.
- **Engine diagnostics in a real browser:** a real CDP browser tab connects over WebSocket and
  renders the live diagnostics table (instance id, implementation, state, elapsed ms):
  database:READY, notification:DISPATCH, context:OBSERVE, listen:ACCEPTING,
  diagnostics:OBSERVE; registered 7, active 7, retired 12.
- **Graceful shutdown:** CTest `web-graceful-shutdown`; SIGINT/SIGTERM and the duration limit
  request graceful settlement; engine exits 0.

## 4. Real defects discovered and corrected

1. **Browser frame decoder off-by-two (critical).** The browser's incremental frame decoder
   checked `6 + length` and sliced `6..6+length`, but a native frame is `4 + length` bytes total
   (4-byte length field + the region it counts), payload at offset 6 spanning `length − 2` bytes.
   The decoder grabbed two bytes past each frame end, misaligning the stream, corrupting payloads,
   triggering framing loss and closing every connection. Corrected to `4 + length`; confirmed
   against the engine's own `FrameDecoder::framedSize` (`headerBytes + regionLength`). After the
   fix the real browser connects and stays connected.
2. **`arguments` as a parameter name.** Illegal in strict-mode ES modules (SyntaxError "Unexpected
   eval or arguments in strict mode"), halting the interface at startup. Renamed to `callArguments`.
3. **Pipelined HTTP remainder lost.** A pipelined request following the first on one connection
   stayed in the identification buffer instead of moving to the HTTP serving buffer. The remainder
   now moves to the serving buffer.
4. **Stale-socket reconnect storm.** Events from superseded sockets could flip the current
   connection's status and pile up overlapping reconnects. Stale sockets are now ignored.
5. **Consumer fault tearing down the connection.** A listener error during message dispatch could
   close a healthy connection. Only true framing loss closes it now; a consumer fault is reported.
6. **Test-harness session retirement timing.** The web checks acquire the session reference while
   it is live so a count can be checked on the admitted instance after settlement.

## 5. Remaining limitations and operator acceptance

- **Port 1701 is occupied during this verification** by the operator's live VS Code-managed engine
  (packaged 0.1.1 binary). The engine reported the bind failure explicitly and exited with failure
  rather than silently reselecting — the preserved behaviour. Verification used port 1702. For
  standalone acceptance the operator must stop the extension-managed engine or choose another port.
- **Live-provider verification is pending.** No provider configuration is loaded in this
  environment, so the engine honestly reports "no provider configuration is loaded; no provider is
  available". Live inference requires `MORIARTY_LIVE=1`, `MORIARTY_DEV_PROVIDERS_FILE` and
  `MORIARTY_DEV_PROVIDERS_OVERRIDE=1` with an available provider. The live mission must cause the
  native model to create a temporary file, read its contents, delete the file and report completion,
  with actual filesystem effects and committed session records verified. This was not replaced with
  synthetic screenshots or direct tool invocations.
- **Engine+browser-level autonomous cycle (step 9 at full stack).** The deterministic fixture-provider
  autonomous cycle is verified in-process by CTest `agent-loop-end-to-end` (real AgentLoop, fixture
  provider server, real tool workers, real temporary files). Driving it through the engine + browser
  with a fixture provider remains operator acceptance work.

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
# submit: "create a temporary file, read its contents, delete the file, report completion."
# Observe the native agentic loop in the Conversation, Live status and Engine diagnostics panels.

# Verify actual filesystem effects and committed session records in the isolated storage root,
# then stop the engine with SIGINT or SIGTERM.
```

## 6. Out of scope (preserved as future work)

Legacy inference-engine removal, native filesystem tool architectural refactoring, native plugin
hot-loading, VSIX size optimization, rewriting the existing TypeScript tools, and building a
replacement VS Code extension — all preserved untouched.

## 7. How to resume in a fresh chat

1. Confirm the branch and base: `git status` on `feature/native-engine`; Mission 11.1 at `3b462f6a`.
2. Rebuild and run the suite: `cmake -S engine -B engine/build && cmake --build engine/build -j4`
   then `ctest --test-dir engine/build` (expect 222/222).
3. Read `docs/native-engine/Mission_11.2_Web_Interface.md` and `Native_Coding_Conventions.md`.
4. The remaining work is operator-level live acceptance (§5) — not further implementation. Do not
   begin the next mission.

### Key files to know

- `engine/src/web_session.cpp` / `web_session.h` — the connection state machine.
- `engine/src/web_socket.cpp` / `web_socket.h` — RFC 6455 codec + libcrypto handshake.
- `engine/web/js/protocol.js` — browser-side universal protocol transport (frame decoder).
- `engine/web/js/app.js` + `engine/web/js/widgets/*` — the interface.
- `engine/tests/web_test.cpp` — the thirteen web checks.
- `engine/src/main.cpp` — production startup, `--help`, `--web-root`.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment variables for that
invocation only; do not modify persistent Git identity configuration. Do not force-push or rewrite
history.