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

It prints `Moriarty native engine development build` and exits with status 0.

## Test

```text
ctest --test-dir engine/build --output-on-failure
```

The single registered test, `engine_smoke`, runs the engine binary the build
actually produced and requires a successful exit code. Its path arrives as a
compile definition, so the test exercises the real artifact rather than a copy.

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

Current state after Assignment 1:

| Path | State |
|---|---|
| `engine/CMakeLists.txt` | Present. C++20, warnings, out-of-source guard, CTest integration. |
| `engine/src/main.cpp` | Present. Minimal engine executable identifying the development build. |
| `engine/tests/smoke_test.cpp` | Present. Minimal executable smoke test. |
| `engine/include/moriarty/engine/` | **Not yet created.** Reserved for shared public headers as the engine grows. No placeholder header exists, because an empty directory cannot be committed and a placeholder file would be meaningless. |
| `engine/protocol/` | **Not yet created.** Reserved for native protocol specifications: the logical message contract, framing, correlation, discovery and stream semantics. These belong here, inside the engine subproject. |

`include/` is already referenced by the CMake targets, so the directory is
created when the first shared header is added; nothing else needs to change.

The existing `src/protocol/` — the TypeScript gateway, P2P and remote-inference
protocol — remains independent and untouched.

## Deliberately absent

Assignment 1 establishes the build foundation only. There is intentionally no
state machine, scheduler, SQLite persistence, database change notification, TCP
communication, JSON codec, dashboard widget, TypeScript bridge, inference
integration or reranker integration code, and no speculative utility classes,
abstraction layers or placeholder subsystems. Those belong to later assignments.