/**
 * The native engine development executable.
 *
 * Assignment 2 extends this executable with a synthetic demonstration of the
 * common state machine infrastructure and the registered-instance list
 * processor. The demonstration exercises the production common infrastructure,
 * not a simulated substitute, and every line it prints is labelled synthetic.
 *
 * The synthetic state machines are NOT implementations of Bash, SQLite,
 * inference, TCP, JSON, a dashboard or a bridge.
 */

#include <chrono>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "demo_state_machines.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace
{

using moriarty::engine::InstanceId;
using moriarty::engine::StateValue;
using moriarty::engine::StateMachine;
using moriarty::engine::StateMachineList;

// Per-instance state naming. Implementation-specific state values begin at the
// same value in every implementation, so a state name must be resolved by the
// implementation that produced it, never by the bare value.
using StateDescriber = std::string (*)(StateValue);

constexpr const char* kBuildIdentity = "Moriarty native engine development build";
constexpr int kExitSuccess = 0;

// Synthetic demonstration cadence. This exists only so the demonstration
// terminates promptly. It is not an architectural scheduling policy: state-owned
// timing is measured from monotonic state entry and does not depend on it.
constexpr std::chrono::milliseconds kPassCadence{ 4 };

constexpr std::size_t kProgressPasses = 40;
constexpr std::size_t kReinitializationPasses = 6;
constexpr std::size_t kSettlementPassLimit = 120;

std::string labelFor(const std::unordered_map<InstanceId, std::string>& labels, InstanceId id)
{
    const auto found = labels.find(id);
    return found == labels.end() ? std::string("worker") : found->second;
}

void printHeader()
{
    std::cout << kBuildIdentity << '\n';
    std::cout << "Assignment 2: common state machine infrastructure and registered-instance list processor\n";
    std::cout << '\n';
    std::cout << "SYNTHETIC DEMONSTRATION. The state machines below are synthetic fixtures.\n";
    std::cout << "They are not Bash, SQLite, inference, TCP, JSON, dashboard or bridge implementations.\n";
    std::cout << "The infrastructure they use is the production common infrastructure.\n";
    std::cout << '\n';
}

std::string stateName(const std::unordered_map<InstanceId, StateDescriber>& describers,
                      InstanceId id, StateValue value)
{
    const auto found = describers.find(id);

    if (found == describers.end())
        return synthetic::Worker::describeState(value);

    return found->second(value);
}

void printSnapshot(std::size_t pass, const StateMachineList& list,
                   const std::unordered_map<InstanceId, std::string>& labels,
                   const std::unordered_map<InstanceId, StateDescriber>& describers)
{
    const auto records = list.diagnostic_snapshot();

    std::cout << "pass " << pass << " | registered " << list.registered_count() << " | ";

    if (records.empty())
    {
        std::cout << "(no registered instances)\n";
        return;
    }

    bool first = true;
    for (const auto& record : records)
    {
        if (!first)
            std::cout << ", ";
        first = false;

        std::cout << "instance " << record.id << " [" << labelFor(labels, record.id) << "] = "
                  << stateName(describers, record.id, record.state);
    }

    std::cout << '\n';
}

void traceChanges(std::size_t pass, const StateMachineList& list,
                  const std::unordered_map<InstanceId, std::string>& labels,
                  const std::unordered_map<InstanceId, StateDescriber>& describers,
                  std::unordered_map<InstanceId, StateValue>& previous)
{
    for (const auto& record : list.diagnostic_snapshot())
    {
        const auto found = previous.find(record.id);
        const bool observed = found != previous.end();

        if (observed && found->second == record.state)
            continue;

        const std::string before = observed
            ? stateName(describers, record.id, found->second)
            : std::string("(first observation)");

        std::cout << "  pass " << pass << " | instance " << record.id << " ["
                  << labelFor(labels, record.id) << "] " << before << " -> "
                  << stateName(describers, record.id, record.state) << '\n';

        previous[record.id] = record.state;
    }
}

std::shared_ptr<StateMachine> findWaitingWorker(
    const std::vector<std::shared_ptr<synthetic::Worker>>& workers)
{
    for (const auto& worker : workers)
        if (worker->current_state() == synthetic::worker::WAIT)
            return worker;

    return nullptr;
}

void settlePass(StateMachineList& list, std::size_t pass,
                const std::unordered_map<InstanceId, std::string>& labels,
                const std::unordered_map<InstanceId, StateDescriber>& describers,
                std::unordered_map<InstanceId, StateValue>& previous)
{
    list.process_once();
    traceChanges(pass, list, labels, describers, previous);

    // Yield to the operating system rather than busy-spinning.
    std::this_thread::yield();
    std::this_thread::sleep_for(kPassCadence);
}

}

int main()
{
    printHeader();

    StateMachineList list;
    std::unordered_map<InstanceId, std::string> labels;
    std::unordered_map<InstanceId, StateDescriber> describers;
    std::unordered_map<InstanceId, StateValue> previous;
    std::vector<std::shared_ptr<synthetic::Worker>> workers;

    // --- Registration -------------------------------------------------------
    auto subsystem = list.create<synthetic::PersistentSubsystem>();
    labels[subsystem->id()] = "persistent-subsystem";
    describers[subsystem->id()] = &synthetic::PersistentSubsystem::describeState;

    // Five simultaneously registered instances of one temporary worker
    // implementation. Each holds its own identity, state, timing and
    // responsibilities.
    workers.push_back(
        list.create<synthetic::Worker>(1, synthetic::WorkerIntent::COMPLETE, &list,
                                       std::chrono::milliseconds(5000), 1));
    workers.push_back(
        list.create<synthetic::Worker>(2, synthetic::WorkerIntent::COMPLETE, &list,
                                       std::chrono::milliseconds(5000), 3));
    workers.push_back(
        list.create<synthetic::Worker>(3, synthetic::WorkerIntent::TIME_OUT, &list,
                                       std::chrono::milliseconds(120), 0));
    workers.push_back(
        list.create<synthetic::Worker>(4, synthetic::WorkerIntent::WAIT_INDEFINITELY, &list,
                                       std::chrono::milliseconds(60000), 0));
    workers.push_back(
        list.create<synthetic::Worker>(5, synthetic::WorkerIntent::ADMIT_SIBLING, &list,
                                       std::chrono::milliseconds(5000), 2));

    for (const auto& worker : workers)
    {
        labels[worker->id()] = "worker#" + std::to_string(worker->label());
        describers[worker->id()] = &synthetic::Worker::describeState;
    }

    std::cout << "--- registration ---\n";
    std::cout << "SYNTHETIC: admitted persistent subsystem instance " << subsystem->id()
              << " in state " << synthetic::PersistentSubsystem::describeState(subsystem->current_state()) << '\n';
    std::cout << "SYNTHETIC: admitted five temporary worker instances of one implementation:\n";
    for (const auto& worker : workers)
        std::cout << "  instance " << worker->id() << " [" << labelFor(labels, worker->id())
                  << "] initial state " << synthetic::Worker::describeState(worker->current_state()) << '\n';
    std::cout << "SYNTHETIC: registered count after admission: " << list.registered_count() << '\n';
    std::cout << '\n';

    // --- Execution opportunities --------------------------------------------
    std::cout << "--- execution opportunities ---\n";
    std::cout << "SYNTHETIC: one bounded opportunity per unfinished registered instance per pass.\n";

    for (std::size_t pass = 1; pass <= kProgressPasses; ++pass)
    {
        settlePass(list, pass, labels, describers, previous);

        // Passes at which several instances are registered at once, each in a
        // different state, are printed explicitly.
        if (pass == 3 || pass == 5 || pass == 8)
            printSnapshot(pass, list, labels, describers);
    }

    std::cout << '\n';

    // --- External state inspection ------------------------------------------
    std::cout << "--- external state inspection ---\n";

    std::shared_ptr<StateMachine> waitingWorker = findWaitingWorker(workers);

    if (waitingWorker != nullptr)
    {
        const auto snapshot = waitingWorker->state_snapshot();
        std::cout << "SYNTHETIC: instance " << waitingWorker->id() << " ["
                  << labelFor(labels, waitingWorker->id()) << "] is publicly readable in state "
                  << synthetic::Worker::describeState(snapshot.state) << " after "
                  << std::chrono::duration_cast<std::chrono::milliseconds>(
                     std::chrono::steady_clock::now() - snapshot.entered_at).count()
                  << " ms of state-owned elapsed time. It returns promptly each opportunity "
                     "without obstructing the other instances.\n";
    }
    else
    {
        std::cout << "SYNTHETIC: no instance is waiting; inspection unavailable.\n";
    }

    std::cout << '\n';

    // --- External state change: reinitialization ----------------------------
    std::cout << "--- external state change: reinitialization ---\n";

    if (waitingWorker != nullptr)
    {
        std::cout << "SYNTHETIC: requesting REINITIALIZING for instance " << waitingWorker->id()
                  << ". The request becomes effective at the beginning of the next opportunity.\n";
        waitingWorker->request_state(moriarty::engine::system::REINITIALIZING);

        for (std::size_t pass = 1; pass <= kReinitializationPasses; ++pass)
            settlePass(list, kProgressPasses + pass, labels, describers, previous);
    }

    std::cout << '\n';

    // --- External state change: shutdown ------------------------------------
    std::cout << "--- external state change: multi-state shutdown ---\n";
    std::cout << "SYNTHETIC: requesting SHUTDOWN for the persistent subsystem and the waiting worker.\n";
    std::cout << "SYNTHETIC: an external shutdown request does not relieve either machine of settling.\n";

    subsystem->request_state(moriarty::engine::system::SHUTDOWN);
    if (waitingWorker != nullptr)
        waitingWorker->request_state(moriarty::engine::system::SHUTDOWN);

    // Release every demonstration-owned reference to the temporary workers so
    // retirement actually destroys them. The inspection handle is released too:
    // it is an additional owner, and retaining it would keep a retired instance
    // alive. The persistent subsystem handle is retained so its
    // post-retirement state remains readable.
    waitingWorker.reset();
    workers.clear();

    std::size_t settlementPasses = 0;
    while (list.registered_count() > 0 && settlementPasses < kSettlementPassLimit)
    {
        ++settlementPasses;
        settlePass(list, kProgressPasses + kReinitializationPasses + settlementPasses,
                   labels, describers, previous);
    }

    printSnapshot(kProgressPasses + kReinitializationPasses + settlementPasses,
                  list, labels, describers);

    std::cout << '\n';

    // --- Retirement accounting ----------------------------------------------
    std::cout << "--- retirement accounting ---\n";
    std::cout << "SYNTHETIC: instances retired and released by the processor: "
              << list.retired_count() << '\n';
    std::cout << "SYNTHETIC: registered count remaining: " << list.registered_count() << '\n';
    std::cout << "SYNTHETIC: synthetic worker instances created: "
              << synthetic::Worker::createdCount() << '\n';
    std::cout << "SYNTHETIC: synthetic worker instances destroyed: "
              << synthetic::Worker::destroyedCount() << '\n';
    std::cout << "SYNTHETIC: subsystem final published state: "
              << synthetic::PersistentSubsystem::describeState(subsystem->current_state()) << '\n';
    std::cout << "SYNTHETIC: subsystem initialization passes taken: "
              << subsystem->initializationPasses() << '\n';
    std::cout << "SYNTHETIC: subsystem draining passes taken: " << subsystem->drainingPasses() << '\n';
    std::cout << "SYNTHETIC: subsystem schema failure simulated: "
              << (subsystem->schemaFailed() ? "yes" : "no") << '\n';

    std::cout << '\n';
    std::cout << "Demonstration complete.\n";

    return kExitSuccess;
}