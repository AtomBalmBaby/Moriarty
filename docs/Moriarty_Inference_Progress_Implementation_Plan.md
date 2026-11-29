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

### Prefill status bar

Status: implemented and verified.

When provider progress has a known prefill percentage, the typing status line
renders that same text over a horizontal progress bar. The bar uses a subdued
theme-aware track and smooth width transitions driven only by existing
`promptProgress` snapshots.

The fill presentation is controlled by VS Code settings:

- `twinny.prefillProgressFillColor`
- `twinny.prefillProgressFillOpacity`

The settings reload live through VS Code configuration change events. They do
not require project config, polling or inference behavior changes.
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

## P0 packaged-extension regression investigation

Status: packaging and chat-progress rendering corrections implemented and source
gates verified. Final packaged activation is also recorded below.

### Runtime evidence

- The failed VSIX was `/home/stark/source/moriarty-inference/twinny-4.3.17.vsix`.
- It was 549,424,488 bytes and selected 40,093 files.
- The VSIX contained the untracked nested `twinny/` copy and many of that copy's
  dependencies, because `.vscodeignore` did not exclude `twinny/**`.
- The broken VSIX contained no root
  `extension/node_modules/better-sqlite3`, including no `package.json`,
  binding loader or Linux prebuild.
- The extension bundle externalizes `better-sqlite3` in `scripts/build.mjs` and
  imports it at module scope from `src/extension/todos/sqlite.ts`.
- Therefore, activation cannot reach normal initialization when the broken
  package is installed: module resolution for `better-sqlite3` fails before
  extension activation completes.
- A known-working Moriarty VSIX contained
  `extension/node_modules/better-sqlite3/prebuilds/linux-x64.node`.
- Terminal Node 24 loaded the repository's better-sqlite3 prebuild successfully
  and ran `select 1`, confirming the package binary itself is usable but not
  that it was part of the broken VSIX.
- The root repository's working state had no `build/Release/better_sqlite3.node`;
  this was an installation packaging issue, not an ELF/ABI defect in the source
  tree. The packaged prebuild is the intended runtime binary.

### Correction

- Exclude the untracked `twinny/**` source/dependency copy from VSIX packaging.
- Reinclude the root `node_modules/better-sqlite3/**` package explicitly after
  the broad `node_modules/**` exclusion.
- Keep prebuilds and binding loader in the package.
- Do not change `better-sqlite3` version or lockfile as part of this fix.
- Added activation entry/completion/failure logging around the complete
  activation function so packaged activation exceptions are diagnosable.

### Terminal package command regression

The terminal command `npx vsce package --no-dependencies` produced a 491-file
VSIX with no `node_modules/better-sqlite3` package. It was a packaging command
error, not an inference, SQLite ABI or source/database issue.

Use `npm run vscode:package` instead. It builds the extension and runs normal
VSCE packaging without `--no-dependencies`, so runtime packages are included.

### Confirmed resolution

- Root cause: the broken VSIX omitted root
  `extension/node_modules/better-sqlite3`; the bundle externalizes
  `better-sqlite3`, and `src/extension/todos/sqlite.ts` imports it at module
  scope. The untracked nested `twinny/` copy was also selected into the package.
- Correction: exclude `twinny/**` and explicitly reinclude
  `node_modules/better-sqlite3/**` in `.vscodeignore`.
- The rebuilt VSIX is 149.15 MB and contains 972 files. It contains
  `extension/node_modules/better-sqlite3/prebuilds/linux-x64.node` and no
  nested `twinny/node_modules` copy.
- The corrected package's better-sqlite3 loaded successfully under terminal
  Node 24 and under the isolated installed package probe.
- In isolated VSCodium 1.143.17232 with the corrected package:
  - VSCodium remained running normally.
  - The Moriarty webview iframe was present at
    `extensionId=rjmacarthy.twinny`.
  - The inner webview rendered with TODO state and
    `Ask Moriarty anything`, `Choose a provider`, and no loading-only state.
  - A fresh scratch `.twinny/project.sqlite` initialized at schema version 21.
  - Reload Window was issued; the detached isolated shell ended and the same
    profile was relaunched. The post-relaunch webview showed the Moriarty
    activity entry, and the same package remained usable.
- Strata was not queried for inference and no inference request was submitted.

### Live Strata progress finding

A real modest prefill request to `http://localhost:8081/v1/chat/completions`
returned structured SSE `prompt_progress` payloads:

- first: `{"total":83356,"cache":70924,"processed":76556,"time_ms":22474}`
- next: `{"total":83356,"cache":70924,"processed":79116,"time_ms":33991}`
- then a provider counter reset:
  `{"total":6052,"cache":0,"processed":512,"time_ms":1734}`
- subsequent updates advanced to `5632`, `6144`, `6656`, `...`, `5632`

The original implementation only watched visible output or SDK chunks. It did
not preserve Strata's top-level `prompt_progress` field when OpenAI-compatible
providers used the SDK stream.

The root fix targets llama.cpp and Strata-like local OpenAI-compatible endpoints
by port/label/hostname, routes those streams through the raw SSE parser,
normalizes `prompt_progress`, emits typed progress snapshots to the chat
webview, and accepts legitimate counter resets while rejecting stale samples.

### Direct chat prompt-progress bridge

Status: implemented and verified.

The direct `ChatGeneration.generate()` path streamed Strata
`prompt_progress` chunks but did not construct and emit an
`InferenceProgressTracker` snapshot. The tool-loop path did so, which allowed
terminal/log counters to advance while the chat status stayed at reasoning or
generating.

The direct path now:

- creates a request/provider/model-correlated progress tracker;
- applies structured prompt counters on each `promptProgress` chunk;
- records reasoning, response and tool-call fallback activity;
- emits only changed typed snapshots through `twinny-inference-progress`;
- emits terminal completed/cancelled/failed snapshots.

A focused test proves a direct Strata-style 512/11877 prompt sample produces a
`prefilling` snapshot and then a `completed` snapshot.

### Prefill ETA and processing-rate stability

Status: implemented and verified.

The ETA no longer derives a rate from the entire provider-elapsed cumulative
average. It uses each provider interval's effective processed-token delta and
time delta, with provider counter resets starting a new interval baseline.

ETA formatting now uses:

- seconds below one minute;
- minutes and remaining seconds below one hour;
- hours and remaining minutes for longer estimates.

Near-completion remaining work therefore decreases instead of a cumulative
rate changing in a way that makes ETA grow upward.

### Subsequent tool-loop prompt rounds

Status: implemented and verified.

The tool loop now keeps one progress tracker for the whole turn but resets it
at every new model/request step. This gives ingestion between reasoning and tool
calls a fresh `connecting` state followed by request-specific `prefilling`
samples instead of treating only the turn's first request as the progress source.

The tracker exposes `beginRequest(requestIdentity)`, clears previous counters,
telemetry, rate, tool and reasoning state, and starts the new request's
confirmed-progress clock.

### Prefill status bar

The prefill status is now a horizontal 18 px bar inside the existing typing
line. It uses the existing provider telemetry percentage for smooth CSS width
transitions and overlays the existing prefill text above the fill. The track
is theme-aware and subdued, and the text keeps contrast with a subtle text
shadow.

Fill presentation is configured through VS Code `settings.json`:

- `twinny.prefillProgressFillColor`
- `twinny.prefillProgressFillOpacity`

The settings default to
`var(--vscode-progressBar-background)` and `0.32`, update without a reload,
and do not alter inference behavior or polling.

### Chat window rendering fix

The host bridge was receiving and logging progress snapshots, but the chat
typing activity was memoized without `inferenceProgress` as a dependency.
React therefore kept the previous `"Generating"` activity object even though
new provider snapshots arrived.

The fix removes that stale memo boundary and rebuilds `typingActivity` on
every inference-progress state update. The prefill/status text is also
centralized in `src/common/inference-progress.ts`, with cache-aware
percentages, known counters, rates and ETA kept in the shared formatter.

### First-character reasoning-to-commentary preservation

Status: implemented and verified.

The raw SSE parser and tool/direct-generation accumulators preserve
`reasoning_content` and `content` separately. The loss occurred at
presentation/state boundaries that trimmed live or saved text and at
reply-row placement offsets that could place the first content piece after
the reasoning round rather than at the exact current text boundary.

The fix removes leading/trailing trimming from live and saved assistant text
pieces, keeps reasoning round offsets clamped to the actual visible text
length, and proves fragmented `"N"`/`"ow..."` commentary reconstructs exactly
in direct generation, tool-loop, reply-row and DOM rendering tests.

### First-character reasoning-to-commentary preservation

Status: implemented and verified.

The live/direct completion path no longer strips leading whitespace with
`trimStart()`. Saved/live reply text splitting no longer trims text pieces
before rendering, and legacy `<thinking>/<thinking>` extraction leaves the
answer text without a second trim. Tool-loop final prose now preserves the
streamed text boundary while call-markup handling remains unchanged.

Regression coverage proves `"N"` followed by `"ow..."` across reasoning-to-
commentary fragments reconstructs `"Now..."` exactly in both the accumulator
and live DOM.

The stale React memo was not in the host bridge or provider parser. It was the
webview's own `typingActivity` memo, which omitted `inferenceProgress` from
its dependencies. Removing that memo and rebuilding the typing activity on
progress updates makes the host snapshot reach `TypingIndicator.phaseOf()`
and render the shared prefill status in the chat window.

### Chat composer reasoning selector

Status: implemented and verified.

The reasoning effort control was originally rendered with the webview toolkit
dropdown, which gave it different height, border and chevron behavior from the
custom chat agent selector in the same toolbar.

The fix replaces the reasoning effort dropdown with the same compact button
and menu pattern used by the agent selector:

- shared `agentSelect` visual border, height and typography
- a 108 px reasoning control width
- `aria-haspopup`, `aria-expanded`, `aria-controls` and radio-menu semantics
- Arrow/Home/End/Escape keyboard navigation
- outside-pointer and tab dismissal
- provider-specific effort options and Auto state remain unchanged

The focused compiled-webview regression passed 22/22 tests, including the new
reasoning-selector assertion. The final VSIX was rebuilt and force-installed
as `rjmacarthy.twinny@4.3.17`.

- Final reasoning-selector VSIX:
  `/home/stark/source/moriarty-inference/twinny-4.3.17.vsix`
- SHA-256:
  `b2805d05cab2a8e9ca01b2f0e3be7a6e0f831eb5c9d75cf214256af743c61d78`

The Agent settings gear was also moved out of the agent picker and placed
directly after the reasoning effort selector in the bottom-left composer
toolbar. It retains the existing settings behavior and closes open agent/reasoning
menus before opening Agent settings.

### Compact live activity transcript

Status: implemented and verified.

The live reasoning/tool transcript had redundant spacing at several nested
levels:

- live pending rows used 8 px bottom padding per part
- live tool steps used an extra 8 px context margin
- tool panels used 10 px bottom margin
- reasoning sections used 12 px bottom margin
- pending activity used 12 px top and 14 px bottom padding

The fix reduces those layers to 2 px/6 px spacing, removes the live tool
context wrapper, keeps 20 px single-line row heights, and preserves open/detail
spacing for expanded tool output and reasoning text.

### Activity row chevron and boundary alignment

Status: implemented and verified.

Tool rows now use the same disclosure chevron as reasoning rows:

- collapsed: right chevron
- expanded: down chevron
- no up-chevron variant

The tool panel and reasoning section boundaries have zero bottom margin, so
consecutive tool and thinking rows are flush without an extra row gap.

### Dense saved activity rows

Status: implemented and verified.

Saved reasoning/tool parts are separate chat rows, so the final layout fix
adds an explicit `activityRow` class to those two part types. The class removes
saved-row margins and vertical padding, while reasoning and tool headers use
16 px heights and line heights.

Live pending activity parts now also use zero bottom padding.

### Adjacent activity row density

Status: implemented and verified.

Adjacent saved and live reasoning/tool parts now overlap by 10 px to eliminate
the remaining gap between tool results and the following thought row. Shared
reasoning/tool headers use 12 px heights and line heights.

### Continuous activity left rail

Status: implemented and verified.

Separate reasoning/tool `border-left` segments were replaced with a shared
pseudo-rail for each activity row. Adjacent saved and live reasoning/tool rows
therefore share one continuous vertical line.

Each rail pseudo-element now extends 12 px above and below its row. This
overlap bridges gaps introduced by Virtuoso row wrappers and the reply/round
layout, so the left line remains continuous even when hidden wrapper spacing
changes.

The rail itself is positioned at the same horizontal column in saved and live
activity: 18 px inside saved activity rows and the equivalent
`pad + gutter + 4px` live value. Thinking headers and tool/checkmark row content
keep their existing horizontal positions.

All transcript disclosure chevrons are anchored to fixed right-edge slots:

- Tool rows use a 16 px `chevronSlot` as the final grid column.
- Reasoning headers place the chevron 16 px from the right edge.
- Task and reply-change disclosures use right-anchored chevron classes.

Thought/reasoning copy is positioned 16 px left of the fixed right-edge
chevron, reserving a distinct copy slot so copy and disclosure controls never
overlap.

Tool-call summaries no longer use a fixed 66 px action reservation or single-line
ellipsis. The action column is 44 px, large enough for copy plus one terminal
or stop action, while the chevron remains in a 16 px final column. Summaries
wrap and preserve the complete text in a native hover tooltip.

### Transcript copy and action presentation

Status: implemented and verified.

The transcript now uses one reusable copy button that writes complete underlying
text and briefly changes to a checkmark. Copy clicks stop propagation and do not
toggle disclosure rows.

- User and assistant messages have individual copy actions.
- Reasoning rounds and legacy thinking blocks have individual copy actions.
- Tool-call rows copy their command or complete arguments; failed calls copy
  their summary and output.
- Expanded tool input, code, diff, live output, plain output, and waiting
  command sections have individual copy actions.
- Unverified error banners and "said" tool rows have copy actions.
- Tool terminal/copy/stop actions sit left of the rightmost tool chevron.
- Reasoning, task, reply-change, workspace, and tool disclosure chevrons are
  right-aligned.
- Message, reasoning, tool, code, error, and expanded-detail actions reserve
  layout space but remain hidden until their own row is hovered or keyboard
  focused.

- Final copy/action VSIX:
  `/home/stark/source/moriarty-inference/twinny-4.3.17.vsix`
- SHA-256:
  `1be93e405ec92caf1f5b1e86409b8e6703e34107837d68ba8931d20710840da8`

The final copy correction adds a complete tool-detail copy containing the tool
name, status, summary, full arguments, full output, command and observation.
Tool output sections also have output-specific copy buttons. Copy/checkmark
visibility now follows pointer hover or keyboard focus-visible state, clears on
mouse leave or blur, and nested detail hover cannot reveal parent-row actions.

### Inference UI log de-duplication

Status: implemented and verified.

Repeated unchanged inference snapshots no longer emit or write normal output-log
entries. The tool loop emits UI snapshots only when its provider-independent
progress signature changes.

- Normal narration no longer contains per-chunk `Chat inference UI` or
  `Chat inference progress` `info` lines.
- Changed UI snapshots use `logger.trace`.
- Detailed prefill/UI snapshots use `diagnosticEvent("transport", ...)`.
- Transport diagnostics remain gated by `twinny.debug.transport`.

### Final verification

- `npm run build-tests`: passed.
- `npm run lint`: passed.
- `npm run build`: passed.
- Focused inference progress suite: 24/24 passed.
- Tool-loop/composer-operation/operation-lifecycle suites: 159/159 passed.
- `git diff --check`: passed.
- `npm run vscode:package`: passed and rebuilt the force-installable VSIX.
- The VSIX includes the Linux x64 `better-sqlite3` prebuild and binding loader.
- `code --install-extension ... --force`: installed
  `rjmacarthy.twinny@4.3.17`.
- Microsoft VS Code 1.148.0 logged `Twinny deactivated` and
  `Twinny activation completed`, and the activated extension reported ready
  with the llama.cpp provider at `localhost:8081/v1`.
- No `better-sqlite3` or `Cannot find module` activation error appeared in the
  post-install window logs.
- `npm run test:sqlite` was attempted but the standalone runner also launched
  unrelated Git push recovery tests. Those tests currently fail because the
  host Git safety policy rejects temporary bare repositories
  (`safe.bareRepository is 'explicit'`); this is separate from the SQLite and
  inference progress fixes.

### VSCodium versus VS Code

The packaged activation result is verified in both VSCodium and Microsoft
VS Code 1.148.0.

In a disposable Microsoft VS Code profile using the real
`~/.vscode/extensions` directory:

- The corrected VSIX contained the root Linux x64 better-sqlite3 prebuild.
- Workspace trust activated the extension.
- Twinny logged `Twinny activation entered`, `Twinny activation completed`,
  provider discovery, ready status and the webview view registered.
- The real VS Code webview rendered
  `Ask Moriarty anything`, TODO state and provider setup with no loading-only
  state.
- The real host reload kept the workbench/CDP endpoint and the Twinny activation
  remained healthy; the post-reload view registered successfully.

The observed VS Code failure was the old VSIX missing root
`better-sqlite3`; it was not a VS Code-only SQLite ABI problem.

### `/home/stark/source/twinny` workspace

The workspace at `/home/stark/source/twinny` is not corrupt or incompatible:

- `/home/stark/source` is in the trusted folder list.
- `.twinny/project.sqlite` is 90.2 MB and passed
  `pragma quick_check` with `quick_check=ok`.
- Its `user_version` is 21 and the expected TODO/evidence tables exist.
- A real VS Code 1.148 host opened `/home/stark/source/twinny`, activated
  Twinny, resolved the sidebar webview and completed provider initialization.
- The workspace appeared as an ordinary folder because a reload of the
  extension host, not a database migration or workspace change, was needed
  after the force-installed VSIX replaced the broken package.

### Clean VS Code package

The temporary activation-diagnostic command was removed from the public
command manifest. The final progress package is:

- `/home/stark/source/moriarty-inference/twinny-4.3.17.vsix`
- SHA-256:
  `122d462df63a509a7ba87ba524c180559c5f2a76db911413ecda285344871f88`

The clean package was force-installed into the primary VS Code profile. It
contains the root Linux x64 better-sqlite3 prebuild and no nested
`twinny/node_modules` copy.

### Experimental reasoning-interruption Strata prefix pin

Source-backed cache investigation found that ordinary tool-loop continuations
preserve the original assistant/tool-result history, but cooperative reasoning
interruption rewrites the continuation with a synthetic assistant reasoning
message and synthetic user status prompt. Strata's exact leading-token slot
matching cannot reuse the original 287K prefix when that rendered suffix differs.

Moriarty now carries a typed, internal `strataPrefix: { messages: K }` field on
chat requests created by the experimental interruption path:

- The tool loop records the outgoing message count of the original first request
  and attaches that boundary only to the synthetic continuation request.
- Direct generation resolves the original outgoing message count through the
  provider adapter, including the compatibility system message that it adds.
- The Fluency/HTTP adapter serializes `strata_prefix: { messages: K }` only for
  detected Strata endpoints. It does not affect unrelated providers or ordinary
  tool-loop continuations.
- Existing accumulated reasoning, configurable interruption prompt, automatic
  continuation and interruption telemetry remain unchanged.

The mocked-stream and request-construction tests verify that the first request
has no prefix marker, the synthetic continuation has the original boundary,
and the wire body contains `strata_prefix` for a Strata-style provider only.

### Repeated prefill rounds within one chat turn

Prompt telemetry now emits a prefilling snapshot immediately after it is
accepted, before the same SSE chunk can change the tracker to reasoning,
response or tool-call activity. This applies to both the tool loop and direct
generation. Each later tool-loop request calls `beginRequest` and emits a
request-specific snapshot, so inter-tool ingestion is not represented only by
the first request in the turn.

The webview preserves the inference snapshot for a repeated `loading` event
with the same operation ID. A new operation still clears the old snapshot, and
the host resets progress deduplication at model-turn loading boundaries.
