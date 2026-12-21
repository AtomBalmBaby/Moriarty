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
- External dependencies found through pkg-config: the system SQLite C library (Assignment 4),
  the system libcurl library (the mature, lightweight HTTP client for inference provider
  communication), and the system OpenSSL libcrypto library (the established SHA-1 digest and
  base64 encoding used by the browser interface's WebSocket handshake). No vendored database
  code and no reimplemented cryptographic primitive. The only vendored third-party source
  compiled into the subproject remains the Simpleson parser, which adds nothing to install.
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

## Production engine startup

The engine's normal operational startup is the default invocation (no arguments), and
`--engine` requests it explicitly as well. It is distinct from every synthetic demonstration
mode: it initializes the configuration loader, the database subsystem, the change notification
subsystem, the listening TCP endpoint, the universal communication protocol sessions, the
native filesystem capabilities, the native inference capability, the context manager, the native
session capability and the diagnostics publisher through their own state machines, and publishes
live engine diagnostics to subscribed participants over the protocol. The same listening
endpoint serves both the existing native protocol and the browser interface (Mission 11.2):
HTTP static assets from the engine's own web root, and WebSocket as another transport for the
universal capability protocol. `--help` prints the command-line usage.

```text
engine/build/moriarty-engine --engine
engine/build/moriarty-engine --engine --engine-port=1701
engine/build/moriarty-engine --engine --engine-port=0 --engine-storage-root=<dir>
engine/build/moriarty-engine --engine --engine-config=<file> --providers-config=<file>
```

- Configuration precedence (Mission 11.7, §1): explicit command-line arguments, then the
  engine configuration file, then the compiled defaults.
  The permanent engine configuration default is `~/.moriarty/engine/config.json`, read when
  it exists and no file is named.
- `--engine-port=` names the listening port explicitly; an explicit port prevails over the
  configuration file's `transport.port`. The default is Moriarty's documented default of
  1701 on loopback; port 0 requests an operating-system-assigned ephemeral port. A port that
  cannot be bound is reported explicitly on standard error and the engine exits with failure;
  it is never silently reselected.
- `--engine-storage-root=` is the isolated storage root for database scopes and the base
  directory of the native filesystem capabilities. The permanent default when nothing names
  one is `~/.moriarty/engine`; the central engine database `engine.db` resides beneath it.
  The storage root is not the workspace root. Existing operator databases are never migrated,
  deleted or overwritten.
- `--engine-config=` names the engine configuration file explicitly. Invalid configuration —
  a named file that cannot be used, a malformed document, a wrong-typed value or an
  explicitly named missing file — is rejected with an actionable diagnostic and the engine
  exits with failure; explicitly supplied values are never silently substituted with defaults.
- `--providers-config=` names the existing Moriarty provider configuration file explicitly;
  the established `~/.moriarty/moriarty-providers.json` is read when it exists and no location
  is named otherwise. The engine config's `providers.config` names the location between them.
- The engine config's `projects` section declares registered project seeds; the project
  registry persists them in the engine database across restarts. Sessions associate with a
  registered project and the association is committed with the session.
- `--demo-duration-ms=` stops gracefully after that many milliseconds; `SIGINT` and `SIGTERM`
  also request graceful shutdown through the machines' own states.
- `--help` prints the command-line usage.
- `--web-root=DIR` names the directory the browser interface's static assets are served from.
  When empty it is derived from the executable's location (the subproject's `web` directory);
  absence is reported per request, never invented.
- The browser interface binds to loopback by default and validates browser origins and hosts at
  the handshake; unrestricted remote browser access is never enabled before suitable
  authentication and transport security are available.

The engine requires no inference provider and remains operational with no connected extension
and no diagnostic consumer. Disconnecting a participant does not terminate the engine. It exits
with status 0 after a graceful stop and 1 when the listening endpoint could not be bound.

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

The Assignment 6 TCP transport demonstration:

```text
engine/build/moriarty-engine --transport-demo
engine/build/moriarty-engine --transport-demo --transport-port=1701
engine/build/moriarty-engine --transport-peer=127.0.0.1:1701
```

It binds a listening state machine to an isolated loopback endpoint, admits multiple
independent client connections, transfers binary payloads across partial reads and
writes, demonstrates backpressure and slow-consumer isolation, independent progress,
closure and retirement, admission afterwards, and graceful listener and engine
shutdown. `--transport-port=` names the isolated listening port; port 0 (the default)
requests an operating-system-assigned ephemeral port, and `1701` is Moriarty's
documented default listening port on deliberate configuration. A port conflict is
reported explicitly rather than silently reselected.

`--transport-peer=host:port` runs a genuinely separate operating-system process that
connects, transmits a binary payload and verifies the echoed bytes exactly. The
demonstration starts that process itself, so one verification path involves a separate
process communicating over real TCP.

It uses real TCP sockets on loopback with isolated ports and never simulates the
transport with in-memory queues. It exposes no functional invocation, no filesystem
access, no inference operation and no database mutation, and implements no application
It never modifies the operator's firewall, production configuration or
existing network services. It exits with status 0 when every demonstrated behaviour
was observed, and 1 otherwise.

The Assignment 7 universal communication protocol demonstration:

```text
engine/build/moriarty-engine --protocol-demo
engine/build/moriarty-engine --protocol-demo --protocol-port=1701
engine/build/moriarty-engine --protocol-demo --protocol-port=1701 --demo-duration-ms=60000
```

It binds a listening endpoint, admits protocol sessions, serves the labelled demonstration
capability and publishes live native state machine diagnostics to subscribed participants
through the protocol. Diagnostic records reach subscribers over TCP, not through standard
output, so the extension's TCP mode does not depend on stdout as a hidden fallback.

`--protocol-port=` names the listening port; port 0 (the default) requests an
operating-system-assigned ephemeral port, and `1701` is Moriarty's documented default
listening port on deliberate configuration. `--demo-duration-ms=` stops gracefully after
that many milliseconds; `SIGINT` and `SIGTERM` also request graceful shutdown, and every
admitted session is asked to settle so the registered collection empties rather than
burning the settlement window.

Disconnecting a participant does not terminate the engine, and the engine operates
correctly while no participant is connected. The only exposed capability is the labelled
`demo` namespace, which performs no filesystem, shell, database or inference work and
discloses no credential. No production tool inventory is migrated. It never modifies the
operator's firewall, production configuration or existing network services.

The authoritative protocol specification is `engine/protocol/README.md`. The shared golden
vectors under `engine/protocol/fixtures/golden-vectors.json` are regenerated with
`node scripts/gen-protocol-golden-vectors.mjs` and inspected with
`node scripts/inspect-protocol-golden-vectors.mjs`.

The Assignment 8 native capability demonstration:

```text
engine/build/moriarty-engine --capability-demo
engine/build/moriarty-engine --capability-demo --capability-port=1701
engine/build/moriarty-engine --capability-demo --capability-port=0 --capability-storage-root=<dir>
```

This is **real capability execution**, not a synthetic fixture. It serves the native filesystem
capabilities (`filesystem.read`, `filesystem.write`, `filesystem.delete`, `filesystem.list`,
`filesystem.stat`) through the universal capability contract and publishes live native state
machine diagnostics to subscribed participants through the protocol, using the existing
diagnostic subsystem and its record contract unchanged.

The capabilities act against the filesystem of the machine hosting the engine and no VS Code
file-operation restriction is reproduced. `--capability-storage-root=` restricts this
demonstration to an isolated directory; port 0 (the default) requests an
operating-system-assigned ephemeral port. Every filesystem operation of the demonstration runs
inside that isolated root, never against the operator's working tree or production data.

Each invocation admits one independent execution state machine that owns its own progression,
timeout, result and cleanup, and blocking read and write work is progressed in bounded
increments across ordinary scheduling opportunities. Diagnostic records for this mode carry
`syntheticWorkload: false`, because it is real capability activity.

Disconnecting a participant does not terminate the engine, the engine operates correctly while
no participant is connected, and `SIGINT`/`SIGTERM` or `--demo-duration-ms=` request graceful
shutdown through its own states.

## Test

```text
ctest --test-dir engine/build --output-on-failure
```

Two hundred and fifty-four CTest entries are registered: the two hundred and forty-one
pre-existing entries described in detail below (which have grown across assignments and
missions), plus the thirteen Mission 11.7 entries — eleven `engine_project_test` project
identity, configuration and workspace resolution checks, the
`web-ws-projects-without-vscode` browser-interface check, and the
`agent-loop-bash-project-workspace` agent-loop Bash working-directory regression check.

- the twelve Assignment 8 `engine_native_capabilities_test` checks, each with its own named
  entry and its own real exit code, covering real write and read with exact Unicode
  preservation and incremental publication, appending, deletion of a real temporary file,
  deletion of a nonexistent file reported as `NOT_FOUND`, deletion failure against a real
  non-empty directory, listing and stat of real files, structured errors for an unknown
  operation, an unregistered argument, a missing path and a missing file, three concurrent
  invocations answered independently, independent progression of an unrelated state machine
  during a large incremental read, deferred settlement with duplicate-claim refusal and
  cancellation reaching the execution, the explicit concurrency bound, capability registration
  and discovery including the discoverable hosting distinction, diagnostic visibility during
  real capability execution and correct operation with no diagnostic consumer, and end-to-end
  capability execution over real TCP through a protocol session. Every filesystem operation
  runs inside an isolated storage root created by the test itself.

- the thirteen Assignment 7 `engine_protocol_test` checks, each with its own named entry
  and its own real exit code, covering golden frame encoding against the stored shared
  vectors, incremental framing across arbitrary byte boundaries and coalesced frames,
  invalid and oversized frame lengths, unsupported versions and encodings, truncated
  frame handling, cross-language identifier precision with Unicode and structured data
  preservation, logical message validation, capability registration and discovery, local
  invocation, session interoperability over real TCP, correlation and terminal settlement,
  duplicate and unrecognized correlation handling, stream progression, cancellation
  semantics, bounded storage and backpressure, connection loss with outstanding
  requests, remote capability retirement, reconnection, independent state machine
  progression and operation without connected clients. All use loopback networking on
  isolated operating-system-assigned ports and never touch a production network service.

- the twenty-five Assignment 6 `engine_transport_test` checks, each with its own
  named entry and its own real exit code, covering socket resource lifecycle, listener
  initialization, bind failure and error propagation, outbound establishment success
  and failure, multiple independent connections, bidirectional transfer, exact binary
  preservation, partial reads and writes, temporary unavailability, establishment
  timeout, bounded send and receive buffering, slow-peer isolation, backpressure,
  orderly and unexpected peer closure, connection identity and stale-reference
  handling, dynamic admission and retirement, independent state machine progression,
  graceful shutdown with pending network activity, communication with a separate
  operating-system process, operation without connected clients, configuration-driven
  settings and diagnostic visibility. All use loopback networking on isolated
  operating-system-assigned ports and never touch a production network service.

  Two Assignment 6 corrective checks are included: retired identity bookkeeping is
  released rather than retained indefinitely, and an abandoned address resolution does
  not block the destroying context while the detached workers remain bounded.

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

The transport checks bind loopback endpoints on isolated operating-system-assigned
ports. The separate-process check starts a genuinely new process over real TCP and
never binds an interface other than loopback. No check contacts an inference endpoint,
modifies a firewall or alters production network configuration.

The complete native suite is two hundred and fifty-four entries: the two hundred and
forty-one pre-existing entries plus the thirteen Mission 11.7 entries — eleven
`engine_project_test` checks (default permanent configuration, configuration-file and
command-line precedence, actionable invalid-configuration rejection, explicitly isolated
engine storage, two distinct worktrees registered, project identity persisted across restart,
session-to-project association persisted, workspace-relative filesystem operations in both
projects, bootstrap Bash in the correct project directory, no cross-project working-directory
contamination, continued access to existing unassociated sessions), the
`web-ws-projects-without-vscode` browser check, and the
`agent-loop-bash-project-workspace` agent-loop Bash working-directory regression check (real
AgentLoop, two project-associated sessions, engine launched from an unrelated working
directory) — each with its own real exit code. The pre-existing entries are unchanged in
count and coverage. Every Mission 11.7 configuration, database and workspace lives in an
isolated temporary directory created by the test itself; the operator's real configuration,
projects and databases are never touched.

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

Current state after Assignment 6:

| Path | State |
|---|---|
| `engine/CMakeLists.txt` | C++20, warnings, out-of-source guard, system SQLite via pkg-config, `moriarty_engine_core` including the vendored parser, the native socket boundary and the TCP transport, the development executable, the smoke test, twenty state machine checks, twelve diagnostic checks, eight JSON checks, seven configuration checks, nine provider checks, five loader checks, nineteen database checks, twenty-two notification checks, twenty-five transport checks and an optional sanitizer selection. |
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
| `engine/include/moriarty/engine/transport.h`, `engine/src/transport.cpp` | The native socket RAII boundary: socket creation, ownership and release, nonblocking mode, TCP_NODELAY, SO_REUSEADDR, operating-system buffer bounds, address resolution (synchronous and off-context asynchronous), bind and listen, accept, nonblocking connect and establishment completion, partial send and receive, orderly shutdown, zero-timeout readiness probing and meaningful network error classification. Platform details are confined to the implementation file. |
| `engine/include/moriarty/engine/tcp_transport.h`, `engine/src/tcp_transport.cpp` | Configuration-driven `TcpTransportSettings` with documented defaults (loopback `127.0.0.1`, port `1701`), bidirectional `TcpConnection` byte transport with bounded send and receive buffering, explicit submission refusal, backpressure, monotonic never-reused connection identity, the `ConnectionDirectory` identity and observation store with weak ownership, `ListenerReadinessStore`, and the `TcpListener`, `AcceptedConnection` and `OutboundConnection` state machines. |
| `engine/third_party/simpleson/` | Vendored Simpleson (`json.h`, `json.cpp`, `LICENSE.md`) plus `PROVENANCE.md` recording upstream revision, licence, remaining limitations and every local modification. `json.h` is unmodified. |
| `engine/src/main.cpp` | Runs the production engine with `--engine`; the synthetic demonstration by default; `--diagnostics-demo` runs the sustained diagnostics demonstration; `--configuration-demo` runs the configuration demonstration; `--database-demo` runs the database demonstration; `--notification-demo` runs the database change notification demonstration; `--transport-demo` runs the TCP transport demonstration; `--transport-peer=host:port` runs a separate operating-system TCP peer process; `--transport-port=` names the isolated listening port. |
| `engine/src/production_startup.h`, `engine/src/production_startup.cpp` | The production engine startup: configuration loader, database subsystem, change notifier, listening endpoint, protocol sessions, native filesystem capabilities and the diagnostics publisher, each through its own state machine. |
| `engine/src/configuration_demo.h`, `engine/src/configuration_demo.cpp` | The Assignment 3.1 configuration demonstration, labelled as reading sanitized fixtures. |
| `engine/src/database_demo.h`, `engine/src/database_demo.cpp` | The Assignment 4 database demonstration using actual SQLite databases and actual native state machine execution, isolated from production data. |
| `engine/src/notification_demo.h`, `engine/src/notification_demo.cpp` | The Assignment 5 notification demonstration using actual SQLite transactions and actual independent native state machines, with a minimal demonstration schema isolated from production data. |
| `engine/src/tcp_demo.h`, `engine/src/tcp_demo.cpp` | The Assignment 6 TCP transport demonstration using real TCP sockets on loopback with isolated ports, including a genuinely separate operating-system peer process. It implements no application protocol and exposes no functional invocation, filesystem access, inference operation or database mutation. |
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
| `engine/tests/transport_test.cpp` | Focused TCP transport verification: twenty-five checks over real sockets on isolated loopback ports. Its raw socket peers and echo fixtures are verification fixtures, not production components, and implement no application protocol. |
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

Assignment 6 added the native TCP transport: the socket RAII boundary,
configuration-driven transport settings, bidirectional byte transport with bounded
buffering and backpressure, stable connection identity and the connection directory,
listening readiness, and the listening, accepted-connection and outbound-connection
state machines, plus the sustained transport demonstration and its separate-process
peer mode.

TCP is the transport. It is deliberately not the application protocol, the message
representation, the invocation mechanism or the agentic execution architecture. No
networking framework was introduced, because no demonstrated requirement cannot be
satisfied by ordinary C++20 and POSIX networking facilities.

There is intentionally still no application message framing, universal invocation
protocol, TypeScript capability bridge, inference communication, NOW/WAS processing,
agentic execution loop, provider configuration editing, dashboard framework
redesign, configuration watching or automatic reload, and no credential resolution
or secret storage of any kind on the native side. There are also no speculative
utility classes, abstraction layers or placeholder subsystems.

JSON is a representation format, not an architectural authority: the boundary
deliberately implements no communication protocol and no framing.

The Assignment 3 diagnostic transport is a temporary framed standard-output
mechanism, isolated from the diagnostic data contract. Its migration to the production
engine transport requires the application protocol established in Assignment 7, so
the interim standard-output contract is preserved unchanged here.