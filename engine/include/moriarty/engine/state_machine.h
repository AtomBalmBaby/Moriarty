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
// Governing requirements: specification §§4, 6, 9, 11, 19.3 and the native
// coding conventions §§2–6.
//

#include <atomic>
#include <chrono>
#include <cstdint>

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
// Common system-defined states. These occupy the reserved range
// 0x0000 through 0x00FF and are reused across implementations.
//
// Only the states presently justified by the foundation are defined here.
// The reserved range is not populated speculatively: implementation-specific
// states begin at kImplementationRangeStart.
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
constexpr StateValue kReservedRangeEnd = 0x00FF;

// First value available to implementation-specific state enums.
constexpr StateValue kImplementationRangeStart = 0x0100;
}

//
// A consistent reading of the published state together with its entry time.
//
struct StateSnapshot
{
    StateValue state = system::INITIALIZING;
    std::chrono::steady_clock::time_point entered_at{};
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
//  1. It publishes the new value safely to external readers. The value is
//     held in an atomic so a diagnostic reader on another thread never races
//     with the executing thread.
//  2. It accounts for state-entry timing. Assigning a different value is a
//     state entry and stamps a new monotonic entry time. Assigning the value
//     the machine already holds is a stay, not a re-entry, and does not
//     restamp the entry time. This keeps state-owned elapsed measurement
//     independent of scheduling pass count (A29, A31).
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

    // A consistent state and entry-time reading.
    StateSnapshot snapshot() const;

    // Monotonic time at which the current state was entered.
    std::chrono::steady_clock::time_point entered_at() const;

    // Assign a new state value. This is the ordinary form used inside a
    // state body: `state = worker::RESOLVE;`
    StateCell& operator=(StateValue value);

    // Publish a new state value and stamp entry timing when it is a new entry.
    StateCell& assign(StateValue next);

private:
    using Rep = std::chrono::steady_clock::duration::rep;

    // Raw monotonic count used for lock-free entry-time storage.
    static Rep monotonic_count();

    std::atomic<StateValue> value_;
    std::atomic<Rep> entered_at_;
};

//
// The common state machine base.
//
// Public surface:
//
//  - id():               unique runtime instance identity.
//  - current_state():    publicly readable actual current state.
//  - state_snapshot():   state together with its entry time.
//  - state_elapsed():    monotonic elapsed time in the current state.
//  - is_finished():      explicit finished-state recognition.
//  - request_state():    public external state change request.
//  - advance():          one bounded execution opportunity.
//
// Protected surface:
//
//  - state:              the state variable, directly assignable internally.
//  - execute():          the implementation-owned progression hook.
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
    StateValue current_state() const;

    StateSnapshot state_snapshot() const;

    std::chrono::steady_clock::time_point state_entered_at() const;

    std::chrono::milliseconds state_elapsed() const;

    // Explicit finished-state recognition.
    bool is_finished() const;

    //
    // Public external state change.
    //
    // Another subsystem or the operator may legitimately request
    // reinitialization, error handling or shutdown by changing the state.
    //
    // Chosen semantics: the request is recorded, not applied in place. It
    // becomes effective at the beginning of the next execution opportunity,
    // before that opportunity's state switch runs. Consequences:
    //
    //  - An ongoing opportunity is not interrupted mid-body, so no partially
    //    executed state body observes a changed state and no transition is
    //    silently overwritten by the request arriving during the pass.
    //  - The request is not lost: it is applied at the next opportunity
    //    boundary and then handled by the machine's own states.
    //  - A request that names a state the implementation does not handle is
    //    handled by that implementation's `default:` case.
    //  - Several concurrent requests within one opportunity mean the last
    //    recorded request wins.
    //  - An externally requested shutdown, reinitialization or error state
    //    does not relieve the machine of its responsibility to perform
    //    appropriate cleanup and progression.
    //
    void request_state(StateValue requested);

    // One bounded execution opportunity: apply any pending external request,
    // then execute the implementation's own progression. A finished machine
    // performs no work.
    virtual void advance() final;

protected:
    // Direct internal state assignment. Implementations may assign this
    // variable directly; they are not required to call request_state() for
    // their own transitions.
    StateCell state;

    // The implementation-owned progression hook, containing the ordinary
    // state switch. Each implementation determines its own next state.
    virtual void execute() = 0;

private:
    static InstanceId allocate_instance_id();
    // Applies a recorded external request at an opportunity boundary.
    void apply_requested_state();

    InstanceId id_;
    std::atomic<StateValue> requested_state_;
    std::atomic<bool> request_pending_;
};

}

#endif // MORIARTY_ENGINE_STATE_MACHINE_H