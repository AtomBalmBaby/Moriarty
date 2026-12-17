# Assignment 4 — SQLite Infrastructure and Database Scopes

**Assignment:** 4 — Native engine SQLite infrastructure and database scopes
**Author:** Moriarty Two (Jarvis)
**Branch:** `feature/native-engine`
**Baseline:** `8724ab4f` — Assignment 3.1 accepted (62 native tests passing)
**Governing authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §13.1, §§3, 5, 9
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Prior documentation:** Assignment 2 (state machine infrastructure), Assignment 3 (diagnostics), Assignment 3.1 (JSON and configuration)

---

## 1. What was established

The native engine's durable relational storage infrastructure using the system
SQLite C library, with named database scopes, configuration-driven storage
roots, an explicit per-scope database execution boundary, transactional schema
initialization and versioning, lifecycle integration and the representative
demonstration.

| Component | Files |
|---|---|
| SQLite RAII boundary | `engine/include/moriarty/engine/sqlite.h`, `engine/src/sqlite.cpp` |
| Database scopes, execution boundary, schema versioning, readiness store, subsystem state machine | `engine/include/moriarty/engine/database.h`, `engine/src/database.cpp` |
| Demonstration | `engine/src/database_demo.h`, `engine/src/database_demo.cpp` |
| Executable mode | `engine/src/main.cpp` (`--database-demo`) |
| Focused verification | `engine/tests/database_test.cpp` (19 named checks) |
| Build integration | `engine/CMakeLists.txt` (system SQLite via pkg-config) |

SQL is the authoritative durable representation of engine information. Nothing
in this assignment implements the agentic execution loop or production
application schemas; those remain later assignments.

---

## 2. Native SQLite integration

The system SQLite C library (3.51.2 on this host) is linked through CMake with
`pkg_check_modules(MORIARTY_SQLITE3 REQUIRED sqlite3)`. No amalgamation is
vendored, no second embedded database is introduced, and no ORM or
general-purpose data abstraction framework exists. The boundary makes SQLite's
capabilities safe and convenient, not a reproduction of them.

`engine/include/moriarty/engine/sqlite.h` is the only place the engine discusses
SQLite as a facility. Ordinary C++20 RAII encapsulates:

- **`Connection`** — one owned `sqlite3` handle. `open()` (create if necessary),
  `applySettings()`, `close()` (checkpoints the WAL), `execute()` for
  parameterless SQL, `prepare()` for statements, `changes()` and
  `lastInsertRowid()`. Move-only; the destructor closes deterministically.
  Opened with `SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX`.
- **`Statement`** — one owned prepared statement. Binding for the ordinary
  SQLite value kinds (`bindNull`, `bindInteger`, `bindDouble`, `bindBoolean`,
  `bindText`, `bindBlob`, each with a three-argument form carrying an
  `ErrorInfo` and convenience overloads reporting success only). `step()`
  advances to the next row; `run()` executes through to completion. The
  destructor **finalizes** — resetting alone would leak the statement and keep
  the connection alive under `sqlite3_close_v2`.
- **`Transaction`** — explicit `begin()`/`beginImmediate()`/`commit()`/
  `rollback()`. A transaction that was neither committed nor rolled back is
  rolled back by its destructor. A failed commit leaves the transaction open,
  is reported, and the destructor then rolls it back.
- **`ErrorInfo`** — the SQLite result code plus the library's own diagnostic
  message, with `describe()`. Prepared SQL carrying trailing content beyond one
  statement is refused rather than silently ignored.

Parameterized SQL execution is supported directly through prepared statements
and binding. There is deliberately **no wrapper method per possible SQL
operation**.

`run()` versus `step()`: DML statements complete with `SQLITE_DONE` (no rows),
which `step()` correctly reports as "no row available". `run()` executes a
statement through to completion and is the honest way to execute an insert;
`step()` is for consuming query rows. This distinction was corrected during
verification (§12) rather than papered over.

---

## 3. Public interfaces and usage examples

```cpp
using namespace moriarty::engine;

sqlite::Connection connection;
sqlite::ErrorInfo error;

connection.open("/isolated/root/engine.db", error);

sqlite::ConnectionSettings settings;   // WAL, synchronous=FULL, busy 5000 ms, foreign keys
connection.applySettings(settings, error);

sqlite::Transaction transaction(connection);
if (transaction.beginImmediate(error))
{
    sqlite::Statement statement;
    connection.prepare("INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                       " VALUES (?, ?, ?, ?)", statement, error);
    statement.bindText(1, "engine");
    statement.bindText(2, "record");
    statement.bindInteger(3, 42);
    statement.bindText(4, "1");

    if (statement.run(error) && transaction.commit(error))
        ;   // durable only after commit succeeded
}
```

Database scopes and the subsystem:

```cpp
configuration::ConfigurationStore configStore;      // existing Assignment 3.1 infrastructure
database::DatabaseReadinessStore readiness;

auto subsystem = machines.create<database::DatabaseSubsystem>(
    configStore, readiness,
    std::vector<std::string>{ database::engineScopeName, "project-alpha" });

// ... drive ordinary execution opportunities until database:READY ...

auto scope = readiness.tryAcquireScope("project-alpha");   // empty when unavailable
scope->submit([](sqlite::Connection& connection, database::OperationResult& result)
              { /* parameterized SQL on the scope's own connection */ },
              handleId, failure);
```

---

## 4. Logical database scope resolution

A database scope is a **storage and ownership boundary**, not a requirement
that every subsystem have its own database. Logical scope identity is kept
separate from physical storage location:

- A subsystem names a scope (`database::engineScopeName` is the reserved engine
  scope; any other name is an independently named scope — project scopes are
  ordinary names such as a project identifier).
- `resolveScopePath()` resolves a name under the storage root. Names are
  sanitized: letters, digits, `.`, `-`, `_` only; emptiness, `.` and `..` and
  any separator are refused, so a logical identity can never smuggle a path.
- A subsystem identifies and accesses the appropriate scope without constructing
  arbitrary database paths itself.

Independent project scopes for separate projects are demonstrated (`engine.db`,
`project-alpha.db`, `project-beta.db` under one root), and isolation between
them is verified.

---

## 5. Physical storage isolation

- The storage root comes from the **existing Assignment 3.1 configuration
  infrastructure**: `database.storageRoot` is read through `Configuration`'s
  optional retrieval vocabulary with a defined default. No second configuration
  loader, parser or settings mechanism was introduced, and the configuration
  readiness and failure semantics are preserved unchanged.
- `DatabaseSubsystem` accepts an explicit `storageRootOverride` for isolated
  development and testing; when empty, the configured root is used. The
  demonstration passes an isolated temporary root (or `--database-storage-root=`).
- The experimental engine never opens, migrates, modifies or assumes ownership
  of the existing production TypeScript extension databases. All demonstration
  and test databases live in isolated scratch or temporary directories.
- WAL requires a local filesystem; a journal mode SQLite does not grant is
  reported rather than silently accepted.

A defect found during verification: the first demonstration run resolved scopes
from the configuration's default relative root and created
`moriarty-native-databases/` in the repository root. The override parameter was
added and the polluted directory removed; the repository root is clean again.

---

## 6. Connection ownership and threading

The approved independent state machine architecture is respected: potentially
blocking SQLite operations never execute synchronously on the common state
machine list processing context.

The chosen execution arrangement — the simplest practical ownership:

- **One `DatabaseScope` owns exactly one connection and one worker thread.**
  The connection is touched only by that scope's worker, so every write on one
  scope is serialized by construction, and unrelated scopes progress
  independently with **no global database execution lock**.
- Submissions are enqueued into a **bounded** queue; when full, submission is
  refused with a report rather than accumulating without bound.
- Completions are **observed**, never called back into the requester: a
  database-related state machine submits work, returns, and later polls its own
  completions through its states.
- Waiting happens on the worker's condition variable and on state machine
  opportunities — **no busy-waiting anywhere**.
- There is no general-purpose job scheduler, dependency graph or centralized
  execution controller.

`DatabaseScope` exposes `submit()`, `takeCompleted()`, `pendingCount()`,
`completedCount()`, `droppedCompletedCount()`, `isActive()`, `isStopped()` and
`shutdown()`. Completed records are bounded (256): the oldest is dropped and
counted when full.

---

## 7. Submission and completion semantics

- `submit(operation, handleId, failure)` never blocks and never waits. It is
  refused when the scope is stopped or the queue is at its bound.
- The worker executes operations in FIFO order on the scope's own connection.
- `takeCompleted(record)` observes one completion non-blockingly. During
  subsystem initialization every completion is an initialization completion;
  after readiness, consumers drain their own scopes directly.
- An in-flight operation is owned by the boundary even though it is neither
  queued nor yet completed — `isActive()` makes that state observable. (The
  first verification round exposed that pending and completed both read zero
  for an executing operation; `isActive()` was added rather than weakening the
  check.)
- Shutdown settles outstanding work explicitly: the running operation
  completes, queued operations are **explicitly failed as cancelled** (never
  silently dropped), the connection is closed on the worker thread, and the
  thread is joined.

---

## 8. Transaction guarantees

- Successful completion of a durable write is reported only after its
  transaction has **committed**; partial results are never presented as
  committed information.
- Failed or abandoned transactions are rolled back: explicit `rollback()`, or
  the destructor when neither commit nor rollback occurred.
- A failed commit is reported with its result code and diagnostic message; the
  destructor then rolls the transaction back.
- WAL mode is applied where appropriate; closing the last connection
  checkpoints and removes the WAL journal (verified: `-wal` and `-shm` are gone
  after a clean close).
- Separate databases do **not** participate in one crash-atomic transaction.
  Where atomicity across related information is necessary, the information must
  be colocated — this is stated in the interface documentation and inherited
  from specification §13.1.

---

## 9. SQLite configuration decisions

Defaults follow the durability semantics already established by the existing
TypeScript infrastructure, without reproducing its synchronous connection model:

| Setting | Default | Implication |
|---|---|---|
| `journal_mode` | `wal` | Readers do not block the writer; requires a local filesystem. A refused mode is reported. |
| `synchronous` | `FULL` | A committed transaction is fsynced before its write resolves. Not weakened for benchmark results. |
| `busy_timeout` | 5000 ms | A locked database is waited on (via SQLite's own blocking wait, not busy-waiting) before reporting busy. |
| `foreign_keys` | ON | Constraint enforcement per connection. |

All four are configurable through the engine configuration's `database` section
(`journalMode`, `synchronous`, `busyTimeoutMs`, `foreignKeys`) via the existing
retrieval vocabulary. Wrong-typed or unintelligible values are reported with
the configuration path, never coerced.

**Result codes.** The extended-result-code interface was probed on this library
and does not yield an extended code (`sqlite3_extended_result_codes` is a
setter; `sqlite3_errcode` returns the primary code even with the flag enabled).
`ErrorInfo` therefore reports the **primary** SQLite result code honestly
(`SQLITE_ERROR`, `SQLITE_BUSY`, `SQLITE_CONSTRAINT`, …) plus the library's
message. This is stated rather than glossed.

---

## 10. Schema initialization and versioning

A minimal reusable mechanism — no comprehensive migration framework is designed
before a demonstrated need exists:

- Explicit version identification through SQLite's `user_version` pragma.
- Version 0: create the demonstration tables and stamp the supported version,
  **transactionally**.
- Version equal to supported: repeatable verification; tables are ensured
  without changing the version or touching committed information.
- Version newer than supported: **recognized and refused** as an unsupported
  newer schema.
- Version older than supported: **recognized and refused**; migrations are not
  implemented before a need exists.
- Existing committed information is preserved by supported upgrades and by
  refusals (verified).

The demonstrated schema is minimal (`demo_records` plus the version pragma);
production schemas for conversations, tool operations, inference, context
management and agent ownership are deliberately not defined. There is no
database-per-state-machine-implementation design.

---

## 11. State machine lifecycle integration

`database::DatabaseSubsystem` is an ordinary independently registered state
machine (namespace `db`, states from the implementation range):

```text
system:INITIALIZING → db:AWAIT_CONFIGURATION → db:OPEN → db:AWAIT_OPEN
                     → db:READY  (operational)
                     → db:FAILED  (reported, settled, finished)
                     → system:SHUTDOWN → system:FINISHED
```

- **Configuration readiness is observed locally**: `AWAIT_CONFIGURATION` checks
  the `ConfigurationStore` in its own states and returns promptly. `NotReady`
  waits; `Failed` reports and settles; `Ready` proceeds. There is **no
  centralized dependency manager** and no sequenced startup await. The
  configuration readiness and failure semantics of Assignment 3.1 are preserved.
- **Database opening and schema verification** happen on each scope's worker
  thread through submitted initialization operations; the state machine
  submits, returns, and observes completions in `AWAIT_OPEN`.
- **Readiness is published separately from the machine**: `DatabaseReadinessStore`
  holds per-scope readiness (`NotReady`/`Ready`/`Failed`), failure reasons and
  acquirable scopes, under its own mutex, so readiness remains observable after
  the subsystem finishes and is retired. Consumers acquire and handle absence
  themselves; nothing is notified synchronously.
- **Reinitialization** settles the old boundaries, removes their stale
  publications and waits for configuration readiness anew.
- **Graceful shutdown** settles outstanding operations, releases resources
  (worker joins, connections close, WAL checkpoints) and reaches `FINISHED`.
- Blocking SQLite work never runs on the processing context (invariants
  A3, A16, A18); unrelated state machines keep receiving opportunities during
  delayed or contended database work (verified).

---

## 12. Diagnostics and dashboard integration

The existing Assignment 3 diagnostic infrastructure supports this assignment
without modification:

- The database subsystem is observable through the registered collection's
  diagnostic snapshot like any other instance: `implementationName()` returns
  `database`, and `describeState()` resolves its own states through the common
  per-implementation naming hook, delegating system states to the common base.
  No database-specific modification of the common state machine processor was
  required (verified by `database-diagnostic-visibility`).
- Current state, initialization/readiness phases and failure states are visible
  through resolved state names and the observed-transition history.
- **No SQL parameter contents, credentials or sensitive database contents** are
  exposed: failure reasons name files, scopes and failure kinds only.
- No additional dashboard widget was created; the existing diagnostic contract
  demonstrably supports the verification.

---

## 13. Demonstration

```text
engine/build/moriarty-engine --database-demo
engine/build/moriarty-engine --database-demo --database-storage-root=<dir>
engine/build/moriarty-engine --database-demo --engine-config=<file>
```

Exit status 0 on success. The demonstration uses **actual SQLite databases and
actual native state machine execution** and covers all eight required steps:

1. Initialization of independent database scopes (engine, project-alpha,
   project-beta) through the subsystem's multi-state lifecycle.
2. Submission and completion of database operations with observed handles.
3. Parameterized insertion and retrieval.
4. Transaction commit and rollback (committed row present, rolled-back row
   absent).
5. Independent progress during delayed database work: the unrelated state
   machine received 40 opportunities while the engine scope's operation was
   delayed; project-beta completed independently during the delay.
6. Isolation between project scopes (project-beta never sees project-alpha's row).
7. Graceful database shutdown (subsystem reaches `system:FINISHED`, readiness
   publications removed, connections closed).
8. Recovery of committed information: reopening recovers committed rows and
   never sees rolled-back rows. Running the demonstration a second time in a
   new process recovers the previous process's committed rows across an actual
   process restart (verified by running it repeatedly).

All demonstration databases are isolated under the temporary root
(`/tmp/moriarty-native-engine-database-demo` by default). The engine
configuration read is the sanitized fixture. No production database is touched.
The unrelated worker is synthetic and labelled as such.

Verified output excerpt (third consecutive run, recovering prior runs' rows):

```text
SQLite library version: 3.51.2
storage root: /tmp/moriarty-native-engine-database-demo
connection settings: journal=wal synchronous=full busyTimeoutMs=5000 foreignKeys=on

--- 1. scope initialization ---
  pass 0 | database subsystem: database:OPEN
  pass 1 | database subsystem: database:AWAIT_OPEN
  pass 2 | database subsystem: database:READY
scopes published: engine, project-alpha, project-beta

--- 4. transaction commit and rollback ---
committed-row present: yes
rolled-back-row present: no (rolled back)

--- 5. independent progress during delayed database work ---
unrelated state machine opportunities while engine work was delayed: 40
project-beta operation completed independently during the delay
delayed engine operation completed afterwards

--- 8. recovery of committed information ---
after reopening: committed-row recovered: yes
after reopening: rolled-back-row absent: yes
```

---

## 14. Verification

### Build

Clean configure and build in a fresh directory:

```text
cmake -S engine -B /tmp/native-build-a4 -DCMAKE_BUILD_TYPE=Debug
cmake --build /tmp/native-build-a4 --parallel 4
```

**Exit code 0. Zero compiler warnings and zero errors** across the whole tree
under `-Wall -Wextra -Wpedantic -Werror -Wimplicit-fallthrough=3`. The build's
captured stderr was empty. System SQLite 3.51.2 was found through pkg-config.

### Test results

```text
ctest --test-dir /tmp/native-build-a4 --output-on-failure
100% tests passed, 0 tests failed out of 81
Total Test time (real) = 2.06 sec
```

**Exit code 0.** Eighty-one entries: the sixty-two preserved Assignment 3.1
entries (unchanged in count and coverage — `engine_smoke`, twenty
`state_machine_*`, twelve `diagnostics_*`, eight `json_*`, seven
`configuration_*`, nine `provider_*`, five `loader_*`) plus nineteen new
database checks:

| Check | Coverage |
|---|---|
| `database-create-and-reopen` | creation, close, reopen, committed row recovery |
| `database-statement-lifecycle` | prepare, reset/rebind reuse, trailing-content refusal, closed-connection refusal |
| `database-parameter-binding-and-results` | all binding kinds, typed retrieval, null recognition, results end |
| `database-transaction-commit-and-rollback` | commit durable, rollback discarded, abandoned transaction rolled back by destruction |
| `database-error-propagation` | prepare/execute/step failures with codes and messages |
| `database-schema-initialization` | fresh transactional init, version stamping, repeatable, committed information preserved |
| `database-schema-version-recognition` | newer and older versions recognized and refused; committed information preserved |
| `database-settings-from-configuration` | fixture vocabulary, defaults, wrong-type and unintelligible reporting with path |
| `database-scope-resolution-isolation` | engine and independent project scopes, path-smuggling refusal |
| `database-configuration-readiness-gating` | NotReady waits, Failed reports and settles, unpublished engine configuration reported |
| `database-subsystem-lifecycle` | multi-state init to READY, readiness store, reinitialization, graceful shutdown |
| `database-concurrent-submission` | concurrent submissions from two threads all complete |
| `database-write-contention` | controlled contention: busy refused with no timeout, success after the lock clears |
| `database-independent-progress` | unrelated state machine progresses during a delayed database operation |
| `database-bounded-submission` | queue bound enforced; refusal names the bound |
| `database-shutdown-with-outstanding-work` | running operation settles, queued operations explicitly cancelled, journal released |
| `database-durable-recovery` | committed recovered, rolled-back never presented as committed |
| `database-resource-cleanup` | RAII release, WAL journal and shared-memory segment released, scope destruction settles, idempotent shutdown |
| `database-diagnostic-visibility` | instance observable in the diagnostic snapshot; system states named; retirement visible |

Deterministic fixtures and controlled contention are used; generous bounded
windows cover real threads rather than timing assumptions.

**Stability.** The thread-sensitive database checks were re-run with
`ctest --test-dir /tmp/native-build-a4 -R database --repeat until-fail:20` —
**exit code 0**, every check passing twenty consecutive runs.

### Defects found and fixed during verification

Verification found real defects, which is the point of doing it:

1. **`Transaction::begin` never marked the transaction open.** Commits and
   rollbacks were refused, schema initialization failed, and the subsystem
   never reached readiness. Fixed by setting the open flag on successful begin.
2. **`Statement`'s destructor only reset, never finalized.** Statements leaked,
   `sqlite3_close_v2` deferred the real connection close, and WAL journal files
   remained after "clean" closes. Fixed by finalizing in the destructor.
3. **Shutdown cancellation deadlock risk.** The cancel loop called
   `retainCompleted` while already holding the scope mutex. Fixed by collecting
   the queue under the mutex and retaining outside it.
4. **DML completion semantics.** `step()` on an insert correctly reports "no
   row", but callers treated that as failure. `run()` was added as the honest
   completion API rather than changing `step()`'s meaning.
5. **Extended result codes unavailable.** Probed empirically: the extended-code
   interface does not yield extended codes on this library. The primary result
   code is reported honestly (§9).
6. **Demo storage-root gap.** The first demo run used the configuration's
   default relative root and created `moriarty-native-databases/` in the
   repository root. The `storageRootOverride` parameter was added, the demo
   passes its isolated root, and the polluted directory was removed.
7. **Completion observation discarded non-matching records.** The concurrent
   check lost completions whose arrival order differed from observation order.
   Replaced with drain-all collection so none is lost.
8. **Shutdown test race.** Shutdown could cancel the "running" operation before
   the worker picked it up. Fixed by waiting until `isActive()` before shutdown.
9. **In-flight operations invisible.** An executing operation showed neither
   pending nor completed. `isActive()` was added to the scope boundary.
10. **Type-mismatch messages lacked the configuration path.** `DatabaseSettings`
    now wraps retrieval failures with the path it requested, preserving the
    underlying mechanism's semantics unchanged.

### Verification limitations

- **Sanitizer verification not exercised.** Sanitizer runtimes are not installed
  on this host. The database boundary introduces threads, so thread-sanitizer
  coverage is a genuine gap; recorded, not worked around.
- **Linux only.** No Clang, macOS or Windows verification.
- **Primary result codes**, not extended codes (§9).
- **No cross-database atomicity.** Separate databases do not share one
  crash-atomic transaction; colocating atomic information is the caller's
  responsibility (§8).
- **One worker per scope.** No connection pooling or multi-writer arrangement;
  sufficient for the demonstrated scale.
- **Demo recovery across restarts** is demonstrated by running the executable
  repeatedly against the same isolated root; within one process, recovery is
  demonstrated by closing and reopening connections.

---

## 15. Current limitations

- Schema versioning recognizes older/newer versions but implements no migrations
  (deliberately, before a demonstrated need).
- The demonstration schema is minimal; production application schemas are not
  defined (§7 of the assignment).
- Completed-operation records are bounded with drop-oldest counting; a consumer
  that does not drain eventually sees drops counted rather than unbounded growth.
- `registeredCount()`-style separate observations: readiness store reads and
  subsystem state reads are separate observations, not one atomic observation
  (inherited discipline from Assignment 2).
- The interim diagnostic transport remains stdout framing (Assignment 3); the
  database subsystem needs no changes when it is replaced.

---

## 16. Integration points for Assignment 5

Where later work connects, without being built here:

- **Database change notifications (Assignment 5).** Commit is the notification
  boundary: a committed transaction is the point after which interested
  subsystems may be informed; rollback is never announced. The completion
  observation contract (`takeCompleted`, status codes) gives the natural place
  where a post-commit dispatch would hook in, without a callback into requesters
  during execution.
- **Production schemas.** The schema versioning mechanism accepts a supported
  version and refuses newer/older ones; later assignments raise the supported
  version transactionally, preserving committed information.
- **Scope contracts.** Cross-scope identifiers must be resolvable and portable;
  the scope name mechanism is the resolution point. Export/backup semantics for
  portable projects remain a future contract.
- **Configuration.** Database settings already load through the existing
  mechanism; the planned JSON configuration assignment remains separate and no
  temporary parser was introduced.
- **Diagnostics.** The subsystem is already observable through the existing
  contract; no database-specific processor changes are needed for later work.

---

## 17. Repository state

Working tree on `feature/native-engine`, containing this assignment's
implementation, tests and documentation. The existing 62 native tests are
preserved unchanged in count and coverage. No production database, provider
configuration or unrelated TypeScript infrastructure was modified. No
packaging, Bootstrap or publishing was performed.

**Assignment 4 is complete and stops for operator review. Assignment 5 has not
been begun.**