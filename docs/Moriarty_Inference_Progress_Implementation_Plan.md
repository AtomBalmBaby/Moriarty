# Moriarty Inference Progress Implementation Plan

## Status

Implementation in progress. This document is the running record for the
`feature/inference-progress` assignment.

## Stage 0 - Baseline and Architecture

### Repository

- Working repository: `/home/stark/source/moriarty-inference`
- Branch: `feature/inference-progress`
- HEAD: `f698c7ce58c06755f29e3a8426ef66b9d7a0bc2d`
- Independent clone: the clone's `origin` points to
  `/home/stark/source/twinny`, which is not the working tree being changed.
- Baseline working tree: only `twinny/` was untracked. It is a separate copy
  inside the clone and will not be modified.

### Applicable instructions

No repository-root `AGENTS.md` or `.github/copilot-instructions.md` was found.
The nested untracked `twinny/.github/copilot-instructions.md` is outside the
implementation clone's tracked source and was not used as Moriarty instruction.

### Baseline gates

- Dependencies initially missing.
- `npm ci` on Node 24 failed for `better-sqlite3` native build tooling.
- Node 20 and Node 22 also reached the environment's old global `node-gyp`
  rather than the modern npm toolchain, so native dependencies could not be
  rebuilt in this environment.
- A dependency restore with `npm ci --ignore-scripts` succeeded under Node 22.
- Baseline `npm run lint`: passed.
- Baseline `npm run build`: passed.
- Baseline `npm run build-tests`: failed with TS5055 because the untracked
  nested `twinny/` copy is included by the root TypeScript config and both
  copies emit into overlapping output paths.
- Standalone tests were not a valid baseline result until dependencies and
  TypeScript output isolation were restored.
- The root `tsconfig.json` now excludes the separate untracked `twinny/`
  comparison copy, removing the TS5055 baseline contamination.
- After dependency restoration and TypeScript isolation, baseline/later gates
  are recorded below.

### Architecture findings

- Chat inference runs through `src/extension/tools/loop.ts`, which owns
  provider calls, tool turns, cancellation and output/host limits.
- Provider HTTP/SSE processing is in `src/extension/inference/adapters`,
  including OpenAI-compatible streaming in `fluency.ts` and shared JSON/SSE
  parsing in `json-stream.ts`.
- Provider adapters expose text, reasoning, usage and tool calls through
  `ChatChunk`; no independent inference-progress state exists yet.
- The existing watchdog in `GenerationMonitor` resets on every received chunk,
  not only confirmed computational progress.
- Chat status is currently a generic elapsed `Generating`/`Thinking` label
  in `src/webview/typing-indicator.tsx`.
- Pause/Stop/Continue operate through `OperationLifecycle`,
  `ChatGeneration`, chat message metadata and `composer-operation.ts`.

## Stage 1 - Strata telemetry

Status: investigated and implemented where request-specific streaming telemetry exists.

### Verified running HTTP endpoints

The server at `http://localhost:8081` answered:

- `/metrics`
- `/props`
- `/status`
- `/slots`
- `/health`
- `/v1/status`
- `/v1/telemetry`
- `/v1/models`

No destructive inference, unload or configuration request was sent.

### Verified structured fields

- `/props` reports `model_alias`, context size and slot count.
- `/status` reports the live phase, prompt token count, generated token count,
  maximum tokens, thinking budget and optional tool name.
- `/metrics.live` reports phase, prompt count, `prompt_read`,
  `prompt_total`, generated count, answer/prefill rates, reused prompt tokens
  and elapsed time.
- `/slots` reports slot ID, processing state and `n_prompt_tokens`.
- `/v1/telemetry.work.requests` reports redacted request identity, state,
  queued/admitted time, prompt tokens, slot/group/replica identity,
  generated count and prompt-read count. It is correlated with live slot rows
  when the server exposes the slot mapping.
- `/v1/telemetry.recent` reports completed request identity, finish state,
  prompt/output totals, prompt timing and decode timing.
- `/v1/status.last_timings` reports cache, prompt and decode counters.
- Strata's OpenAI-compatible streaming implementation accepts
  `return_progress: true` and emits `prompt_progress` on prefill PP events:
  `{"total":...,"cache":...,"processed":...,"time_ms":...}`.
- Cached prompt semantics are explicitly part of Strata's contract:
  `cache` is the reused prefix and meaningful progress is
  `(processed-cache)/(total-cache)`; the raw counters remain available.

### Correlation

The direct SSE `prompt_progress` event belongs to Moriarty's own HTTP stream,
so it is reliable request-specific progress and is not attributed by polling
global metrics. `/v1/telemetry` request/slot rows provide stronger provider-side
identity and status, but Moriarty's Moriarty-side request ID is not sent back
to Strata, so those global/per-slot snapshots cannot be safely joined to a
Moriarty request as a source of computational progress.

Moriarty does not implement polling for this feature; direct SSE progress is
the only provider-side progress source it consumes. This avoids accidental
cross-request attribution.

### Missing or not verified fields

The live endpoint payloads do not expose reliable provider counts for:

- reasoning tokens (no dedicated live reasoning-token counter),
- tool-call tokens,
- request-specific provider request identity inside Moriarty's SSE event,
- guaranteed request-specific counters under batch serving,
- provider completion/cancellation state in the stream itself beyond normal
  chunk finish or a disconnected/failed HTTP response.

The existing `/metrics` and `/status` values are useful for status, but some
are global/live-engine values or not sufficient to distinguish concurrent
requests. Moriarty therefore treats them as unavailable for its watchdog.

### Minimal future Strata contract

For full batch and concurrent-provider integration, Strata should expose a
bounded request-specific telemetry object on `/v1/telemetry`, or echo Moriarty's
`trace.requestId` as a provider request ID, including:

- Moriarty/provider request ID correlation,
- slot ID,
- phase,
- prompt total/processed/cached counters,
- reasoning/generated/tool-call token counters,
- processing rate,
- last provider counter update,
- completion/cancellation/failure state.

## Stage 2 - Progress architecture

Status: implemented.

- Added `InferenceProgressTracker` and typed phase/counter/health snapshots in
  `src/extension/inference/progress.ts`.
- Added provider-neutral fields for identity, phase, prompt/cached/reasoning/
  output/tool counters, rate, progress communication timestamps, telemetry
  availability/freshness and completion state.
- Unknown counters remain `undefined`; zero is never substituted for unknown.
- Added monotonic-time tracking with injected fake clocks for tests.
- Strata-compatible chat streaming now requests `return_progress: true`.
- OpenAI-compatible SSE parsing preserves
  `prompt_progress: { total, cache, processed, time_ms }` as a typed
  `ChatChunk.promptProgress`.
- Prompt, cache and total counters are validated; decreases and stale
  `time_ms` samples are ignored as out of order.
- Prompt counter samples, actual reasoning/content/tool-call activity and usage
  counters are handled separately.

## Stage 3 - Progress watchdog

Status: implemented.

- Replaced chunk inactivity with confirmed-progress inactivity.
- Direct advancing prompt counters reset the watchdog.
- Repeated identical counters do not reset it.
- Actual newly received reasoning, response content and tool-call activity reset
  the streaming fallback. Empty chunks and keepalives do not.
- Successful HTTP responses and communication-only samples do not reset it.
- Telemetry polling or provider communication failure is not treated as
  model cancellation.
- Telemetry from another tracker/request cannot reset this request.
- Phase transitions and usage counters confirm or advance progress.
- Explicit user cancellation remains separate and immediate.
- `GenerationMonitor` uses a 1-second periodic check and elapsed monotonic
  comparisons; no single large JavaScript deadline timer is installed.

## Stage 4 - Configuration

Status: implemented.

- Removed `maximum: 7200` from both chat inference timeout settings.
- Removed `maximum: 1000000` from the chat max-output-token setting.
- Runtime normalization no longer clamps positive values to 7200 or 1M.
- `0` remains disabled for duration and inactivity limits.
- Positive safe integers are retained.
- Negative, fractional or non-finite timeout/output values fall back to their
  documented defaults rather than silently clamping.
- No-progress and duration are stored as seconds and checked periodically,
  avoiding JavaScript's single-timer overflow range.
- Effective timeout and output configuration is logged at each inference
  initiation.
- Configuration is read through the existing request callback, so subsequent
  requests observe settings without an extension-host restart.

## Stage 5 - Chat status UI

Status: implemented.

- Added a live inference-progress event and chat activity state.
- The typing status now displays provider phase:
  prefill percentage/counters/rate/ETA, thinking, response generation,
  tool-call name and unavailable telemetry.
- Prefill percentage applies cached reuse according to Strata's
  `(processed-cache)/(total-cache)` semantics.
- Unknown counters do not produce invented percentages.
- ETA is presented as estimated and only shown with a positive known rate and
  remaining work.
- Elapsed time remains secondary.
- The existing task and verification status fragments remain present.
- Long status text uses the existing flex-wrap chat status layout.

## Stage 6 - Continue/recovery

Status: implemented.

- Host watchdog/duration/output limits mark the operation interrupted and
  cancel the operation lifecycle, then report a paused terminal state.
- The reply is kept continuable with task metadata, preserving tool result
  state and conversation evidence.
- Live progress events carry the operation ID and are ignored after the
  operation terminal or if they belong to another operation.
- Continue already resumes paused reply metadata and adds no duplicate tool
  history; existing composer recovery logic remains intact.
- Persisted paused task metadata supports reload recovery without changing
  session/database schemas.

## Stage 7 - Tests

Status: implemented and verified.

- Added 21 fake-clock/direct-progress regression tests in
  `src/test/standalone/inference-progress.standalone.ts`.
- Verified 180/180 combined progress, tool-loop, Continue/composer-operation,
  and operation-lifecycle tests.
- Full standalone suite: 1360/1367 passed. The 7 failures are all
  `git-push-recovery.standalone.js` failures caused by the environment's
  `safe.bareRepository=explicit` policy rejecting temporary bare repositories;
  they are unrelated to inference progress.
- `npm run lint`: passed.
- `npm run build`: passed.
- `npm run build-tests`: passed.
- VS Code pretest (clean/build/lint/build-tests) passed; the VS Code Electron
  runner itself remained running without a completed test summary and was
  stopped after 8 minutes.

## Stage 8 - Commit and report

Status: implementation complete; commit pending final git review.

## Remaining limitations

- Live batch-prefill progress remains unavailable because Strata's
  `prompt_progress()` intentionally reports no global progress when batch mode
  is enabled.
- Moriarty does not poll `/v1/telemetry` continuously, because a global/live
  poll cannot safely identify a particular Moriarty request without a stable
  provider request ID join.
- Dedicated live reasoning-token and tool-call-token counters are not available
  in the currently verified Strata payload; actual streamed reasoning/content
  and tool-call activity remain usable fallback progress.
- `/metrics` and `/status` remain useful provider status sources but are not
  used as cross-request watchdog samples.
- Provider-side KV/prompt computation survival after cancellation is not
  assumed; continuation starts a new live inference request.

## Changed files

- `package.json`
- `tsconfig.json`
- `docs/Moriarty_Inference_Progress_Implementation_Plan.md`
- `src/common/constants/events.ts`
- `src/common/messaging/protocol.ts`
- `src/common/types.ts`
- `src/extension/chat/index.ts`
- `src/extension/inference/adapters/fim-dialects.ts`
- `src/extension/inference/adapters/fluency.ts`
- `src/extension/inference/index.ts`
- `src/extension/inference/progress.ts`
- `src/extension/inference/shield.ts`
- `src/extension/inference/types.ts`
- `src/extension/tools/loop.ts`
- `src/test/standalone/inference-progress.standalone.ts`
- `src/test/standalone/tool-loop.standalone.ts`
- `src/webview/chat.tsx`
- `src/webview/typing-indicator.tsx`

## Likely merge-conflict surfaces

- `src/extension/tools/loop.ts`: shared inference/tool-loop infrastructure.
- `src/extension/inference/adapters/fluency.ts`: provider stream parsing and
  request body construction.
- `src/extension/chat/index.ts`: chat host lifecycle and generation options.
- `src/webview/chat.tsx` and `typing-indicator.tsx`: live chat state and status.
- `src/common/constants/events.ts`, `src/common/messaging/protocol.ts` and
  `src/common/types.ts`: protocol field additions.
- `package.json` and `tsconfig.json`: configuration and build isolation.

Git integration changes should not overlap these surfaces except if an
independent agent modified the same inference/tool loop files.

## Recommended post-merge verification

1. Run `npm run build-tests`, `npm run lint`, `npm run build`.
2. Run progress, tool-loop, composer-operation and operation-lifecycle
   standalone suites.
3. Run the full standalone suite with Git's global `safe.bareRepository`
   policy adjusted only in an isolated test environment.
4. Exercise a live Strata chat with `return_progress` enabled and verify the
   status line advances during prefill.
5. Configure an inactivity timeout below a provider stall and verify a genuinely
   stalled request stops, while an advancing prefill does not.
6. Verify Continue appears immediately after watchdog/duration interruption,
   completed tool results remain, and late stream events do not alter the
   resumed operation.
