#ifndef MORIARTY_ENGINE_STATE_MACHINE_LIST_H
#define MORIARTY_ENGINE_STATE_MACHINE_LIST_H

//
// Registered-instance list processor for the Moriarty native engine.
//
// The operating system schedules threads and processes. Moriarty provides
// recurring execution opportunities to its registered state machines. This
// processor does exactly four things:
//
//  1. admits registered state machine instances;
//  2. traverses them in order;
//  3. gives each unfinished instance a bounded execution opportunity;
//  4. collects finished instances and releases their ownership.
//
// The registered collection is a standard-library linked list. There is no
// ready queue, dependency resolver, global resource arbitration, priority
// scheduler or domain-specific timing policy here, and no copy of the
// complete active collection is made on any traversal.
//
// "Garbage collection" means ordinary retirement and destruction of finished
// C++ objects through standard-library ownership. There is no tracing collector
// and no dedicated collection thread or subsystem.
//
// Execution arrangement chosen for this assignment:
//
//  - The processor performs one bounded pass per call and does not spin.
//    The caller decides the cadence; the cadence never determines the
//    correctness of state-owned timing (A31).
//  - One processing context drives passes. Registration may be requested
//    from any context, including during progression.
//  - Instances registered during a pass are queued for admission and spliced
//    into the active collection at the start of the following pass, so an
//    in-progress traversal is never invalidated.
//  - Finished instances are removed only after the traversal completes, never
//    during it.
//  - Structural removal happens under the collection mutex. Ownership release
//    happens outside it, so a derived destructor that legitimately interacts
//    with the collection cannot deadlock the processor.
//  - The collection mutex guards collection structure changes and registration
//    accounting only. It is never held across a state machine's execution, so
//    unrelated work is never obstructed and registration is never delayed by
//    progression.
//
// Governing requirements: specification §§5, 6, 19.5, the Assignment 2.1
// corrective requirements and coding conventions §7.
//

#include <atomic>
#include <chrono>
#include <cstddef>
#include <list>
#include <memory>
#include <mutex>
#include <vector>
#include <string>
#include <utility>

#include "moriarty/engine/state_machine.h"

namespace moriarty::engine
{

// A diagnostic reading of one registered instance: its identity together with
// its published state and entry time. Diagnostic facilities consume these
// records; they are never invoked synchronously during progression.
struct InstanceDiagnostic
{
    InstanceId id = 0;

    // The implementation or subsystem name, so instances of different
    // implementations remain individually identifiable.
    std::string implementation;

    StateValue state = system::INITIALIZING;

    // Human-readable state name resolved by the instance's own namespace.
    std::string stateName;

    std::chrono::steady_clock::time_point enteredAt{};
};

class StateMachineList
{
public:
    StateMachineList();
    ~StateMachineList();

    StateMachineList(const StateMachineList&) = delete;
    StateMachineList& operator=(const StateMachineList&) = delete;

    //
    // Admit a registered instance. Safe from any context, including during
    // progression. The instance is queued for admission and joins the active
    // collection at the beginning of the next pass.
    //
    // The instance is claimed for processing before it enters the collection.
    // Admitting the same object twice, or admitting it to a second processor,
    // is refused: a state machine is non-reentrant and must not receive
    // several opportunities in one traversal or be advanced by two processors.
    //
    // Registration accounting is updated inside the same critical section as
    // the successful admission, so another context can never observe an
    // admitted, executed and retired instance whose registration count had not
    // yet been recorded.
    //
    std::shared_ptr<StateMachine> admit(const std::shared_ptr<StateMachine>& machine);

    // Construct an instance, admit it and hand back the owning reference.
    template <typename Machine, typename... Arguments>
    std::shared_ptr<Machine> create(Arguments&&... arguments)
    {
        std::shared_ptr<Machine> machine = std::make_shared<Machine>(std::forward<Arguments>(arguments)...);;
        admit(machine);
        return machine;
    }

    // One processing pass: admit queued instances, traverse the active
    // collection in order, give each unfinished instance one bounded
    // opportunity, then retire finished instances. Returns the number of
    // instances that received an opportunity.
    std::size_t processOnce();

    //
    // Count of instances currently registered. This includes instances still
    // awaiting admission, because they are registered and counted at admission.
    //
    // This is a separate observation from diagnosticSnapshot(), which reports
    // only the active collection. Calling both does not constitute one atomic
    // observation; no such guarantee is provided or claimed.
    //
    std::size_t registeredCount() const;

    // Cumulative count of instances structurally retired by this processor.
    // Updated in the same critical section as their removal, so it stays
    // consistent with registeredCount(): every admitted instance is either
    // still registered or has been retired.
    std::size_t retiredCount() const;

    //
    // Diagnostic inspection of the active collection. This is an explicit copy
    // taken for diagnostics only; it is never used to drive a traversal.
    //
    // Instances still awaiting admission are not listed until they are spliced
    // into the active collection, although they are already counted by
    // registeredCount().
    //
    std::vector<InstanceDiagnostic> diagnosticSnapshot() const;

private:
    void admitQueued();
    void retireFinished();

    // The active registered collection, traversed in registration order.
    std::list<std::shared_ptr<StateMachine>> active_;

    // Instances admitted while a traversal is in progress or from another
    // context. Spliced into active_ at the start of the next pass.
    std::list<std::shared_ptr<StateMachine>> awaitingAdmission_;

    // Guards collection structure changes and registration accounting. Mutable
    // so diagnostics can read the collection without mutating it.
    mutable std::mutex listMutex_;

    std::atomic<std::size_t> registeredCount_;
    std::atomic<std::size_t> retiredCount_;
};

}

#endif // MORIARTY_ENGINE_STATE_MACHINE_LIST_H