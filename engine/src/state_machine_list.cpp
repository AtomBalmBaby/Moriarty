#include "moriarty/engine/state_machine_list.h"

#include <stdexcept>

namespace moriarty::engine
{

StateMachineList::StateMachineList()
    : registered_count_(0), retired_count_(0)
{
}

StateMachineList::~StateMachineList() = default;

std::shared_ptr<StateMachine> StateMachineList::admit(const std::shared_ptr<StateMachine>& machine)
{
    if (!machine)
        throw std::invalid_argument("a null state machine cannot be admitted");

    {
        std::lock_guard<std::mutex> lock(list_mutex_);
        awaiting_admission_.push_back(machine);
    }

    registered_count_.fetch_add(1, std::memory_order_relaxed);

    return machine;
}

std::size_t StateMachineList::process_once()
{
    admit_queued();

    // Traverse in registration order. No copy of the collection is made. The
    // list structure is not modified during this traversal, so an instance
    // that admits another instance while executing cannot invalidate it.
    std::size_t opportunities = 0;

    for (const std::shared_ptr<StateMachine>& machine : active_)
    {
        if (!machine->is_finished())
        {
            machine->advance();
            ++opportunities;
        }
    }

    retire_finished();

    return opportunities;
}

std::size_t StateMachineList::registered_count() const
{
    return registered_count_.load(std::memory_order_relaxed);
}

std::size_t StateMachineList::retired_count() const
{
    return retired_count_.load(std::memory_order_relaxed);
}

std::vector<InstanceDiagnostic> StateMachineList::diagnostic_snapshot() const
{
    std::vector<InstanceDiagnostic> records;

    std::lock_guard<std::mutex> lock(list_mutex_);

    records.reserve(active_.size());

    for (const std::shared_ptr<StateMachine>& machine : active_)
    {
        const StateSnapshot snapshot = machine->state_snapshot();
        records.push_back(InstanceDiagnostic{ machine->id(), snapshot.state, snapshot.entered_at });
    }

    return records;
}

void StateMachineList::admit_queued()
{
    std::lock_guard<std::mutex> lock(list_mutex_);

    if (!awaiting_admission_.empty())
        active_.splice(active_.end(), awaiting_admission_);
}

void StateMachineList::retire_finished()
{
    std::lock_guard<std::mutex> lock(list_mutex_);

    for (auto it = active_.begin(); it != active_.end();)
    {
        if ((*it)->is_finished())
        {
            // Release this processor's ownership reference. Destruction occurs
            // through ordinary ownership semantics when the last owner
            // releases the instance.
            it->reset();
            it = active_.erase(it);
            retired_count_.fetch_add(1, std::memory_order_relaxed);
            registered_count_.fetch_sub(1, std::memory_order_relaxed);
        }
        else
            ++it;
    }
}

}