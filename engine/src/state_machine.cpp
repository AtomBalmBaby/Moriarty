#include "moriarty/engine/state_machine.h"
#include <thread>

namespace moriarty::engine
{

namespace
{

// Hexadecimal rendering used for state values no implementation recognises.
std::string formatStateValue(StateValue value)
{
    static const char* digits = "0123456789abcdef";
    std::string text;

    for (int shift = 28; shift >= 0; shift -= 4)
        text.push_back(digits[(value >> shift) & 0xF]);

    return text;
}

}

StateCell::StateCell(StateValue initial)
    : value_(initial), enteredAt_(std::chrono::steady_clock::now())
{
}

StateValue StateCell::value() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return value_;
}

StateCell::operator StateValue() const
{
    return value();
}

StateSnapshot StateCell::snapshot() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    // Both fields are read inside one critical section, so the pair always
    // matches. No reader can observe one state's value with another state's
    // entry timestamp.
    return StateSnapshot{ value_, enteredAt_ };
}

std::chrono::steady_clock::time_point StateCell::enteredAt() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return enteredAt_;
}

StateCell& StateCell::operator=(StateValue value)
{
    return assign(value);
}

StateCell& StateCell::assign(StateValue next)
{
    std::lock_guard<std::mutex> lock(mutex_);

    // Assigning the state the machine already holds is a stay, not a re-entry.
    // Restamping here would make elapsed measurement depend on how often a
    // state reassigns itself, which A31 forbids.
    if (next == value_)
        return *this;

    // The value and its entry stamp are published together inside this one
    // critical section.
    value_ = next;
    enteredAt_ = std::chrono::steady_clock::now();

    return *this;
}

StateMachine::StateMachine(StateValue initial)
    : state(initial),
      id_(allocateInstanceId()),
      pendingRequest_(pendingStateNone),
      claimHeld_(false)
{
}

StateMachine::~StateMachine() = default;

InstanceId StateMachine::id() const
{
    return id_;
}

InstanceId StateMachine::allocateInstanceId()
{
    static std::atomic<InstanceId> nextId{ 1 };
    return nextId.fetch_add(1, std::memory_order_relaxed);
}

StateValue StateMachine::currentState() const
{
    return state.value();
}

StateSnapshot StateMachine::stateSnapshot() const
{
    return state.snapshot();
}

std::chrono::steady_clock::time_point StateMachine::stateEnteredAt() const
{
    return state.enteredAt();
}

std::chrono::milliseconds StateMachine::stateElapsed() const
{
    const std::chrono::steady_clock::time_point entered = state.enteredAt();
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - entered);
}

bool StateMachine::isFinished() const
{
    return currentState() == system::FINISHED;
}

std::string StateMachine::implementationName() const
{
    return "unnamed";
}

std::string StateMachine::describeState(StateValue value) const
{
    // Common system states are named once here. Implementation-specific
    // states are resolved by each implementation's own override, because a
    // bare numeric value does not identify its implementation.
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    return "unrecognized:0x" + formatStateValue(value);
}

void StateMachine::requestState(StateValue requested)
{
    // One atomic store records the request. It is consumed at the next
    // opportunity boundary, so a request arriving during an ongoing
    // opportunity cannot lose a transition or race with the state body that is
    // currently executing.
    pendingRequest_.store(static_cast<PendingState>(requested), std::memory_order_seq_cst);
}

void StateMachine::advance()
{
    if (isFinished())
        return;

    applyRequestedState();

    // An externally applied finished state ends the machine. Its state body is
    // not executed, so the finished state cannot reach the implementation's
    // `default:` case and be resurrected into error handling.
    if (isFinished())
        return;

    execute();
}

void StateMachine::applyRequestedState()
{
    // The exchange reads and clears the pending request in one atomic
    // operation. A request recorded after this exchange is still pending and
    // is applied at the next opportunity; it cannot be discarded by a later
    // flag update, because there is no separate flag.
    const PendingState requested =
        pendingRequest_.exchange(pendingStateNone, std::memory_order_seq_cst);

    if (requested == pendingStateNone)
        return;

    const StateValue value = static_cast<StateValue>(requested);

    if (value != currentState())
        state.assign(value);
}

bool StateMachine::tryClaimProcessing()
{
    bool expected = false;
    return claimHeld_.compare_exchange_strong(expected, true, std::memory_order_acq_rel);
}

void StateMachine::releaseClaim()
{
    claimHeld_.store(false, std::memory_order_release);
}

bool StateMachine::isClaimed() const
{
    return claimHeld_.load(std::memory_order_acquire);
}

std::chrono::milliseconds StateMachine::executionWait() const
{
    // The common bounded polling interval. Implementations with their own
    // blocking waits override this with a short interval; the wait itself is
    // owned by the instance, inside its own execution thread.
    return std::chrono::milliseconds(25);
}

void StateMachine::run()
{
    // The common execution routine of an independently executing instance.
    // The OS schedules this thread; there is no scheduler and no cooperative
    // multitasking here. Each opportunity is one bounded advance(), followed
    // by the instance's own bounded wait, so an idle instance does not consume
    // an entire CPU core. The routine terminates when the instance reaches the
    // finished state; the registry joins and retires the instance afterwards.
    while (state != system::FINISHED)
    {
        advance();

        if (state == system::FINISHED)
            break;

        std::this_thread::sleep_for(executionWait());
    }
}

}