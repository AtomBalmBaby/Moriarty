#include "moriarty/engine/threaded_registry.h"

#include <chrono>
#include <stdexcept>

namespace moriarty::engine
{

ThreadedRegistry::ThreadedRegistry()
    : registeredCount_(0), retiredCount_(0)
{
}

ThreadedRegistry::~ThreadedRegistry()
{
    // Instances are never destroyed while their threads are executing: the
    // destructor requests shutdown, then joins and retires.
    requestShutdown();
    joinAndRetire();
}

std::shared_ptr<StateMachine> ThreadedRegistry::registerThread(const std::string& name,
                                                                const std::shared_ptr<StateMachine>& machine,
                                                                std::function<void()> initialise)
{
    if (!machine)
        throw std::invalid_argument("a null state machine cannot be registered");

    // Claim before launching the thread, so an instance is never executed from
    // two contexts at once and duplicate registration of the same object is
    // refused.
    if (!machine->tryClaimProcessing())
        throw std::invalid_argument("the state machine is already registered for execution");

    try
    {
        std::lock_guard<std::mutex> lock(registryMutex_);

        instances_.push_back(RegisteredInstance{name, machine, std::jthread()});

        RegisteredInstance& instance = instances_.back();

        instance.thread = std::jthread([machine, initialise]
        {
            // The thread's entry point is the instance's initialization
            // function. An initialization failure is reported through the
            // instance's own error handling, never invented as success.
            try
            {
                if (initialise)
                    initialise();
                else
                    machine->initialise();
            }
            catch (...)
            {
                machine->requestState(system::ERROR);
            }

            // The instance then enters its own execution routine; the OS
            // schedules this thread.
            machine->run();
        });

        // Accounting inside the same critical section as the successful
        // admission, so the count can never lag behind the collection.
        registeredCount_.fetch_add(1, std::memory_order_relaxed);
    }
    catch (...)
    {
        machine->releaseClaim();
        throw;
    }

    return machine;
}

std::size_t ThreadedRegistry::registeredCount() const
{
    return registeredCount_.load(std::memory_order_relaxed);
}

std::size_t ThreadedRegistry::retiredCount() const
{
    return retiredCount_.load(std::memory_order_relaxed);
}

std::vector<InstanceDiagnostic> ThreadedRegistry::diagnosticSnapshot() const
{
    std::vector<InstanceDiagnostic> records;

    std::lock_guard<std::mutex> lock(registryMutex_);

    records.reserve(instances_.size());

    for (const RegisteredInstance& instance : instances_)
    {
        const StateSnapshot snapshot = instance.machine->stateSnapshot();

        records.push_back(InstanceDiagnostic{
            instance.machine->id(),
            instance.machine->implementationName(),
            snapshot.state,
            instance.machine->describeState(snapshot.state),
            snapshot.enteredAt
        });
    }

    return records;
}

void ThreadedRegistry::requestShutdown()
{
    // Externally requested lifecycle changes use the existing safe
    // state-access mechanism: the request is recorded and applied at the next
    // opportunity boundary on the instance's own thread.
    std::lock_guard<std::mutex> lock(registryMutex_);

    for (RegisteredInstance& instance : instances_)
    {
        if (!instance.machine->isFinished())
            instance.machine->requestState(system::SHUTDOWN);
    }
}

void ThreadedRegistry::joinAndRetire()
{
    // Bounded settlement grace: instances settle through their own shutdown
    // states. An instance that has not settled within the grace window is
    // given the explicit finished request — the documented last-resort
    // state-access semantics — so the join always terminates. Instances are
    // still joined before any ownership is released; nothing is destroyed
    // while a thread is executing.
    constexpr std::chrono::milliseconds settlementGrace{ 5000 };
    constexpr std::chrono::milliseconds pollInterval{ 10 };

    std::vector<RegisteredInstance*> pending;

    {
        std::lock_guard<std::mutex> lock(registryMutex_);

        for (RegisteredInstance& instance : instances_)
            if (!instance.joined)
                pending.push_back(&instance);
    }

    for (RegisteredInstance* instance : pending)
    {
        const auto deadline = std::chrono::steady_clock::now() + settlementGrace;

        while (!instance->machine->isFinished() && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(pollInterval);
        }

        if (!instance->machine->isFinished())
            instance->machine->requestState(system::FINISHED);

        instance->thread.join();
        instance->joined = true;
    }

    // Structural removal and accounting happen together under the mutex;
    // ownership release happens outside it, so a derived destructor that
    // legitimately interacts with the registry cannot deadlock.
    std::vector<std::shared_ptr<StateMachine>> retiring;

    {
        std::lock_guard<std::mutex> lock(registryMutex_);

        for (auto it = instances_.begin(); it != instances_.end();)
        {
            if (it->joined)
            {
                retiring.push_back(it->machine);
                it = instances_.erase(it);

                registeredCount_.fetch_sub(1, std::memory_order_relaxed);
                retiredCount_.fetch_add(1, std::memory_order_relaxed);
            }
            else
                ++it;
        }
    }

    for (std::shared_ptr<StateMachine>& machine : retiring)
    {
        machine->releaseClaim();
        machine.reset();
    }
}

}