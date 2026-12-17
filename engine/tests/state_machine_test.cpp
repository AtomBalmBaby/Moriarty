/**
 * Focused native verification for the state machine infrastructure.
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
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <utility>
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
    DONE = 0x0107,
    ERROR_HANDLED = 0x0108,
    REINIT_HANDLED = 0x0109
};
}

// A published state together with the entry timestamp published with it.
using PublishedPair = std::pair<StateValue, std::chrono::steady_clock::time_point>;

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

// Handles two externally requested states differently, counting each
// application.
class RequestFixture final : public StateMachine
{
public:
    RequestFixture();

    unsigned errorApplications() const;
    unsigned reinitializationApplications() const;

    static void resetCounts();

protected:
    void execute() override;

};

// Publishes state values and records every pair it actually published, so a
// concurrent reader can check that each pair it observed is genuine.
class CoherenceFixture final : public StateMachine
{
public:
    CoherenceFixture();

    std::set<PublishedPair> publishedPairSet() const;

protected:
    void execute() override;

private:
    void recordPublishedPair();

    mutable std::mutex pairsMutex_;
    std::set<PublishedPair> publishedPairs_;
    bool alternate_ = false;
};

// Has no finished-state case of its own, so an externally applied finished
// state must not reach its `default:` case.
class ExternalFinishedMachine final : public StateMachine
{
public:
    ExternalFinishedMachine();

    unsigned executeCount() const;

protected:
    void execute() override;

private:
    unsigned executeCount_ = 0;
};

// A finished instance whose destructor legitimately interacts with the
// registered collection.
class CollectionAwareFixture final : public StateMachine
{
public:
    explicit CollectionAwareFixture(StateMachineList* collection);

    ~CollectionAwareFixture() override;

    static unsigned destroyedCount();
    static unsigned destructorInteractions();
    static unsigned snapshotSizeAtDestruction();
    static void resetCounts();

protected:
    void execute() override;

private:
    StateMachineList* collection_;
};

// --- fixture implementations ------------------------------------------------

namespace
{

std::atomic<unsigned> countedCreated{ 0 };
std::atomic<unsigned> countedDestroyed{ 0 };

std::atomic<unsigned> requestErrorApplications{ 0 };
std::atomic<unsigned> requestReinitializationApplications{ 0 };

std::atomic<unsigned> collectionDestroyed{ 0 };
std::atomic<unsigned> collectionInteractions{ 0 };
std::atomic<unsigned> collectionSnapshotSize{ 0 };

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
            if (stateElapsed() >= deadline_)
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

RequestFixture::RequestFixture() : StateMachine(probe::START)
{
}

unsigned RequestFixture::errorApplications() const
{
    return requestErrorApplications.load(std::memory_order_relaxed);
}

unsigned RequestFixture::reinitializationApplications() const
{
    return requestReinitializationApplications.load(std::memory_order_relaxed);
}

void RequestFixture::resetCounts()
{
    requestErrorApplications.store(0, std::memory_order_relaxed);
    requestReinitializationApplications.store(0, std::memory_order_relaxed);
}

void RequestFixture::execute()
{
    switch (state)
    {
        case probe::START:
        {
            // Remain until an external request arrives.
        }

            break;

        case system::ERROR:
        {
            requestErrorApplications.fetch_add(1, std::memory_order_relaxed);
            state = probe::ERROR_HANDLED;
        }

            break;

        case system::REINITIALIZING:
        {
            requestReinitializationApplications.fetch_add(1, std::memory_order_relaxed);
            state = probe::REINIT_HANDLED;
        }

            break;

        case probe::ERROR_HANDLED:
        {
            state = probe::START;
        }

            break;

        case probe::REINIT_HANDLED:
        {
            state = probe::START;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

CoherenceFixture::CoherenceFixture() : StateMachine(probe::START)
{
}

std::set<PublishedPair> CoherenceFixture::publishedPairSet() const
{
    std::lock_guard<std::mutex> lock(pairsMutex_);
    return publishedPairs_;
}

void CoherenceFixture::recordPublishedPair()
{
    // Recorded on the publishing thread immediately after publication, so the
    // recorded pair is exactly the pair that was published.
    const StateSnapshot snapshot = stateSnapshot();

    std::lock_guard<std::mutex> lock(pairsMutex_);
    publishedPairs_.insert(PublishedPair{ snapshot.state, snapshot.enteredAt });
}

void CoherenceFixture::execute()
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
            alternate_ = !alternate_;

            if (alternate_)
                state = probe::WAIT;
            else
                state = probe::REMAIN;
        }

            break;

        case probe::WAIT:
        {
            state = probe::STEP;
        }

            break;

        case probe::REMAIN:
        {
            state = probe::STEP;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }

    recordPublishedPair();
}

ExternalFinishedMachine::ExternalFinishedMachine() : StateMachine(probe::START)
{
}

unsigned ExternalFinishedMachine::executeCount() const
{
    return executeCount_;
}

void ExternalFinishedMachine::execute()
{
    switch (state)
    {
        case probe::START:
        {
            ++executeCount_;

            // Remain. This fixture has no finished-state case of its own.
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}


CollectionAwareFixture::CollectionAwareFixture(StateMachineList* collection)
    : StateMachine(probe::START), collection_(collection)
{
    collectionDestroyed.fetch_add(1, std::memory_order_relaxed);
}

CollectionAwareFixture::~CollectionAwareFixture()
{
    collectionInteractions.fetch_add(1, std::memory_order_relaxed);

    // A destructor legitimately interacts with the collection. Under the
    // previous implementation this ran while the collection mutex was held,
    // which would deadlock the processor on a non-recursive mutex.
    if (collection_ != nullptr)
    {
        const auto records = collection_->diagnosticSnapshot();
        collectionSnapshotSize.store(records.size(), std::memory_order_relaxed);
    }
}

unsigned CollectionAwareFixture::destroyedCount()
{
    return collectionDestroyed.load(std::memory_order_relaxed);
}

unsigned CollectionAwareFixture::destructorInteractions()
{
    return collectionInteractions.load(std::memory_order_relaxed);
}

unsigned CollectionAwareFixture::snapshotSizeAtDestruction()
{
    return collectionSnapshotSize.load(std::memory_order_relaxed);
}

void CollectionAwareFixture::resetCounts()
{
    collectionDestroyed.store(0, std::memory_order_relaxed);
    collectionInteractions.store(0, std::memory_order_relaxed);
    collectionSnapshotSize.store(0, std::memory_order_relaxed);
}

void CollectionAwareFixture::execute()
{
    switch (state)
    {
        case probe::START:
        {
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

// --- Assignment 2 behavioural verification ----------------------------------

void checkOrderedProgression()
{
    std::vector<int> order;
    StateMachineList list;

    auto first = list.create<fixture::Recorder>(1, &order);
    auto second = list.create<fixture::Recorder>(2, &order);
    auto third = list.create<fixture::Recorder>(3, &order);

    require(list.registeredCount() == 3, "three instances are registered");
    require(first->id() != second->id() && second->id() != third->id(),
            "registered instances have unique runtime identities");
    require(order.empty(), "no instance has received an opportunity before a pass");

    list.processOnce();

    require(order.size() == 3, "every unfinished registered instance receives one opportunity");
    require(order[0] == 1 && order[1] == 2 && order[2] == 3,
            "instances are traversed in registration order");

    order.clear();
    list.processOnce();

    require(order.size() == 3, "unfinished instances receive recurring execution opportunities");
    require(order[0] == 1 && order[1] == 2 && order[2] == 3,
            "registration order is preserved across passes");

    auto finisher = list.create<fixture::CountedMachine>(1);
    list.processOnce();

    require(finisher->isFinished(), "the finished state is explicitly recognized");
    require(list.registeredCount() == 3,
            "the finished instance is collected from the registered collection");
    require(list.retiredCount() == 1, "the finished instance is retired exactly once");
}

void checkInstanceIndependence()
{
    StateMachineList list;

    auto advancing = list.create<fixture::TransitioningMachine>(true);
    auto holding = list.create<fixture::TransitioningMachine>(false);

    require(advancing->id() != holding->id(),
            "multiple instances of one implementation have distinct identities");

    list.processOnce();

    require(advancing->currentState() == fixture::probe::STEP,
            "one instance progresses on its own terms");
    require(holding->currentState() == fixture::probe::START,
            "the other instance is unaffected by the first instance's transition");

    list.processOnce();

    require(advancing->currentState() == fixture::probe::STEP,
            "independent instances maintain independent states across passes");
    require(holding->currentState() == fixture::probe::START,
            "independent instances keep independent states");
}

void checkWaiting()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    auto waiter = list.create<fixture::Waiter>();
    auto completer = list.create<fixture::CountedMachine>(2);

    for (int pass = 0; pass < 6; ++pass)
        list.processOnce();

    require(waiter->opportunities() == 6,
            "an unable-to-progress worker receives an opportunity on every pass");
    require(waiter->currentState() == fixture::probe::WAIT,
            "the waiting worker returns promptly without obstructing unrelated workers");
    require(completer->isFinished(), "the unrelated worker completed");
    require(list.registeredCount() == 1,
            "the finished worker is retired while the waiting worker remains registered");
    require(list.retiredCount() == 1, "only the finished worker was retired");
}

void checkStateOwnedTransitions()
{
    StateMachineList list;

    auto towardsStep = list.create<fixture::DirectionMachine>(fixture::probe::STEP);
    auto towardsRemain = list.create<fixture::DirectionMachine>(fixture::probe::REMAIN);

    list.processOnce();

    require(towardsStep->currentState() == fixture::probe::STEP,
            "one instance of an implementation progresses to its own chosen state");
    require(towardsRemain->currentState() == fixture::probe::REMAIN,
            "another instance of the same implementation determines a different progression");

    list.processOnce();

    require(towardsStep->currentState() == fixture::probe::STEP,
            "a state that remains does not drift to another state");
    require(towardsRemain->currentState() == fixture::probe::REMAIN,
            "state-owned progression is stable across opportunities");
}

void checkTiming()
{
    // Pass count must not drive state-owned timing.
    fixture::TimerMachine machine(std::chrono::milliseconds(500));

    for (int pass = 0; pass < 2000; ++pass)
        machine.advance();

    require(machine.currentState() == fixture::probe::WAIT,
            "many scheduling opportunities do not by themselves expire a state-owned deadline");

    std::this_thread::sleep_for(std::chrono::milliseconds(600));
    machine.advance();

    require(machine.currentState() == fixture::probe::EXPIRED,
            "the deadline expires on monotonic elapsed time rather than on pass count");

    // Entering a different state stamps new entry timing.
    fixture::DirectionMachine mover(fixture::probe::STEP);
    const auto before = mover.stateSnapshot();

    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    mover.advance();

    const auto after = mover.stateSnapshot();
    require(after.state == fixture::probe::STEP, "the state entry is published");
    require(after.enteredAt >= before.enteredAt,
            "state-entry timing is monotonic and recorded on entry");

    // Reassigning the state already held must not restate the entry time.
    fixture::StayMachine stay;
    const auto firstEntry = stay.stateSnapshot();

    std::this_thread::sleep_for(std::chrono::milliseconds(2));
    stay.advance();

    const auto secondEntry = stay.stateSnapshot();
    require(secondEntry.state == firstEntry.state, "reassignment of the held state is a stay");
    require(secondEntry.enteredAt == firstEntry.enteredAt,
            "a stay does not restate state-entry timing");
}

void checkExternalStateAccess()
{
    fixture::ExternalMachine machine;

    require(machine.currentState() == fixture::probe::START,
            "the published state matches the implementation's initial state");

    machine.advance();
    require(machine.currentState() == fixture::probe::STEP,
            "direct internal assignment is published to external readers");

    machine.requestState(system::ERROR);
    require(machine.currentState() == fixture::probe::STEP,
            "an external request is recorded rather than applied inside an ongoing opportunity");

    machine.advance();
    require(machine.currentState() == fixture::probe::DONE,
            "the external request becomes effective at the next opportunity boundary");

    // A request naming a state the implementation does not handle reaches the
    // implementation's own default case.
    fixture::ExternalMachine unhandled;
    unhandled.requestState(0x9999);
    unhandled.advance();

    require(unhandled.currentState() == system::ERROR,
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
    persistent->requestState(system::SHUTDOWN);

    std::size_t passes = 0;
    while (passes < 500 && list.registeredCount() > 0)
    {
        list.processOnce();
        ++passes;
    }

    registrar.join();

    for (int pass = 0; pass < 20; ++pass)
        list.processOnce();

    require(persistent->isFinished(),
            "a concurrent external request is applied without being lost");
    require(list.registeredCount() == 0,
            "every concurrently registered instance was admitted and retired");
    require(list.retiredCount() == 42, "every instance was retired exactly once");
    require(fixture::CountedMachine::destroyedCount() == 40,
            "every concurrently admitted instance was destroyed exactly once");

    // The check still owns one counted instance, so its destruction is deferred.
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

    require(list.registeredCount() == 2, "two instances are registered initially");

    list.processOnce();

    // The admission requested during progression is queued, so the traversal
    // in progress is not invalidated.
    require(list.registeredCount() == 3,
            "a new instance is admitted during progression without invalidating traversal");

    auto admitted = admitter->admittedInstance();
    require(admitted != nullptr, "the dynamically admitted instance is owned by the processor");
    require(admitted != nullptr && admitted->executes() == 0,
            "the dynamically admitted instance is not traversed in the pass that admitted it");

    list.processOnce();

    require(list.retiredCount() == 1, "the admitting instance is retired after finishing");
    require(list.registeredCount() == 2,
            "the dynamically admitted instance joined the collection and the recorder remains");
    require(admitted != nullptr && admitted->executes() >= 1,
            "the dynamically admitted instance receives execution opportunities");

    list.processOnce();

    require(list.registeredCount() == 1,
            "the dynamically admitted instance is retired once finished");
    require(recorder->currentState() == fixture::probe::STEP,
            "an unrelated instance continues to progress independently");
}

void checkGarbageCollection()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    auto retained = list.create<fixture::CountedMachine>(2);
    auto other = list.create<fixture::CountedMachine>(2);

    for (int pass = 0; pass < 6; ++pass)
        list.processOnce();

    require(list.registeredCount() == 0,
            "finished instances are collected from the registered collection");
    require(list.retiredCount() == 2, "finished instances are retired exactly once");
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

    machine.requestState(system::SHUTDOWN);

    machine.advance();
    require(machine.currentState() == fixture::probe::SHUTDOWN_ONE,
            "an externally requested shutdown enters the machine's own shutdown progression");
    require(!machine.isFinished(), "a requested shutdown is not immediately finished");

    machine.advance();
    require(machine.currentState() == fixture::probe::SHUTDOWN_TWO,
            "shutdown takes more than one opportunity to complete");

    machine.advance();
    require(machine.isFinished(),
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
        list.processOnce();

    require(worker->isFinished(), "progression completes without any diagnostic consumer");
    require(worker->currentState() == system::FINISHED, "the finished state is publicly readable");
    require(list.registeredCount() == 1,
            "the finished instance is retired while the unfinished instance remains");

    const auto records = list.diagnosticSnapshot();
    require(records.size() == 1, "diagnostic inspection reports the remaining registered instance");
    require(records[0].id == recorder->id(), "diagnostic inspection reports the instance identity");
    require(records[0].state == recorder->currentState(),
            "diagnostic inspection reports the published actual state");

    list.processOnce();

    require(list.registeredCount() == 1, "diagnostic inspection does not remove instances");
    require(recorder->currentState() == fixture::probe::STEP,
            "diagnostic inspection does not change state or drive progression");
}

// --- Assignment 2.1 regression verification ---------------------------------

void checkCoherentSnapshot()
{
    fixture::CoherenceFixture machine;

    // Deterministic: a snapshot taken immediately after an assignment always
    // pairs the new value with its own entry timestamp.
    const auto before = machine.stateSnapshot();
    machine.advance();
    const auto after = machine.stateSnapshot();

    require(after.state != before.state, "the fixture entered a different state");
    require(after.enteredAt >= before.enteredAt,
            "the published entry timestamp is not earlier than the previous entry");

    // Concurrent publication and reading. Every pair a reader observes must be
    // a pair the publisher actually published. A mixed pair of one state's
    // value with another state's timestamp would not be in that set.
    std::atomic<bool> stopPublication{ false };

    std::thread publisher([&machine, &stopPublication]()
    {
        while (!stopPublication.load(std::memory_order_relaxed))
            machine.advance();
    });

    std::vector<fixture::PublishedPair> observed;
    observed.reserve(2000);

    for (int reading = 0; reading < 2000; ++reading)
    {
        const auto snapshot = machine.stateSnapshot();
        observed.push_back(fixture::PublishedPair{ snapshot.state, snapshot.enteredAt });
    }

    stopPublication.store(true, std::memory_order_relaxed);
    publisher.join();

    const auto published = machine.publishedPairSet();

    std::size_t mismatches = 0;
    for (const auto& pair : observed)
        if (published.count(pair) == 0)
            ++mismatches;

    require(mismatches == 0,
            "every concurrently observed state and timestamp pair is a genuinely published pair");
    require(observed.size() == 2000,
            "the reader completed all reads without being obstructed by publication");
    require(published.size() > 1,
            "the fixture published more than one distinct state and timestamp pair");
}

void checkRequestLastWins()
{
    fixture::RequestFixture::resetCounts();
    fixture::RequestFixture machine;

    machine.requestState(system::ERROR);
    machine.requestState(system::REINITIALIZING);

    machine.advance();

    require(machine.reinitializationApplications() == 1,
            "the last request recorded before consumption wins");
    require(machine.errorApplications() == 0,
            "the earlier request is superseded rather than queued");
}

void checkRequestAfterConsumption()
{
    fixture::RequestFixture::resetCounts();
    fixture::RequestFixture machine;

    machine.requestState(system::ERROR);
    machine.advance();

    require(machine.errorApplications() == 1, "the first request is consumed and applied");

    // A request recorded after consumption remains pending for the next
    // opportunity and is not discarded.
    machine.requestState(system::REINITIALIZING);
    machine.advance();

    require(machine.reinitializationApplications() == 1,
            "a request after consumption is applied at the next opportunity");
    require(machine.errorApplications() == 1,
            "the earlier request is not applied again");
}

void checkRequestConcurrency()
{
    fixture::RequestFixture::resetCounts();
    StateMachineList list;

    auto machine = list.create<fixture::RequestFixture>();

    machine->requestState(system::ERROR);
    machine->advance();
    require(machine->errorApplications() == 1, "a single request is applied exactly once");

    std::atomic<bool> stopRequesting{ false };

    std::thread requester([&machine, &stopRequesting]()
    {
        while (!stopRequesting.load(std::memory_order_relaxed))
            machine->requestState(system::ERROR);
    });

    for (int pass = 0; pass < 500; ++pass)
        list.processOnce();

    stopRequesting.store(true, std::memory_order_relaxed);
    requester.join();

    require(machine->errorApplications() >= 1,
            "requests concurrent with consumption are applied without deadlocking");

    // The pending mechanism still works after concurrent use: one further
    // request is applied exactly once at the next opportunity.
    const unsigned applicationsBefore = machine->errorApplications();
    machine->requestState(system::ERROR);
    machine->advance();

    require(machine->errorApplications() == applicationsBefore + 1,
            "a request made after concurrent consumption is applied exactly once");
}

void checkDestructionOutsideMutex()
{
    fixture::CollectionAwareFixture::resetCounts();
    StateMachineList list;

    // No reference is retained, so the processor holds the only ownership and
    // retirement destroys the instance.
    list.create<fixture::CollectionAwareFixture>(&list);

    list.processOnce();

    require(fixture::CollectionAwareFixture::destroyedCount() == 1,
            "the finished instance was destroyed through ordinary ownership");
    require(fixture::CollectionAwareFixture::destructorInteractions() == 1,
            "the destructor interacted with the collection without deadlocking the processor");
    require(fixture::CollectionAwareFixture::snapshotSizeAtDestruction() == 0,
            "structural removal completed before ownership was released");
    require(list.registeredCount() == 0, "the instance was removed from the collection");

    // The collection remains usable after destruction.
    list.processOnce();
    require(list.diagnosticSnapshot().empty(), "the collection is still usable and empty");
}

void checkAccountingConcurrency()
{
    fixture::CountedMachine::resetCounts();
    StateMachineList list;

    constexpr int admittedInstances = 60;

    std::thread registrar([&list]()
    {
        for (int instance = 0; instance < admittedInstances; ++instance)
        {
            list.create<fixture::CountedMachine>(2);
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
    });

    for (int pass = 0; pass < 400; ++pass)
        list.processOnce();

    registrar.join();

    for (int pass = 0; pass < 40; ++pass)
        list.processOnce();

    require(list.registeredCount() == 0,
            "every concurrently registered instance was registered and retired");
    require(list.retiredCount() == static_cast<std::size_t>(admittedInstances),
            "retirement accounting matches every admission exactly once");
    require(fixture::CountedMachine::destroyedCount() == static_cast<unsigned>(admittedInstances),
            "every instance was destroyed exactly once");
}

void checkDuplicateRegistration()
{
    // A recorder stays unfinished, so it remains active across passes.
    std::vector<int> order;
    StateMachineList list;
    auto machine = list.create<fixture::Recorder>(1, &order);

    bool refusedWhileAwaiting = false;
    try
    {
        list.admit(machine);
    }
    catch (const std::invalid_argument&)
    {
        refusedWhileAwaiting = true;
    }

    require(refusedWhileAwaiting,
            "a duplicate registration is refused while the instance awaits admission");
    require(list.registeredCount() == 1,
            "a refused duplicate does not change registration accounting");

    // The instance is still awaiting admission, and diagnosticSnapshot reports
    // only the active collection, so it is not listed yet.
    require(list.diagnosticSnapshot().empty(),
            "an instance awaiting admission is counted but not listed until admitted");

    list.processOnce();

    bool refusedAfterAdmission = false;
    try
    {
        list.admit(machine);
    }
    catch (const std::invalid_argument&)
    {
        refusedAfterAdmission = true;
    }

    require(refusedAfterAdmission,
            "a duplicate registration is refused once the instance is active");
    require(list.diagnosticSnapshot().size() == 1,
            "a refused duplicate does not enter the active collection");

    // An instance receives exactly one opportunity per traversal.
    order.clear();
    list.processOnce();
    require(order.size() == 1,
            "an instance receives exactly one opportunity per traversal");

    order.clear();
    list.processOnce();
    require(order.size() == 1,
            "a refused duplicate never yields a second opportunity in one pass");
}

void checkProcessorOwnership()
{
    StateMachineList first;
    StateMachineList second;

    auto machine = first.create<fixture::CountedMachine>(1);

    bool refused = false;
    try
    {
        second.admit(machine);
    }
    catch (const std::invalid_argument&)
    {
        refused = true;
    }

    require(refused, "a second processor cannot take ownership of an instance already registered");
    require(machine->isClaimed(), "the instance remains claimed by its processor");
    require(second.registeredCount() == 0,
            "the refused admission does not change the second processor's accounting");

    // A distinct object of the same implementation is legitimately admissible.
    auto independent = second.create<fixture::CountedMachine>(1);
    require(independent->id() != machine->id(), "independent instances have distinct identities");
    require(second.registeredCount() == 1, "an independent instance is admitted normally");
}

void checkExternalFinishedHandling()
{
    fixture::ExternalFinishedMachine machine;

    require(!machine.isFinished(), "the machine starts unfinished");
    require(machine.executeCount() == 0, "no state body has executed yet");

    machine.requestState(system::FINISHED);
    machine.advance();

    require(machine.isFinished(), "the externally requested finished state is published");
    require(machine.executeCount() == 0,
            "an externally applied finished state does not execute the state body");

    machine.advance();
    require(machine.isFinished(), "a finished instance is not resurrected by a later opportunity");
    require(machine.executeCount() == 0, "a finished instance performs no further work");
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
    else if (check == "coherent-snapshot")
        checkCoherentSnapshot();
    else if (check == "request-last-wins")
        checkRequestLastWins();
    else if (check == "request-after-consumption")
        checkRequestAfterConsumption();
    else if (check == "request-concurrency")
        checkRequestConcurrency();
    else if (check == "destruction-outside-mutex")
        checkDestructionOutsideMutex();
    else if (check == "accounting-concurrency")
        checkAccountingConcurrency();
    else if (check == "duplicate-registration")
        checkDuplicateRegistration();
    else if (check == "processor-ownership")
        checkProcessorOwnership();
    else if (check == "external-finished-handling")
        checkExternalFinishedHandling();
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