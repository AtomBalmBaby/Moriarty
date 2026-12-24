# Defect report: Mission 17 inherited file-descriptor leakage — orphaned processes retained the engine listening socket

## Summary

An orphaned shell and Node process spawned by the engine retained the engine's
listening socket (the documented default port is 1701, `tcp_transport.h`) and
kept accepting connection descriptors after the engine exited.

Two defects in the consolidated `ProcessExecution` subsystem produced this:

1. **Descriptor inheritance.** `ProcessExecution::start()` forks a child that
   inherits *every* descriptor the engine holds — the listening socket, SQLite
   handles, transport pipes. The child closed only its own output pipe and
   replaced stdin; every other descriptor crossed `exec` untouched. Nothing in
   `engine/src` set close-on-exec: no `SOCK_CLOEXEC`, `O_CLOEXEC`, `FD_CLOEXEC`
   or `closefrom` existed anywhere (grep confirmed zero matches). The engine's
   transport sockets were created plainly (`Socket::createStream`,
   `transport.cpp`), so the listening socket survived into every spawned command
   and its descendants.

2. **No guaranteed reaping at shutdown.** `ProcessExecution`'s destructor only
   closed the read-end descriptor; an execution that never settled left its
   owned child running and unreaped. Engine shutdown could therefore leave an
   orphaned owned child alive — holding any descriptor it inherited.

## Investigation observations

- Instrumented the forked child's descriptor set: it inherited ~31 descriptors
  from the host session (the engine's transport/FIFO descriptors plus stdio),
  confirming broad inheritance rather than a single stray descriptor.
- With the child-side cleanup disabled (controlled experiment), the spawned
  command's own descriptor report contained the listening socket — the
  inheritance defect reproduced directly.

## Correction

**`engine/src/process_execution.cpp` — `start()`:**

- The output pipe is marked close-on-exec on both ends (`FD_CLOEXEC`), so no
  pipe descriptor can survive into the command.
- Before exec, the child calls `closeInheritedDescriptors()`, closing every
  descriptor above the standard streams. The cleanup is a **single bounded
  syscall** — `close_range(3, ~0u, 0)` — with a bounded fallback loop for
  kernels lacking the syscall. It allocates nothing and enumerates no directory.

  Note: the first implementation enumerated `/proc/self/fd` with
  `opendir`/`readdir`/`std::vector`; that allocation inside the forked child
  made the subsequent `exec` fail with `EFAULT` (errno 14) in this environment.
  The allocation-free `close_range` syscall avoids that entirely and was
  verified to restore normal execution.

**`engine/src/process_execution.cpp` — destructor:** an execution that started
but never settled is ended (`endChild()`: whole process group terminated and
reaped), so engine shutdown terminates and reaps its outstanding owned children
instead of orphaning them.

**`engine/include/moriarty/engine/process_execution.h`:** declares
`closeInheritedDescriptors()` — one implementation shared by every forked child.

**`engine/src/transport.cpp`:** engine sockets are created with
`SOCK_STREAM | SOCK_CLOEXEC`, so the engine's listening socket never survives
`exec` into a spawned command — defence in depth alongside the child-side
cleanup.

**`engine/src/native_capabilities.cpp`:** the bounded Git-capture child also
closes its inherited descriptors (the same defect class), via the shared
`closeInheritedDescriptors()`.

## Regression

Added to `engine/tests/execution_process_test.cpp` (registered in
`engine/CMakeLists.txt`, each with its own CTest exit code):

- **`execution-listening-socket-not-inherited`** — an engine-equivalent
  listening socket (created *without* close-on-exec, deliberately modelling an
  inherited descriptor) and a spawned command that reports its own descriptors.
  It proves the spawned command does **not** inherit the listening socket, and
  that after engine shutdown no process on the host holds the socket.
  - Reproduction: with the child-side cleanup neutered, the inheritance
    assertion FAILS — the spawned command holds the listening socket
    (observation `b748b06d-4eeb-427f-9a13-92c455c06628`, line 9 FAIL).
  - With the correction: the assertion passes (observation
    `8b58185a-68ef-489c-b6ff-027a119b7566`).
- **`execution-shutdown-reaps-outstanding-child`** — an execution destroyed
  without settling leaves no running, unreaped child behind
  (observation `0901ec35-7e99-4377-b760-00a3254d9c29`).

## Verification (real exit codes, repository CMake harness)

| Suite | Result | Observation |
|---|---|---|
| `^execution-` (10 checks incl. both new regressions) | exit 0 | `1fd63eb6-2264-4e8e-a135-a4bcac28d70b` |
| `^native-` (native capabilities, incl. `native-bash-run`) | exit 0 | `d5dc9751-5420-47eb-afaa-c919573bbefd` |
| `^transport-` (transport sockets, `SOCK_CLOEXEC`) | exit 0 | `1fdb6b8c-85f6-4093-a531-c9c47eef37b4` |
| `agent-loop-bash-*` (persistent Bash session worker) | exit 0 | `84a90402-2db5-442b-b4a2-d51cba152fda` |
| `agent-loop-multiple-sessions` (two agent sessions) | exit 0 | `a4b84c54-faf1-483c-9ed9-cc40c5bdd4ae` |

Diagnostics report no errors or warnings on every changed file.

## Files changed (working tree, uncommitted)

1. `engine/src/process_execution.cpp` — pipe close-on-exec, child-side
   descriptor cleanup (`close_range`), destructor reaping of unsettled children.
2. `engine/include/moriarty/engine/process_execution.h` — `closeInheritedDescriptors()` declaration.
3. `engine/src/transport.cpp` — `SOCK_CLOEXEC` on engine sockets.
4. `engine/src/native_capabilities.cpp` — Git-capture child descriptor cleanup.
5. `engine/tests/execution_process_test.cpp` — two new regressions.
6. `engine/CMakeLists.txt` — check registration.

## Status

Corrected in the working tree; no commit or push made. Investigation scratch
artifacts remain under `.investigation-scratch/`. Stopped for operator acceptance.