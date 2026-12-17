/**
 * Focused native verification for the Assignment 2 state machine infrastructure.
 *
 * One executable, dispatched by check name so each verification area has its
 * own CTest entry and its own real exit code. Every check exercises the actual
 * production interfaces: the common state machine base and the registered
 * instance list processor. No test double of the infrastructure is used.
 *
 * The fixture state machines below are synthetic verification fixtures, not
 * capability implementations.
 */

#include <atomic>
#include <chrono>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

// The common infrastructure vocabulary is brought into scope so state values
// are written as `system::ERROR` and implementation states as `probe::WAIT`,
// exactly as the native coding conventions write them.
using namespace moriarty::engine;

namespace fixture
{

namespace probe
{
enum State : StateValue
{
    START = 0x0100,
    STEP = 0x0101,
    REMAIN = 0x0102,
    WAIT = 0x0103,
    EXPIRED = 0x0104,
    SHUTDOWN_ONE = 0x0105,
    SHUTDOWN_TWO = 0x0106,
    DONE = 0x0107
};
}

// Records the order in which instances receive execution opportunities.
class Recorder final : public StateMachine
{
public:
    Recorder(int tag, std::vector<int>* order);

    int tag() const;

protected:
    void execute() override;

private:
    int tag_;
    std::vector<int>* order_;
};

// Two instances of one implementation behaving differently.
class TransitioningMachine final : public StateMachine
{
public:
    explicit TransitioningMachine(bool advanceNow);

protected:
    void execute() override;

private:
    bool advanceNow_;
};

// Each instance determines its own next state.
class DirectionMachine final : public StateMachine
{
public:
    explicit DirectionMachine(StateValue target);

protected:
    void execute() override;

private:
    StateValue target_;
};

// A worker that cannot progress and returns promptly.
class Waiter final : public StateMachine
{
public:
    Waiter();

    unsigned opportunities() const;

protected:
    void execute() override;

private:
    unsigned opportunities_ = 0;
};

// A worker that finishes after a bounded number of opportunities and accounts
// its own creation and destruction.
class CountedMachine final : public StateMachine
{
public:
    explicit CountedMachine(int finishesAfter);

    ~CountedMachine() override;

    unsigned executes() const;

    static unsigned createdCount();
    static unsigned destroyedCount();
    static void resetCounts();

protected:
    void execute() override;

private:
    int finishesAfter_;
    unsigned executes_ = 0;
};

// Owns its own monotonic deadline.
class TimerMachine final : public StateMachine
{
public:
    explicit TimerMachine(std::chrono::milliseconds deadline);

protected:
    void execute() override;

private:
    std::chrono::milliseconds deadline_;
};

// Reassigns the state it already holds.
class StayMachine final : public StateMachine
{
public:
    StayMachine();

protected:
    void execute() override;
};

// Handles externally requested states through its own states.
class ExternalMachine final : public StateMachine
{
public:
    ExternalMachine();

protected:
    void execute() override;
};

// Multi-state shutdown with explicit settling.
class ShutdownSequence final : public StateMachine
{
public:
    ShutdownSequence();

    unsigned settledCount() const;

protected:
    void execute() override;

private:
    unsigned settled_ = 0;
};

// Registers another instance during progression.
class AdmittingMachine final : public StateMachine
{
public:
    explicit AdmittingMachine(StateMachineList* target);

    std::shared_ptr<CountedMachine> admittedInstance() const;

protected:
    void execute() override;

private:
    void admitSibling();

    StateMachineList* target_;
    std::shared_ptr<CountedMachine> admitted_;
    unsigned executes_ = 0;
};

// --- fixture implementations ------------------------------------------------

namespace
{

std::atomic<unsigned> countedCreated{ 0 };
std::atomic<unsigned> countedDestroyed{ 0 };

}

Recorder::Recorder(int tag, std::vector<int>* order)
    : StateMachine(probe::START), tag_(tag), order_(order)
{
}

int Recorder::tag() const
{
    return tag_;
}

void Recorder::execute()
{
    switch (state)
    {
        case probe::START:
        {
            order_->push_back(tag_);
            state = probe::STEP;
        }

            break;

        case probe::STEP:
        {
            order_->push_back(tag_);
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

TransitioningMachine::TransitioningMachine(bool advanceNow)
    : StateMachine(probe::START), advanceNow_(advanceNow)
{
}

void TransitioningMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            if (advanceNow_)
                state = probe::STEP;
        }

            break;

        default:
        {
            // Remain in the current state.
        }

            break;
    }
}

DirectionMachine::DirectionMachine(StateValue target)
    : StateMachine(probe::START), target_(target)
{
}

void DirectionMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            state = target_;
        }

            break;

        default:
        {
            // Remain in the current state.
        }

            break;
    }
}

Waiter::Waiter() : StateMachine(probe::WAIT)
{
}

unsigned Waiter::opportunities() const
{
    return opportunities_;
}

void Waiter::execute()
{
    switch (state)
    {
        case probe::WAIT:
        {
            // Check the condition and return. The next opportunity continues
            // from this state.
            ++opportunities_;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

CountedMachine::CountedMachine(int finishesAfter)
    : StateMachine(probe::START), finishesAfter_(finishesAfter)
{
    countedCreated.fetch_add(1, std::memory_order_relaxed);
}

CountedMachine::~CountedMachine()
{
    countedDestroyed.fetch_add(1, std::memory_order_relaxed);
}

unsigned CountedMachine::executes() const
{
    return executes_;
}

unsigned CountedMachine::createdCount()
{
    return countedCreated.load(std::memory_order_relaxed);
}

unsigned CountedMachine::destroyedCount()
{
    return countedDestroyed.load(std::memory_order_relaxed);
}

void CountedMachine::resetCounts()
{
    countedCreated.store(0, std::memory_order_relaxed);
    countedDestroyed.store(0, std::memory_order_relaxed);
}

void CountedMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            ++executes_;

            if (executes_ >= static_cast<unsigned>(finishesAfter_))
                state = system::FINISHED;
            else
                state = probe::STEP;
        }

            break;

        case probe::STEP:
        {
            ++executes_;

            if (executes_ >= static_cast<unsigned>(finishesAfter_))
                state = system::FINISHED;
        }

            break;

        default:
        {
            // Remain in the current state.
        }

            break;
    }
}

TimerMachine::TimerMachine(std::chrono::milliseconds deadline)
    : StateMachine(probe::WAIT), deadline_(deadline)
{
}

void TimerMachine::execute()
{
    switch (state)
    {
        case probe::WAIT:
        {
            if (state_elapsed() >= deadline_)
                state = probe::EXPIRED;
        }

            break;

        default:
        {
            // Remain in the current state.
        }

            break;
    }
}

StayMachine::StayMachine() : StateMachine(probe::WAIT)
{
}

void StayMachine::execute()
{
    switch (state)
    {
        case probe::WAIT:
        {
            // Assigning the state already held is a stay, not a re-entry.
            state = probe::WAIT;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

ExternalMachine::ExternalMachine() : StateMachine(probe::START)
{
}

void ExternalMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            state = probe::STEP;
        }

            break;

        case probe::STEP:
        {
            // Remain until an external request arrives.
        }

            break;

        case system::ERROR:
        {
            state = probe::DONE;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

ShutdownSequence::ShutdownSequence() : StateMachine(probe::START)
{
}

unsigned ShutdownSequence::settledCount() const
{
    return settled_;
}

void ShutdownSequence::execute()
{
    switch (state)
    {
        case system::SHUTDOWN:
        {
            state = probe::SHUTDOWN_ONE;
        }

            break;

        case probe::SHUTDOWN_ONE:
        {
            ++settled_;
            state = probe::SHUTDOWN_TWO;
        }

            break;

        case probe::SHUTDOWN_TWO:
        {
            ++settled_;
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

AdmittingMachine::AdmittingMachine(StateMachineList* target)
    : StateMachine(probe::START), target_(target)
{
}

std::shared_ptr<CountedMachine> AdmittingMachine::admittedInstance() const
{
    return admitted_;
}

void AdmittingMachine::admitSibling()
{
    if (target_ == nullptr)
        return;

    admitted_ = target_->create<CountedMachine>(2);
}

void AdmittingMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            if (!admitted_)
                admitSibling();

            ++executes_;
            state = probe::STEP;
        }

            break;

        case probe::STEP:
        {
            ++executes_;

            if (executes_ >= 2)
                state = system::FINISHED;
        }

            break;

        default:
        {
            // Remain in the current state.
        }

            break;
    }
}

}

namespace
{

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  ok: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

void checkOrderedProgression()
{
    std::vector<int> order;
    StateMachineList list;

    auto first = list.create<fixture::Recorder>(1, &order);
    auto second = list.create<fixture::Recorder>(2, &order);
    auto third = list.create<fixture::Recorder>(3, &order);

    require(list.registered_count() == 3, "three instances are registered");
    require(first->id() != second->id() && second->id() != third->id(),
            "registered instances have unique runtime identities");
    require(order.empty(), "no instance has received an opportunity before a pass");

    list.process_once();

    require(order.size() == 3, "every unfinished registered instance receives one opportunity");
    require(order[0] == 1 && order[1] == 2 && order[2] == 3,
            "instances are traversed in registration order");

    order.clear();
    list.process_once();

    require(order.size() == 3, "unfinished instances receive recurring execution opportunities");
    require(order[0] == 1 && order[1] == 2 && order[2] == 3,
            "registration order is preserved across passes");

    auto finisher = list.create<fixture::CountedMachine>(1);
    list.process_once();

    require(finisher->is_finished(), "the finished state is explicitly recognized");
    require(list.registered_count() == 3,
            "the finished instance is collected from the registered collection");
    require(list.retired_count() == 1, "the finished instance is retired exactly once");
}

void checkInstanceIndependence()
{
    StateMachineList list;

    auto advancing = list.create<fixture::TransitioningMachine>(true);
    auto holding = list.create<fixture::TransitioningMachine>(false);

    require(advancing->id() != holding->id(),
            "multiple instances of one implementation have distinct identities");

    list.process_once();

    require(advancing->current_state() == fixture::probe::STEP,
            "one instance progresses on its own terms");
    require(holding->current_state() == fixture::probe::START,
            "the other instance is unaffected by the first instance's transition");

    list.process_once();

    require(advancing->current_state() == fixture::probe::STEP,
            "independent instances maintain independent states across passes");
    require(holding->current_state() == fixture::probe::START,
            "independent instances keep independent states");
}

void checkWaiting()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    auto waiter = list.create<fixture::Waiter>();
    auto completer = list.create<fixture::CountedMachine>(2);

    for (int pass = 0; pass < 6; ++pass)
        list.process_once();

    require(waiter->opportunities() == 6,
            "an unable-to-progress worker receives an opportunity on every pass");
    require(waiter->current_state() == fixture::probe::WAIT,
            "the waiting worker returns promptly without obstructing unrelated workers");
    require(completer->is_finished(), "the unrelated worker completed");
    require(list.registered_count() == 1,
            "the finished worker is retired while the waiting worker remains registered");
    require(list.retired_count() == 1, "only the finished worker was retired");
}

void checkStateOwnedTransitions()
{
    StateMachineList list;

    auto towardsStep = list.create<fixture::DirectionMachine>(fixture::probe::STEP);
    auto towardsRemain = list.create<fixture::DirectionMachine>(fixture::probe::REMAIN);

    list.process_once();

    require(towardsStep->current_state() == fixture::probe::STEP,
            "one instance of an implementation progresses to its own chosen state");
    require(towardsRemain->current_state() == fixture::probe::REMAIN,
            "another instance of the same implementation determines a different progression");

    list.process_once();

    require(towardsStep->current_state() == fixture::probe::STEP,
            "a state that remains does not drift to another state");
    require(towardsRemain->current_state() == fixture::probe::REMAIN,
            "state-owned progression is stable across opportunities");
}

void checkTiming()
{
    // Pass count must not drive state-owned timing.
    fixture::TimerMachine machine(std::chrono::milliseconds(500));

    for (int pass = 0; pass < 2000; ++pass)
        machine.advance();

    require(machine.current_state() == fixture::probe::WAIT,
            "many scheduling opportunities do not by themselves expire a state-owned deadline");

    std::this_thread::sleep_for(std::chrono::milliseconds(600));
    machine.advance();

    require(machine.current_state() == fixture::probe::EXPIRED,
            "the deadline expires on monotonic elapsed time rather than on pass count");

    // Entering a different state stamps new entry timing.
    fixture::DirectionMachine mover(fixture::probe::STEP);
    const auto before = mover.state_snapshot();

    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    mover.advance();

    const auto after = mover.state_snapshot();
    require(after.state == fixture::probe::STEP, "the state entry is published");
    require(after.entered_at >= before.entered_at,
            "state-entry timing is monotonic and recorded on entry");

    // Reassigning the state already held must not restate the entry time.
    fixture::StayMachine stay;
    const auto firstEntry = stay.state_snapshot();

    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    stay.advance();

    const auto secondEntry = stay.state_snapshot();
    require(secondEntry.state == firstEntry.state, "reassignment of the held state is a stay");
    require(secondEntry.entered_at == firstEntry.entered_at,
            "a stay does not restate state-entry timing");
}

void checkExternalStateAccess()
{
    fixture::ExternalMachine machine;

    require(machine.current_state() == fixture::probe::START,
            "the published state matches the implementation's initial state");

    machine.advance();
    require(machine.current_state() == fixture::probe::STEP,
            "direct internal assignment is published to external readers");

    machine.request_state(system::ERROR);
    require(machine.current_state() == fixture::probe::STEP,
            "an external request is recorded rather than applied inside an ongoing opportunity");

    machine.advance();
    require(machine.current_state() == fixture::probe::DONE,
            "the external request becomes effective at the next opportunity boundary");

    // A request naming a state the implementation does not handle reaches the
    // implementation's own default case.
    fixture::ExternalMachine unhandled;
    unhandled.request_state(0x9999);
    unhandled.advance();

    require(unhandled.current_state() == system::ERROR,
            "an unhandled external request is handled by the implementation's default state");
}

void checkConcurrentInteraction()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    auto finishing = list.create<fixture::CountedMachine>(1);
    auto persistent = list.create<fixture::ShutdownSequence>();

    std::thread registrar([&list]()
    {
        for (int instance = 0; instance < 40; ++instance)
        {
            list.create<fixture::CountedMachine>(2);
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
    });

    // An external state change concurrent with progression.
    persistent->request_state(system::SHUTDOWN);

    std::size_t passes = 0;
    while (passes < 500 && list.registered_count() > 0)
    {
        list.process_once();
        ++passes;
    }

    registrar.join();

    for (int pass = 0; pass < 20; ++pass)
        list.process_once();

    require(persistent->is_finished(),
            "a concurrent external request is applied without being lost");
    require(list.registered_count() == 0,
            "every concurrently registered instance was admitted and retired");
    require(list.retired_count() == 42, "every instance was retired exactly once");
    require(finishing->is_finished(), "a short-lived instance completed");
    require(fixture::CountedMachine::destroyedCount() == 40,
            "every concurrently admitted instance was destroyed exactly once");

    // The check still owns one counted instance, so it survives retirement.
    finishing.reset();
    require(fixture::CountedMachine::destroyedCount() == 41,
            "the retained instance is destroyed exactly once when its last owner releases it");
}

void checkDynamicRegistration()
{
    std::vector<int> order;
    StateMachineList list;

    auto recorder = list.create<fixture::Recorder>(5, &order);
    auto admitter = list.create<fixture::AdmittingMachine>(&list);

    require(list.registered_count() == 2, "two instances are registered initially");

    list.process_once();

    // The admission requested during progression is queued, so the traversal
    // in progress is not invalidated.
    require(list.registered_count() == 3,
            "a new instance is admitted during progression without invalidating traversal");

    auto admitted = admitter->admittedInstance();
    require(admitted != nullptr, "the dynamically admitted instance is owned by the processor");
    require(admitted != nullptr && admitted->executes() == 0,
            "the dynamically admitted instance is not traversed in the pass that admitted it");

    list.process_once();

    require(list.retired_count() == 1, "the admitting instance is retired after finishing");
    require(list.registered_count() == 2,
            "the dynamically admitted instance joined the collection and the recorder remains");
    require(admitted != nullptr && admitted->executes() >= 1,
            "the dynamically admitted instance receives execution opportunities");

    list.process_once();

    require(list.registered_count() == 1,
            "the dynamically admitted instance is retired once finished");
    require(recorder->current_state() == fixture::probe::STEP,
            "an unrelated instance continues to progress independently");
}

void checkGarbageCollection()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    auto retained = list.create<fixture::CountedMachine>(2);
    auto other = list.create<fixture::CountedMachine>(2);

    for (int pass = 0; pass < 6; ++pass)
        list.process_once();

    require(list.registered_count() == 0,
            "finished instances are collected from the registered collection");
    require(list.retired_count() == 2, "finished instances are retired exactly once");
    require(fixture::CountedMachine::destroyedCount() == 0,
            "an instance with a surviving owner is not destroyed while that owner holds it");

    retained.reset();
    require(fixture::CountedMachine::destroyedCount() == 1,
            "releasing ownership destroys the instance exactly once");

    other.reset();
    require(fixture::CountedMachine::destroyedCount() == 2,
            "the second instance is destroyed exactly once");
    require(fixture::CountedMachine::createdCount() == 2,
            "creation accounting matches destruction accounting");
}

void checkShutdown()
{
    fixture::ShutdownSequence machine;

    machine.request_state(system::SHUTDOWN);

    machine.advance();
    require(machine.current_state() == fixture::probe::SHUTDOWN_ONE,
            "an externally requested shutdown enters the machine's own shutdown progression");
    require(!machine.is_finished(), "a requested shutdown is not immediately finished");

    machine.advance();
    require(machine.current_state() == fixture::probe::SHUTDOWN_TWO,
            "shutdown takes more than one opportunity to complete");

    machine.advance();
    require(machine.is_finished(),
            "the machine finishes only after settling its shutdown responsibilities");
    require(machine.settledCount() == 2, "every shutdown state settles its responsibilities");
}

void checkDiagnosticIndependence()
{
    std::vector<int> order;
    StateMachineList list;

    auto recorder = list.create<fixture::Recorder>(9, &order);
    auto worker = list.create<fixture::CountedMachine>(2);

    // Progress with no diagnostic consumer anywhere in this loop.
    for (int pass = 0; pass < 4; ++pass)
        list.process_once();

    require(worker->is_finished(), "progression completes without any diagnostic consumer");
    require(worker->current_state() == system::FINISHED, "the finished state is publicly readable");
    require(list.registered_count() == 1,
            "the finished instance is retired while the unfinished instance remains");

    const auto records = list.diagnostic_snapshot();
    require(records.size() == 1, "diagnostic inspection reports the remaining registered instance");
    require(records[0].id == recorder->id(), "diagnostic inspection reports the instance identity");
    require(records[0].state == recorder->current_state(),
            "diagnostic inspection reports the published actual state");

    list.process_once();

    require(list.registered_count() == 1, "diagnostic inspection does not remove instances");
    require(recorder->current_state() == fixture::probe::STEP,
            "diagnostic inspection does not change state or drive progression");
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: state_machine_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "state machine verification check: " << check << '\n';
    std::cout << "SYNTHETIC: fixture state machines are verification fixtures, not capabilities.\n";

    if (check == "ordered-progression")
        checkOrderedProgression();
    else if (check == "instance-independence")
        checkInstanceIndependence();
    else if (check == "waiting")
        checkWaiting();
    else if (check == "state-owned-transitions")
        checkStateOwnedTransitions();
    else if (check == "timing")
        checkTiming();
    else if (check == "external-state-access")
        checkExternalStateAccess();
    else if (check == "concurrent-interaction")
        checkConcurrentInteraction();
    else if (check == "dynamic-registration")
        checkDynamicRegistration();
    else if (check == "garbage-collection")
        checkGarbageCollection();
    else if (check == "shutdown")
        checkShutdown();
    else if (check == "diagnostic-independence")
        checkDiagnosticIndependence();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}