# Moriarty 0.2.0 Native Engine — Assignment 2 Implementation

**Assignment:** 2 — State machine infrastructure and registered-instance list processor
**Author:** Moriarty Two (Jarvis)
**Branch:** `feature/native-engine`
**Baseline checkpoint:** `76b48892` (Assignment 1, accepted)
**Governing authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` Revision 1.1, §§4–6, §9, §11, §19
**Conventions:** `docs/native-engine/Native_Coding_Conventions.md`

Where an earlier implementation proposal conflicts with the approved supplementary requirements in §19, the approved requirements take precedence.

---

## 1. What was implemented

The common state machine infrastructure and the registered-instance list processor that form the execution foundation of the native engine. Nothing application-specific was implemented: no SQLite, no database notification, no TCP, no JSON codec, no dashboard, no TypeScript bridge, no inference provider, no NOW/WAS processing and no agentic execution loop.

| Path | Role |
|---|---|
| `engine/include/moriarty/engine/state_machine.h` | Common system state vocabulary, state representation, state cell, common base |
| `engine/include/moriarty/engine/state_machine_list.h` | Registered collection and list processor |
| `engine/src/state_machine.cpp` | Common base and state cell implementation |
| `engine/src/state_machine_list.cpp` | List processor implementation |
| `engine/src/demo_state_machines.h`, `engine/src/demo_state_machines.cpp` | Synthetic demonstration state machines |
| `engine/src/main.cpp` | Development executable running the synthetic demonstration |
| `engine/tests/state_machine_test.cpp` | Focused verification, one named CTest per area |
| `engine/CMakeLists.txt` | Extended with the core library, demonstration and verification targets |

`engine/tests/smoke_test.cpp` is unchanged, so the Assignment 1 smoke coverage is preserved.

The common infrastructure is built as `moriarty_engine_core`, linked by both the development executable and the verification executable, so verification exercises the production interfaces rather than a copy or a substitute.

---

## 2. Common system state values

Defined in `namespace moriarty::engine::system`. Only the states presently justified by this foundation are defined; the reserved range is not populated speculatively.

| Value | Name | Meaning |
|---|---|---|
| `0x0000` | `INITIALIZING` | The machine is being brought up. |
| `0x0001` | `REINITIALIZING` | A request to bring the machine up again after failure, configuration change or reinitialization. |
| `0x0002` | `ERROR` | An error condition is being handled. Reaching it does not end the machine; it still settles. |
| `0x0003` | `SHUTDOWN` | Shutdown is in progress; outstanding obligations are settled here. |
| `0x0004` | `FINISHED` | Responsibilities settled and owned runtime resources released. The explicitly recognized finished state. |

Two boundary constants accompany them:

- `system::kReservedRangeEnd` = `0x00FF` — last value of the reserved common range.
- `system::kImplementationRangeStart` = `0x0100` — first value available to implementation-specific enums.

---

## 3. State representation

```cpp
using StateValue  = std::uint32_t;   // the state identifier representation
using InstanceId  = std::uint64_t;   // unique runtime instance identity
```

State enums are namespaced and unscoped with the fixed underlying type `StateValue`, which is what makes the mandatory switch convention work verbatim:

```cpp
namespace system  { enum State : StateValue { INITIALIZING = 0x0000, /* ... */ }; }
namespace worker  { enum State : StateValue { VALIDATE = 0x0100, /* ... */ }; }
```

An implementation writes `state = worker::RESOLVE;` and `switch (state)` with `case worker::WAIT:` and `case system::ERROR:` directly, with no cast and no wrapper.

**Implementation decision.** Implementation-specific state values begin at the same value (`0x0100`) in every implementation. A bare numeric value therefore does not identify which implementation produced it. That is harmless inside an implementation, which interprets only its own states, but it means **state naming must be per implementation**. The demonstration therefore exposes `describeState` as a static member of each synthetic implementation rather than as one global lookup, and the demonstration keeps a per-instance naming resolver. A future diagnostic facility must resolve names the same way: by the implementation that produced the value, never by the value alone.

---

## 4. The common state machine interface

`moriarty::engine::StateMachine` is the common base.

**Public surface**

| Member | Purpose |
|---|---|
| `StateMachine(StateValue initial = system::INITIALIZING)` | Constructs with a unique instance identity and an initial state. |
| `virtual ~StateMachine()` | Safe destruction; derived implementations release their owned resources. |
| `InstanceId id() const` | Unique runtime instance identity, allocated by the common infrastructure. |
| `StateValue current_state() const` | Publicly readable actual current state. |
| `StateSnapshot state_snapshot() const` | State together with its entry time, read consistently. |
| `state_entered_at()`, `state_elapsed()` | Monotonic state-entry time and elapsed time in the current state. |
| `bool is_finished() const` | Explicit finished-state recognition: the current state is `system::FINISHED`. |
| `void request_state(StateValue requested)` | Public external state change request. |
| `virtual void advance() final` | One bounded execution opportunity. `final`, so no implementation can override the opportunity semantics. |

**Protected surface**

| Member | Purpose |
|---|---|
| `StateCell state` | The state variable. Directly assignable internally. |
| `virtual void execute() = 0` | The implementation-owned progression hook containing the ordinary state switch. |

The base is non-copyable. There is deliberately **no** handler-dispatch framework, transition map, observer registration mechanism or centralized state transition policy. The base provides infrastructure, not execution policy.

`StateSnapshot` carries `{ StateValue state; std::chrono::steady_clock::time_point entered_at; }` so a diagnostic reader observes state and entry time as one consistent reading rather than two separate reads.

---

## 5. Internal and external state change semantics

**Internal assignment.** A derived implementation assigns its own state variable directly:

```cpp
state = worker::RESOLVE;
```

This is the ordinary form. It is not required to call the public setter for its own transitions.

**External request.** `request_state()` records a request. It is **not applied in place**. The chosen semantics:

> An externally requested state change becomes effective **at the beginning of the next execution opportunity**, before that opportunity's state switch runs.

Consequences, all of them verified:

1. **No mid-body interference.** An ongoing opportunity is not interrupted part-way through a state body, so a body never observes a state that changed underneath it.
2. **No lost transition.** The request is retained and applied at the next opportunity boundary, then handled by the machine's own states. It is never silently discarded.
3. **No data race.** The state value and its entry timestamp are held in atomics; the requested value and its presence flag are atomics. A reader on another thread never races with the executing thread.
4. **Unhandled requests are handled by the implementation.** A request naming a state the implementation does not handle reaches that implementation's own `default:` case.
5. **Concurrent requests.** Several requests within one opportunity mean the last recorded request wins.
6. **Cleanup responsibility is retained.** An externally requested shutdown, reinitialization or error state does not relieve the machine of performing appropriate cleanup and progression. The demonstration shows this: an external `SHUTDOWN` request moves the persistent subsystem from `OPERATIONAL` into its own `DRAINING` phase, and only then to `FINISHED` after two further opportunities.

**Why the request is deferred rather than applied immediately.** Applying a request immediately would let an external change land in the middle of a state body and be overwritten by that body's own transitions, losing the request. Deferring to an opportunity boundary makes the interaction point explicit and makes the outcome deterministic. The cost is that `current_state()` reports the state the machine is actually executing until the next opportunity — which is precisely what "actual current state" means, and it is asserted by the verification.

---

## 6. State-entry timing

`StateCell` holds the published value in an atomic and the entry timestamp as the raw monotonic count of `std::chrono::steady_clock`.

- **Entering a different state** stamps a new monotonic entry time. The stamp is stored before the value is published, so a reader that observes the new value also observes the matching entry time.
- **Assigning the state the machine already holds is a stay, not a re-entry**, and does not restamp the entry time. This is what keeps state-owned elapsed measurement independent of scheduling pass count: a waiting state that reassigns its own state every opportunity does not reset its own deadline.

All elapsed measurement uses `std::chrono::steady_clock`. No scheduler invocation is counted as a clock. A machine that needs a retry deadline holds its own timestamp; the base's `state_elapsed()` measures time since entry into the current state value.

---

## 7. Registered collection, admission and garbage collection

`moriarty::engine::StateMachineList` uses `std::list`, as approved in §19.5.

| Member | Purpose |
|---|---|
| `admit(const std::shared_ptr<StateMachine>&)` | Admit a registered instance. Safe from any context, including during progression. |
| `create<Machine>(arguments...)` | Construct, admit and hand back the owning reference. |
| `process_once()` | One processing pass. Returns the number of instances that received an opportunity. |
| `registered_count()`, `retired_count()` | Atomic counters for readers outside the processing context. |
| `diagnostic_snapshot()` | Explicit copy of registered instances' identity, published state and entry time. |

**Ownership.** The processor holds one `std::shared_ptr<StateMachine>` per registered instance. Retirement releases that reference; destruction happens through ordinary ownership semantics when the last owner releases it. There is no tracing collector. An instance with a surviving external owner is **not** destroyed at retirement, and is destroyed exactly once when that owner releases it — verified directly.

**Safe admission during progression.** Instances admitted during a pass are queued in `awaiting_admission_` and spliced into `active_` at the **start of the following pass**. The list structure is therefore never modified during a traversal, so an instance that admits another instance while executing cannot invalidate the traversal. The dynamically admitted instance is not traversed in the pass that admitted it; it receives its first opportunity on the next pass.

**Garbage collection.** Finished instances are removed only **after** the traversal completes, never during it. Removal releases the processor's ownership and decrements `registered_count_`; `retired_count_` accumulates retirements.

---

## 8. The list processor's execution arrangement

`process_once()` does exactly four things:

1. admits queued instances;
2. traverses `active_` in registration order;
3. gives each unfinished instance one bounded execution opportunity;
4. collects finished instances and releases their ownership.

Chosen arrangement, and why:

- **One bounded pass per call, no spinning.** The processor performs a single pass and returns. The caller decides the cadence. The cadence never determines the correctness of state-owned timing.
- **No copy of the collection per traversal.** The traversal iterates `active_` directly. `diagnostic_snapshot()` is an explicit copy taken for diagnostics only and is never used to drive a traversal.
- **One processing context drives passes.** Registration may be requested from any context. Concurrent `process_once()` calls are not supported; this is a documented limitation, not a reentrancy mechanism.
- **The list mutex guards collection structure changes only.** It is never held across a state machine's execution, so unrelated work is never obstructed and registration is never delayed by progression.
- **No** ready queue, dependency resolver, global resource arbitration, priority scheduler, domain-specific timing policy, mandatory per-instance reentrancy guard or hardware-specific execution topology.
- **No thread-per-instance arrangement is prescribed.** The number of execution threads is an implementation decision.

---

## 9. Diagnostic independence

The actual current state and identity of registered instances are available for diagnostic inspection through `current_state()`, `state_snapshot()`, `id()` and `diagnostic_snapshot()`.

- No mandatory `TransitionObserver` callback is introduced.
- No diagnostic consumer is invoked synchronously during state progression.
- The state machine does not know which consumers exist.
- Progression operates correctly with no diagnostic consumer present — verified by running progression with no diagnostic call anywhere in the loop.
- Diagnostic inspection does not remove instances and does not change state or drive progression — verified.

Structured diagnostic delivery and dashboard integration belong to Assignment 3.

---

## 10. How to create a new state machine implementation

1. Define an implementation namespace containing its own state enum, starting at `system::kImplementationRangeStart`.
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
                else if (state_elapsed() >= waitTimeout_)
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
machines.process_once();          // one bounded opportunity per instance
worker->request_state(moriarty::engine::system::SHUTDOWN);
```

The terminating `break;` lies outside each case's scope block, with a blank line separating the closing brace from it, as the conventions require. Every `case` and `default` body has an explicit scope block with the braces on separate lines. Implicit fallthrough is prohibited and `-Wimplicit-fallthrough=3` is enabled.

---

## 11. Verification

Build commands, as recorded in `docs/native-engine/Native_Build_and_Test.md`:

```text
cmake -S engine -B engine/build
cmake --build engine/build
ctest --test-dir engine/build --output-on-failure
engine/build/moriarty-engine
```

**Compiler and warnings.** GCC 16.2.1, CMake 4.3.0, C++20. Warning configuration `-Wall -Wextra -Wpedantic -Werror` plus `-Wimplicit-fallthrough=3`. A fresh out-of-source configure and full build produced **zero compiler warnings** and an empty stderr. The target set is reproducible: `moriarty_engine_core`, `moriarty-engine`, `engine_smoke_test`, `state_machine_test`.

**Test results.** 12 registered CTest entries, all passing, exit code 0, total real time 0.87 s.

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

Coverage mapping against the required areas:

| Required area | Verification |
|---|---|
| Ordered progression | Registration order preserved across passes; every unfinished instance receives one opportunity per pass; a finished instance receives none and is retired exactly once. |
| Instance independence | Two instances of one implementation keep distinct identities and independent states across passes. |
| Waiting | An unable-to-progress worker receives an opportunity on every pass, returns promptly, and does not obstruct an unrelated worker that completes and is retired. |
| State-owned transitions | Two instances of one implementation determine different progressions; a remaining state does not drift. |
| Timing | 2000 opportunities with no real delay do not expire a state-owned deadline; expiry follows monotonic elapsed time. Entry timing is stamped on a new entry and is not restamped by a stay. |
| External state access | Published state matches internal assignment; a request is recorded rather than applied inside an ongoing opportunity; it becomes effective at the next boundary; an unhandled request reaches the implementation's `default:`. |
| Concurrent interaction | A thread registers 40 instances and an external request is issued while the processor runs; every instance is admitted and retired exactly once, the request is applied without being lost, and destruction accounting matches ownership. |
| Dynamic registration | An instance admits another during progression; the traversal is not invalidated; the new instance is admitted, is not traversed in the admitting pass, and later receives opportunities and retires. |
| Garbage collection | Finished instances are collected and retired exactly once; an instance with a surviving owner is not destroyed until that owner releases it; creation and destruction accounting match. |
| Shutdown | A requested shutdown enters the machine's own progression, takes more than one opportunity, and finishes only after settling. |
| Diagnostic independence | Progression completes with no diagnostic consumer; inspection reports identity and published state; inspection does not remove instances or change state. |

**Determinism.** Timing is asserted primarily through pass-count independence, which is deterministic. Real elapsed-time assertions use generous margins (a 500 ms deadline against a sub-millisecond loop, then a 600 ms wait) rather than tight wall-clock boundaries.

---

## 12. Representative demonstration

`engine/build/moriarty-engine` exercises the production common infrastructure with synthetic state machines. Every line is labelled `SYNTHETIC`. Observed behaviour:

- **Multi-state initialization:** the persistent subsystem ran `system:INITIALIZING → subsystem:CONSTRUCT → subsystem:SCHEMA_READY → subsystem:REGISTER_WORKERS → subsystem:OPERATIONAL`, taking three construction opportunities.
- **Five simultaneous workers of one implementation**, admitted with identities 2–6, progressing through different states. The pass-5 snapshot showed six registered instances across `worker:SETTLE`, `worker:RESOLVE`, `worker:PERSIST` and `worker:WAIT` at once.
- **Registration during execution:** worker#5 admitted a sibling in its `SUBMIT` state; instance 7 appeared at pass 3 and was not traversed in the pass that admitted it.
- **Prompt waiting:** worker#4 could not progress. It was publicly readable in `worker:WAIT` after 158 ms of state-owned elapsed time while other instances continued and retired.
- **State-owned timeout:** worker#3's own 120 ms deadline expired at pass 32, moving it to `system:ERROR`, then `worker:SETTLE`.
- **Reinitialization:** an external `REINITIALIZING` request on instance 5 produced `worker:WAIT → worker:VALIDATE → worker:SUBMIT → worker:WAIT` at passes 41–43.
- **Multi-state shutdown:** external `SHUTDOWN` produced `subsystem:OPERATIONAL → subsystem:DRAINING → system:FINISHED` (two draining opportunities) and `worker:WAIT → worker:SETTLE → system:FINISHED`.
- **Retirement:** 7 instances retired and released, registered count 0, 6 synthetic workers created and 6 destroyed exactly once.

The demonstration releases its own references to the temporary workers before settlement so retirement actually destroys them. It retains the persistent subsystem handle so the retired subsystem's published state remains readable — an honest illustration that retirement removes the processor's ownership, not every ownership.

---

## 13. Defects found and corrected during verification

Reported rather than passed over:

1. **The retirement loop did not advance past unfinished instances**, producing an unbounded loop on the first pass. Corrected by advancing the iterator when the instance is not finished. This was found by running the engine and observing that it never terminated.
2. **`registered_count_` was never decremented on retirement**, so the registered count never fell. Corrected with an atomic decrement at retirement.
3. **The synthetic worker ping-ponged between `worker:SETTLE` and `system::SHUTDOWN`** and never reached `FINISHED`. Corrected: settling ends the worker rather than re-entering shutdown.
4. **The persistent subsystem started in `system:INITIALIZING` with no case for it**, so its `default:` moved it to `system:ERROR`. Corrected by handling `system::INITIALIZING` and entering its own initialization phase, which also demonstrates the common initialization state leading into implementation-specific initialization.
5. **State naming ambiguity:** a single global state-name lookup mislabelled worker states as subsystem states, because implementation-specific values begin at the same value in every implementation. Corrected by making naming per implementation.
6. **A verification expectation was wrong**, not the infrastructure: the concurrent check retained one counted instance, so its destruction was correctly deferred. The check was corrected to assert deferred destruction and then destruction on release.

---

## 14. Implementation limitations

- **One processing context.** `process_once()` is not safe against concurrent invocation. Registration is safe from any context; pass driving is single-threaded. No reentrancy guard was introduced, per §19.5.
- **Requests on finished instances are not applied.** A finished machine is retired and performs no further work, so a request recorded after it finishes has no effect.
- **Requests on unregistered instances are not applied.** A request is applied only at an execution opportunity boundary, which requires the instance to be advanced.
- **Concurrent requests within one opportunity:** the last recorded request wins; earlier ones are not queued.
- **Finished recognition is `system::FINISHED` only.** An implementation cannot designate a different terminal state; it reaches `system::FINISHED` through its own states.
- **State naming is per implementation.** A bare numeric state value does not identify its implementation, as described in §3.
- **State-entry timing is not restamped by a stay.** An implementation that must restart a duration measures from its own timestamp rather than relying on reassignment.
- **The demonstration cadence is synthetic.** Its 4 ms inter-pass pause exists only to terminate promptly; it is not an architectural scheduling policy and does not affect state-owned timing.
- **No diagnostic history is recorded.** Only published current state and identity are exposed. Historical transition records and structured diagnostic delivery belong to Assignment 3.

---

## 15. Architectural compliance

- **A1/A26/A42** — explicit states and transitions per instance; no procedural stack as authority; each instance owns identity, state, timing and responsibilities.
- **A25** — one bounded opportunity per invocation; no obligation to finish.
- **A27/A28** — every unfinished registered instance is called without interpreting domain states or timing; waiting, initializing and shutting-down machines all receive recurring turns.
- **A29/A31** — state-owned monotonic timing; pass count is never a clock; elapsed behaviour verified independent of pass count.
- **A30** — retirement occurs only after the finished state and shutdown settlement.
- **A32/A33** — the host OS schedules execution; no CPU scheduling duplication and no prescribed thread topology.
- **A19/A37** — no synchronous diagnostic consumer; consumers cannot pace producers; the machine does not know which consumers exist.
- **A49** — standard containers, ownership, timing and concurrency; no bespoke linked list or utility library.
- **§17.1** — no global procedural loop, no eligibility bureaucracy, no claims table, no startup dependency resolver, no overseer, no recreated linked list, no ported ToolLoop.

Rejected designs were not reintroduced under another name: no handler dispatch, no transition map, no observer registration, no ready queue, no priority scheduler, no arbitration subsystem, no per-instance reentrancy guard, no collection copy per traversal.

---

## 16. Completion boundary

This assignment produced the common infrastructure, the list processor, the synthetic demonstration and the focused verification, plus the documentation above and an update to `docs/native-engine/Native_Build_and_Test.md`.

The existing TypeScript execution architecture was not modified. The complete TypeScript integration and standalone test suites were not run. No packaging, Bootstrap, reinstall, reload or publishing was performed. No production database, provider configuration or model was touched.

**Assignment 2 is complete and stops for operator review. Assignment 3 has not been begun.**