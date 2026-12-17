#include "moriarty/engine/state_machine.h"

namespace moriarty::engine
{

// Monotonic reading of the steady clock as its raw representation. Storing the
// raw count keeps the atomic lock-free and round-trips exactly back into a
// steady_clock::time_point without a period conversion.
StateCell::Rep StateCell::monotonic_count()
{
    return std::chrono::steady_clock::now().time_since_epoch().count();
}

StateCell::StateCell(StateValue initial)
    : value_(initial), entered_at_(monotonic_count())
{
}

StateValue StateCell::value() const
{
    return value_.load(std::memory_order_acquire);
}

StateCell::operator StateValue() const
{
    return value();
}

StateSnapshot StateCell::snapshot() const
{
    const StateValue current = value_.load(std::memory_order_acquire);
    return StateSnapshot{ current, entered_at() };
}

std::chrono::steady_clock::time_point StateCell::entered_at() const
{
    const Rep count = entered_at_.load(std::memory_order_acquire);
    return std::chrono::steady_clock::time_point{
        std::chrono::duration<Rep, std::chrono::steady_clock::duration::period>(count)};
}

StateCell& StateCell::operator=(StateValue value)
{
    return assign(value);
}

StateCell& StateCell::assign(StateValue next)
{
    const StateValue current = value_.load(std::memory_order_acquire);

    // Assigning the state the machine already holds is a stay, not a re-entry.
    // Restamping here would make elapsed measurement depend on how often a
    // state reassigns itself, which A31 forbids.
    if (next == current)
        return *this;

    const Rep stamp = monotonic_count();

    // Stamp first, then publish. A reader that observes the new value
    // therefore also observes the matching entry time.
    entered_at_.store(stamp, std::memory_order_release);
    value_.store(next, std::memory_order_release);

    return *this;
}

StateMachine::StateMachine(StateValue initial)
    : state(initial),
      id_(allocate_instance_id()),
      requested_state_(system::INITIALIZING),
      request_pending_(false)
{
}

StateMachine::~StateMachine() = default;

InstanceId StateMachine::id() const
{
    return id_;
}

InstanceId StateMachine::allocate_instance_id()
{
    static std::atomic<InstanceId> next_id{ 1 };
    return next_id.fetch_add(1, std::memory_order_relaxed);
}

StateValue StateMachine::current_state() const
{
    return state.value();
}

StateSnapshot StateMachine::state_snapshot() const
{
    return state.snapshot();
}

std::chrono::steady_clock::time_point StateMachine::state_entered_at() const
{
    return state.entered_at();
}

std::chrono::milliseconds StateMachine::state_elapsed() const
{
    const std::chrono::steady_clock::time_point entered = state.entered_at();
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - entered);
}

bool StateMachine::is_finished() const
{
    return current_state() == system::FINISHED;
}

void StateMachine::request_state(StateValue requested)
{
    // Record the request. It is applied at the next opportunity boundary so a
    // request arriving during an ongoing opportunity cannot lose a transition
    // or race with the state body currently executing.
    requested_state_.store(requested, std::memory_order_seq_cst);
    request_pending_.store(true, std::memory_order_seq_cst);
}

void StateMachine::advance()
{
    if (is_finished())
        return;

    apply_requested_state();
    execute();
}

void StateMachine::apply_requested_state()
{
    if (!request_pending_.load(std::memory_order_acquire))
        return;

    const StateValue requested = requested_state_.load(std::memory_order_acquire);
    request_pending_.store(false, std::memory_order_seq_cst);

    if (requested != current_state())
        state.assign(requested);
}

}