#ifndef MORIARTY_ENGINE_THREADED_REGISTRY_H
#define MORIARTY_ENGINE_THREADED_REGISTRY_H

//
// Registry and lifecycle management for independently executing state machine
// instances (Mission 11.1, §1–§2, §11).
//
// Every registered instance runs in its own OS execution thread for its entire
// lifetime. The registry does exactly five things:
//
//  1. admits registered instances (claiming each one, so an instance is never
//     executed simultaneously from its own thread and from any central
//     processor);
//  2. launches an execution thread whose entry point is the instance's
//     initialization function;
//  3. the thread initializes the instance and then enters the instance's own
//     common execution routine (StateMachine::run());
//  4. observes registered instances through diagnostic snapshots;
//  5. on shutdown, requests shutdown of every instance, lets their own
//     shutdown states execute, joins their terminated execution threads and
//     retires the instances safely.
//
// The operating system schedules the threads. There is no thread scheduler, no
// cooperative multitasking and no central processing loop here. The registry
// adapts the registered-instance collection discipline of StateMachineList
// (claiming, accounting, retirement outside any mutex) to per-instance threads.
//
// "Garbage collection" remains ordinary retirement and destruction of finished
// C++ objects through standard-library ownership, never tracing.
//

#include <atomic>
#include <cstddef>
#include <functional>
#include <list>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine
{

class ThreadedRegistry
{
public:
    ThreadedRegistry();
    ~ThreadedRegistry();

    ThreadedRegistry(const ThreadedRegistry&) = delete;
    ThreadedRegistry& operator=(const ThreadedRegistry&) = delete;

    //
    // Register an instance for independent execution and launch its execution
    // thread. The thread's entry point is the initialization function: it
    // initializes the instance and then enters the instance's execution routine
    // (StateMachine::run()), which progresses the instance through its own
    // states until it reaches FINISHED.
    //
    // When `initialise` is null, the instance's own initialise() hook is used
    // as the initialization function.
    //
    // The instance is claimed before its thread is launched, so admitting the
    // same object twice is refused: an instance is non-reentrant and must never
    // execute from two contexts at once. Registration accounting is updated in
    // the same critical section as the successful admission.
    //
    // Returns the owning reference. Throws std::invalid_argument on a null
    // instance or a duplicate registration.
    //
    std::shared_ptr<StateMachine> registerThread(const std::string& name,
                                                 const std::shared_ptr<StateMachine>& machine,
                                                 std::function<void()> initialise = nullptr);

    // Count of instances currently registered, including instances whose
    // threads are still executing. Decreases as instances are retired.
    std::size_t registeredCount() const;

    // Cumulative count of instances structurally retired: joined and released.
    std::size_t retiredCount() const;

    //
    // Diagnostic inspection of the registered collection: an explicit copy for
    // diagnostics only. Never used to drive any traversal or execution.
    //
    std::vector<InstanceDiagnostic> diagnosticSnapshot() const;

    //
    // Shutdown protocol (§11). Request shutdown of every registered instance
    // through the existing safe state-access mechanism; their own shutdown
    // states then execute on their own threads. Instances are never destroyed
    // while their threads are executing.
    //
    void requestShutdown();

    // Join every execution thread and retire the finished instances safely.
    // Instances that did not reach the finished state are requested to finish
    // before their threads are joined, so the join always terminates.
    void joinAndRetire();

private:
    struct RegisteredInstance
    {
        std::string name;
        std::shared_ptr<StateMachine> machine;
        std::jthread thread;
        bool joined = false;
    };

    std::list<RegisteredInstance> instances_;
    mutable std::mutex registryMutex_;

    std::atomic<std::size_t> registeredCount_;
    std::atomic<std::size_t> retiredCount_;
};

}

#endif // MORIARTY_ENGINE_THREADED_REGISTRY_H