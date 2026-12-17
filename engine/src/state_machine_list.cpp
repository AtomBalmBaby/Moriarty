#include "moriarty/engine/state_machine_list.h"

#include <stdexcept>

namespace moriarty::engine
{

StateMachineList::StateMachineList()
    : registeredCount_(0), retiredCount_(0)
{
}

StateMachineList::~StateMachineList()
{
    // Release processing ownership so instances are not permanently claimed by
    // a processor that no longer exists.
    for (const std::shared_ptr<StateMachine>& machine : active_)
        machine->releaseClaim();

    for (const std::shared_ptr<StateMachine>& machine : awaitingAdmission_)
        machine->releaseClaim();
}

std::shared_ptr<StateMachine> StateMachineList::admit(const std::shared_ptr<StateMachine>& machine)
{
    if (!machine)
        throw std::invalid_argument("a null state machine cannot be admitted");

    // Claim before touching the collection. The claim is per instance, so this
    // refuses a duplicate registration of the same object, including an object
    // still awaiting admission and an object another processor already owns.
    if (!machine->tryClaimProcessing())
        throw std::invalid_argument("the state machine is already registered for processing");

    try
    {
        std::lock_guard<std::mutex> lock(listMutex_);

        awaitingAdmission_.push_back(machine);

        // Accounting inside the same critical section as the successful
        // admission, so the count can never lag behind the collection.
        registeredCount_.fetch_add(1, std::memory_order_relaxed);
    }
    catch (...)
    {
        // Admission failed after the claim was acquired. Release the claim
        // so the instance is not permanently claimed by a failed admission.
        machine->releaseClaim();
        throw;
    }

    return machine;
}

std::size_t StateMachineList::processOnce()
{
    admitQueued();

    // Traverse in registration order. No copy of the collection is made. The
    // list structure is not modified during this traversal, so an instance
    // that admits another instance while executing cannot invalidate it.
    std::size_t opportunities = 0;

    for (const std::shared_ptr<StateMachine>& machine : active_)
    {
        if (!machine->isFinished())
        {
            machine->advance();
            ++opportunities;
        }
    }

    retireFinished();

    return opportunities;
}

std::size_t StateMachineList::registeredCount() const
{
    return registeredCount_.load(std::memory_order_relaxed);
}

std::size_t StateMachineList::retiredCount() const
{
    return retiredCount_.load(std::memory_order_relaxed);
}

std::vector<InstanceDiagnostic> StateMachineList::diagnosticSnapshot() const
{
    std::vector<InstanceDiagnostic> records;

    std::lock_guard<std::mutex> lock(listMutex_);

    records.reserve(active_.size());

    for (const std::shared_ptr<StateMachine>& machine : active_)
    {
        const StateSnapshot snapshot = machine->stateSnapshot();
        records.push_back(InstanceDiagnostic{
            machine->id(),
            machine->implementationName(),
            snapshot.state,
            machine->describeState(snapshot.state),
            snapshot.enteredAt
        });
    }

    return records;
}

void StateMachineList::admitQueued()
{
    std::lock_guard<std::mutex> lock(listMutex_);

    if (!awaitingAdmission_.empty())
        active_.splice(active_.end(), awaitingAdmission_);
}

void StateMachineList::retireFinished()
{
    std::vector<std::shared_ptr<StateMachine>> retiring;

    {
        std::lock_guard<std::mutex> lock(listMutex_);

        // Structural removal and accounting happen together under the mutex.
        for (auto it = active_.begin(); it != active_.end();)
        {
            if ((*it)->isFinished())
            {
                retiring.push_back(*it);
                it = active_.erase(it);

                registeredCount_.fetch_sub(1, std::memory_order_relaxed);
                retiredCount_.fetch_add(1, std::memory_order_relaxed);
            }
            else
                ++it;
        }
    }

    // Ownership is released outside the collection mutex. Releasing the last
    // reference here runs the derived destructor without the mutex held, so a
    // destructor that legitimately interacts with the collection cannot
    // deadlock the processor.
    for (std::shared_ptr<StateMachine>& machine : retiring)
    {
        machine->releaseClaim();
        machine.reset();
    }
}

}