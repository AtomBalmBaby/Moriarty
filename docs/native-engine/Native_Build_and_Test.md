# Moriarty Native Engine — Build and Test Instructions

**Subproject:** `engine/`
**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §19.2
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Target platform:** Linux (initial development target)

The native engine is an independently buildable C++ subproject. It does not
require the TypeScript extension build, VS Code, a network or an inference
provider. It uses the system SQLite C library for its durable relational
storage infrastructure (Assignment 4) and its committed-change notification
infrastructure (Assignment 5).

It does use one vendored third-party source: the Simpleson JSON parser under
`engine/third_party/simpleson/`, with its MIT licence retained and every local
modification recorded in `engine/third_party/simpleson/PROVENANCE.md`. It is
compiled into `moriarty_engine_core` and its types are used only inside
`engine/src/json.cpp`, so no parser type crosses the engine's JSON processing
boundary.

## Requirements

- CMake 3.16 or newer.
- A C++20 compiler (GCC or Clang).
- One external dependency: the system SQLite C library, found through
  pkg-config (Assignment 4). No vendored database code. The only third-party
  source compiled into the subproject remains the Simpleson parser, which adds
  nothing to install.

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

The Assignment 3.1 configuration demonstration:

```text
engine/build/moriarty-engine --configuration-demo
engine/build/moriarty-engine --configuration-demo --engine-config=<file> --providers-config=<file>
```

It loads a valid engine configuration and a representative existing Moriarty
provider configuration through the production interfaces, resolves the provider
for the Intent role, retrieves representative settings, exercises optional values
and defined defaults, reports missing and malformed configuration, and
demonstrates readiness through the existing diagnostic infrastructure.

By default it reads the sanitized fixtures. Naming a file with `--engine-config=`
or `--providers-config=` reads that file; the demonstration never writes any
configuration file, never contacts an inference endpoint and never discloses a
credential. It exits with status 0 on success and 1 when configuration is not
available.

The Assignment 4 database demonstration:

```text
engine/build/moriarty-engine --database-demo
engine/build/moriarty-engine --database-demo --database-storage-root=<dir>
```

It initializes independent database scopes, submits and completes database
operations, performs parameterized insertion and retrieval, commits and rolls
back transactions, demonstrates independent progress during delayed database
work, project scope isolation, graceful shutdown and recovery of committed
information. It uses actual SQLite databases and actual native state machine
execution, all isolated from production data under an isolated storage root
(a temporary directory by default, or `--database-storage-root=`). It exits
with status 0 on success. Running it twice recovers committed rows across an
actual process restart.

The Assignment 5 database change notification demonstration:

```text
engine/build/moriarty-engine --notification-demo
engine/build/moriarty-engine --notification-demo --database-storage-root=<dir>
```

It registers a producer that commits information and also rolls a transaction back,
a refresh consumer (Pattern A), an outstanding work consumer (Pattern B), a second
independent consumer of the same information, a consumer interested in a different
information category, a slow consumer with a tiny bounded queue, a consumer of an
unrelated database scope and an unrelated progressing state machine, alongside the
notification state machine and the database subsystem.

It uses actual SQLite transactions and actual native state machine execution, all
isolated from production data under an isolated storage root (a temporary directory
by default, or `--database-storage-root=`), with a minimal demonstration schema. It
exits with status 0 on success. Running it twice over the same storage root shows
committed outstanding information surviving an actual process restart and being
discovered through ordinary database examination, with no notification stream
replayed.

## Test

```text
ctest --test-dir engine/build --output-on-failure
```

One hundred and three CTest entries are registered:

- the Assignment 1 `engine_smoke` executable test, which runs the engine binary
  the build actually produced and requires a successful exit code;
- twenty named `state_machine_*` checks (Assignment 2 behavioural coverage and
  the Assignment 2.1 foundation regression coverage);
- twelve named `diagnostics_*` checks (Assignment 3 diagnostic coverage and the
  foundation maintenance regression coverage);
- eight named `json_*` checks (Assignment 3.1 JSON boundary coverage, including
  the behavioural verification of the vendored parser corrections);
- seven named `configuration_*` checks (Assignment 3.1 configuration loading);
- nine named `provider_*` checks (Assignment 3.1 existing provider configuration
  compatibility);
- five named `loader_*` checks (Assignment 3.1 configuration lifecycle).
- nineteen named `database_*` checks (Assignment 4 SQLite infrastructure and
  database scopes).
- twenty-two named `notification_*` checks (Assignment 5 database change
  notification: commit publication, rollback and failed-commit suppression,
  multiple changes in one transaction, scope isolation, relevance filtering,
  multiple subscribers, registration and retirement, consolidation, bounded
  buffering and overflow, slow-consumer isolation, independent progression,
  duplicate indications, outstanding work revalidation, initialization with
  committed information, recovery after a process restart, graceful shutdown and
  diagnostic visibility);
- four of those are the Assignment 5.1 publication-timing regression coverage:
  `notification-publication-after-transaction-completion`,
  `notification-publication-after-autocommit-completion`,
  `notification-not-visible-before-committed-information` and
  `notification-savepoint-rollback-semantics`.

Each executable serves all of its checks, dispatched by check name, so each area
keeps its own real exit code. The eighty-one entries through Assignment 4 are
unchanged in count and coverage.

Assignment 5.1 corrected the publication timing: SQLite's commit hook is not a
post-commit hook, so publication no longer happens from it. Publication happens at
the database execution boundary, after the operation completes, gated on the
operation's success, an attempted commit and SQLite's own autocommit state. See
`docs/native-engine/Assignment_05_Database_Change_Notifications.md` §§3.3, 3.5
and 3.6.

The configuration checks read sanitized fixtures from `engine/tests/fixtures/`.
Their location is supplied as a compile definition so the tests exercise the
fixtures in the source tree. The fixtures contain no credentials and no
production values.

The database checks create isolated scratch databases under the temporary
directory, one per process, and never touch a production database.

The notification checks create isolated scratch databases under the temporary
directory, one per process. The process-restart check starts a genuinely new process
over the same isolated database and never touches a production database.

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

Current state after Assignment 5:

| Path | State |
|---|---|
| `engine/CMakeLists.txt` | C++20, warnings, out-of-source guard, system SQLite via pkg-config, `moriarty_engine_core` including the vendored parser, the development executable, the smoke test, twenty state machine checks, twelve diagnostic checks, eight JSON checks, seven configuration checks, nine provider checks, five loader checks, nineteen database checks, twenty-two notification checks and an optional sanitizer selection. |
| `engine/include/moriarty/engine/state_machine.h` | Common system state vocabulary, `StateValue`, `PendingState`, `StateSnapshot`, `StateCell`, the common base with per-implementation naming hooks and restricted processing-claim manipulation. |
| `engine/include/moriarty/engine/state_machine_list.h` | Registered collection and list processor; diagnostic snapshot carries implementation name and resolved state name. |
| `engine/include/moriarty/engine/diagnostic.h` | Diagnostic record contract, sink contract, bounded publisher, bounded transition recorder and the diagnostic state machine. JSON escaping is declared by the JSON boundary so one escaping implementation exists. |
| `engine/include/moriarty/engine/json.h` | The JSON processing boundary: one value kind, the engine value tree, one parse entry point, compact serialization, the common string escaping mechanism and the nesting-depth bound. No parser type appears here. |
| `engine/include/moriarty/engine/configuration.h` | Configuration file loading, typed retrieval by path, required and optional values with defined defaults, nested section and array access, and distinct file-access, parse and root-kind failures. |
| `engine/include/moriarty/engine/provider_configuration.h` | Interpretation of the existing Moriarty provider configuration: roles, provider identities and kinds, endpoint and generation fields, preserved provider-specific properties, credential references and the parsing-versus-communication distinction. |
| `engine/include/moriarty/engine/configuration_loader.h` | The configuration state machine (`config` namespace), the readiness store and the configuration request vocabulary. |
| `engine/src/state_machine.cpp`, `engine/src/state_machine_list.cpp`, `engine/src/diagnostic.cpp`, `engine/src/json.cpp`, `engine/src/configuration.cpp`, `engine/src/provider_configuration.cpp`, `engine/src/configuration_loader.cpp` | Common infrastructure, diagnostics and Assignment 3.1 subsystems, built as `moriarty_engine_core`. |
| `engine/include/moriarty/engine/sqlite.h`, `engine/src/sqlite.cpp` | The SQLite RAII boundary: connections, prepared statements, parameter binding, result consumption, transactions and error reporting over the system SQLite C library, plus `RowChange`, `ChangeHooks` and `Connection::isAutoCommit()`, exposing SQLite's own update, commit and rollback hooks together with SQLite's own transaction state. The commit hook reports attempted commitment, not successful commitment. |
| `engine/include/moriarty/engine/database.h`, `engine/src/database.cpp` | Named database scopes, configuration-driven settings, the per-scope database execution boundary with submitter-attributed completion observation, transactional schema initialization and versioning, optional committed-change tracking whose publication happens at this execution boundary once successful transaction completion is established, rather than from SQLite's commit hook, the readiness store and the `database` subsystem state machine. |
| `engine/include/moriarty/engine/change_notification.h`, `engine/src/change_notification.cpp` | The notification contract (`ChangeNotification`, `SubscriptionInterest`), the bounded `ChangeDispatcher` with consolidation, overflow reporting and refresh-required signalling, and the `notification` subsystem state machine (`notify::DISPATCH`). |
| `engine/third_party/simpleson/` | Vendored Simpleson (`json.h`, `json.cpp`, `LICENSE.md`) plus `PROVENANCE.md` recording upstream revision, licence, remaining limitations and every local modification. `json.h` is unmodified. |
| `engine/src/main.cpp` | Runs the synthetic demonstration; `--diagnostics-demo` runs the sustained diagnostics demonstration; `--configuration-demo` runs the configuration demonstration; `--database-demo` runs the database demonstration; `--notification-demo` runs the database change notification demonstration. |
| `engine/src/configuration_demo.h`, `engine/src/configuration_demo.cpp` | The Assignment 3.1 configuration demonstration, labelled as reading sanitized fixtures. |
| `engine/src/database_demo.h`, `engine/src/database_demo.cpp` | The Assignment 4 database demonstration using actual SQLite databases and actual native state machine execution, isolated from production data. |
| `engine/src/notification_demo.h`, `engine/src/notification_demo.cpp` | The Assignment 5 notification demonstration using actual SQLite transactions and actual independent native state machines, with a minimal demonstration schema isolated from production data. |
| `engine/src/demo_state_machines.h`, `engine/src/demo_state_machines.cpp` | Synthetic demonstration state machines including the sustained demo supervisor, clearly labelled as synthetic. |
| `engine/tests/smoke_test.cpp` | Unchanged from Assignment 1. |
| `engine/tests/state_machine_test.cpp` | Focused verification: eleven behavioural checks and nine foundation regression checks. |
| `engine/tests/diagnostics_test.cpp` | Focused diagnostic verification: twelve checks. |
| `engine/tests/json_test.cpp` | Focused JSON boundary verification: eight checks. |
| `engine/tests/configuration_test.cpp` | Focused configuration verification: seven checks. |
| `engine/tests/provider_configuration_test.cpp` | Focused provider configuration verification: nine checks. |
| `engine/tests/configuration_loader_test.cpp` | Focused configuration lifecycle verification: five checks. Its progress counter is a verification fixture, not a capability. |
| `engine/tests/database_test.cpp` | Focused database infrastructure verification: nineteen checks. Isolated scratch databases under the temporary directory; no production database is opened, migrated, modified or assumed. |
| `engine/tests/change_notification_test.cpp` | Focused database change notification verification: twenty-two checks, including the four Assignment 5.1 publication-timing regression checks. Isolated scratch databases under the temporary directory; the process-restart check starts a genuinely new process. No production database is opened, migrated, modified or assumed. |
| `engine/tests/fixtures/` | Sanitized configuration fixtures: `engine.json`, `providers.json`, `providers-array.json`, `providers-invalid.json`, `engine-invalid-types.json`, `malformed.json`. |
| `engine/protocol/` | **Not yet created.** Reserved for native protocol specifications: the logical message contract, framing, correlation, discovery and stream semantics. These belong here, inside the engine subproject. |

The existing `src/protocol/` — the TypeScript gateway, P2P and remote-inference
protocol — remains independent and untouched.

## Deliberately absent

Assignment 1 established the build foundation, Assignment 2 established the
common state machine infrastructure and the registered-instance list processor,
Assignment 2.1 corrected foundation concurrency and ownership defects and
standardized native naming, Assignment 3 added the native diagnostic subsystem
and the sustained diagnostics demonstration mode, and Assignment 3.1 added the
JSON processing boundary, native configuration loading, existing provider
configuration interpretation and the configuration state machine, and
Assignment 4 added the native SQLite infrastructure, named database scopes,
the per-scope database execution boundary and the database subsystem
state machine, and Assignment 5 added the database change notification
contract, SQLite change and transaction hook integration, the bounded
notification dispatcher and the notification subsystem state machine.

Assignment 5.1 corrected the committed-change publication timing: SQLite's commit
hook is not a post-commit hook, so publication moved out of the hook to the
database execution boundary. Nothing new was added to the engine's scope; the
correction changed where publication happens and what the hooks are relied on for.

There is intentionally still no TCP transport, universal invocation protocol,
TypeScript capability bridge, inference communication, NOW/WAS processing,
agentic execution loop,
provider configuration editing, dashboard framework redesign, configuration
watching or automatic reload, and no credential resolution or secret storage of
any kind on the native side. There are also no speculative utility classes,
abstraction layers or placeholder subsystems.

JSON is a representation format, not an architectural authority: the boundary
deliberately implements no communication protocol and no framing.

The Assignment 3 diagnostic transport is a temporary framed standard-output
mechanism, isolated from the diagnostic data contract and replaced by the
production engine transport without redesigning records, consumers or the
dashboard widget.