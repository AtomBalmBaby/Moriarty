# Moriarty Native Engine — Assignment 5: Database Change Notifications and Subsystem Coordination

**Subproject:** `engine/`
**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §§3.2, 3.3, 17 (A19, A22, A23, A24, A6, A18), §19
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`
**Build and test:** `docs/native-engine/Native_Build_and_Test.md`
**Status:** Implemented, built and verified on `feature/native-engine`.

## 1. What this assignment is and is not

SQL remains the sole authoritative representation of durable information. This
assignment adds a mechanism through which independent subsystems become aware that
relevant information has changed. The mechanism:

- does not direct behaviour,
- does not determine a subsystem's next state,
- does not perform any subsystem's work,
- is not an authoritative record, and
- does not replace a database query.

Each receiving state machine remains responsible for examining the relevant
information and deciding what to do. The mechanism contains no subsystem-specific
execution logic and does not change when a new state machine implementation is
introduced.

Deliberately absent: TCP transport, a general-purpose communication protocol,
remote invocation, a TypeScript functional capability bridge, provider
communication or inference, NOW/WAS processing, context management, an agentic
execution loop, production application database schemas, centralized workflow
orchestration, Git integration, dashboard framework replacement, a message broker,
an event-sourcing framework, a workflow engine, durable notification logging and
any subsystem-specific notification type.

## 2. The notification contract

`engine/include/moriarty/engine/change_notification.h`

```cpp
enum class ChangeNature { Inserted, Updated, Deleted };

struct ChangeNotification
{
    std::string scopeName;      // the named database scope whose information changed
    std::string category;       // table name or logical information category
    std::int64_t recordId;      // affected record identity, or 0 when none is reported
    ChangeNature nature;        // the nature of the change, when useful
    std::uint64_t sequence;     // monotonic publication order; not a durable identity
};

struct SubscriptionInterest
{
    std::string scopeName;                 // exactly one database scope
    std::vector<std::string> categories;   // empty means every category of that scope
};
```

Properties of the contract:

- **Scope identity and information category are always present.** An interest never
  spans scopes: a consumer of one scope receives nothing from another even when a
  category name matches.
- **The affected record identity is optional.** `recordId == 0` means "information
  in this category changed, with no single record identity reported". A consumer
  that needs identities discovers them through its own relevance query.
- **No database record contents are ever carried.** A notification duplicates no
  database content in any queue, and diagnostic output carries names and counts
  only.
- **`sequence` is ordering only.** It is not a durable identity and carries no
  meaning across a restart.
- **No notification type is defined for any eventual engine subsystem.** The
  contract is the simplest common representation that satisfies the demonstrated
  requirements.

`ChangeNotification::describe()` produces a bounded human-readable rendering for
diagnostics. It never includes record contents.

## 3. SQLite integration and transaction guarantees

### 3.1 Investigated SQLite facilities

The mechanism uses SQLite's own change and transaction facilities. No SQLite
transaction tracking is reproduced: the engine does not count transactions, keep
its own commit bookkeeping or infer commit success. It observes what SQLite
reports.

The behaviour was established empirically against the system SQLite library
(3.51.2) before implementation, using scratch probes outside the committed source:

| Situation | update hook | commit hook | rollback hook |
|---|---|---|---|
| autocommit DML | fires per row | **fires after the commit** | — |
| explicit transaction → COMMIT | fires per row *during* the transaction | fires once at commit | — |
| explicit transaction → ROLLBACK | fires during the transaction | **not** fired | fires |
| abandoned transaction → close | fires during the transaction | not fired | fires on close |
| **failed COMMIT** (`SQLITE_BUSY`) | fires during the transaction | **not fired** | fires on later ROLLBACK |
| DDL | no row hook | fires (nothing staged) | — |

Two consequences drove the design:

1. A row-change indication does **not** establish that its transaction committed,
   so the update hook can only *stage* a change.
2. The commit hook fires only on a successful commit and never on a rollback or a
   failed commit, so it is the correct point at which staged changes become
   eligible for notification.

### 3.2 The integration

`engine/include/moriarty/engine/sqlite.h` adds:

- `RowChange` — SQLite's own reported row change: its operation code, the engine's
  reading of it, the attached database name, the table name and the row identity.
  It carries no record contents.
- `ChangeHooks` — registration and installation of the three hooks on one
  connection. The installed C callback always returns zero, so publication can
  never convert a commit into a rollback.

`SqliteRowId` is declared in the header so the header never includes `sqlite3.h`;
the C library types stay inside `engine/src/sqlite.cpp`.

`DatabaseScope` gains optional committed-change tracking
(`engine/include/moriarty/engine/database.h`):

- the constructor accepts an optional `notifications::ChangeDispatcher*`;
- hooks are installed on the scope's own connection, on the scope's own worker
  thread, once that connection is open;
- the update handler stages the change;
- the commit handler publishes the staged changes;
- the rollback handler discards them.

No second connection manager is introduced. The scope's single owned connection
and its single worker thread remain the execution and ownership boundaries
established by Assignment 4, and those guarantees are unchanged: bounded
submission, observed completions, explicit cancellation at shutdown, WAL
checkpointing on close.

### 3.3 Guarantees

- **Persist before notifying.** Publication happens in the commit hook, which
  SQLite invokes after the commit succeeded.
- **Rolled-back changes produce no committed-change notification.** Verified.
- **Failed commits produce no successful-change notification.** Verified with a
  deterministically failed commit (`SQLITE_BUSY`).
- **Multiple changes within one transaction are handled coherently.** All changes
  of one transaction are staged, and published together after the commit. Verified
  with explicit synchronization: nothing is published while the transaction is
  open, and all three changes become eligible together afterwards.
- **Publication cannot expose partially committed information.** Nothing is
  published before the commit; verified directly.
- **Staging is bounded.** When a transaction exceeds
  `DatabaseScope::defaultStagedChangeCapacity`, the remaining changes cannot be
  enumerated individually, so the commit publishes one indication per affected
  category with `recordId == 0`. Information is not silently dropped: the consumer
  discovers the records through its own query.
- **Operation completion retains Assignment 4's guarantees.** Publication is
  enqueue-only, so a transaction still completes normally.

### 3.4 Known visibility limitation, stated honestly

A connection-local hook observes changes made **through that connection**. It
cannot observe writes made directly by another connection or another process
outside the scope's boundary. This is not worked around, because correctness does
not depend on it: every consumer discovers relevant outstanding information
through ordinary database examination during initialization, reinitialization and
recovery. Direct external SQL mutation is therefore **not** assumed to be
observable. This is the visibility mechanism chosen for the current deployment
model, in which each scope owns exactly one connection used exclusively by that
scope's worker.

## 4. Notification infrastructure

`ChangeDispatcher` (`engine/src/change_notification.cpp`) provides:

- **One bounded publication queue** holding indications produced by database
  scopes. Publication is enqueue-only: a producer never waits for a consumer.
- **One bounded queue per registered consumer**, holding the indications relevant
  to that consumer.
- **Bounded fan-out.** `ChangeNotifier` drains at most
  `drainBatchLimit` indications per opportunity and returns promptly.

`ChangeNotifier` (`notify::DISPATCH`) is an ordinary independently registered state
machine. It receives recurring execution opportunities like every other instance,
performs one bounded amount of work per opportunity and returns. Its only
implementation-specific state is `DISPATCH`; shutdown uses the common system
vocabulary (`system::SHUTDOWN`), because an external shutdown or reinitialization
request is a legitimate operation on it like on any other machine. A
subsystem-specific shutdown value could not be reached by such a request.

Threading and execution ownership:

- Publication happens on the producing scope's own worker thread.
- Fan-out happens on the common processing context through the notification state
  machine's own opportunities.
- Consumers observe their own queues non-blocking; nothing calls back into a
  consumer.
- The dispatcher has exactly **one** mutex, never held across any other work, any
  database operation, any state machine body or any consumer. Because there is
  exactly one lock, no lock-ordering hazard exists.
- The only nesting in the engine is scope mutex → dispatcher mutex, which no other
  path inverts.

Non-obstruction:

- Notification production does not wait for a receiving subsystem.
- Notification handling does not obstruct the common state machine processor,
  unrelated database scopes, database transaction completion or other receiving
  subsystems. Verified.

### 4.1 Consolidation

Within one drained batch, indications with identical scope, category, record
identity and nature are merged into one and counted. **Only identical indications
merge**, so no distinct record identity or nature is lost. A consumer that needs
identities still discovers all of them through its own relevance query, so
consolidation cannot cause distinct work to be lost.

The refresh pattern performs its own further consolidation: a consumer that folds
every indication into a single refresh request loses nothing, because it examines
the authoritative database rather than trusting the indications.

### 4.2 Bounded buffering and overflow recovery

When a bounded queue is full, its oldest entry is dropped and counted, and the
affected consumers are told their view requires refreshing from the authoritative
database through `refreshRequired()` / `clearRefreshRequired()`.

This satisfies the requirement that information must not be silently lost in a
manner that could leave a subsystem permanently unaware of relevant outstanding
work:

- the authoritative database remains the discovery mechanism,
- the refresh report makes staleness explicit, and
- the consumer refreshes from the database rather than trusting an incomplete view.

## 5. Subscription and relevance semantics

```cpp
SubscriptionId subscribe(const std::string& consumerName,
                         const SubscriptionInterest& interest,
                         std::size_t queueCapacity, std::string& message);
bool unsubscribe(SubscriptionId subscriptionId);
```

- Registration is refused with a report when the interest names no scope, the
  dispatcher is closed, or the registration bound is reached.
- Registration and retirement are safe from any context, including during
  progression.
- Retirement respects the existing lifecycle: a consumer settles by retiring its
  own registration in its shutdown state, and the registered-instance processor
  retires the instance. Buffered indications are released with the registration.
- Multiple independent consumers may be interested in different scopes, different
  categories, or the same information for different purposes.
- Retirement loses nothing authoritative: unsettled identities remain discoverable
  in the database, and a re-registering consumer discovers them through ordinary
  database examination.

## 6. The two coordination patterns

### Pattern A — refresh

The consumer receives an indication that relevant information has changed, then
examines the authoritative database and refreshes its own working representation.
Several indications consolidate into one refresh request. The notification is a
hint, never the changed information.

Demonstrated by the demo's refresh consumer: 10 refreshes, 15 indications folded
into refresh requests, and the last observed outstanding count read from the
database.

### Pattern B — outstanding work discovery

The consumer receives an indication that relevant information may require
processing, examines the database using its own relevance criteria, and enqueues
**record identities**, never authoritative records, into a bounded local queue.
Before performing work it revalidates that the record is still relevant and not
already settled — the revalidation is part of the mutation itself:

```sql
UPDATE notification_demo_items SET settled = 1
WHERE id = ? AND settled = 0
```

A repeated indication therefore cannot execute settled work twice: the revalidating
mutation changes zero rows and the consumer reports the rejection. The receiving
state machine decides its own next state.

Demonstrated by the demo's outstanding-work consumer: 8 discoveries, 6 identities
enqueued, 6 settlements after revalidation, and 7 rediscoveries prompted by
indications.

## 7. Initialization, recovery and duplicate prevention

- **Started after relevant information has already been committed.** The
  outstanding-work consumer performs an initial discovery in its `SUBSCRIBE` state.
  Demonstrated: a consumer created after information was committed discovered 2
  previously committed outstanding records and settled both, with no notification
  stream replayed.
- **Reinitialized after processing some information.** `system::REINITIALIZING`
  resumes dispatching; nothing authoritative is discarded, and the consumer's
  next examination reflects current database state.
- **Temporarily unable to receive notifications.** The consumer's queue overflows,
  it is told its view requires refreshing, and it refreshes from the database.
- **Repeated notifications.** Counted, acted on through re-examination, and
  rejected by revalidation where the work is already settled.
- **Consolidated notifications.** Identical indications merge; distinct identities
  are preserved.
- **Restarted after the engine shut down.** Committed information is discovered
  through ordinary database examination. Verified by a genuine process restart in
  the focused tests, and by running the demonstration twice over the same isolated
  storage root, where the outstanding count grows by the committed transaction on
  each run.

**No durable notification logging was introduced.** Database reconstruction is
sufficient for every demonstrated requirement, so a durable notification stream is
not needed.

## 8. Diagnostics integration

The notification subsystem is observable through the **existing** Assignment 3
diagnostic infrastructure, with no new dashboard framework and no redesign of the
widget:

- `ChangeNotifier` is an ordinary registered instance, so it appears in the existing
  diagnostic snapshot with `implementationName() == "notification"` and state names
  resolved through its own namespace (`notification:DISPATCH`, and the common
  `system:*` names).
- Operational readiness is its published state; it is observable and retirable like
  any other instance.
- Accounting is publicly readable: `subscriptionCount()`, `drainedCount()`,
  `batchCount()`, `droppedCount()`, and `ChangeDispatcher::subscriptionStatuses()`
  carrying consumer names, pending/received/consolidated/dropped counts and the
  refresh-required flag.
- No sensitive database contents are exposed anywhere: notifications carry no
  record contents, and diagnostic accounting carries names and counts only.
- `DiagnosticRecord` was **not** modified, so the existing diagnostic presentation
  infrastructure is unchanged and no TypeScript verification was required.

## 9. Lifecycle

`ChangeNotifier` states:

| State | Meaning |
|---|---|
| `system::INITIALIZING` | common vocabulary; proceeds to dispatching |
| `notify::DISPATCH` (0x0100) | one bounded fan-out per opportunity; returns promptly when nothing is pending |
| `system::REINITIALIZING` | resumes dispatching; nothing authoritative is discarded |
| `system::ERROR` | drains what remains, then shuts down |
| `system::SHUTDOWN` | settles outstanding obligations: drains remaining published indications so nothing queued is silently discarded, closes the dispatcher, then finishes |
| `system::FINISHED` | responsibilities settled |

`ChangeDispatcher::close()` refuses new registrations and new publications, with
counted refusal rather than silent acceptance. Closing is a lifecycle decision
taken after subsystems have settled, so no producer is still publishing at that
point. Already queued indications remain retrievable.

With no registered consumer the notifier still receives opportunities and returns
promptly, so the engine operates correctly with no interested subsystem and no
connected diagnostic consumer.

## 10. Demonstration instructions

```text
cmake -S engine -B engine/build
cmake --build engine/build

engine/build/moriarty-engine --notification-demo
engine/build/moriarty-engine --notification-demo --database-storage-root=<dir>
```

The demonstration uses actual SQLite transactions and actual independent native
state machines. All demonstration databases are isolated from production data under
an isolated storage root (a temporary directory by default), and the demonstration
schema is minimal (`notification_demo_items`, `notification_demo_notes`). The engine
configuration read is a sanitized fixture. No production TypeScript database is
opened, migrated, modified or assumed. It exits with status 0.

Registered participants:

- a **producer** committing information and also rolling a transaction back;
- a **refresh consumer** (Pattern A);
- an **outstanding-work consumer** (Pattern B);
- a **counting observer** — a second independent consumer of the same information;
- a **category observer** interested in a different information category;
- a **slow observer** with a tiny bounded queue that never drains;
- an **alpha observer** interested in an unrelated database scope;
- an **independent progressor** demonstrating independent progression;
- the **notification state machine** and the database subsystem.

Observed in the verified run (SQLite 3.51.2, isolated temporary storage root):

1. Successful transaction followed by notification — 6 committed transactions, 19
   indications published, 17 from the engine scope and 2 from the project scope.
2. Rollback without a committed-change notification — 1 rolled-back transaction;
   1 staged change discarded, none published.
3. Relevant consumers examining the committed information — the refresh consumer
   read the outstanding count from the database; the outstanding-work consumer
   enqueued identities and settled them.
4. Uninterested consumers unaffected — the category observer received only its own
   category's single indication; the alpha observer received only its own scope's
   two indications.
5. Consolidation — 1 consolidated indication from a transaction that changed the
   same row twice.
6. A slow consumer not obstructing producers or other consumers — it never drained,
   reported `refreshRequired`, and the producer, the unrelated scope and the
   unrelated state machine all completed independently (66 opportunities).
7. Duplicate indications not causing duplicate settled work — settlement is
   revalidated.
8. A newly initialized consumer discovering previously committed outstanding
   information — discovered 2 records at initialization and settled both.
9. Recovery after an actual process restart — running the demonstration twice left
   4 then 8 outstanding rows in the project scope, discovered through ordinary
   database examination.
10. Graceful subsystem shutdown — dispatcher closed, 0 registrations remaining,
    database subsystem `system:FINISHED`, readiness store empty, 13 instances
    retired, registered count 0.

An earlier Pattern B consumer was also retired independently while the rest of the
engine kept running, demonstrating that consumers are independently registerable
and removable.

## 11. Verification results

```text
cmake -S engine -B engine/build
cmake --build engine/build
ctest --test-dir engine/build --output-on-failure
```

**Actual result: 99 CTest entries, 99 passed, 0 failed, exit code 0, total time
3.07 s.**

The 81 pre-existing native tests are preserved unchanged in count and behavioural
coverage: `engine_smoke`, twenty `state_machine_*`, twelve `diagnostics_*`, eight
`json_*`, seven `configuration_*`, nine `provider_*`, five `loader_*` and nineteen
`database_*`.

The 18 new `notification_*` checks:

| Check | Coverage |
|---|---|
| `notification-commit-publishes` | successful transaction notification; scope, category, record identity and nature reported |
| `notification-rollback-suppression` | rollback produces no notification; the row is absent from the database |
| `notification-failed-commit-suppression` | a deterministically failed commit (`SQLITE_BUSY`) produces no notification and is reported as failure |
| `notification-multiple-changes-one-transaction` | nothing published while the transaction is open; all three changes eligible together after commit |
| `notification-scope-isolation` | each scope's consumers receive only their own scope's indications |
| `notification-relevance-filtering` | category interest, other-category interest and every-category interest |
| `notification-multiple-subscribers` | three independent consumers of the same information |
| `notification-subscription-registration-retirement` | refusal reporting, registration bound, idempotent retirement, buffered-indication release |
| `notification-consolidation` | identical indications merge; distinct identities and natures preserved |
| `notification-bounded-buffering-overflow` | bounded publication and consumer buffering; overflow counted and refresh reported; database still shows all outstanding records |
| `notification-slow-consumer-isolation` | a backed-up consumer neither accumulates nor obstructs a producer, an unrelated scope or the processor |
| `notification-independent-progression` | an unrelated state machine progresses while notification work proceeds |
| `notification-duplicate-indications` | repeated indications; the second settlement is rejected by revalidation |
| `notification-outstanding-work-revalidation` | identities enqueued not records; settlement after revalidation; repeated indications prompt re-examination and find no outstanding work |
| `notification-initialization-with-committed-information` | a fresh instance discovers previously committed outstanding information with nothing replayed |
| `notification-recovery-after-process-restart` | a genuine second process (`fork`/`exec`) discovers and settles previously committed outstanding information |
| `notification-graceful-shutdown-cleanup` | shutdown drains rather than discards; closed dispatcher refuses registration; stopped scope refuses submission with a report |
| `notification-diagnostic-visibility` | observable through the existing diagnostic snapshot with named states; counts observable; retirement leaves the snapshot |

Compiler warnings: the build uses `-Wall -Wextra -Wpedantic -Werror` plus
`-Wimplicit-fallthrough=3` on GCC and Clang, and `/W4 /WX` on MSVC. The build
produced **no warnings** and exit code 0.

Determinism: focused fixtures and explicit synchronization are used rather than
fragile timing assumptions. The multi-change check holds its transaction open under
an explicit release flag; the failed-commit check constructs `SQLITE_BUSY`
deterministically with rollback journal mode and `busy_timeout = 0`. Generous
bounded windows are used only where real threads are involved, and no check depends
on a specific scheduler cadence.

Every test database lives in an isolated scratch directory under the temporary
directory, one per process. No production database is opened, migrated, modified or
assumed.

Focused TypeScript verification was **not** run, because the existing diagnostic
presentation infrastructure was not modified.

## 12. Current limitations

- **Sanitizer coverage remains outstanding.** The `thread`, `address` and
  `undefined` sanitizer runtimes are not installed on the development host, so the
  existing optional sanitizer verification could not be exercised for this
  assignment. This is recorded as a limitation, not worked around.
- **Connection-local visibility.** A hook observes only changes made through its own
  connection. Direct external SQL mutation outside a scope boundary is not assumed
  observable; consumers discover it through database examination.
- **Staged-change bound.** A transaction exceeding the staging bound publishes one
  identity-free indication per affected category rather than every record identity.
- **No durable notification log.** Deliberately absent; database reconstruction is
  sufficient for every demonstrated requirement.
- **No cross-process or cross-host notification.** TCP transport and any general
  communication protocol are deferred to later assignments.
- **Demonstration scope.** The demonstration schema is minimal and the consumers are
  demonstration fixtures. Production application schemas, the agentic loop and every
  real subsystem are deferred.
- **Interim diagnostic transport.** Diagnostic records still use the framed
  standard-output mechanism from Assignment 3, to be replaced by the production
  engine transport without redesigning records or the widget.

## 13. How a future independent subsystem subscribes and processes changes

A future subsystem registers its own interest and decides its own next state. It
never asks the notification mechanism to do its work.

```cpp
// Declared by the subsystem itself; no modification to the mechanism is needed.
SubscriptionInterest interest;
interest.scopeName = projectName;            // one database scope
interest.categories = { "invocations" };     // the information category it cares about

std::string message;
subscriptionId = dispatcher.subscribe("inference-dispatch", interest, 64, message);
```

Pattern A — refresh, in the subsystem's own states:

```cpp
switch (state)
{
    case dispatch::REFRESH_PENDING:
    {
        // Examine the authoritative database; the notification was only a hint.
        submitRefreshQuery();
        state = dispatch::AWAIT_REFRESH;
    }

        break;

    case dispatch::AWAIT_REFRESH:
    {
        if (!observeCompletion(awaitingHandle_))
            return;                     // own waiting, prompt return

        workingRepresentation = refreshResult;
        dispatcher.clearRefreshRequired(subscriptionId);
        state = dispatch::WAITING;
    }

        break;

    default:
    {
        state = system::ERROR;
    }

        break;
}
```

Pattern B — outstanding work discovery:

```cpp
case dispatch::DISCOVER:
{
    std::vector<ChangeNotification> indications;
    dispatcher.takeNotifications(subscriptionId, indications, 32);

    if (dispatcher.refreshRequired(subscriptionId))
        dispatcher.clearRefreshRequired(subscriptionId);   // refresh from the database

    if (!indications.empty())
    {
        submitRelevanceQuery();       // the subsystem's own relevance predicate
        state = dispatch::AWAIT_DISCOVERY;
    }
}

    break;

case dispatch::AWAIT_DISCOVERY:
{
    if (!observeCompletion(awaitingHandle_))
        return;

    for (const auto recordId : discoveredIds)
        localQueue.push_back(recordId);    // identities, never authoritative records

    state = dispatch::PROCESS;
}

    break;

case dispatch::PROCESS:
{
    if (localQueue.empty())
    {
        state = dispatch::WAITING;
        return;
    }

    // Revalidation is part of the mutation, so duplicate indications cannot
    // execute already settled work twice.
    submitSettlement(localQueue.front());
    state = dispatch::AWAIT_SETTLE;
}

    break;
```

The subsystem owns its query, its relevance criteria, its queue bound, its timing
and its next state. The mechanism supplies only the indication that relevant
information changed.