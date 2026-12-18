# Assignment 9 — Inference Integration

## Scope delivered

The native engine now communicates with real inference providers through its own
production startup: the OpenAI-compatible streaming driver, the SSE interpretation,
the per-request inference execution state machines, the canonical model-tool adapter
and the native inference capability operate over the existing universal communication
protocol. The extension side gained the operator inference test widget: provider and
model choice, one test request, incremental output, cancellation, and the terminal
status, rendered through the existing widget registry and canvas message bridge over
the same protocol connection the native engine host already owns. No parallel transport
or renderer architecture exists beside them.

Tool executions are never dispatched from the stream parser. Completed tool calls are
produced as coherent canonical capability invocations; incomplete or malformed calls
are reported as such and are not dispatchable. Live NOW increments are distinct from
coherent completed components for later WAS persistence. Session persistence, context
reconstruction and the agentic loop remain unimplemented (Missions 10 and 11).

The authoritative protocol specification remains `engine/protocol/README.md`.

## Baseline and final identities

- Baseline: `e83142521bd893490e25a0d64ba57eee176c07ca` on `feature/native-engine`,
  after `git.fetch(origin, prune=true)`, with the recovered Mission 9 tree present.
- Baseline focused CTest at the handoff: 15/16 passed, `inference-session-integration` failed.
- `hotfix/chat-copy-focus` resolved to `3202a0ce` ("fix: preserve chat focus during copy
  actions"), directly on top of the baseline; merged as a fast-forward. It touches only
  `src/webview` and `src/test/standalone`, so the dirty Mission 9 engine tree was
  preserved untouched. Its five copy-focus and eight copy-actions tests were run and
  passed. The fix prevents copy controls from stealing focus; it does not claim to
  address intermittent native context-menu copying.
- Final: see Verification results.

## The frame-decoder lifetime defect and its correction

The failing integration test was a test-harness defect, confirmed in source before any
change: `nextFrame()` in `engine/tests/inference_test.cpp` created a local `FrameDecoder`
on every call, read up to 4096 bytes, took one frame, and destroyed the decoder with
everything after it. TCP is a byte stream: one receive can carry several complete frames
or a complete frame plus a partial one, and everything after the first extracted frame
was discarded. That is the same class of harness defect corrected during Assignment 7.

The correction owns one decoder for the whole test connection (`FrameReader` in
`engine/tests/inference_test.cpp`), mirroring the proven `FramePeer` reader of
`engine/tests/protocol_test.cpp`: buffered frames are drained before polling, partial
data is retained across receives, `machines.processOnce()` keeps driving, and timeout,
peer close, decoder rejection and socket failure are each handled explicitly within a
bounded pass limit. A deterministic regression check (`inference-frame-reader-retention`)
feeds two encoded frames in one block and one frame split across two writes, and verifies
every message survives.

With the corrected reader, `inference-session-integration` passes with its original
assertions untouched: Hello (kind 1), Stream Begin (phase 1), four Stream Chunks
(phase 2 — the previously discarded ones now arrive), Stream End (phase 3), and the
correlated Result (kind 7, id `verifier-peer:1`) carrying thinking "Deliberating" and
text "Over the wire".

## Provider interface

- `engine/include/moriarty/engine/inference_provider.h`, `engine/src/openai_compatible_provider.cpp`
  — the common provider contract and registry, and the OpenAI-compatible driver over
  libcurl. Providers are drivers registered independently; their absence or failure is
  reported explicitly and never prevents engine startup.
- `engine/include/moriarty/engine/http_stream.h`, `engine/src/http_stream.cpp` — the
  streaming transfer with bounded receive increments, cancellation of its recorded
  socket and explicit failure reporting.
- `engine/include/moriarty/engine/sse_parser.h`, `engine/src/sse_parser.cpp` — SSE
  interpretation for fragmented records, coalesced records, CRLF/LF, comments and
  multiline data. Provider configuration, HTTP transport, SSE parsing, provider
  interpretation and model-specific tool syntax remain separated.
- `engine/include/moriarty/engine/inference_capabilities.h`, `engine/src/inference_capabilities.cpp`
  — `NativeInferenceCapability`, `InferenceRequestExecution` (RESOLVE → SUBMIT → STREAM →
  SETTLE) and `ModelDiscoveryExecution` (DISCOVER → AWAIT), each an independent state
  machine instance on the common registered collection with its own deadlines,
  cancellation, cleanup and outcome.

The capability declares two operations under the `inference` namespace:

- `inference.chat` — parameters `prompt` (required), `system`, `provider` (a configured
  entry id; empty resolves the intent role), `model` (override), `temperature`,
  `maxTokens`, `includeTools` (default true), `contextTokens`. Streamed. Result type
  `inference_chat`.
- `inference.models` — parameter `provider`. Result type `inference_models`. Discovery
  runs in its own isolated execution context.

An invocation claims its correlation identity for deferred settlement, admits one
independent execution and returns: the terminal response arrives later from that
execution, correlated to the identity that produced it. The capability performs no
blocking work inside the invocation itself.

## Event and result vocabulary

Stream information is published on topic `inference`, stream id `inference-<correlationId>`,
through the existing stream contract. Incremental chunks carry
`{type: "inference", requestId, kind, ...}` with kinds:

- `submitted` — the request was submitted to the provider.
- `prefill` — provider-reported progress: `reported`, `total`, `cache`, `processed`,
  `timeMs`, and `contextLimitTokens` when established. Meaningful progress is
  (processed − cache) / (total − cache), per the established Strata contract.
- `thinking` / `content` — one increment of reasoning or assistant response text, kept
  distinct from each other.
- `tool-start` — a tool call's identity and model function name became known.
- `tool-arguments` — one increment of a tool call's argument text.
- `tool-complete` — a coherent canonical call object with `operation`,
  `operationResolved`, `receiver`, `arguments`, `argumentsParsed`, `complete` and
  `problem` when incomplete.
- `usage` — provider-reported counters with `reported` distinguishing real information
  from its absence; zero is never substituted for an absent counter.
- `finish` — the provider's finish reason as reported.

The stream terminal carries `kind: "outcome"` with the coherent result on success or an
error object on failure; the correlated response settles the invocation independently of
the live stream. The result (`inference_chat`) carries `requestId`, `succeeded`,
`provider`, `providerIdentity`, `model`, `text`, `thinking`, `finishReason`, `usage`,
`progress`, `toolCalls`, `toolCallCount`, `completeToolCallCount`, `malformedChunkCount`
and `locallyEstimated` (`elapsedMs`, and `tokensPerSecond` derived only from reported
counters). Locally estimated information is distinguished from provider-reported
information in the contract itself.

## Lifecycle

- Each execution owns initialization, submission, streaming reception, progress
  observation, its own idle and total timeouts, cancellation, completion, failure and
  resource cleanup. Multiple independent requests coexist without global inference state.
- Cancellation reaches the execution directly; it requests cancellation and does not
  assert it. The settlement reports what actually happened.
- Graceful engine shutdown requests cancellation of every in-flight execution so
  outstanding obligations settle through their own states.
- Provider absence or configuration absence is reported by the capability per
  invocation; the engine and every other subsystem operate normally without them.

## Configuration and the credential boundary

Production startup takes an explicitly selected provider configuration path
(`--providers-config=FILE`), read through the existing configuration loader and the
existing provider configuration interpretation (`engine/src/provider_configuration.cpp`).
The format is the one the TypeScript extension actually writes: an object keyed by
provider id, each entry a `MoriartyProvider` with `type` as the role. Entries that cannot
be fully interpreted are retained and reported through `problems()`.

Credentials are handled at the existing boundary and never collapsed: the extension keeps
gateway tokens in VS Code secret storage and strips the key from a saved provider; a
loaded configuration normally carries no credential at all. Where one is present it is
recorded as a credential *reference* (`moriarty.gateway-token.<providerId>`) and its value
is never stored, printed, duplicated or transmitted by the engine. **Observed limitation:**
the project-home configuration used for live verification (`.moriarty/moriarty-providers.json`)
contains one entry carrying an inline credential value. The engine treats it as a
reference and never exposes it, but operators should move such values to secret storage.

Role resolution: an empty `provider` selection resolves the first entry whose `type` is
`intent`; a named selection resolves that entry id. Several Intent entries exist in the
observed configuration, so the live verification selects the Skynet entry explicitly
rather than relying on role order.

## Engine argument parsing correction

Live verification exposed an off-by-one in `engine/src/main.cpp`: `--providers-config=`
is 19 characters but the parser used `substr(18)`, leaving a leading `=` in the path, so
the configuration file could not be opened; `--database-storage-root=` (24 characters)
had the same defect with `substr(23)`. Both offsets were corrected to the prefix length.
Verified: the engine now reports "configuration initialized; published configurations: 1"
with the project-home provider configuration.

## Operator interface and widget

- `src/extension/native-engine/inference-service.ts` — the operator inference test
  service over the engine connection the native engine host already owns: ordinary
  invocations of `inference.chat`, incremental stream consumption through the established
  stream contract, coherent settlement, cancellation requests, bounded tracked requests
  and bounded history. Information for a request the service did not originate is not
  invented; request identity and errors stay scoped; recovered errors become history.
- `src/native-protocol/client.ts` — `invokeTracked()` exposes the correlation identity so
  streamed information and cancellation correlate with the request that produced it;
  settlement semantics are unchanged.
- `src/common/native-engine-inference.ts` — the presentation-independent view contract
  with validation: provider-reported counters carry `reported`, elapsed time is a local
  observation, throughput is an estimate derived only from reported counters, and
  unavailable fields stay unavailable rather than zero.
- `src/webview/widgets/native-engine-inference.tsx` — registered through the existing
  widget registry as `native-engine-inference` (Diagnostics), rendered through the
  existing renderer map: provider/model choice and configuration, prompt submission,
  incremental thinking and response, generated tool calls with their canonical
  translation and completeness, provider-reported statistics, prefill progress, elapsed,
  terminal status, cancellation while running, and history of earlier requests. It
  subscribes through the canvas message bridge and releases the subscription on removal;
  removal never terminates the engine.
- `src/extension/webview/canvas.ts` — the watch/action plumbing for the widget through
  the same native watcher set; the canvas posts the inference state alongside the
  diagnostic state. No second transport or renderer architecture exists.

## Live verification (Strata/Skynet)

`scripts/native-inference-live.mjs` is operator verification tooling. It resolves the
provider entry from the existing project-home configuration (the Intent-role entry naming
the Strata/Skynet endpoint), confirms the endpoint serves the configured model, starts
the native C++ engine with `--providers-config` in an isolated storage root, and
demonstrates through the existing TypeScript protocol client over real TCP:

- a simple text response — coherent text, streamed thinking distinct from response,
  finish reason, provider-reported usage, and live chunks reaching the client;
- a model-generated tool call translated into canonical capability form (`filesystem_read`
  → `filesystem.read`), reported as an invocation and never executed;
- live inference events and the correlated terminal response reaching a real TS client;
- diagnostic records reaching the client — the data the operational dashboard presents;
- cancellation — requested through the ordinary message and reported by the engine as
  `CANCELLED`, without asserting more than the engine reported;
- graceful engine shutdown with settled invocations.

The managed extension currently does not pass a provider configuration path to the engine
it spawns; the documented explicit path (`--providers-config=FILE` on the engine
executable, as the live script uses) is the supported route for independent-engine live
testing. The widget works against either a managed or an external engine connection.

Fixture tests, real-provider tests and visual observation are reported separately: the
fixture and widget verifications are the standalone/CTest suites below; the real-provider
verification is the live script above. Visual canvas observation inside a running editor
window was not captured by these tools; the widget's rendering is verified by its
standalone suite instead.

## Verification results

Native CTest (full suite, `engine/build`): **172/172 passed, 0 failed, exit 0, 16.46 s**
(155 prior tests plus the 17 focused inference checks, including the new
`inference-frame-reader-retention` and the corrected `inference-session-integration`).

Focused inference CTest: **17/17 passed, exit 0, 2.67 s**.

Operator widget suite (`src/test/standalone/native-engine-inference.standalone.ts`):
**9 passing, 0 failing, exit 0** — registration, renderer dispatch, view validation,
explicit refusals, orphan-stream non-invention, accumulation and settlement over a real
protocol fixture connection, cancellation reporting, widget rendering and watch/action
plumbing.

Copy regression (`hotfix/chat-copy-focus`): copy-focus **5 passing**, copy-actions
**8 passing**, both exit 0.

Live verification (`scripts/native-inference-live.mjs`): **exit 0, all demonstration
steps succeeded** against Skynet (`http://skynet:8081/v1`, model
`qwen4-35b-a3b-gsq-rco-iq2_s`, driver identity `llamacpp`), with the native engine
settling 3/3 invocations and exiting 0.

Focused native regressions (standalone harness, current working tree and branch):

- Native protocol (`native-protocol.standalone.ts`): **8 passing, 0 failing, exit 0**,
  re-run after the precision-literal correction, still 8/8.
- Native engine diagnostics (`native-engine-diagnostics.standalone.ts`):
  **14 passing, 0 failing, exit 0, 21.6 s**.
- Native capability bridge (`native-capability-bridge.standalone.ts`):
  **6 passing, 0 failing, exit 0, 15.7 s**.
- Production lifecycle (`native-engine-production.standalone.ts`): all **9 tests passing**.
  The occupied-port test initially failed: a fresh managed start reused the stale client
  still attached to the plain port-occupier listener, so the new engine was never reached.
  The host now drops the stale connection and its subscription on a fresh managed start
  (`src/extension/native-engine/native-engine-host.ts`), and the test then passes
  (1 passing, exit 0, 29.7 s). The other eight passed unchanged: managed startup with
  graceful shutdown, filesystem invocation against the isolated storage root, external
  hosting survival, missing-executable reporting, invalid-configuration continuation,
  unexpected-termination reporting, operational view and widget rendering, and executable
  discovery.

Extension build (`npm run build`): exit 0.

Lint, reported honestly and not hidden: `eslint src` reports 2480 problems — one error and
2479 warnings, essentially all pre-existing across legacy files. The single error was
`src/test/standalone/native-protocol.standalone.ts:405` (`no-loss-of-precision`): the
literal `9007199254740993` is not representable and rounds to `9007199254740992` at
runtime, so the test already exercised the rounded value. The literal was replaced with
the nearest exactly representable value beyond the limit (`9007199254740992`), which is
behavior-identical; the suite re-passed 8/8. The pre-existing warning in
`src/extension/inference/errors.ts` (`nameOf` assigned but never used, line 81) belongs
to the legacy inference subsystem and was left untouched.

Pre-existing harness path failure, not hidden: the packaging gate
(`hierarchical-tools.standalone.ts`) resolved `package.json` relative to the compiled
test's location instead of the repository root, failing with ENOENT in the isolated
scratch. The read now uses `process.cwd()`, the same correction the copy hotfix applied
to `copy-actions.standalone.ts`; the gate then passed **25/25, exit 0**.

Full native CTest re-run after the engine argument-parsing correction: exit 0 (172/172).

Extension packaging (`npm run vscode:package`): exit 0. Both official variants were
packaged and verified against the leak inspection and checksums:
`moriarty-0.1.1.vsix` (marketplace, no proposed API, sha256 121947b9…) and
`moriarty-0.1.1-full.vsix` (proposed API ["browser"], sha256 26725c88…). The first
packaging attempt failed the leak inspection because nested CTest logs
(`engine/build/Testing/Temporary/*.log`) were included — `.vscodeignore`'s root-only
`*.log`/`*.tap` did not match nested paths. The ignore now excludes `**/*.log`,
`**/*.tap` and `engine/build/Testing/**`, and the engine entries dropped from 346 to
337 files. The root `package.json` was restored byte-for-byte after packaging
(verified: empty diff).

## Limitations

- Mission 10 (session persistence, context reconstruction, session-preserving handoff)
  and Mission 11 (agentic loop) remain unimplemented; live NOW increments are not
  persisted as coherent WAS components here.
- The native engine does not introduce a second secret storage platform; credential
  resolution remains the documented host boundary, and an inline credential in the
  project-home configuration is treated as a reference only.
- The managed extension does not yet supply a provider configuration path to the engine
  it spawns; the explicit engine path is the documented live-testing route.
- Tool calls are translated and reported, never executed by the inference interface.
- The copy hotfix does not claim to address intermittent native context-menu copying.