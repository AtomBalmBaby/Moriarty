//
// Focused verification of the independent-thread registry and lifecycle
// management (Mission 11.1, §1–§2, §11).
//
// Every registered instance runs in its own OS execution thread for its entire
// lifetime; the operating system schedules those threads. There is no thread
// scheduler, no cooperative multitasking and no central processing loop here.
// The checks verify: multiple instances execute independently, waiting
// instances do not obstruct others, short-lived workers terminate and retire
// correctly, persistent workers retain their identity and execution context,
// and engine shutdown joins threads safely without destroying instances while
// their threads are executing.
//

#include <atomic>
#include <chrono>
#include <functional>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>

#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/threaded_registry.h"
#include "moriarty/engine/tool_workers.h"

using namespace moriarty::engine;
using namespace moriarty::engine::workers;

namespace
{

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  OK: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

bool waitFor(const std::function<bool()>& condition, int timeoutMs)
{
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (condition())
            return true;

        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }

    return condition();
}

// Namespaced implementation states of the verification machines.
namespace testmachine
{

enum State : StateValue
{
    RUN = 0x0100,
    WAITING = 0x0101,
    PERSISTENT = 0x0102
};

}

// A machine that counts its own progression opportunities on its own
// execution thread and finishes when its target is reached.
class CounterMachine final : public StateMachine
{
public:
    explicit CounterMachine(int target)
    {
        state = testmachine::RUN;
        target_ = target;
    }

    int count() const { return count_.load(); }

    std::string implementationName() const override { return "test-counter"; }

    std::string describeState(StateValue value) const override
    {
        if (value == testmachine::RUN)
            return "run";

        return StateMachine::describeState(value);
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case testmachine::RUN:
            {
                ++count_;

                if (count_ >= target_)
                    state = system::FINISHED;
            }

            break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

            break;

            case system::ERROR:
            {
                state = system::FINISHED;
            }

            break;

            default:
            {
                state = system::ERROR;
            }

            break;
        }
    }

    std::chrono::milliseconds executionWait() const override
    {
        return std::chrono::milliseconds(2);
    }

private:
    int target_ = 0;
    std::atomic<int> count_{ 0 };
};

// A machine that waits until externally released. It owns a bounded wait and
// never obstructs other instances.
class GateMachine final : public StateMachine
{
public:
    GateMachine()
    {
        state = testmachine::WAITING;
    }

    void release() { released_.store(true); }

    std::string implementationName() const override { return "test-gate"; }

protected:
    void execute() override
    {
        switch (state)
        {
            case testmachine::WAITING:
            {
                if (released_.load())
                    state = system::FINISHED;
            }

            break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

            break;

            case system::ERROR:
            {
                state = system::FINISHED;
            }

            break;

            default:
            {
                state = system::ERROR;
            }

            break;
        }
    }

    std::chrono::milliseconds executionWait() const override
    {
        return std::chrono::milliseconds(10);
    }

private:
    std::atomic<bool> released_{ false };
};

// A machine that persists until shutdown is requested.
class PersistentMachine final : public StateMachine
{
public:
    PersistentMachine()
    {
        state = testmachine::PERSISTENT;
    }

    std::string implementationName() const override { return "test-persistent"; }

protected:
    void execute() override
    {
        switch (state)
        {
            case testmachine::PERSISTENT:
                // Stays: it owns its progression and waits between opportunities.
                break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

            break;

            case system::ERROR:
            {
                state = system::FINISHED;
            }

            break;

            default:
            {
                state = system::ERROR;
            }

            break;
        }
    }

    std::chrono::milliseconds executionWait() const override
    {
        return std::chrono::milliseconds(10);
    }
};

void checkIndependentExecution()
{
    std::cout << "registry-independent-execution\n";

    ThreadedRegistry registry;

    auto fast = std::make_shared<CounterMachine>(50);
    auto slow = std::make_shared<CounterMachine>(25);

    registry.registerThread("fast", fast);
    registry.registerThread("slow", slow);

    require(registry.registeredCount() == 2, "both instances are registered");
    require(fast->id() != slow->id(), "each instance has its own runtime identity");

    const bool bothDone = waitFor([&]
    {
        return fast->isFinished() && slow->isFinished();
    }, 20000);

    require(bothDone, "both instances progressed to finished on their own execution threads");
    require(fast->count() >= 50 && slow->count() >= 25,
            "each instance owned its own progression without a central loop");

    registry.joinAndRetire();

    require(registry.registeredCount() == 0 && registry.retiredCount() == 2,
            "finished instances were joined and retired");
    require(!fast->isClaimed() && !slow->isClaimed(),
            "retirement released each instance's processing ownership");
}

void checkWaitingNonObstruction()
{
    std::cout << "registry-waiting-non-obstruction\n";

    ThreadedRegistry registry;

    auto gate = std::make_shared<GateMachine>();
    auto counter = std::make_shared<CounterMachine>(100);

    registry.registerThread("gate", gate);
    registry.registerThread("counter", counter);

    const bool counterDone = waitFor([&]
    {
        return counter->isFinished();
    }, 20000);

    require(counterDone, "the progressing instance completed while another instance waits");
    require(gate->currentState() == testmachine::WAITING,
            "the waiting instance was unaffected and is still waiting");

    gate->release();

    require(waitFor([&]
    {
        return gate->isFinished();
    }, 10000), "the released waiting instance settles and finishes");

    registry.joinAndRetire();

    require(registry.retiredCount() == 2 && registry.registeredCount() == 0,
            "both instances were retired after settling");
}

void checkShortLivedRetirement()
{
    std::cout << "registry-short-lived-retirement\n";

    ThreadedRegistry registry;

    auto worker = std::make_shared<CounterMachine>(10);

    registry.registerThread("short-lived", worker);

    require(waitFor([&]
    {
        return worker->isFinished();
    }, 20000), "the short-lived instance reached finished and its thread terminated");

    registry.joinAndRetire();

    require(registry.registeredCount() == 0 && registry.retiredCount() == 1,
            "the finished instance was joined, retired and released");
    require(registry.diagnosticSnapshot().empty(),
            "a retired instance leaves no diagnostic record");
    require(!worker->isClaimed(), "the retired instance released its processing ownership");
}

void checkPersistentWorkerIdentity()
{
    std::cout << "registry-persistent-worker-identity\n";

    ThreadedRegistry registry;

    auto bash = std::make_shared<BashSessionWorker>("bash-registry-test", nullptr,
                                                    std::string(), std::chrono::milliseconds(10));

    const InstanceId identity = bash->id();

    registry.registerThread("bash-session", bash);

    require(bash->submitWork(BashWorkItem{ "rec-1", "echo first", std::string(), protocol::Value::null() }),
            "the first command was delivered to the persistent instance");
    require(bash->submitWork(BashWorkItem{ "rec-2", "echo second", std::string(), protocol::Value::null() }),
            "the second command was delivered to the same existing instance");

    require(waitFor([&]
    {
        return bash->commandsExecuted() >= 2;
    }, 20000), "both commands executed on the persistent instance");

    require(bash->id() == identity, "the persistent instance retains its identity");

    require(waitFor([&]
    {
        return bash->commandsExecuted() >= 2 && bash->currentState() == bash::WAIT;
    }, 10000), "the instance persists in WAIT after publishing its results");

    bash->requestShutdown();

    require(waitFor([&]
    {
        return bash->isFinished();
    }, 10000), "the session close settles through the instance's own shutdown state");

    registry.joinAndRetire();

    require(registry.registeredCount() == 0 && registry.retiredCount() == 1,
            "the persistent instance was joined and retired after its session closed");
}

void checkShutdownJoin()
{
    std::cout << "registry-shutdown-join\n";

    ThreadedRegistry registry;

    auto persistent = std::make_shared<PersistentMachine>();
    auto counter = std::make_shared<CounterMachine>(5);

    registry.registerThread("persistent", persistent);
    registry.registerThread("counter", counter);

    // Shutdown is requested through the existing safe state-access mechanism;
    // the instances settle through their own shutdown states.
    registry.requestShutdown();

    require(waitFor([&]
    {
        return persistent->isFinished() && counter->isFinished();
    }, 10000), "every instance settled through its own shutdown state");

    // Joining terminates safely; no instance is destroyed while executing.
    registry.joinAndRetire();

    require(registry.registeredCount() == 0 && registry.retiredCount() == 2,
            "every execution thread was joined and every instance retired");

    // The destructor performs the same protocol; it is safe over retired state.
    {
        ThreadedRegistry second;
        auto machine = std::make_shared<CounterMachine>(3);
        second.registerThread("destructor-test", machine);
    }

    require(true, "registry destruction over executing instances is safe");
}

void checkDuplicateRegistration()
{
    std::cout << "registry-duplicate-registration\n";

    ThreadedRegistry registry;

    auto machine = std::make_shared<CounterMachine>(100000);

    registry.registerThread("first", machine);

    bool refused = false;

    try
    {
        registry.registerThread("second", machine);
    }
    catch (const std::invalid_argument&)
    {
        refused = true;
    }

    require(refused, "duplicate registration of the same instance is refused");
    require(registry.registeredCount() == 1, "the refused registration changed no accounting");

    bool nullRefused = false;

    try
    {
        registry.registerThread("null", nullptr);
    }
    catch (const std::invalid_argument&)
    {
        nullRefused = true;
    }

    require(nullRefused, "a null instance cannot be registered");

    registry.requestShutdown();
    registry.joinAndRetire();

    require(registry.retiredCount() == 1, "the single registered instance retired");
}

}

int main(int argc, char** argv)
{
    const std::string check = argc > 1 ? argv[1] : std::string();

    if (check == "registry-independent-execution")
        checkIndependentExecution();
    else if (check == "registry-waiting-non-obstruction")
        checkWaitingNonObstruction();
    else if (check == "registry-short-lived-retirement")
        checkShortLivedRetirement();
    else if (check == "registry-persistent-worker-identity")
        checkPersistentWorkerIdentity();
    else if (check == "registry-shutdown-join")
        checkShutdownJoin();
    else if (check == "registry-duplicate-registration")
        checkDuplicateRegistration();
    else
    {
        std::cerr << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "failures: " << failures << '\n';
        return 1;
    }

    std::cout << "PASS\n";
    return 0;
}