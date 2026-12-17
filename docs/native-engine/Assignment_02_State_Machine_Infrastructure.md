# Moriarty 0.2.0 Native Engine — Assignment 2 Implementation

**Assignment:** 2 — State machine infrastructure and registered-instance list processor
**Assignment 2.1:** foundation correctness and naming consistency (corrective)
**Author:** Moriarty Two (Jarvis)
**Branch:** `feature/native-engine`
**Assignment 1 checkpoint:** `76b48892` (accepted)
**Assignment 2 reviewed source:** `06ad8c4a92a468770d50f49f1f695c97944e238d`
**Governing authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` Revision 1.1, §§4–6, §9, §11, §19
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`

Where an earlier implementation proposal conflicts with the approved supplementary requirements in §19, the approved requirements take precedence. Assignment 2.1 is a bounded corrective assignment, not an architectural redesign: the accepted architecture, `StateCell`, direct assignment syntax, namespaced enums and the reserved system range, implementation-owned switch statements, deferred external state changes at opportunity boundaries, state-owned monotonic timing, same-state assignment without restamping, the `std::list` collection, deferred admission and ordinary C++ garbage collection are all retained.

---

## 1. What is implemented

The common state machine infrastructure and the registered-instance list processor that form the execution foundation of the native engine. Nothing application-specific is implemented: no SQLite, no database notification, no TCP, no JSON codec, no dashboard, no TypeScript bridge, no inference provider, no NOW/WAS processing and no agentic execution loop.

| Path | Role |
|---|---|
| `engine/include/moriarty/engine/state_machine.h` | System state vocabulary, state representation, state cell, common base |
| `engine/include/moriarty/engine/state_machine_list.h` | Registered collection and list processor |
| `engine/src/state_machine.cpp` | Common base and state cell implementation |
| `engine/src/state_machine_list.cpp` | List processor implementation |
| `engine/src/demo_state_machines.h`, `engine/src/demo_state_machines.cpp` | Synthetic demonstration state machines |
| `engine/src/main.cpp` | Development executable running the synthetic demonstration |
| `engine/tests/state_machine_test.cpp` | Focused verification, one named CTest per area |
| `engine/CMakeLists.txt` | Core library, executable, smoke test, twenty named checks, optional sanitizer |

`engine/tests/smoke_test.cpp` is unchanged, so the Assignment 1 smoke coverage is preserved.

The common infrastructure is built as `moriarty_engine_core`, linked by both the development executable and the verification executable, so verification exercises the production interfaces rather than a copy or a substitute.

---

## 2. Common system state values

Defined in `namespace moriarty::engine::system`. Only the states presently justified by the foundation are defined; the reserved range is not populated speculatively.

| Value | Name | Meaning |
|---|---|---|
| `0x0000` | `INITIALIZING` | The machine is being brought up. |
| `0x0001` | `REINITIALIZING` | A request to bring the machine up again after failure, configuration change or reinitialization. |
| `0x0002` | `ERROR` | An error condition is being handled. Reaching it does not end the machine; it still settles. |
| `0x0003` | `SHUTDOWN` | Shutdown is in progress; outstanding obligations are settled here. |
| `0x0004` | `FINISHED` | Responsibilities settled and owned runtime resources released. The explicitly recognized finished state. |

Boundary constants: `system::reservedRangeEnd` = `0x00FF`, `system::implementationRangeStart` = `0x0100`.

---

## 3. State representation

```cpp
using StateValue   = std::uint32_t;   // the state identifier representation
using InstanceId   = std::uint64_t;   // unique runtime instance identity
using PendingState = std::uint64_t;   // one recorded external request

constexpr PendingState pendingStateNone = ~std::uint64_t{ 0 };
```

State enums are namespaced and unscoped with the fixed underlying type `StateValue`, which is what makes the mandatory switch convention work verbatim:

```cpp
namespace system  { enum State : StateValue { INITIALIZING = 0x0000, /* ... */ }; }
namespace worker  { enum State : StateValue { VALIDATE = 0x0100, /* ... */ }; }
```

An implementation writes `state = worker::RESOLVE;` and `switch (state)` with `case worker::WAIT:` and `case system::ERROR:` directly, with no cast and no wrapper.

**The no-request sentinel cannot conflict.** Every valid state identifier is a `StateValue`, and every `StateValue` is below 2^32. `pendingStateNone` is the only value with its upper half set, so it can never equal a valid state identifier whatever an implementation chooses its own state values to be. One pending value is therefore sufficient and no request queue is required.

**Implementation decision.** Implementation-specific state values begin at the same value (`0x0100`) in every implementation. A bare numeric value therefore does not identify which implementation produced it. That is harmless inside an implementation, which interprets only its own states, but it means **state naming must be per implementation**. The demonstration exposes `describeState` as a static member of each synthetic implementation and keeps a per-instance naming resolver. A future diagnostic facility must resolve names the same way.

---

## 4. The common state machine interface

`moriarty::engine::StateMachine` is the common base.

**Public surface**

| Member | Purpose |
|---|---|
| `StateMachine(StateValue initial = system::INITIALIZING)` | Constructs with a unique instance identity and an initial state. |
| `virtual ~StateMachine()` | Safe destruction; derived implementations release their owned resources. |
| `id()` | Unique runtime instance identity, allocated by the common infrastructure. |
| `currentState()` | Publicly readable actual current state. |
| `stateSnapshot()` | State together with its entry time, as one consistent reading. |
| `stateEnteredAt()`, `stateElapsed()` | Monotonic state-entry time and elapsed time in the current state. |
| `isFinished()` | Explicit finished-state recognition: the current state is `system::FINISHED`. |
| `requestState(StateValue)` | Public external state change request. |
| `virtual advance() final` | One bounded execution opportunity. `final`, so no implementation can override the opportunity semantics. |
| `tryClaimProcessing()`, `releaseClaim()`, `isClaimed()` | Per-instance processing ownership. |

**Protected surface**

| Member | Purpose |
|---|---|
| `state` | The state variable. Directly assignable internally. |
| `execute()` | The implementation-owned progression hook containing the ordinary state switch. |

The base is non-copyable. There is deliberately **no** handler-dispatch framework, transition map, observer registration mechanism or centralized state transition policy. The base provides infrastructure, not execution policy.

`StateSnapshot` carries `{ StateValue state; std::chrono::steady_clock::time_point enteredAt; }`.

---

## 5. State publication and its synchronization guarantee

`StateCell` holds the published value and its entry timestamp as plain members covered by **one mutex**, and reads and writes both inside a single short critical section.

**Guarantee:** a `stateSnapshot()` always contains a matching state and entry timestamp. Because both fields are read in one critical section, a reader can never observe one state's value together with another state's entry timestamp.

**Why a mutex rather than separate atomics.** Ordering between two separate atomic stores does not make a two-field reading coherent: a reader may acquire the old value and the new timestamp, or the new value and the old timestamp. Release/acquire ordering establishes happens-before relations between operations, not atomicity across two variables. The previous implementation had exactly that defect. A plain pair under one critical section is the simplest mechanism that provides the required guarantee.

**No lock-free assumption.** Correctness rests on the critical section, not on any particular atomic representation. The implementation does not assume that any atomic type is lock-free, and does not pack the state and timestamp into a single word.

**Readers cannot obstruct progression.** The mutex is held only for the value read or the value-and-stamp update. It is never held across a state body, across an execution opportunity, or across any other work. A diagnostic reader therefore contends only for a negligible critical section. No general-purpose synchronization framework is involved.

**Assignment semantics, unchanged:**
- Assigning a different value is a state entry: it stamps a new monotonic entry time and publishes the value, together, inside the same critical section.
- Assigning the value the machine already holds is a stay, not a re-entry, and does not restamp the entry time. This keeps state-owned elapsed measurement independent of scheduling pass count (A29, A31).

---

## 6. Internal and external state change semantics

**Internal assignment.** A derived implementation assigns its own state variable directly:

```cpp
state = worker::RESOLVE;
```

It is not required to call the public setter for its own transitions.

**External request.** `requestState()` stores the requested value into the single atomic pending representation. It is **not applied in place**. The chosen semantics:

> An externally requested state change becomes effective **at the beginning of the next execution opportunity**, before that opportunity's state switch runs.

**Synchronization guarantee.** Consumption is one atomic `exchange()` against `pendingStateNone`, so reading the pending value and clearing it cannot be separated:

- A request stored **before** the exchange is consumed by it.
- A request stored **after** the exchange is still pending and is applied at the next opportunity. It cannot be discarded by a later flag update, because there is no separate flag.
- The previous two-variable mechanism had a window in which a request arriving after the value was read but before the pending flag was cleared was lost. That window no longer exists.

Consequences, all verified:

1. **No mid-body interference.** An ongoing opportunity is not interrupted part-way through a state body.
2. **Last-request-wins before consumption.** Several requests recorded before consumption mean the last recorded request wins.
3. **A request after consumption survives.** It remains pending for the next opportunity.
4. **Unhandled requests are handled by the implementation.** A request naming a state the implementation does not handle reaches that implementation's own `default:` case.
5. **Cleanup responsibility is retained.** An externally requested shutdown, reinitialization or error state does not relieve the machine of performing appropriate cleanup and progression.

**Lifecycle semantics for the finished state.** `advance()` performs three ordered steps: recognize an already-finished machine, apply the pending request, then execute — with a finished check between the last two.

- An externally applied `FINISHED` state ends the machine and **its state body is not executed**. Without that check, an externally applied finished state would fall into the implementation's `default:` case and be resurrected into error handling, which is precisely the defect the corrective assignment requires to be prevented.
- A finished machine performs no work on any later opportunity, so it is not resurrected.
- A finished instance is retired by the processor and its processing claim is released.

---

## 7. Registered collection, admission and garbage collection

`moriarty::engine::StateMachineList` uses `std::list`.

| Member | Purpose |
|---|---|
| `admit(shared_ptr<StateMachine>)` | Admit a registered instance. Safe from any context, including during progression. |
| `create<Machine>(arguments...)` | Construct, admit and hand back the owning reference. |
| `processOnce()` | One processing pass. Returns the number of instances that received an opportunity. |
| `registeredCount()`, `retiredCount()` | Cumulative accounting counters. |
| `diagnosticSnapshot()` | Explicit copy of the active collection's identity, published state and entry time. |

**Ownership and duplicate registration.** Each instance carries a per-instance processing claim, taken by an atomic compare-exchange before it enters the collection. Multiple independent objects of one implementation are legitimate; multiple registrations of one object are not. A second `admit()` of the same object — whether it is still awaiting admission or already active — is refused, and the same refusal prevents a second processor from taking ownership of an instance that is already registered. The claim is held per instance, so no global registry or resource arbitration is introduced. Claims are released on retirement and when a processor is destroyed, so instances are not permanently claimed.

**Registration accounting.** The count is incremented inside the same critical section as the successful admission, so another context can never observe an admitted, executed and retired instance whose registration count had not yet been recorded. Retirement accounting is correspondingly consistent: `registeredCount()` is decremented and `retiredCount()` incremented in the same critical section as the structural removal, so every admitted instance is either still registered or has been retired.

**Snapshot scope, defined explicitly.** `diagnosticSnapshot()` reports **only the active collection**. Instances still awaiting admission are counted by `registeredCount()` but are not listed until they are spliced in at the start of a pass. `registeredCount()` and `diagnosticSnapshot()` are two separate observations; calling both does **not** constitute one atomic observation, and no such guarantee is provided or claimed.

**Deferred admission.** Instances admitted during a pass are queued in `awaitingAdmission_` and spliced into `active_` at the start of the following pass, so an in-progress traversal is never invalidated. The dynamically admitted instance is not traversed in the pass that admitted it.

**Garbage collection, with destruction outside the mutex.** Structural removal of finished instances happens under `listMutex_`. Ownership release happens **outside** it:

```text
under listMutex_:  collect finished entries, erase them structurally,
                   decrement registeredCount_, increment retiredCount_
outside listMutex_: releaseClaim(), then reset() each collected reference
```

Releasing the final ownership reference outside the mutex runs the derived destructor without the mutex held, so a destructor that legitimately interacts with the collection cannot deadlock the processor. There is no dedicated collection thread or subsystem; garbage collection is ordinary retirement and destruction through standard-library ownership.

**Lock ordering.** Only one order exists — `listMutex_` then the state cell mutex. `StateCell` never holds its mutex while acquiring `listMutex_`, and destruction happens outside `listMutex_`, so a destructor that calls into the collection follows the same order. No inversion is possible.

---

## 8. The list processor's execution arrangement

`processOnce()` does exactly four things:

1. admits queued instances;
2. traverses `active_` in registration order;
3. gives each unfinished instance one bounded execution opportunity;
4. collects finished instances and releases their ownership.

Chosen arrangement, and why:

- **One bounded pass per call, no spinning.** The caller decides the cadence; the cadence never determines the correctness of state-owned timing.
- **No copy of the collection per traversal.** The traversal iterates `active_` directly. `diagnosticSnapshot()` is an explicit copy taken for diagnostics only and never drives a traversal.
- **One processing context drives passes.** Registration may be requested from any context. Concurrent `processOnce()` calls are not supported; this is a documented limitation, not a reentrancy mechanism.
- **The collection mutex guards structure changes and accounting only.** It is never held across a state machine's execution, so unrelated work is never obstructed and registration is never delayed by progression.
- **No** ready queue, dependency resolver, global resource arbitration, priority scheduler, domain-specific timing policy, mandatory per-instance reentrancy guard or hardware-specific execution topology.
- **No thread-per-instance arrangement is prescribed.**

---

## 9. Diagnostic independence

The actual current state and identity of registered instances are available through `currentState()`, `stateSnapshot()`, `id()` and `diagnosticSnapshot()`.

- No mandatory `TransitionObserver` callback is introduced.
- No diagnostic consumer is invoked synchronously during state progression.
- The state machine does not know which consumers exist.
- Progression operates correctly with no diagnostic consumer present.
- Diagnostic inspection does not remove instances and does not change state or drive progression.

Structured diagnostic delivery and dashboard integration belong to Assignment 3.

---

## 10. Native C++ naming

Naming is standardized throughout the subproject and is recorded as mandatory in `docs/native-engine/Native_Coding_Conventions.md` §1.1:

| Category | Convention | Example |
|---|---|---|
| Classes and types | PascalCase | `StateMachineList` |
| Functions and methods | camelCase | `currentState()` |
| Local variables and parameters | camelCase | `requestedState` |
| Private data members | camelCase with trailing underscore | `registeredCount_` |
| Protected data members | camelCase | `state` |
| Ordinary named constants | camelCase | `reservedRangeEnd` |
| State enum constants | UPPER_CASE | `REINITIALIZING` |
| Namespaces | lowercase | `moriarty::engine` |
| Source and header filenames | snake_case | `state_machine.cpp` |

No compatibility aliases are retained for the superseded names. Standard-library and third-party identifiers keep their original names. The mandatory switch/case scope and break placement convention is unchanged: every `case` and `default` body has an explicit scope block, the braces occupy separate lines, and the terminating `break;` lies outside the scope block after a blank line.

---

## 11. How to create a new state machine implementation

1. Define an implementation namespace containing its own state enum, starting at `system::implementationRangeStart`.
2. Derive publicly from `moriarty::engine::StateMachine`, choosing the initial state in the constructor.
3. Override the protected `execute()` with an ordinary `switch (state)` following the mandatory convention.
4. Release owned runtime resources in the destructor.
5. Register the instance with a `StateMachineList`.

```cpp
namespace worker
{
enum State : moriarty::engine::StateValue
{
    VALIDATE = 0x0100,
    SUBMIT   = 0x0101,
    WAIT     = 0x0102,
    RESOLVE  = 0x0103
};
}

class Worker final : public moriarty::engine::StateMachine
{
public:
    Worker(std::chrono::milliseconds waitTimeout)
        : StateMachine(worker::VALIDATE), waitTimeout_(waitTimeout)
    {
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case worker::VALIDATE:
            {
                state = worker::SUBMIT;
            }

                break;

            case worker::WAIT:
            {
                if (completed())
                    state = worker::RESOLVE;
                else if (stateElapsed() >= waitTimeout_)
                    state = moriarty::engine::system::ERROR;
            }

                break;

            case moriarty::engine::system::ERROR:
            {
                state = moriarty::engine::system::SHUTDOWN;
            }

                break;

            case moriarty::engine::system::SHUTDOWN:
            {
                releaseOwnedResources();
                state = moriarty::engine::system::FINISHED;
            }

                break;

            default:
            {
                state = moriarty::engine::system::ERROR;
            }

                break;
        }
    }

private:
    std::chrono::milliseconds waitTimeout_;
};
```

Registration:

```cpp
moriarty::engine::StateMachineList machines;
auto worker = machines.create<Worker>(std::chrono::milliseconds(2000));
machines.processOnce();                             // one bounded opportunity per instance
worker->requestState(moriarty::engine::system::SHUTDOWN);
```

Registering the same object twice is refused, as is registering it to a second processor.

---

## 12. Verification

Build commands:

```text
cmake -S engine -B engine/build
cmake --build engine/build
ctest --test-dir engine/build --output-on-failure
engine/build/moriarty-engine
```

**Compiler and warnings.** GCC 16.2.1, CMake 4.3.0, C++20. Warning configuration `-Wall -Wextra -Wpedantic -Werror` plus `-Wimplicit-fallthrough=3`. The build produced **zero compiler warnings** and an empty stderr. Target set: `moriarty_engine_core`, `moriarty-engine`, `engine_smoke_test`, `state_machine_test`.

**Test results.** 21 registered CTest entries, all passing, exit code 0, total real time 0.95 s.

| # | Test | Result |
|---|---|---|
| 1 | `engine_smoke` (Assignment 1 coverage, preserved) | Passed, 0.20 s |
| 2 | `state_machine_ordered-progression` | Passed |
| 3 | `state_machine_instance-independence` | Passed |
| 4 | `state_machine_waiting` | Passed |
| 5 | `state_machine_state-owned-transitions` | Passed |
| 6 | `state_machine_timing` | Passed, 0.61 s |
| 7 | `state_machine_external-state-access` | Passed |
| 8 | `state_machine_concurrent-interaction` | Passed, 0.04 s |
| 9 | `state_machine_dynamic-registration` | Passed |
| 10 | `state_machine_garbage-collection` | Passed |
| 11 | `state_machine_shutdown` | Passed |
| 12 | `state_machine_diagnostic-independence` | Passed |
| 13 | `state_machine_coherent-snapshot` | Passed |
| 14 | `state_machine_request-last-wins` | Passed |
| 15 | `state_machine_request-after-consumption` | Passed |
| 16 | `state_machine_request-concurrency` | Passed |
| 17 | `state_machine_destruction-outside-mutex` | Passed |
| 18 | `state_machine_accounting-concurrency` | Passed, 0.06 s |
| 19 | `state_machine_duplicate-registration` | Passed |
| 20 | `state_machine_processor-ownership` | Passed |
| 21 | `state_machine_external-finished-handling` | Passed |

**Assignment 2.1 regression coverage**

| Required regression | Verification |
|---|---|
| Coherent state and timestamp snapshots under concurrent publication | `coherent-snapshot`: a fixture records every pair it actually publishes on the publishing thread; a concurrent reader collects 2000 snapshots and every observed pair must be in that published set. A mixed pair of one state's value with another state's timestamp is not in the set, so this discriminates the defect. A deterministic sub-check confirms a snapshot taken immediately after an assignment pairs the new value with its own entry timestamp. |
| Requests concurrent with consumption | `request-concurrency`: a thread requests continuously while the processor runs; requests are applied without deadlocking, and one further request made afterwards is applied exactly once. |
| Last-request-wins before consumption | `request-last-wins`: two distinct requests recorded before one opportunity; the later one is applied and the earlier is superseded rather than queued. |
| Requests after consumption remain available | `request-after-consumption`: a request consumed and applied, then a second request applied at the next opportunity; the first is not applied again. |
| Destruction outside the collection mutex, with a destructor that interacts with the collection | `destruction-outside-mutex`: a fixture whose destructor calls `diagnosticSnapshot()`. The processor holds the only ownership, so retirement destroys it. The destructor completes without deadlocking, and the snapshot it observes is empty — proving structural removal completed before ownership was released. |
| Concurrent registration and retirement accounting | `accounting-concurrency`: 60 instances registered from another thread while the processor runs; `registeredCount()` reaches 0, `retiredCount()` equals every admission exactly once, and every instance is destroyed exactly once. |
| Duplicate registration before and after admission | `duplicate-registration`: a duplicate is refused while awaiting admission and once active, accounting is unchanged, and the instance receives exactly one opportunity per traversal. |
| Prevention of concurrent ownership by multiple processors | `processor-ownership`: a second processor cannot admit an instance already registered; the instance stays claimed; an independent object of the same implementation is admitted normally. |
| External finished-state handling without execution or resurrection | `external-finished-handling`: an externally requested `FINISHED` is published, the state body is never executed, and no later opportunity revives it. |

**Why the synchronization mechanisms satisfy the guarantees.** A passing stress test is not proof, so the guarantees rest on the mechanisms:

- *Snapshot coherence* — both fields are read and written inside one critical section of one mutex. Two fields read atomically within a single mutually exclusive region cannot be mixed. This is a structural property, not a probabilistic one.
- *No lost request* — the pending request is one atomic value and consumption is a single `exchange()`. Reading and clearing are one operation, so there is no interval in which a newer request can be overwritten without being consumed. Combined with the opportunity-boundary rule, a request is either consumed by the current opportunity or preserved for the next.
- *Destruction safety* — destruction is performed outside the mutex, and the only lock order in the system is `listMutex_` → state cell mutex. No code holds the state cell mutex while acquiring `listMutex_`, so no inversion can arise even from a destructor that re-enters the collection.
- *Accounting consistency* — both counters are updated in the same critical section as the corresponding structural change, so no observer can see a structural change whose accounting has not yet been recorded.

**Determinism.** Timing and request semantics are asserted deterministically. The concurrency checks are stress checks whose *invariants* are deterministic (every observed pair must be a published pair; every instance must be accounted exactly once), even though the interleavings themselves are not.

**Sanitizer verification — not available here.** `engine/CMakeLists.txt` accepts `MORIARTY_ENGINE_SANITIZER` as `thread`, `address`, `undefined` or empty. Attempting `thread` and `address` on this host failed at link time because the sanitizer runtimes are not installed: `/usr/lib64/libtsan.so.2.0.0` and `/usr/lib64/libasan.so.8.0.0` are absent, and the compiler's `libasan.so` is a 38-byte stub rather than a runtime. No dependency was installed and the build system was not complicated: the default build is unaffected and the option simply cannot be exercised on this host. This is a stated verification limitation.

---

## 13. Representative demonstration

`engine/build/moriarty-engine` exercises the production common infrastructure with synthetic state machines. Every line is labelled `SYNTHETIC`. Observed behaviour:

- **Multi-state initialization:** `system:INITIALIZING → subsystem:CONSTRUCT → subsystem:SCHEMA_READY → subsystem:REGISTER_WORKERS → subsystem:OPERATIONAL`, taking three construction opportunities.
- **Five simultaneous workers of one implementation**, admitted with identities 2–6. The pass-5 snapshot showed seven registered instances across `subsystem:REGISTER_WORKERS`, `worker:SETTLE`, `worker:RESOLVE`, `worker:PERSIST` and `worker:WAIT` at once.
- **Registration during execution:** worker#5 admitted a sibling in its `SUBMIT` state; instance 7 appeared at pass 3 and was not traversed in the pass that admitted it.
- **Prompt waiting:** worker#4 could not progress. It was publicly readable in `worker:WAIT` after 158 ms of state-owned elapsed time while other instances continued and retired.
- **State-owned timeout:** worker#3's own 120 ms deadline expired at pass 32, moving it to `system:ERROR`, then `worker:SETTLE`.
- **Reinitialization:** an external `REINITIALIZING` request on instance 5 produced `worker:WAIT → worker:VALIDATE → worker:SUBMIT → worker:WAIT` at passes 41–43.
- **Multi-state shutdown:** external `SHUTDOWN` produced `subsystem:OPERATIONAL → subsystem:DRAINING → system:FINISHED` (two draining opportunities) and `worker:WAIT → worker:SETTLE → system:FINISHED`.
- **Retirement:** 7 instances retired and released, registered count 0, 6 synthetic workers created and 6 destroyed exactly once.

The demonstration releases its own references to the temporary workers before settlement so retirement actually destroys them. It retains the persistent subsystem handle so the retired subsystem's published state remains readable — an honest illustration that retirement removes the processor's ownership, not every ownership.

Demonstration behaviour is unchanged by the corrections, confirming the corrective assignment did not alter observable behaviour.

---

## 14. Defects found and corrected

**During the original Assignment 2 verification**, reported and corrected:

1. The retirement loop did not advance past unfinished instances, producing an unbounded loop. Corrected by advancing the iterator when the instance is not finished.
2. `registeredCount` was never decremented on retirement. Corrected with an atomic decrement at retirement.
3. The synthetic worker ping-ponged between `worker:SETTLE` and `system::SHUTDOWN` and never reached `FINISHED`. Corrected: settling ends the worker.
4. The persistent subsystem started in `system:INITIALIZING` with no case for it, so its `default:` sent it to `ERROR`. Corrected by handling `system::INITIALIZING` and entering its own initialization phase.
5. A single global state-name lookup mislabelled worker states as subsystem states. Corrected by making naming per implementation.
6. One verification expectation was wrong rather than the infrastructure: a retained owner correctly defers destruction. The check was corrected to assert deferred destruction and then destruction on release.

**From the Assignment 2.1 source review**, corrected here:

7. **Incoherent state and timestamp publication.** The state value and entry timestamp were published through separate atomic stores, so a concurrent reader could observe the previous value with the new state's timestamp. Corrected by covering both fields with one mutex and reading and writing them inside a single critical section. No lock-free assumption is made.
8. **Lost external state requests.** Two separate atomics (`requestedState` and a pending flag) allowed a request arriving after the value was read but before the flag was cleared to be lost. Corrected by a single atomic pending representation consumed with `exchange()`, using `pendingStateNone`, which cannot conflict with any valid state identifier.
9. **External finished state could be resurrected.** An applied `FINISHED` would have reached the implementation's `default:` case. Corrected by checking finished status after applying the request and before executing the state body.
10. **Destruction under the collection mutex.** Releasing the final ownership reference inside `listMutex_` ran derived destructors under the mutex, so a destructor interacting with the collection would deadlock the processor. Corrected by structural removal under the mutex and ownership release outside it.
11. **Registration accounting outside the critical section.** The count was incremented after the mutex was released, permitting another context to admit, execute and retire an instance before its registration was recorded. Corrected by updating accounting inside the same critical section as successful admission, with retirement accounting made correspondingly consistent.
12. **Duplicate registration permitted.** The same object could be registered more than once, and by a second processor. Corrected by a per-instance processing claim taken by atomic compare-exchange before the instance enters the collection.

Two verification expectations were also corrected during this assignment: the duplicate-registration check originally asserted a snapshot entry for an instance that was still awaiting admission (which the documented snapshot scope excludes), and it used an instance that finished during the first pass rather than one that stays active.

---

## 15. Implementation limitations

- **One processing context.** `processOnce()` is not safe against concurrent invocation. Registration is safe from any context; pass driving is single-threaded. No reentrancy guard was introduced.
- **Requests on finished or unregistered instances are not applied.** A request is applied only at an execution opportunity boundary, which requires the instance to be advanced.
- **Concurrent requests within one opportunity:** the last recorded request wins; earlier ones are not queued.
- **Finished recognition is `system::FINISHED` only.** An implementation cannot designate a different terminal state.
- **State naming is per implementation.** A bare numeric state value does not identify its implementation.
- **A stay does not restamp entry timing.** An implementation that must restart a duration measures from its own timestamp.
- **`registeredCount()` and `diagnosticSnapshot()` are separate observations,** not one atomic observation. The snapshot covers only the active collection.
- **A claim is released on retirement,** so a finished instance can be re-admitted; it will then retire immediately.
- **The demonstration cadence is synthetic.** Its 4 ms inter-pass pause exists only to terminate promptly and does not affect state-owned timing.
- **No diagnostic history is recorded.** Only published current state and identity are exposed. Historical transition records and structured diagnostic delivery belong to Assignment 3.
- **Sanitizer runtimes are absent on this host**, so the sanitizer option could not be exercised. See §12.

---

## 16. Architectural compliance

- **A1/A26/A42** — explicit states and transitions per instance; no procedural stack as authority; each instance owns identity, state, timing and responsibilities.
- **A25** — one bounded opportunity per invocation; no obligation to finish.
- **A27/A28** — every unfinished registered instance is called without interpreting domain states or timing; waiting, initializing and shutting-down machines all receive recurring turns.
- **A29/A31** — state-owned monotonic timing; pass count is never a clock.
- **A30** — retirement occurs only after the finished state and shutdown settlement.
- **A32/A33** — the host OS schedules execution; no CPU scheduling duplication and no prescribed thread topology.
- **A19/A37** — no synchronous diagnostic consumer; consumers cannot pace producers.
- **A49** — standard containers, ownership, timing and concurrency; no bespoke linked list or utility library.
- **§17.1** — no global procedural loop, no eligibility bureaucracy, no claims table, no startup dependency resolver, no overseer, no recreated linked list, no ported ToolLoop.

Rejected designs were not reintroduced under another name: no handler dispatch, no transition map, no observer registration, no ready queue, no priority scheduler, no arbitration subsystem, no per-instance reentrancy guard, no collection copy per traversal. The processing claim is per-instance ownership bookkeeping, not a global registry or arbitration system.

---

## 17. Completion boundary

This assignment produced the corrected common infrastructure, the list processor, the synthetic demonstration, twenty named verification checks, the optional sanitizer configuration, and the documentation above together with updates to `docs/native-engine/Native_Coding_Conventions.md` and `docs/native-engine/Native_Build_and_Test.md`.

The existing TypeScript execution architecture was not modified. No unrelated TypeScript test suite was run. No packaging, Bootstrap, reinstall, reload or publishing was performed. No production database, provider configuration or model was touched.

**Assignment 2.1 is complete and stops for operator review. Assignment 3 has not been begun.**