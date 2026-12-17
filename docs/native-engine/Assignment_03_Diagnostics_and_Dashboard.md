# Moriarty 0.2.0 Native Engine — Assignment 3 Implementation

**Assignment:** 3 — Live engine diagnostics and dashboard integration
**Author:** Moriarty Two (Jarvis)
**Branch:** `feature/native-engine`
**Baseline checkpoint:** `6697388496e55cc5b6760e6d4c723974f8b16810` (Assignments 2 and 2.1 accepted)
**Governing authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` Revision 1.1, §§10, 15.2, 19.6
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Prior documentation:** `docs/native-engine/Assignment_02_State_Machine_Infrastructure.md`

This assignment provides the first live visual representation of the native
engine through the existing Moriarty dashboard infrastructure: a reusable
native diagnostic subsystem, a minimal interim diagnostic transport, a new
canvas widget, and a sustained synthetic demonstration driven by the engine's
actual state machine infrastructure. The dashboard is a consumer of engine
information; it does not drive engine execution.

---

## 1. What is implemented

| Path | Role |
|---|---|
| `engine/include/moriarty/engine/diagnostic.h` | Diagnostic record contract, sink contract, publisher, recorder, diagnostic state machine |
| `engine/src/diagnostic.cpp` | Record serialization, JSON escaping, bounded publisher, bounded transition recorder |
| `engine/src/demo_state_machines.h/.cpp` | Per-implementation state naming and the sustained `demo::DemoSupervisor` |
| `engine/src/main.cpp` | Default synthetic demonstration plus `--diagnostics-demo` mode |
| `engine/tests/diagnostics_test.cpp` | Twelve named diagnostic and foundation-regression checks |
| `src/common/native-engine-diagnostics.ts` | Presentation-independent record contract, incremental parser, model and subscription |
| `src/extension/native-engine/native-engine-host.ts` | Interim transport: subprocess hosting and stdout diagnostic consumption |
| `src/webview/widgets/native-engine-diagnostics.tsx` | The dashboard widget (React, over the existing framework) |
| `src/webview/widget-renderers.tsx` | Renderer registration for the widget type id |
| `src/extension/ui-framework/widget-registry.ts` | Widget type registration through the existing registry |
| `src/extension/webview/canvas.ts`, `canvas-styles.ts` | Diagnostic watch/unwatch message bridge, state pushes, widget styling |
| `src/index.ts`, `src/common/constants/commands.ts`, `package.json` | Host construction, start/stop commands |

Nothing else was touched: no SQLite, no database notification, no TCP, no
general-purpose codec or invocation protocol, no functional capability bridge,
no inference integration, no NOW/WAS, no agentic loop, no canvas framework
replacement, no VS Code extension-host SIGILL investigation, no unrelated
TypeScript execution infrastructure. One compilation-scope correction was
required and is described in §8.

---

## 2. Native diagnostic subsystem

### 2.1 The diagnostic state machine

`diagnostics::EngineDiagnostics` is itself an independently registered state
machine, admitted to the engine's `StateMachineList` like any other instance.
It owns its states (`diagnostics:OBSERVE` in its own namespace) and its own
monotonic observation interval. Each execution opportunity checks the interval,
publishes at most one structured record when it has elapsed, and returns
promptly. It never advances, removes or modifies any observed instance, and it
handles the common system states: initialization enters observation,
`REINITIALIZING` discards the observation history, `ERROR` settles into
shutdown, and `SHUTDOWN` publishes a final record before finishing.

There is no centralized state transition controller and no mandatory synchronous
transition observer. The diagnostic facility consumes the Assignment 2.1
coherent snapshot infrastructure (`diagnosticSnapshot()` over `StateSnapshot`):
each record's instance entries pair a published state with its own entry time,
and elapsed time is derived monotonically from that entry time.

### 2.2 State naming per implementation

The common base now exposes `implementationName()` and `describeState()` as
virtual members. Implementation-specific numeric state values are not globally
unique — every implementation begins at `0x0100` — so names are resolved by the
instance's own implementation, never by the bare value. `InstanceDiagnostic`
carries both the implementation name and the resolved state name, and diagnostic
records carry them for every instance and transition.

### 2.3 Observation versus transition history

`DiagnosticRecorder::observe()` compares one published snapshot against the
previous observation and returns the transitions detected between them: an
empty `from` marks a first observation (admission), an empty `to` marks
retirement. The history is a bounded ring (`historyCapacity` = 256): when full
the oldest entry is dropped and counted, and the record reports both counts.

These are **periodic observations**, explicitly **not a complete transition
history**. Transitions occurring between two observations are not recorded.
The recorder never obstructs state machine progression: observation happens in
the diagnostic machine's own opportunity, under no collection or state lock
held across other machines' execution.

### 2.4 Delivered information

Every record describes: engine runtime identity (`id`, `build`, `pid`,
`uptimeMs`, `syntheticWorkload`), registered/active/retired counts, and per
instance: identity, implementation name, numeric state, human-readable state
name, elapsed time in the current state, and finished status. Lifecycle and
error information is visible through the resolved state names (`system:ERROR`,
`system:SHUTDOWN`, `system:FINISHED`) and the observed-transition history.

---

## 3. Diagnostic record contract

```json
{"type":"moriarty-diagnostic","version":1,"sequence":3,
 "engine":{"id":"moriarty-native-engine","build":"…","pid":3820486,"uptimeMs":550,"syntheticWorkload":true},
 "counts":{"registered":7,"active":7,"retired":5},
 "instances":[{"id":3,"implementation":"worker","state":258,"stateName":"worker:WAIT","elapsedMs":200,"finished":false}],
 "transitions":[{"id":3,"implementation":"worker","from":"worker:VALIDATE","to":"worker:WAIT"}],
 "transitionHistory":{"recorded":17,"dropped":0}}
```

Serialization uses standard C++ facilities with a common, tested JSON string
escaping mechanism (`escapeJsonString`: quotes, backslashes, named short forms,
`\u00XX` for all other control characters, UTF-8 passed through). No JSON
library is introduced; parser-specific types stay out of the data model.

### Buffering and delivery guarantees

- `DiagnosticPublisher::publish()` enqueues into bounded storage (default
  capacity 256) and returns promptly; a dedicated writer thread performs the
  actual standard-output writes outside the critical section.
- When storage is full the oldest record is dropped and counted. Diagnostic
  messages never accumulate without bound.
- A slow or blocked consumer stalls only the writer thread. Unrelated state
  machines progress normally; verified by `diagnostics_slow-consumer-isolation`
  and `diagnostics_bounded-diagnostic-buffering`.
- No synchronous output operation occurs inside any ordinary state machine
  execution body; the only work in a diagnostic body beyond enqueueing is the
  snapshot observation itself.
- The engine operates correctly with no connected consumer: the sink pointer
  may be null (verified by `diagnostics_diagnostics-without-consumer`).

---

## 4. Interim transport

The interim transport is framed standard output from the native development
executable: every diagnostic record is exactly one stdout line beginning with
the constant prefix `MORIARTY-DIAG `. Ordinary executable output lacks the
prefix, so structured diagnostic records are distinguished from log-style
messages without parsing human-oriented text.

The TypeScript side consumes it incrementally:

- `NativeDiagnosticStreamParser.feed()` accepts arbitrary chunks, splits on
  newlines, retains an incomplete trailing line (bounded: an oversized
  incomplete line is discarded and counted), classifies prefixed lines as
  records and unprefixed lines as ordinary output (bounded tail, default 64
  lines), counts malformed records instead of throwing, and retains only the
  latest valid record.
- `NativeEngineDiagnosticModel` holds connection state (`not-started`,
  `connected`, `disconnected`, `spawn-failed`), timestamps disconnection, and
  exposes a bounded subscription interface.
- `NativeEngineDiagnosticHost` spawns the executable as a subprocess, feeds
  stdout/stderr chunks into the parser as they arrive, marks disconnection on
  exit, and requests graceful shutdown through SIGTERM.

### Replacement path

The transport is isolated from the data contract: `DiagnosticSink` (native) and
the parser/model (TypeScript) sit above the framing convention. When the
production engine transport (TCP, common control contract, future codec)
exists, the interim publisher and host adapter are replaced by transport
implementations of the same contracts. The diagnostic records, the recorder,
the diagnostic state machine, the model and the widget require no redesign.
The future TCP transport, universal invocation protocol and general-purpose
codec were deliberately **not** implemented here.

### Presentation independence

`src/common/native-engine-diagnostics.ts` depends on neither React, VS Code
nor the canvas implementation. The widget component uses the existing React
framework, but the diagnostic data contract and subscription interface remain
valid when the canvas renderer is replaced or the dashboard is hosted outside
VS Code. Native diagnostic production knows nothing about any presentation.

---

## 5. Dashboard widget

- **Registration:** widget type `native-engine-diagnostics` ("Native Engine
  Diagnostics", category `Diagnostics`, kind `custom`) registered through the
  existing `UiFrameworkWidgetRegistry`, so it appears in the established canvas
  widget selection menu and supports existing canvas placement (`primary-sidebar`,
  `secondary-sidebar`, `editor-area`, `lower-panel`), sizing and layout
  facilities through `UiFrameworkWidgetManager`.
- **Renderer:** registered in `src/webview/widget-renderers.tsx`; no parallel
  dashboard application exists.
- **Presentation:** engine overview (connection status, uptime, registered /
  active / retired counts) plus a live instance table (Instance, Implementation,
  Current state, Elapsed). Multiple instances of one implementation remain
  individually identifiable by their engine instance identity. Newly admitted
  instances appear automatically; retired instances disappear from the active
  collection because every record reflects the live collection.
- **Visual distinctions:** common system states are colour-classified —
  initializing (yellow), error (error foreground, bold), shutdown (purple),
  finished (green), operational (default). Colours come from existing VS Code
  theme variables.
- **Disconnection versus emptiness:** `disconnected` with retained data renders
  a stale banner and a dimmed presentation ("Last record from … — stale since
  …"); `disconnected` with no records and an empty active collection while
  connected render distinct notices.
- **Updates without recreation:** state and elapsed values update through the
  subscription; the widget is not recreated on data change.
- **Dimensional usability:** the widget container is a container-query context;
  below 380px the Implementation and Elapsed columns hide, keeping the
  presentation usable at small sizes.
- **No force-finish control:** the widget exposes no operator control that
  forces `FINISHED`. Graceful shutdown is the operator-facing operation.

Data flow: the widget posts `moriarty-native-engine-watch` on mount; the canvas
provider registers the watching webview and pushes `moriarty-native-engine-state`
whenever the model changes; the widget posts `moriarty-native-engine-unwatch` on
removal. Removing the widget removes only its subscription — the engine keeps
running (verified by `removing the diagnostic widget does not interrupt the
running engine`).

---

## 6. Live demonstration

`engine/build/moriarty-engine --diagnostics-demo` runs the sustained synthetic
demonstration:

- a persistent subsystem with multi-state initialization and operational waiting;
- a `demo::DemoSupervisor` state machine that admits a fresh batch of four
  temporary workers on its own monotonic interval (2.5 s) — workers at different
  rates, one state-owned-timeout error path, and one alternating indefinite
  waiter or sibling-admitting worker;
- periodic reinitialization steering of a waiting worker (every third batch);
- waiting states, state-owned timeouts, errors, reinitialization and graceful
  shutdown;
- diagnostic records every 250 ms through the interim transport.

The workload is driven by real state machine instances on the registered
infrastructure — not by synthetic values generated in the widget. Records carry
`syntheticWorkload: true` and the widget shows a `SYNTHETIC WORKLOAD` badge, so
real engine diagnostics and synthetic workload identity stay distinguishable.

**Start:** `Moriarty: Start Native Engine Diagnostics Demonstration` command
(or the host's `start()`), which spawns the executable in diagnostics mode.
**Stop:** `Moriarty: Stop Native Engine Diagnostics Demonstration` (SIGTERM →
graceful shutdown), or `Ctrl+C` / `SIGTERM` when run directly.
`--demo-duration-ms=N` stops gracefully after N milliseconds for bounded runs.

The demonstration remains active long enough to inspect, resize and interact
with the widget; closing or removing the widget does not terminate it.

---

## 7. Minor foundation maintenance

1. **Perfect forwarding** — `StateMachineList::create()` now forwards with
   `std::forward<Arguments>(arguments)...`.
2. **Claim release on failed admission** — `admit()` releases the processing
   claim if admission fails after the claim was acquired, so an instance is
   never permanently claimed by a failed admission.
3. **Claim restriction** — `tryClaimProcessing()` and `releaseClaim()` are now
   private, accessible only to `StateMachineList` (the common infrastructure
   that owns registration). The read-only `isClaimed()` observation remains
   public. Verified by `foundation-claim-restriction` (compile-time detection
   plus behavioural preservation).
4. **Reentrancy wording** — the erroneous double-negative "a state machine is
   not non-reentrant" is corrected to "a state machine is non-reentrant" in
   both the base and the list documentation.
5. **FINISHED versus SHUTDOWN** — `requestState()` documentation now
   distinguishes externally forcing `FINISHED` (immediate end, body not
   executed, no settlement) from requesting graceful `SHUTDOWN` (settles
   through the implementation's own shutdown handling). Verified by
   `finished-versus-graceful-shutdown`. No force-finish operator control is
   exposed in the widget.

All approved state machine semantics are preserved; the existing 21 native
tests pass unchanged.

---

## 8. Compilation-scope correction

`tsc -p .` previously scanned the repository root and picked up CMake-generated
`compiler_depend.ts` files inside `engine/build/`, breaking TypeScript test
compilation once the native build tree existed. The native subproject is now
excluded from the TypeScript compilation scope (`tsconfig.json` `exclude`),
consistent with its independently buildable isolation. This is a scope
correction, not a change to TypeScript execution infrastructure.

---

## 9. Verification

### Native (automated)

`cmake -S engine -B engine/build` / `cmake --build engine/build` /
`ctest --test-dir engine/build --output-on-failure`: **33 registered CTest
entries, all passing, exit code 0** — the preserved 21 (smoke + 20 state machine
checks) plus 12 new diagnostic checks:

| Check | Coverage |
|---|---|
| `diagnostic-instance-identity` | distinct instance identities reported individually |
| `implementation-state-naming` | identical numeric values resolve to different per-implementation names |
| `coherent-state-timing` | state and timing observations pair coherently |
| `registration-retirement-visibility` | counts evolve; admissions and retirements visible |
| `diagnostics-without-consumer` | engine operates with no connected consumer |
| `slow-consumer-isolation` | stalled consumer does not obstruct unrelated machines |
| `bounded-diagnostic-buffering` | storage bounded; overflow dropped and counted |
| `diagnostic-record-serialization` | single-line JSON, escaping, framing, keyed engine identity |
| `foundation-perfect-forwarding` | rvalue-only and lvalue argument forwarding |
| `foundation-claim-restriction` | claim manipulation private; observation public; duplicates refused |
| `finished-versus-graceful-shutdown` | forced FINISHED vs graceful SHUTDOWN settlement |
| `diagnostic-machine-lifecycle` | initialization, observation, reinitialization, graceful shutdown |

### Actual runtime integration evidence

`engine/build/moriarty-engine --diagnostics-demo --demo-duration-ms=5000` was
run on this host: framed records were emitted incrementally with real instance
identity, per-implementation state names, elapsed timing, evolving
registered/active/retired counts (workers admitted in batches, retired after
settlement), subsystem initialization phases and graceful shutdown on exit.
The first live run exposed a serialization defect (missing `"id"` key in the
engine object) which the substring-based unit check had not discriminated; it
was corrected and the serialization check was strengthened to require the keyed
identity. This is genuine runtime evidence, not a fixture or screenshot.

### Focused TypeScript (automated)

`npm run test:sqlite -- --file=native-engine-diagnostics.standalone.ts` covers:
widget registration and discovery, renderer dispatch, incremental consumption
with fragmentation, malformed and incomplete record handling, bounded buffering,
model subscription release, presentation helpers, fixture-emitter host
integration with retained stale data, consumer absence independence, widget
removal without engine interruption, and widget rendering of overview, multiple
same-implementation instances, stale-data and empty-collection distinctions.
The full unrelated TypeScript integration suite was not run. Fixture emitters
are labelled synthetic; they are not live engine evidence.

### Operator visual review

Visual inspection in the running extension remains operator work after
deployment authorization (§10). No Bootstrap, reinstall or reload was performed.

---

## 10. How to deploy and inspect (operator)

1. Build the native engine: `cmake -S engine -B engine/build && cmake --build engine/build`.
2. Build and load the extension normally (operator-authorized deployment; no
   automatic Bootstrap is performed here).
3. Open any canvas location (for example `Moriarty: Open Canvas in Lower Panel`).
4. Run `Moriarty: Start Native Engine Diagnostics Demonstration`.
5. Open the canvas settings menu → Diagnostics → **Native Engine Diagnostics**
   to place the widget; resize it between canvases and dimensions.
6. Observe live instances, states, elapsed times, batch admission and
   retirement, error states and the synthetic-workload badge.
7. Stop with `Moriarty: Stop Native Engine Diagnostics Demonstration` (graceful).
   Removing the widget never stops the demonstration; the stop command (or
   SIGTERM) does.

---

## 11. Current implementation limitations

- The interim transport is stdout line framing; backpressure is bounded
  drop-oldest, so under a stalled consumer recent records survive but older
  ones may be dropped (counted).
- Periodic observation is not a complete transition history; transitions
  between observations are not recorded.
- `registeredCount()` and the snapshot remain separate observations, not one
  atomic observation (inherited from Assignment 2).
- The diagnostic widget displays no transition history panel; the bounded
  history is delivered in records but not yet rendered.
- The demonstration workload is synthetic and labelled; it is not capability
  activity.
- The engine executable path is resolved relative to the extension path
  (`engine/build/moriarty-engine`); a missing executable surfaces as
  `spawn-failed`.
- Widget data reaches the webview through the canvas message bridge only; the
  future independent-HTML-document canvas architecture is not implemented.
- Sanitizer runtimes remain absent on this host, so sanitizer verification is
  still unavailable.

---

## 12. Expected migration to the future engine transport

When the communications assignment delivers the production engine transport,
the migration is adapter-only:

1. Native: replace `DiagnosticPublisher` usage with a transport-facing
   `DiagnosticSink` implementation; records, recorder and diagnostic machine
   are unchanged.
2. TypeScript: replace `NativeEngineDiagnosticHost`'s stdout adapter with a
   transport-connected consumer feeding the same parser/model contract; the
   widget and canvas bridge are unchanged.
3. Framing: the `MORIARTY-DIAG ` prefix convention is discarded with the
   interim transport; the record contract itself is codec- and transport-
   independent, per A50.

No diagnostic production, data contract or widget redesign is required.

---

## 13. Completion boundary

Assignment 3 produced the native diagnostic subsystem, the interim transport,
the diagnostic widget and its registration, the sustained demonstration mode,
the minor foundation corrections, twelve new native checks and the focused
TypeScript verification above, together with this documentation and updates to
`docs/native-engine/Native_Build_and_Test.md`.

The existing TypeScript execution architecture was not modified. No packaging,
Bootstrap, reinstall, reload or publishing was performed. No production
database, provider configuration or model was touched. The VS Code extension-
host SIGILL issue remains deferred as instructed.

**Assignment 3 is complete and stops for operator review. Assignment 4 has not
been begun.**