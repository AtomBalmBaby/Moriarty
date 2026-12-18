# Moriarty Two — Mission 9 continuation handoff

**Date:** 2026-12-18  
**Mission:** Native inference subsystem, OpenAI-compatible provider, live Strata/Skynet verification  
**Status:** In progress. Native implementation exists; one focused integration test fails; extension work and live acceptance remain outstanding.

You are continuing Mission 9 in a fresh inference context, not restarting the mission. This handoff is derived from the exported conversation ending at 19:36:02 UTC. Treat the current repository and actual test results as authoritative. Do not load the old million-token transcript into your context.

## 1. Immediate priority: fix the test reader

The previous conversation fell into a repetition loop: the export contains **104 executions** of the identical failing command:

```bash
timeout 60 engine/build/engine_inference_test inference-session-integration
```

Do not repeat that loop. There is a specific, source-supported defect to investigate first.

In `engine/tests/inference_test.cpp`, the helper `nextFrame()` (around line 1841) creates a **local FrameDecoder** on every call. It reads up to 4096 bytes from the socket, feeds the decoder, takes one complete frame, and returns. The remaining decoder buffer is then destroyed. The calling loop in `checkSessionIntegration()` (around lines 2005–2028) subsequently calls `nextFrame()` again with a fresh decoder.

TCP is a byte stream, not a message transport. A single receive can contain several complete frames or a complete frame followed by a partial frame. The test reader discards everything after its first extracted frame. This is the same class of test-harness defect encountered and corrected during Assignment 7.

**Recommended first correction:**
- Own one decoder per test connection, with lifetime spanning all `nextFrame()` calls. Pass it by reference or use the existing protocol test peer reader if appropriate.
- Attempt to extract an already-buffered frame **before** waiting for another socket receive. Retain partial data across receives and complete messages across calls.
- Preserve driving `machines.processOnce()` while waiting; handle timeout, EOF, decoder errors and socket failures explicitly. Keep a bounded deadline.
- Review existing `engine/tests/protocol_test.cpp` peer-reader code and use its proven approach where sensible.
- Add a deterministic regression check that feeds several encoded frames in one block and includes a fragmented frame, verifying that every message survives. Do not weaken the integration assertions.

This decoder lifetime defect is confirmed in the exported source; whether it fully explains the failing integration test must still be verified on the actual tree.

Run a targeted rebuild and test after the correction:

```bash
cmake --build engine/build --target engine_inference_test -j4
ctest --test-dir engine/build -R '^inference-session-integration$' --output-on-failure
```

If it still fails, instrument actual frame production, encoding, queue admission, transport send, receive and decode, including IDs, event types and queue/drop counts. Inspect the actual payload of the one received chunk. Compare with the Assignment 7 protocol and Assignment 8 deferred-settlement tests. Do not speculate in circles or repeatedly run an unchanged test. A new attempt must test a distinct hypothesis or provide new evidence.

### Exact observed failure

The wire request was:
```json
{"kind":"invoke","id":"verifier-peer:1","operation":"inference.chat","content":{"prompt":"over the wire"}}
```

The server, listener, capability registration, peer handshake, request submission, execution creation and settlement all passed. Observed frames were Hello (kind 1), Stream Begin (kind 9, phase 1), one Stream Chunk (phase 2), Stream End (phase 3). Missing were additional stream chunks and the correlated Result (kind 7).

Two failing assertions:
- the correlated terminal response arrived over the connection
- incremental inference information was delivered over the protocol

The fixture should deliver thinking "Deliberating", assistant text "Over the wire", finish reason and terminal result with ID `verifier-peer:1`. The test already verifies these coherent result fields when it receives the result. Preserve those checks.

## 2. Repository and implementation state

Worktree: `/home/stark/source/moriarty-two`; branch `feature/native-engine`. Last observed HEAD: `e83142521bd893490e25a0d64ba57eee176c07ca` (clear stale widget error after successful spawn/connection). Preceding checkpoints: `c8edfaeb` production listener hardening, `4b24845c` operational hosting, `b39ff545` production tool integration. No Mission 9 commit or push is recorded.

The recovered tree contained these two modified tracked files:
- `engine/CMakeLists.txt`
- `engine/src/production_startup.cpp`

New Mission 9 headers in `engine/include/moriarty/engine/`:
- `inference_provider.h`
- `openai_compatible_provider.h`
- `http_stream.h`
- `sse_parser.h`
- `model_tool_adapter.h`
- `inference_capabilities.h`

New sources in `engine/src/`:
- `openai_compatible_provider.cpp`
- `http_stream.cpp`
- `sse_parser.cpp`
- `model_tool_adapter.cpp`
- `inference_capabilities.cpp`

New native tests: `engine/tests/inference_test.cpp` (~2,139 lines at the last observed snapshot). The temporary `.a9-tmp-sed.sed` was removed during recovery. Verify status; preserve untracked source files as real implementation, not scratch.

### What already exists

- Common inference provider contract and registry, independent provider implementation.
- OpenAI-compatible streaming driver over libcurl; model discovery; incremental reasoning, assistant text, tool calls and finish/usage representation.
- SSE parsing for fragmented records, coalesced records, CRLF/LF, comments and multiline data.
- Independent `InferenceRequestExecution` state machine (RESOLVE → SUBMIT → STREAM → SETTLE) and `ModelDiscoveryExecution`; individual deadlines, cancellation, cleanup, provider failure independent of engine startup.
- Canonical model-tool adapter mapping catalog declarations to OpenAI functions and returned model names to dotted capability operations, with receiver-dependent selectors and malformed/incomplete calls not dispatchable.
- Production startup registers provider registry and native inference capabilities; shutdown settles/cancels in-flight work.
- 16 focused fixture checks in CTest (entries 156–171). Do not rewrite these subsystems merely because the TODO ledger is stale.

### Corrections already applied in recovery

- CMake missing `src/protocol_capabilities.cpp` restored; libcurl and inference sources wired.
- Vector insertion corrected to `push_back` in inference tool-call accumulation.
- Test compile fixes: transport namespace, registration signature, unordered set, mutable mutex and fixture cleanup corrections.
- Fixture server start made idempotent to prevent reassigning a joinable accept thread (previously caused process aborts).
- HTTP fixture now preserves request body bytes received in the same read as headers, avoiding a wait for bytes that already arrived.
- HTTP transfer cancellation requests shutdown of its recorded socket so an established blocked transfer can unwind. Review socket ownership/descriptor lifetime and joining behavior as part of final verification, especially cancellation while resolving/connecting; the change has passing fixture coverage but no sanitizer evidence.
- Protocol fixture peer now drives state machines before polling rather than blocking indefinitely on recv. Its remaining local-decoder lifetime flaw is the first task above.

## 3. Actual verification at the handoff

Latest full native build: `cmake --build engine/build -j8`, exit 0 (no clean-build or sanitizer claim inferred).

Latest focused CTest output: **15/16 passed, one failed, 6.87 s**. Passing checks:
- inference-sse-fragmented-delivery
- inference-thinking-and-content
- inference-multiple-tool-calls
- inference-malformed-tool-call
- inference-provider-error
- inference-connection-loss
- inference-timeout
- inference-cancellation
- inference-concurrent-requests
- inference-independent-progression
- inference-clean-shutdown
- inference-model-discovery
- inference-tool-adapter-translation
- inference-provider-absence
- inference-no-global-state

Full native regression suite (155 prior tests + 16 new = 171 expected) has not been demonstrated passing in this export. No live Strata/Skynet inference, TS inference widget or cross-language inference acceptance is established by the export. Do not report them as completed.

## 4. Remaining mission work

1. **Stabilize native inference integration.** Fix the test reader, run targeted tests, inspect failures honestly. Run full native CTest and focused repeat/stress checks as appropriate. Preserve existing coverage. Review stream terminal ordering, pending-event draining, deferred settlement and cancellation lifetimes; do not make hypothetical infrastructure changes without evidence. Keep a checkpoint of verified work.

2. **Integrate Three's copy-focus hotfix.** Fetch `origin` and resolve `hotfix/chat-copy-focus` to its actual commit. Preserve the dirty Mission 9 tree; checkpoint or otherwise safely integrate as needed. Three's narrow fix prevents copy controls from stealing focus; it has five copy-focus and eight copy-actions passing tests. It may not address intermittent native context-menu copying; do not claim that it does. Run the focused tests. If the branch is not available, report it and continue rather than block the mission.

3. **Build the operator inference test interface and widget.** Use the existing widget registry, TS native-engine host, capability client and TCP protocol. An operator must be able to choose/configure the provider and model, submit a simple test request, see incremental output and cancel. Render actual request identity, provider/model, phase, elapsed, prefill/context utilization/throughput when available, thinking, response, tool-call generation and terminal status. Reuse common progress components; distinguish provider-reported statistics, local estimates and unavailable fields. Keep request identity and errors scoped; recovered errors become history rather than current status. No parallel transport or renderer architecture.

4. **Live verification.** Use the existing Intent provider configured for Skynet. Resolve the actual provider ID, endpoint, model and settings from existing configuration; do not hardcode or change legacy assignments. Production startup takes a provider configuration path; ensure the managed extension actually supplies the appropriate configuration using the established loader, or provide a documented explicit path for independent-engine testing. Handle secret references at the existing boundary without exposing credentials. Confirm Skynet is available before testing. The native C++ engine—not the TS inference engine—must connect to Strata and process responses. Demonstrate:
   - simple text response;
   - streamed thinking and assistant text if supported;
   - model-generated tool call translated into canonical capability form, not executed;
   - live inference events and correlated terminal response reaching a real TS client over TCP;
   - cancellation and operational dashboard presentation.
   Report fixture tests, real-provider tests and actual visual observation separately. If Skynet is temporarily unavailable, complete other work and report the specific live test blocker.

5. **Close out.** Run full native tests and focused native protocol, production lifecycle, capability bridge, diagnostics, new inference widget and copy regression tests; build/package extension. Record actual counts and exit codes; pre-existing lint error in `src/extension/inference/errors.ts` and existing test harness timeouts/path failures must not be hidden. Document provider interface, event/result vocabulary, lifecycle, configuration, actual verification, operator instructions and limitations in `docs/native-engine/Assignment_09_Inference_Integration.md` and update build/test docs as appropriate. Commit and push `feature/native-engine` using Bash and Moriarty's configured Git identity and credentials. No persistent Git identity changes. Stop for operator review.

## 5. Architecture and scope guardrails

- Read the governing native-engine specification and coding conventions from the repo, not the full historical chat. Use Allman style, camelCase identifiers, implementation namespaced state enums starting at 0x0100, and the required braced case body with break outside the brace. Each SM owns state transitions, deadlines and cleanup; the list processor gives every unfinished instance a turn. No second scheduler, centralized dependency manager or transition policy.
- Keep provider configuration, HTTP transport, SSE parsing, provider interpretation and model-specific tool syntax separated. Provider implementations are drivers. The canonical capability contract remains independent of model, transport and encoding.
- Use the existing common JSON boundary and libcurl; do not implement HTTP/TLS or port the TS inference engine wholesale. Blocking work must not stall unrelated state machines.
- Live NOW increments are distinct from coherent completed components for later WAS persistence. Inference parser produces completed invocations, never auto-executes them. Incomplete/malformed tool calls cannot execute. Stable request/component identity and terminal outcomes matter.
- Mission 10 owns full session persistence, context reconstruction, candidate-context optimization and session-preserving handoff. Mission 11 owns the agentic loop. Leave both unimplemented now. Do not remove legacy chat, inference or reranker, redesign Git or alter unrelated subsystems.
- Operator has authorized completion of the entire Mission 9, including its verification, documentation, commit and push, without intermediate approval for routine engineering decisions.

## 6. Avoid another context catastrophe

The prior model burned its entire extended context while repeating the same test and reasoning. Do not reconstruct that transcript. Read only relevant source ranges, prefer bounded terminal output, and keep concise evidence. Inspect existing TODOs once; reconcile them with actual implementation and test state instead of restarting. A failed test repeated without a code/configuration change or extra instrumentation does not provide fresh evidence. If a hypothesis fails, change diagnostic strategy. If blocked, report a specific reproducible blocker and the next useful action.

**Your first action after confirming the working tree is to fix or disprove the test-reader decoder lifetime hypothesis. Then complete Mission 9.**
