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

## Test

```text
ctest --test-dir engine/build --output-on-failure
```

Twelve CTest entries are registered: the Assignment 1 `engine_smoke` executable
test, which runs the engine binary the build actually produced and requires a
successful exit code, and eleven named `state_machine_*` checks that each verify
one architectural area of the common infrastructure. One executable serves all
eleven checks, dispatched by check name, so each area keeps its own real exit code.

## Warning configuration

- GCC and Clang: `-Wall -Wextra -Wpedantic -Werror` plus `-Wimplicit-fallthrough=3`.
- MSVC: `/W4 /WX`.

`-Wimplicit-fallthrough` is required because implicit fallthrough is prohibited
by the native coding conventions.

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

Current state after Assignment 2:

| Path | State |
|---|---|
| `engine/CMakeLists.txt` | C++20, warnings, out-of-source guard, `moriarty_engine_core`, the development executable, the smoke test and eleven named checks. |
| `engine/include/moriarty/engine/state_machine.h` | Common system state vocabulary, `StateValue`, `StateSnapshot`, `StateCell` and the common base. |
| `engine/include/moriarty/engine/state_machine_list.h` | Registered collection and list processor. |
| `engine/src/state_machine.cpp`, `engine/src/state_machine_list.cpp` | Common infrastructure, built as `moriarty_engine_core`. |
| `engine/src/main.cpp` | Runs the synthetic demonstration. |
| `engine/src/demo_state_machines.h`, `engine/src/demo_state_machines.cpp` | Synthetic demonstration state machines, clearly labelled as synthetic. |
| `engine/tests/smoke_test.cpp` | Unchanged from Assignment 1. |
| `engine/tests/state_machine_test.cpp` | Focused verification, one check per architectural area. |
| `engine/protocol/` | **Not yet created.** Reserved for native protocol specifications: the logical message contract, framing, correlation, discovery and stream semantics. These belong here, inside the engine subproject. |

The existing `src/protocol/` — the TypeScript gateway, P2P and remote-inference
protocol — remains independent and untouched.

## Deliberately absent

Assignment 1 established the build foundation and Assignment 2 established the
common state machine infrastructure and the registered-instance list processor.

There is intentionally still no SQLite persistence, database change notification,
TCP communication, JSON codec, dashboard widget, TypeScript bridge, inference
integration or reranker integration code, and no speculative utility classes,
abstraction layers or placeholder subsystems. Those belong to later assignments.