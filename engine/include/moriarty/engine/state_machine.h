#ifndef MORIARTY_ENGINE_STATE_MACHINE_H
#define MORIARTY_ENGINE_STATE_MACHINE_H

//
// Common state machine infrastructure for the Moriarty native engine.
//
// This header provides the minimum common infrastructure required for
// independently progressing state machine objects. It deliberately contains
// no handler-dispatch framework, no transition map, no observer registration
// mechanism and no centralized state transition policy. Each implementation
// owns its own state values and determines its own progression through
// ordinary switch statements.
//
// Governing requirements: specification §§4, 6, 9, 11, 19.3, the Assignment 2.1
// corrective requirements and the native coding conventions.
//

#include <atomic>
#include <chrono>
#include <cstdint>
#include <mutex>
#include <string>

namespace moriarty::engine
{

// The representation of a state identifier. Every state enum, common and
// implementation-specific, uses this underlying type so that one state
// variable can hold a system state or an implementation state.
using StateValue = std::uint32_t;

// A unique runtime instance identity. Identities are allocated by the common
// infrastructure and are never recovered from presentation text or position.
using InstanceId = std::uint64_t;

//
// Representation of one recorded external request.
//
// Every valid state identifier is a StateValue, and every StateValue is below
// 2^32. The no-request sentinel therefore cannot conflict with any valid state
// identifier, whatever an implementation chooses its own state values to be.
//
using PendingState = std::uint64_t;

// No external request is pending.
constexpr PendingState pendingStateNone = ~std::uint64_t{ 0 };

//
// Common system-defined states. These occupy the reserved range
// 0x0000 through 0x00FF and are reused across implementations.
//
// Only the states presently justified by the foundation are defined here.
// The reserved range is not populated speculatively: implementation-specific
// states begin at implementationRangeStart.
//
namespace system
{
enum State : StateValue
{
    // The machine is being constructed and brought up.
    INITIALIZING = 0x0000,

    // An external or internal request to bring the machine up again after a
    // failure, a configuration change or a reinitialization request.
    REINITIALIZING = 0x0001,

    // An error condition is being handled. Reaching this state does not end
    // the machine; it still settles its responsibilities.
    ERROR = 0x0002,

    // Shutdown is in progress. Outstanding obligations are settled here.
    SHUTDOWN = 0x0003,

    // Responsibilities are settled and owned runtime resources are released.
    // This is the explicitly recognized finished state.
    FINISHED = 0x0004
};

// Last value of the reserved common system range.
constexpr StateValue reservedRangeEnd = 0x00FF;

// First value available to implementation-specific state enums.
constexpr StateValue implementationRangeStart = 0x0100;
}

//
// A consistent reading of the published state together with its entry time.
//
struct StateSnapshot
{
    StateValue state = system::INITIALIZING;
    std::chrono::steady_clock::time_point enteredAt{};
};

//
// The state variable used inside a state machine.
//
// A derived implementation may assign to it directly and in the ordinary
// form shown by the coding conventions:
//
//     state = worker::RESOLVE;
//
// Assignment performs two things inside the common infrastructure:
//
//  1. It publishes the new value together with its entry timestamp.
//  2. It accounts for state-entry timing. Assigning a different value is a
//     state entry and stamps a new monotonic entry time. Assigning the value
//     the machine already holds is a stay, not a re-entry, and does not
//     restamp the entry time. This keeps state-owned elapsed measurement
//     independent of scheduling pass count (A29, A31).
//
// Synchronization guarantee:
//
//   The state value and its entry timestamp are covered by one mutex, and both
//   are read and written inside a single short critical section. A snapshot is
//   therefore always a matching pair: a reader can never observe one state's
//   value together with another state's entry timestamp. Ordering between two
//   separate atomics does not provide that guarantee, which is why a plain
//   pair under one mutex is used.
//
//   The implementation makes no assumption about lock-free atomic behaviour.
//   Correctness rests on the critical section, not on any particular atomic
//   representation.
//
//   The mutex is held only for the value read or the value-and-stamp update.
//   It is never held across a state body, across an execution opportunity or
//   across any other work, so a diagnostic reader cannot obstruct progression
//   beyond a negligible critical section. No general-purpose synchronization
//   framework is involved.
//
// It also converts implicitly to StateValue, which is what allows the
// conventional `switch (state)` with namespaced enum case labels.
//
class StateCell
{
public:
    explicit StateCell(StateValue initial = system::INITIALIZING);

    // The published current value.
    StateValue value() const;

    // Implicit conversion used by `switch (state)` and by enum comparison.
    operator StateValue() const;

    // A snapshot that always contains a matching state and entry timestamp.
    StateSnapshot snapshot() const;

    // Monotonic time at which the current state was entered.
    std::chrono::steady_clock::time_point enteredAt() const;

    // Assign a new state value. This is the ordinary form used inside a
    // state body: `state = worker::RESOLVE;`
    StateCell& operator=(StateValue value);

    // Publish a new state value and stamp entry timing when it is a new entry.
    StateCell& assign(StateValue next);

private:
    mutable std::mutex mutex_;
    StateValue value_;
    std::chrono::steady_clock::time_point enteredAt_;
};

//
// The common state machine base.
//
// Public surface:
//
//  - id():                 unique runtime instance identity.
//  - currentState():       publicly readable actual current state.
//  - stateSnapshot():      state together with its entry time.
//  - stateEnteredAt(),
//    stateElapsed():       monotonic state-entry time and elapsed time.
//  - isFinished():         explicit finished-state recognition.
//  - requestState():       public external state change request.
//  - advance():            one bounded execution opportunity.
//  - tryClaimProcessing(),
//    releaseClaim(),
//    isClaimed():          per-instance processing ownership.
//
// Protected surface:
//
//  - state:                the state variable, directly assignable internally.
//  - execute():            the implementation-owned progression hook.
//
// There is no handler registration, dispatch table, transition map, observer
// registration or centralized transition policy here. The base provides
// infrastructure, not execution policy.
//
class StateMachine
{
public:
    explicit StateMachine(StateValue initial = system::INITIALIZING);

    // Safe destruction. Derived implementations release their owned runtime
    // resources here; retirement is ordinary destruction, not tracing.
    virtual ~StateMachine();

    StateMachine(const StateMachine&) = delete;
    StateMachine& operator=(const StateMachine&) = delete;

    InstanceId id() const;

    // Publicly readable actual current state. Diagnostic facilities consume
    // this published state; they are never called synchronously during
    // progression and the machine does not know which consumers exist.
    StateValue currentState() const;

    StateSnapshot stateSnapshot() const;

    std::chrono::steady_clock::time_point stateEnteredAt() const;

    std::chrono::milliseconds stateElapsed() const;

    // Explicit finished-state recognition.
    bool isFinished() const;

    // The implementation or subsystem name of this instance. Diagnostic
    // records carry it so instances of different implementations remain
    // individually identifiable.
    virtual std::string implementationName() const;

    // Human-readable name of a state value, resolved according to this
    // implementation's own namespace. Implementation-specific numeric state
    // values are not globally unique, so state naming must be per
    // implementation.
    virtual std::string describeState(StateValue value) const;

    //
    // Public external state change.
    //
    // Another subsystem or the operator may legitimately request
    // reinitialization, error handling or shutdown by changing the state.
    //
    // Forcing the finished state externally ends the machine immediately:
    // its state body is not executed and no settlement takes place. That is
    // distinct from requesting the shutdown state, which asks the machine to
    // settle its responsibilities gracefully through its own shutdown
    // handling before finishing. Graceful shutdown is the operator-facing
    // operation; the diagnostic widget exposes no force-finish control.
    //
    // Chosen semantics: the request is recorded, not applied in place. It
    // becomes effective at the beginning of the next execution opportunity,
    // before that opportunity's state switch runs. Consequences:
    //
    //  - An ongoing opportunity is not interrupted mid-body, so no partially
    //    executed state body observes a changed state.
    //  - A request that names a state the implementation does not handle is
    //    handled by that implementation's `default:` case.
    //  - Several requests recorded before consumption mean the last recorded
    //    request wins.
    //  - A request recorded after consumption remains pending for the next
    //    opportunity and is not lost.
    //  - An externally requested shutdown, reinitialization or error state
    //    does not relieve the machine of its responsibility to perform
    //    appropriate cleanup and progression.
    //
    // Synchronization guarantee:
    //
    //   One atomic holds the pending request, with pendingStateNone meaning
    //   that nothing is pending. Consumption is a single atomic exchange, so
    //   reading the pending value and clearing it cannot be separated. There
    //   is no window in which a request is overwritten without being consumed,
    //   and no second flag whose clearing could discard a newer request. A
    //   request arriving after the exchange stays pending and is applied at the
    //   next opportunity. One pending value is sufficient; no request queue is
    //   required.
    //
    void requestState(StateValue requested);

    // One bounded execution opportunity: apply any pending external request,
    // then execute the implementation's own progression.
    //
    // Lifecycle semantics: a finished machine performs no work. If an
    // externally applied request is the finished state, the state body is not
    // executed, so a finished state cannot fall into the implementation's
    // `default:` case and be resurrected into error handling. A finished
    // instance is not resurrected by any later opportunity either.
    virtual void advance() final;

    //
    // Per-instance processing ownership.
    //
    // A state machine is non-reentrant: the same object must not be registered
    // twice, and must not be advanced by two processors at once. The claim is
    // held per instance rather than in any global registry, so no global
    // resource arbitration is introduced.
    //
    // Only the read-only observation is public. Claim manipulation is
    // restricted to the common infrastructure that owns registration, so no
    // external code can take or release a processing claim directly.
    //
    bool isClaimed() const;

    //
    // Independent execution-thread lifecycle (Mission 11.1).
    //
    // An instance registered for independent execution is initialized on its
    // own OS execution thread through initialise(), then enters the common
    // execution routine run(). The thread is launched by the registry; the
    // instance owns its own progression and its own waiting inside run().
    // The OS schedules the thread; there is no cooperative multitasking and
    // no central processing loop here.
    virtual void initialise()
    {
    }

    // The common execution routine. It repeatedly gives the instance one
    // bounded execution opportunity and waits between opportunities by the
    // instance's own bounded interval, so an idle instance never consumes a
    // whole CPU core. The routine terminates when the instance reaches the
    // finished state; the registry then joins and retires the instance.
    //
    // Conceptually:
    //
    //     while (state != system::FINISHED)
    //         advance();
    //
    // This illustrates ownership of execution, not a requirement to busy-spin:
    // each opportunity is followed by the instance's own bounded wait.
    void run();

    // The bounded interval waited between execution opportunities inside
    // run(). Implementations with their own blocking waits (queue acquisition,
    // notification waits) return a short interval; ordinary polling machines
    // return their observation cadence. The state machine owns its waiting.
    virtual std::chrono::milliseconds executionWait() const;

protected:
    // Direct internal state assignment. Implementations may assign this
    // variable directly; they are not required to call requestState() for
    // their own transitions.
    StateCell state;

    // The implementation-owned progression hook, containing the ordinary
    // state switch. Each implementation determines its own next state.
    virtual void execute() = 0;

    // The implementation's own bounded wait between execution opportunities.
    // Overridden by implementations that perform their own blocking waits.

private:
    friend class StateMachineList;
    friend class ThreadedRegistry;

    static InstanceId allocateInstanceId();

    // Consumes the pending request atomically and publishes it if it is a new
    // state value.
    void applyRequestedState();

    bool tryClaimProcessing();
    void releaseClaim();

    InstanceId id_;
    std::atomic<PendingState> pendingRequest_;
    std::atomic<bool> claimHeld_;
};

}

#endif // MORIARTY_ENGINE_STATE_MACHINE_H