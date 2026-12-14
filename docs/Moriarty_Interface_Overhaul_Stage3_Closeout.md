# Moriarty Interface Overhaul - Stage 3 Closeout

Status: complete, maintainer accepted
Branch: `interface-overhaul`
Implementation: uncommitted

## Completed

- Added a host-side deterministic synthetic workload generator with recorded generation parameters and a seed.
- Added ordinary, reasoning, progress, tool payload and adversarial scenario presets.
- Reused the existing replay fixture and production row/projection path; no separate synthetic renderer was introduced.
- Added synthetic recording metadata and `synthetic` source identity across generation, replay, import and export.
- Added Synthetic-mode import routing and generation-parameter preservation across export/import.
- Added recorded-timing and interruptible maximum-throughput playback controls.
- Added basic event-journal diagnostics for sequence, identity, lifecycle, payload size and complete sanitized payload inspection.
- Added an isolated Synthetic mode to the UI Lab with a persistent green Matrix-inspired border and explicit mode label.
- Added synthetic generation controls, clearing, fixture selection, playback, clipboard export and native export.
- Raised Agent Bench recording validation capacity to 10,000 events and 50 MB for Stage 3 adversarial fixtures.
- Kept synthetic state separate from live replay capture and the live/historical stores.

## Isolation

Synthetic generation is implemented in the extension-host generator. It is not connected to chat completion, tool dispatch, approval, terminal, file-edit, evidence, notification or conversation-storage handlers.

Synthetic replay imports and fixtures use source `synthetic` and are isolated from `_replayEvents`, live observation persistence and live replay export. Clearing synthetic fixtures removes only the synthetic fixture/package maps.

Synthetic and genuine identities remain distinguishable after export/import:

- exported synthetic packages set `metadata.source: "synthetic"`;
- synthetic fixture source remains `synthetic`;
- imported synthetic packages are installed only in the imported fixture map and remain separate from live replay.

## Representative workloads

The scenario catalog is configurable by seed, event count, profile, payload bytes, tool count, TODO depth, nested depth, large payload count, malformed JSON count, cumulative updates and repetitive updates.

Representative presets:

- ordinary: short conversation and lifecycle workload;
- reasoning: cumulative reasoning stream;
- progress: high-frequency inference progress;
- tools: large tool inventory and nested/2 MB payloads;
- adversarial: 10,000 events with overlapping tool, progress, TODO and payload activity.

For `adversarial`, individual 2 MB tool responses are retained. Malformed JSON and ABE-labelled content are represented as inert payload strings. No payload is passed to command or file APIs.

## Measurements

The generator reports:

- event count;
- payload bytes;
- generation milliseconds;
- seed;
- retained event count;
- delta/checkpoint/count metadata.

The existing Agent Bench metrics retain filtered/unfiltered replay payload bytes and host heap-used estimates where Node exposes them.

Measured by available infrastructure:

- deterministic 10,000-event generation;
- seed-identical event identity, sequence and timing;
- payload presence at 2 MB;
- live replay remains uncontaminated after synthetic import;
- standalone isolation and portability;
- VS Code UI Lab opening independently.

Unavailable or not yet captured at Stage 3:

- browser DOM node count;
- webview layout and long-task costs;
- browser heap growth;
- exact frame/scroll responsiveness;
- manual viewport stability;
- replay timing drift against browser monotonic time;
- resource recovery after clearing from a real Electron renderer.

These remain Stage 4 measurement work. Existing host heap and replay payload metrics are estimates or best-effort host values, not browser geometry measurements.

## Reproduction

Focused standalone verification:

```bash
cd /home/stark/source/moriarty-three
npm run test:sqlite -- --file=ui-lab
```

Targeted UI Lab integration:

```bash
cd /home/stark/source/moriarty-three
npm test -- --file=ui-lab
```

Build and lint:

```bash
npm run build
npm run lint
```

To reproduce an adversarial workload in the UI:

1. Open `Moriarty UI Lab`.
2. Select `Synthetic`.
3. Select `10,000-event adversarial`.
4. Retain the generated seed or enter a seed explicitly.
5. Select `Generate`.
6. Use reset, play, pause, step and seek controls.
7. Export or copy the synthetic recording to inspect portable metadata.

Seed and all dimensions are retained in the recording package metadata as implementation data in the synthetic fixture title/package identity. Future machine-readable generation parameters should remain in the package/fixture metadata before package format evolution.

## Verification

- `npm run build`: passed.
- `npm run lint`: passed with 65 existing/new lint warnings and no errors.
- Final focused standalone UI Lab: 30 passing, 0 failing.
- Final targeted VS Code UI Lab integration: 3 passing, 0 failing.
- Deterministic same-config generation test: passed.
- 10,000-event stress test: passed.
- 2 MB payload test: passed.
- malformed JSON and ABE-labelled content test: passed.
- synthetic/live import isolation test: passed.

## Maintainer correction verification

- Synthetic export/import round-trip: synthetic source and generation metadata are retained.
- Synthetic recordings imported through the ordinary Replay interface are routed to the Synthetic interface and Synthetic fixture list.
- The replay fidelity readout identifies generated and imported synthetic fixtures as `SYNTHETIC - ISOLATED`, not History.
- Synthetic-mode native import uses the same host import package path and no live dispatch path.
- Maximum-throughput playback advances one event per asynchronous timer turn; it does not jump directly to the final state.
- Recorded-timing playback remains available alongside Maximum Throughput.
- Maximum-throughput playback remains pause/stop interruptible.
- Recorded-timing playback speed is logarithmic from 0.001x to 1024x, with accurate tick positions.
- The playback slider is disabled in Maximum Throughput mode, where it is intentionally irrelevant.
- Journal diagnostics identify sequence, event type, operation or stream identity, lifecycle, concise payload summary and human-readable payload size.
- Largest-payload ordering and complete sanitized payload inspection are available for ordinary and 10,000-event fixtures.
- Event payload size is distinguished from the recording package metadata and reconstructed stream size.
- Final focused standalone suite: 30 passing, 0 failing.
- Final targeted VS Code UI Lab integration: 3 passing, 0 failing.

## Repetitive/cumulative investigation

The implementation intentionally uses the existing replay projection rather than redesigning presentation. The adversarial fixture generates both cumulative reasoning delta updates and repetitive progress events to measure:

- cumulative suffix growth;
- repetitive event volume;
- resulting projected state growth;
- replay timing and timeline progression;

No virtualized or alternate renderer was added. Stage 4 must determine whether the existing React DOM and replay projection meet the resulting budgets.

## Outstanding manual verification

The maintainer accepted the Stage 3 manual playback and placement results. A sustained playback run was observed for approximately 10 minutes and replay remained functional. Green synthetic and yellow-black replay borders were visually distinguished and accepted.

- visual acceptance of the green synthetic border in the VS Code webview;
- Electron DOM/memory/layout and scroll measurements;
- real replay timing accuracy at 0.25x/1x/4x;
- manual clearing and reload resource recovery;
- visual comparison between synthetic and replay/hazard styling;
- long-running sustained adversarial playback in an Electron host.

## Alternate host placement

- `moriarty.playground.position` defaults to `panel` and supports `panel` and `editor`.
- The lower-panel placement uses a native VS Code `WebviewView`; editor placement reuses the same Agent Bench webview implementation in a `WebviewPanel`.
- The placement toolbar button persists the selection and responds to configuration changes.
- One host bridge and one live-observation subscription are active at a time during relocation.
- Live capture, fixture services and synthetic fixtures remain in host-side services across webview recreation.
- Presentation state is retained in VS Code global state and webview local storage: mode, fixture selection, replay position, paused state, speed, filters, synthetic parameters and inspection state.
- Closing or hiding the Bench does not dispose live observation or production chat state.
- Native panel resizing and maximization remain available.

Host API limitation: VS Code does not provide a native in-place webview transplant operation. Relocation intentionally disposes the old active bridge and creates the other native host, while host services and persisted view state remain authoritative.

### Alternate placement correction

- Move actions wait for host relocation to complete before confirming the button state.
- Panel-to-editor relocation closes the lower panel and creates the existing editor-tab webview host.
- Editor-to-panel relocation rehydrates the retained lower-panel webview and attaches a fresh bridge before focusing the panel.
- The active bridge is replaced rather than duplicated during relocation.
- Native panel relocation rehydrates the retained WebviewView HTML and bridge before revealing it.
- Panel/container reveal commands include `moriarty.agentBench.focus` and `workbench.view.extension.moriarty-agent-bench` fallback.

## Stage 4 implications

- The recording and replay identity contract is now broad enough for synthetic/live separation.
- Synthetic workload generation produces same-event replay records rather than a mock-only rendering path.
- Adversarial fixtures and 10,000-event limits are ready for Stage 4 browser comparison.
- Stage 4 must retain the existing projection and isolate host execution.
- No framework or virtualization decision was made in this stage.
