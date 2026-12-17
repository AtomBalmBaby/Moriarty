# Moriarty Native Engine — Build and Test Instructions

**Subproject:** `engine/`
**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §19.2
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Target platform:** Linux (initial development target)

The native engine is an independently buildable C++ subproject. It does not
require the TypeScript extension build, VS Code, a database, a network, an
inference provider or a JSON library.

## Requirements

- CMake 3.16 or newer.
- A C++20 compiler (GCC or Clang).
- No external dependencies.

## Configure and build

Configuration must be out of source; the CMake configuration refuses an
in-source build so generated artifacts cannot land in the source tree.

```text
cmake -S engine -B engine/build
cmake --build engine/build
```

## Run the engine

```text
engine/build/moriarty-engine
```

It runs the synthetic Assignment 2 demonstration of the common state machine
infrastructure and the registered-instance list processor, and exits with status 0.
Every line it prints is labelled `SYNTHETIC`; the synthetic state machines are not
capability implementations.

The sustained Assignment 3 diagnostics demonstration:

```text
engine/build/moriarty-engine --diagnostics-demo
engine/build/moriarty-engine --diagnostics-demo --demo-duration-ms=5000
```

It registers the diagnostic state machine, a persistent subsystem and a demo
supervisor admitting worker batches on its own interval, and emits framed
diagnostic records (the `MORIARTY-DIAG ` prefix) on standard output. Stop it
gracefully with SIGINT/SIGTERM or the duration limit. Records carry
`syntheticWorkload`; the workload is synthetic and is not capability activity.

## Test

```text
ctest --test-dir engine/build --output-on-failure
```

Thirty-three CTest entries are registered: the Assignment 1 `engine_smoke`
executable test, which runs the engine binary the build actually produced and
requires a successful exit code; twenty named `state_machine_*` checks (the
Assignment 2 behavioural coverage and the Assignment 2.1 foundation regression
coverage); and twelve named `diagnostics_*` checks (the Assignment 3 diagnostic
coverage and the foundation maintenance regression coverage). Each executable
serves all of its checks, dispatched by check name, so each area keeps its own
real exit code.

## Warning configuration

- GCC and Clang: `-Wall -Wextra -Wpedantic -Werror` plus `-Wimplicit-fallthrough=3`.
- MSVC: `/W4 /WX`.

`-Wimplicit-fallthrough` is required because implicit fallthrough is prohibited
by the native coding conventions.

## Optional sanitizer verification

`MORIARTY_ENGINE_SANITIZER` accepts `thread`, `address`, `undefined` or empty and
is a build configuration choice only. It adds no dependency and the default build
is unaffected:

```text
cmake -S engine -B engine/out -DMORIARTY_ENGINE_SANITIZER=thread
cmake --build engine/out
ctest --test-dir engine/out --output-on-failure
```

The sanitizer runtimes must be present on the host. On the development host used
for this assignment they are not installed, so the option could not be exercised;
this is recorded as a verification limitation rather than worked around.

## Artifact isolation

Native artifacts live only inside `engine/build/`. They are disjoint from the
TypeScript extension's `out/`, `.test-build/`, `moriarty/` and any `.vsix` path,
and from `test-results/`. `engine/build/`, `engine/CMakeCache.txt` and
`engine/CMakeFiles/` are git-ignored.

## Approved subproject organization

```text
engine/
  CMakeLists.txt
  include/moriarty/engine/
  src/
  tests/
  protocol/
```

Current state after Assignment 3:

| Path | State |
|---|---|
| `engine/CMakeLists.txt` | C++20, warnings, out-of-source guard, `moriarty_engine_core`, the development executable, the smoke test, twenty named state machine checks, twelve named diagnostic checks and an optional sanitizer selection. |
| `engine/include/moriarty/engine/state_machine.h` | Common system state vocabulary, `StateValue`, `PendingState`, `StateSnapshot`, `StateCell`, the common base with per-implementation naming hooks and restricted processing-claim manipulation. |
| `engine/include/moriarty/engine/state_machine_list.h` | Registered collection and list processor; diagnostic snapshot carries implementation name and resolved state name. |
| `engine/include/moriarty/engine/diagnostic.h` | Diagnostic record contract, sink contract, bounded publisher, bounded transition recorder and the diagnostic state machine. |
| `engine/src/state_machine.cpp`, `engine/src/state_machine_list.cpp`, `engine/src/diagnostic.cpp` | Common infrastructure and diagnostic subsystem, built as `moriarty_engine_core`. |
| `engine/src/main.cpp` | Runs the synthetic demonstration; `--diagnostics-demo` runs the sustained diagnostics demonstration. |
| `engine/src/demo_state_machines.h`, `engine/src/demo_state_machines.cpp` | Synthetic demonstration state machines including the sustained demo supervisor, clearly labelled as synthetic. |
| `engine/tests/smoke_test.cpp` | Unchanged from Assignment 1. |
| `engine/tests/state_machine_test.cpp` | Focused verification: eleven behavioural checks and nine foundation regression checks. |
| `engine/tests/diagnostics_test.cpp` | Focused diagnostic verification: twelve checks. |
| `engine/protocol/` | **Not yet created.** Reserved for native protocol specifications: the logical message contract, framing, correlation, discovery and stream semantics. These belong here, inside the engine subproject. |

The existing `src/protocol/` — the TypeScript gateway, P2P and remote-inference
protocol — remains independent and untouched.

## Deliberately absent

Assignment 1 established the build foundation, Assignment 2 established the
common state machine infrastructure and the registered-instance list processor,
Assignment 2.1 corrected foundation concurrency and ownership defects and
standardized native naming, and Assignment 3 added the native diagnostic
subsystem and the sustained diagnostics demonstration mode.

There is intentionally still no SQLite persistence, database change
notification, TCP communication, general-purpose JSON codec, inference
integration or reranker integration code on the native side, and no
speculative utility classes, abstraction layers or placeholder subsystems.
Those belong to later assignments. The Assignment 3 diagnostic transport is a
temporary framed standard-output mechanism, isolated from the diagnostic data
contract and replaced by the production engine transport without redesigning
records, consumers or the dashboard widget.