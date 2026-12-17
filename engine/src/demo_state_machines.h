#ifndef MORIARTY_ENGINE_DEMO_STATE_MACHINES_H
#define MORIARTY_ENGINE_DEMO_STATE_MACHINES_H

//
// SYNTHETIC demonstration state machines for the native engine executable.
//
// These are deliberately NOT implementations of Bash, SQLite, inference, TCP,
// JSON or any other capability. They are small synthetic state machines that
// exist only to exercise the production common infrastructure and to make its
// observable behaviour visible. Every line this demonstration prints is
// labelled synthetic.
//
// The demonstration state machines use the real common base and the real
// registered-instance list processor. Nothing here is a simulated
// substitute for the production infrastructure.
//

#include <chrono>
#include <string>

#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace synthetic
{

// Implementation-specific subsystem states. Each implementation owns its own
// range beginning at the first implementation-specific value.
namespace subsystem
{
enum State : moriarty::engine::StateValue
{
    CONSTRUCT = 0x0100,
    SCHEMA_READY = 0x0101,
    REGISTER_WORKERS = 0x0102,
    OPERATIONAL = 0x0103,
    DRAINING = 0x0104,
    SCHEMA_FAILED = 0x0105
};
}

// Implementation-specific temporary worker states.
namespace worker
{
enum State : moriarty::engine::StateValue
{
    VALIDATE = 0x0100,
    SUBMIT = 0x0101,
    WAIT = 0x0102,
    RESOLVE = 0x0103,
    PERSIST = 0x0104,
    SETTLE = 0x0105
};
}

// What a synthetic worker is supposed to do. This is demonstration
// configuration, not domain behaviour.
enum class WorkerIntent
{
    COMPLETE,           // reaches its condition and resolves promptly
    TIME_OUT,           // its own wait deadline expires and it errors
    WAIT_INDEFINITELY,  // cannot progress; returns promptly every opportunity
    ADMIT_SIBLING       // registers another worker during execution
};

//
// A persistent subsystem state machine with multi-state initialization and
// multi-state shutdown. It does not retire when its work ends; it waits.
//
class PersistentSubsystem final : public moriarty::engine::StateMachine
{
public:
    explicit PersistentSubsystem(bool simulateSchemaFailure = false);

    unsigned initializationPasses() const;
    unsigned drainingPasses() const;
    bool schemaFailed() const;

    // Names of this implementation's own states. Naming must be per
    // implementation because implementation-specific state values begin at the
    // same value in every implementation, so a value alone does not identify
    // which implementation produced it.
    static std::string describeState(moriarty::engine::StateValue value);

protected:
    void execute() override;

private:
    unsigned construction_passes_ = 0;
    unsigned draining_passes_ = 0;
    bool schema_failure_;
};

//
// A temporary worker. Multiple independent instances of this one
// implementation coexist, each with its own identity, state, timing and
// responsibilities.
//
class Worker final : public moriarty::engine::StateMachine
{
public:
    Worker(int label,
           WorkerIntent intent,
           moriarty::engine::StateMachineList* admissionTarget,
           std::chrono::milliseconds waitTimeout,
           unsigned waitDelayPasses);
    ~Worker() override;

    int label() const;

    // Synthetic lifetime accounting used by the demonstration report.
    static unsigned createdCount();
    static unsigned destroyedCount();
    static void resetCounts();

    // Names of this implementation's own states; see PersistentSubsystem.
    static std::string describeState(moriarty::engine::StateValue value);

protected:
    void execute() override;

private:
    bool completed() const;
    bool timedOut() const;
    void admitSibling();

    int label_;
    WorkerIntent intent_;
    moriarty::engine::StateMachineList* admissionTarget_;
    std::chrono::milliseconds waitTimeout_;

    unsigned waitPasses_ = 0;
    unsigned waitDelayPasses_;
    bool siblingAdmitted_ = false;
};

}

#endif // MORIARTY_ENGINE_DEMO_STATE_MACHINES_H