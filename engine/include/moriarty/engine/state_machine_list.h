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
// C++ objects through standard-library ownership. There is no tracing
// collector.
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
//    during it. Removal releases this processor's ownership reference, so
//    destruction happens when the last owner releases it.
//  - The list mutex guards collection structure changes only. It is never
//    held across a state machine's execution, so unrelated work is never
//    obstructed and registration is never delayed by progression.
//
// Governing requirements: specification §§5, 6, 19.5 and coding conventions §7.
//

#include <atomic>
#include <chrono>
#include <cstddef>
#include <list>
#include <memory>
#include <mutex>
#include <vector>

#include "moriarty/engine/state_machine.h"

namespace moriarty::engine
{

// A diagnostic reading of one registered instance: its identity together with
// its published state and entry time. Diagnostic facilities consume these
// records; they are never invoked synchronously during progression.
struct InstanceDiagnostic
{
    InstanceId id = 0;
    StateValue state = system::INITIALIZING;
    std::chrono::steady_clock::time_point entered_at{};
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
    std::shared_ptr<StateMachine> admit(const std::shared_ptr<StateMachine>& machine);

    // Construct an instance, admit it and hand back the owning reference.
    template <typename Machine, typename... Arguments>
    std::shared_ptr<Machine> create(Arguments&&... arguments)
    {
        std::shared_ptr<Machine> machine = std::make_shared<Machine>(arguments...);
        admit(machine);
        return machine;
    }

    // One processing pass: admit queued instances, traverse the active
    // collection in order, give each unfinished instance one bounded
    // opportunity, then retire finished instances. Returns the number of
    // instances that received an opportunity.
    std::size_t process_once();

    // Count of instances currently registered, including those awaiting
    // admission. Maintained atomically for readers outside the processing
    // context.
    std::size_t registered_count() const;

    // Cumulative count of instances retired and released by this processor.
    std::size_t retired_count() const;

    // Diagnostic inspection of registered instances. This is an explicit
    // copy taken for diagnostics only; it is never used to drive a traversal.
    std::vector<InstanceDiagnostic> diagnostic_snapshot() const;

private:
    void admit_queued();
    void retire_finished();

    // The active registered collection, traversed in registration order.
    std::list<std::shared_ptr<StateMachine>> active_;

    // Instances admitted while a traversal is in progress or from another
    // context. Spliced into active_ at the start of the next pass.
    std::list<std::shared_ptr<StateMachine>> awaiting_admission_;

    // Guards collection structure changes only. Mutable so diagnostics can
    // read the collection without mutating it.
    mutable std::mutex list_mutex_;

    std::atomic<std::size_t> registered_count_;
    std::atomic<std::size_t> retired_count_;
};

}

#endif // MORIARTY_ENGINE_STATE_MACHINE_LIST_H