#include "demo_state_machines.h"

#include <atomic>
#include <algorithm>
#include <memory>
#include <vector>

namespace synthetic
{

using namespace moriarty::engine;

namespace
{

std::atomic<unsigned> workerCreated{ 0 };
std::atomic<unsigned> workerDestroyed{ 0 };

}

//
// Persistent subsystem: multi-state initialization, multi-state shutdown and
// an explicit schema-failure path.
//
PersistentSubsystem::PersistentSubsystem(bool simulateSchemaFailure)
    : StateMachine(system::INITIALIZING), schemaFailure_(simulateSchemaFailure)
{
}

unsigned PersistentSubsystem::initializationPasses() const
{
    return constructionPasses_;
}

unsigned PersistentSubsystem::drainingPasses() const
{
    return drainingPasses_;
}

bool PersistentSubsystem::schemaFailed() const
{
    return schemaFailure_;
}

void PersistentSubsystem::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            // The common initialization state leads into this implementation's
            // own multi-state initialization phase.
            state = subsystem::CONSTRUCT;
        }

            break;

        case subsystem::CONSTRUCT:
        {
            // Initialization is a phase, not a single state. This synthetic
            // subsystem takes three opportunities to come up.
            ++constructionPasses_;

            if (constructionPasses_ >= 3)
                state = subsystem::SCHEMA_READY;
        }

            break;

        case subsystem::SCHEMA_READY:
        {
            if (schemaFailure_)
                state = subsystem::SCHEMA_FAILED;
            else
                state = subsystem::REGISTER_WORKERS;
        }

            break;

        case subsystem::REGISTER_WORKERS:
        {
            state = subsystem::OPERATIONAL;
        }

            break;

        case subsystem::OPERATIONAL:
        {
            // A persistent subsystem waits for the next event. Ending its work
            // is not retirement; it stays registered until shutdown settles.
        }

            break;

        case subsystem::DRAINING:
        {
            ++drainingPasses_;

            if (drainingPasses_ >= 2)
                state = system::FINISHED;
        }

            break;

        case subsystem::SCHEMA_FAILED:
        {
            // Failure does not end the machine. It settles, then shuts down.
            state = subsystem::DRAINING;
        }

            break;

        case system::ERROR:
        {
            state = subsystem::DRAINING;
        }

            break;

        case system::REINITIALIZING:
        {
            constructionPasses_ = 0;
            drainingPasses_ = 0;
            state = subsystem::CONSTRUCT;
        }

            break;

        case system::SHUTDOWN:
        {
            // An externally requested shutdown does not relieve this machine of
            // its responsibility to settle. It enters its own draining phase.
            state = subsystem::DRAINING;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

//
// Temporary worker. Multiple independent instances of this implementation
// coexist with independent identity, state, timing and responsibilities.
//
Worker::Worker(int label,
               WorkerIntent intent,
               StateMachineList* admissionTarget,
               std::chrono::milliseconds waitTimeout,
               unsigned waitDelayPasses)
    : StateMachine(worker::VALIDATE),
      label_(label),
      intent_(intent),
      admissionTarget_(admissionTarget),
      waitTimeout_(waitTimeout),
      waitDelayPasses_(waitDelayPasses)
{
    workerCreated.fetch_add(1, std::memory_order_relaxed);
}

Worker::~Worker()
{
    workerDestroyed.fetch_add(1, std::memory_order_relaxed);
}

int Worker::label() const
{
    return label_;
}

unsigned Worker::createdCount()
{
    return workerCreated.load(std::memory_order_relaxed);
}

unsigned Worker::destroyedCount()
{
    return workerDestroyed.load(std::memory_order_relaxed);
}

void Worker::resetCounts()
{
    workerCreated.store(0, std::memory_order_relaxed);
    workerDestroyed.store(0, std::memory_order_relaxed);
}

bool Worker::completed() const
{
    if (intent_ == WorkerIntent::COMPLETE || intent_ == WorkerIntent::ADMIT_SIBLING)
        return waitPasses_ >= waitDelayPasses_;

    return false;
}

bool Worker::timedOut() const
{
    if (intent_ != WorkerIntent::TIME_OUT)
        return false;

    // State-owned timing: the worker owns its own deadline, measured
    // monotonically from its own state entry. No scheduler involvement.
    return stateElapsed() >= waitTimeout_;
}

void Worker::admitSibling()
{
    if (admissionTarget_ == nullptr)
        return;

    // Dynamic registration during progression. The list processor queues this
    // admission and splices it in at the start of the next pass, so the
    // traversal in progress is never invalidated.
    admissionTarget_->create<Worker>(label_ + 100, WorkerIntent::COMPLETE,
                                     admissionTarget_, std::chrono::milliseconds(150), 2);
}

void Worker::execute()
{
    switch (state)
    {
        case worker::VALIDATE:
        {
            state = worker::SUBMIT;
        }

            break;

        case worker::SUBMIT:
        {
            if (intent_ == WorkerIntent::ADMIT_SIBLING && !siblingAdmitted_)
            {
                siblingAdmitted_ = true;
                admitSibling();
            }

            state = worker::WAIT;
        }

            break;

        case worker::WAIT:
        {
            ++waitPasses_;

            if (completed())
                state = worker::RESOLVE;
            else if (timedOut())
                state = system::ERROR;
        }

            break;

        case worker::RESOLVE:
        {
            state = worker::PERSIST;
        }

            break;

        case worker::PERSIST:
        {
            state = worker::SETTLE;
        }

            break;

        case worker::SETTLE:
        {
            // Settled responsibilities end the worker; it does not re-enter
            // shutdown.
            state = system::FINISHED;
        }

            break;

        case system::ERROR:
        {
            // Error handling still settles responsibilities before shutdown.
            state = worker::SETTLE;
        }

            break;

        case system::REINITIALIZING:
        {
            waitPasses_ = 0;
            siblingAdmitted_ = false;
            state = worker::VALIDATE;
        }

            break;

        case system::SHUTDOWN:
        {
            state = worker::SETTLE;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

// Implementation-specific state names. Each implementation names only its own
// states, because implementation-specific values begin at the same value in
// every implementation and a bare value does not identify its implementation.
std::string PersistentSubsystem::describeState(StateValue value) const
{
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    if (value == subsystem::CONSTRUCT)
        return "subsystem:CONSTRUCT";

    if (value == subsystem::SCHEMA_READY)
        return "subsystem:SCHEMA_READY";

    if (value == subsystem::REGISTER_WORKERS)
        return "subsystem:REGISTER_WORKERS";

    if (value == subsystem::OPERATIONAL)
        return "subsystem:OPERATIONAL";

    if (value == subsystem::DRAINING)
        return "subsystem:DRAINING";

    if (value == subsystem::SCHEMA_FAILED)
        return "subsystem:SCHEMA_FAILED";

    return moriarty::engine::StateMachine::describeState(value);
}

std::string Worker::describeState(StateValue value) const
{
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    if (value == worker::VALIDATE)
        return "worker:VALIDATE";

    if (value == worker::SUBMIT)
        return "worker:SUBMIT";

    if (value == worker::WAIT)
        return "worker:WAIT";

    if (value == worker::RESOLVE)
        return "worker:RESOLVE";

    if (value == worker::PERSIST)
        return "worker:PERSIST";

    if (value == worker::SETTLE)
        return "worker:SETTLE";

    return moriarty::engine::StateMachine::describeState(value);
}

std::string PersistentSubsystem::implementationName() const
{
    return "subsystem";
}

std::string Worker::implementationName() const
{
    return "worker";
}

//
// SYNTHETIC demonstration supervisor: periodic batch admission, waiting,
// reinitialization steering and graceful shutdown, all driven by its own
// state machine progression on the real registered-instance infrastructure.
//
demo::DemoSupervisor::DemoSupervisor(StateMachineList* admissionTarget,
                                std::chrono::milliseconds batchInterval)
    : StateMachine(demo::SPAWN),
      admissionTarget_(admissionTarget),
      batchInterval_(batchInterval),
      nextBatchAt_(std::chrono::steady_clock::now())
{
}

demo::DemoSupervisor::~DemoSupervisor() = default;

unsigned demo::DemoSupervisor::batchesSpawned() const
{
    return batchesSpawned_;
}

std::string demo::DemoSupervisor::describeState(StateValue value) const
{
    if (value == demo::SPAWN)
        return "demo:SPAWN";

    if (value == demo::OBSERVE)
        return "demo:OBSERVE";

    return moriarty::engine::StateMachine::describeState(value);
}

std::string demo::DemoSupervisor::implementationName() const
{
    return "demo-supervisor";
}

void demo::DemoSupervisor::spawnBatch()
{
    if (admissionTarget_ == nullptr)
        return;

    ++batchesSpawned_;
    const int batch = static_cast<int>(batchesSpawned_);

    // Workers at different rates, one error-path timeout and one persistent
    // or sibling-admitting worker, alternating between batches.
    handles_.push_back(admissionTarget_->create<Worker>(batch * 10 + 1, WorkerIntent::COMPLETE,
                                   admissionTarget_, std::chrono::milliseconds(5000), 1));
    handles_.push_back(admissionTarget_->create<Worker>(batch * 10 + 2, WorkerIntent::COMPLETE,
                                   admissionTarget_, std::chrono::milliseconds(5000), 4));
    handles_.push_back(admissionTarget_->create<Worker>(batch * 10 + 3, WorkerIntent::TIME_OUT,
                                   admissionTarget_, std::chrono::milliseconds(900), 0));

    if (batch % 2 == 0)
        handles_.push_back(admissionTarget_->create<Worker>(batch * 10 + 4, WorkerIntent::WAIT_INDEFINITELY,
                                   admissionTarget_, std::chrono::milliseconds(60000), 0));
    else
        handles_.push_back(admissionTarget_->create<Worker>(batch * 10 + 5, WorkerIntent::ADMIT_SIBLING,
                                   admissionTarget_, std::chrono::milliseconds(5000), 2));

    dropSettledHandles();
}

void demo::DemoSupervisor::dropSettledHandles()
{
    // Settled workers are retired by the processor; the supervisor only drops
    // its own extra references so its collection stays bounded.
    handles_.erase(std::remove_if(handles_.begin(), handles_.end(),
                                  [](const std::shared_ptr<Worker>& handle) { return handle->isFinished(); }),
                   handles_.end());
}

void demo::DemoSupervisor::execute()
{
    switch (state)
    {
        case demo::SPAWN:
        {
            spawnBatch();
            state = demo::OBSERVE;
        }

            break;

        case demo::OBSERVE:
        {
            dropSettledHandles();

            // Periodic steering: every third batch reinitializes one waiting
            // worker, demonstrating an external state change on a live instance.
            if (batchesSpawned_ % 3 == 0)
            {
                for (const std::shared_ptr<Worker>& handle : handles_)
                {
                    if (handle->currentState() == worker::WAIT)
                    {
                        handle->requestState(moriarty::engine::system::REINITIALIZING);
                        break;
                    }
                }
            }

            const auto now = std::chrono::steady_clock::now();

            if (now >= nextBatchAt_)
            {
                nextBatchAt_ = now + batchInterval_;
                state = demo::SPAWN;
            }
        }

            break;

        case system::SHUTDOWN:
        {
            // Graceful shutdown: request settlement on every retained worker
            // handle and finish. The workers settle independently.
            for (std::shared_ptr<Worker>& handle : handles_)
                handle->requestState(moriarty::engine::system::SHUTDOWN);

            handles_.clear();
            state = system::FINISHED;
        }

            break;

        case system::ERROR:
        {
            state = system::SHUTDOWN;
        }

            break;

        case system::REINITIALIZING:
        {
            nextBatchAt_ = std::chrono::steady_clock::now();
            state = demo::OBSERVE;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

}