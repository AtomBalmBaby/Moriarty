#ifndef MORIARTY_ENGINE_TOOL_WORKERS_H
#define MORIARTY_ENGINE_TOOL_WORKERS_H

//
// Tool worker state machines (Mission 11.1, §8).
//
// Every independently instantiated tool worker runs in its own execution thread
// for its lifetime. The agentic loop requests creation of a worker when it
// observes a complete actionable tool invocation; the worker independently
// executes its assigned work and publishes its result through the existing
// persistence boundary. The loop requires no additional functionality to
// accommodate simple, complicated or persistent tools.
//
//  - A simple tool (filesystem read) lifecycle:
//
//        INITIALISE  [ADMIT]  EXECUTE  PUBLISH_RESULT  FINISHED
//
//    Once its result is published, the worker finishes and its execution
//    thread terminates.
//
//  - A complicated tool (filesystem edit) owns its own stages the same way;
//    the stages belong to the worker, not to the loop.
//
//  - A persistent tool (a Bash session) lifecycle:
//
//        INITIALISE  WAIT  [ADMIT]  EXECUTE  PUBLISH_RESULT  WAIT  ...  SHUTDOWN  FINISHED
//
//    The Bash state machine and its execution thread persist until the Bash
//    session is closed. Subsequent commands are delivered to that existing
//    instance; it does not reinitialize for every inference turn. Multiple
//    independent Bash sessions may exist simultaneously.
//
// Workers invoke registered capabilities through the existing universal
// capability registry. A deferred capability settles into the worker from its
// own execution context; the worker observes that settlement and reports what
// actually happened. Failed results are committed truthfully; a missing result
// stays missing.
//

#include <atomic>
#include <chrono>
#include <cstdint>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/process_execution.h"

namespace moriarty::engine::workers
{

class ToolRepetitionGuard;

// Implementation-specific states of one simple or complicated tool worker.
namespace worker
{

enum State : StateValue
{
    // Resolve the invocation's eligibility through the capability registry.
    // Outgoing: EXECUTE, or PUBLISH_RESULT with a truthful refusal.
    INITIALISE = 0x0100,

    // Invoke the assigned operation through the universal capability registry.
    // Outgoing: AWAIT_SETTLEMENT (deferred), PUBLISH_RESULT (settled now),
    // or PUBLISH_RESULT with a truthful refusal.
    EXECUTE = 0x0101,

    // Observe the deferred settlement from the capability's own execution.
    // No own work; the settlement arrives from the execution's own context.
    // Outgoing: PUBLISH_RESULT.
    AWAIT_SETTLEMENT = 0x0102,

    // Publish the settled result and its execution evidence through the
    // existing persistence boundary and observe their commitment.
    // Outgoing: FINISHED.
    PUBLISH_RESULT = 0x0103,

    // Observe the originating session's last consecutive actual tool executions
    // through the repetition guard's single bounded retrieval and decide
    // admission. Outgoing: EXECUTE, or PUBLISH_RESULT with the truthful
    // refusal. Absent guard: never entered.
    ADMIT = 0x0104
};

}

//
// One tool worker for a single complete, actionable tool invocation. It owns
// its identity, state, timing, result and cleanup, and it finishes once its
// result is published.
//
class ToolWorker final : public StateMachine, public protocol::InvocationEmitter
{
public:
    ToolWorker(std::string sessionId,
               std::string invocationRecordId,
               std::string operation,
               std::string functionName,
               std::string callId,
               protocol::Value arguments,
               protocol::CapabilityRegistry* registry,
                std::shared_ptr<session::SessionStore> store,
                ToolRepetitionGuard* repetitionGuard = nullptr);

    ~ToolWorker() override;

    ToolWorker(const ToolWorker&) = delete;
    ToolWorker& operator=(const ToolWorker&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Cancellation reaches the worker's own execution; it requests cancellation,
    // it does not assert it.
    void requestCancellation();

    // The invocation record identity this worker was created for, so an
    // operator can direct cancellation at one specific invocation.
    const std::string& invocationRecordId() const;

    bool settled() const;
    const std::string& resultStatus() const;
    const std::string& resultContent() const;

    // InvocationEmitter: the capability's deferred settlement arrives here from
    // the capability's own execution context.
    void emit(std::string_view streamId, std::string_view topic,
              protocol::StreamPhase phase, const protocol::Value& content) override;
    bool defer(std::string_view correlationId,
               const protocol::InvocationCancellation& cancellation) override;
    void settle(std::string_view correlationId,
                const protocol::InvocationOutcome& outcome) override;

protected:
    void execute() override;

    std::chrono::milliseconds executionWait() const override;

private:
    enum class PublishStep
    {
        Result,
        Execution,
        Done
    };

    void publishStep();

    std::string sessionId_;
    std::string invocationRecordId_;
    std::string operation_;
    std::string functionName_;
    std::string callId_;
    protocol::Value arguments_;
    protocol::CapabilityRegistry* registry_;
    std::shared_ptr<session::SessionStore> store_;

    std::atomic<bool> cancellationRequested_{ false };

    // The cancellation request supplied by the deferred capability through
    // defer(). Propagation through it reaches the capability's own execution.
    mutable std::mutex settlementMutex_;
    protocol::InvocationCancellation deferredCancellation_;

    bool settled_ = false;
    protocol::InvocationOutcome settledOutcome_;
    std::string resultStatus_;
    std::string resultContent_;

    // Mission 11.8 execution provenance: the identity that actually executed the
    // operation and the project it acted against, established by the capability
    // registry at dispatch and recorded through the existing result metadata.

    PublishStep publishStep_ = PublishStep::Result;
    session::Submitted<session::AppendRecordOutcome> resultSubmission_;
    session::Submitted<session::ExecutionRecordOutcome> executionSubmission_;
    std::string resultOwner_;
    std::string executionOrigin_;
    std::string executionProject_;
    std::string executionOwner_;

    // The repetition admission boundary consulted before execution (the ported
    // Twinny repeat guard). Null leaves admission unguarded as before.
    ToolRepetitionGuard* repetitionGuard_ = nullptr;
    session::Submitted<session::RecentExecutionsOutcome> admissionSubmission_;
    std::string admissionOwner_;
    std::uint64_t admissionSubmitCount_ = 0;
    // True when the invocation was intercepted before execution: its result is
    // committed as the truthful refusal and no execution record is committed.
    bool repetitionIntercepted_ = false;
};
// ---------------------------------------------------------------------------
// The persistent Bash session worker.
// ---------------------------------------------------------------------------

// One command delivered to an existing persistent worker instance.
struct BashWorkItem
{
    // The durable invocation record identity this command's result is
    // committed against.
    std::string invocationRecordId;

    // The command to execute.
    std::string command;

    // The operation address this command's invocation carries, for the
    // repetition admission's effective-operation identity.
    std::string operation;

    // The invocation's committed argument set, for normalized equivalence.
    protocol::Value arguments;

    // The deadline this command's execution is given, taken from the one
    // authoritative deadline policy for its operation address. Zero leaves the
    // execution unbounded, and the policy says so when it does.
    std::chrono::milliseconds deadline{ 0 };
};

// Implementation-specific states of one persistent Bash session worker.
namespace bash
{

enum State : StateValue
{
    // Wait for the next command delivered to this existing instance with a
    // bounded blocking wait. Outgoing: EXECUTE, or stay.
    WAIT = 0x0100,

    // Execute the delivered command and collect its truthful output.
    // Outgoing: PUBLISH_RESULT.
    EXECUTE = 0x0101,

    // Publish the command's result and execution evidence through the existing
    // persistence boundary and observe their commitment.
    // Outgoing: WAIT (the instance persists) or SHUTDOWN.
    PUBLISH_RESULT = 0x0102,

    // Settle and finish. Outgoing: FINISHED.
    SHUTDOWN = 0x0103,
    // Observe the session's last consecutive actual tool executions through the
    // repetition guard's single bounded retrieval and decide admission.
    // Outgoing: EXECUTE, or PUBLISH_RESULT with the truthful refusal. Absent
    // guard: never entered.
    ADMIT = 0x0104,

    // Progress one bounded, non-blocking increment of the command's execution:
    // it reads the output now available, reaps without blocking, applies a
    // cancellation request and enforces the execution's own deadline. Outgoing:
    // PUBLISH_RESULT once the outcome is known.
    RUNNING = 0x0105
};

}


//
// One persistent Bash session worker. Its state machine and its execution
// thread persist until the session is closed. Subsequent commands are
// delivered to that existing instance; it does not reinitialize for every
// inference turn.
//
class BashSessionWorker final : public StateMachine
{
public:
    BashSessionWorker(std::string sessionId,
                      std::shared_ptr<session::SessionStore> store,
                      std::string workingDirectory,
                      std::chrono::milliseconds pollInterval = std::chrono::milliseconds(50),
                      ToolRepetitionGuard* repetitionGuard = nullptr,
                      const ::moriarty::engine::execution::ProcessSettings& executionSettings =
                      ::moriarty::engine::execution::ProcessSettings{});

    ~BashSessionWorker() override;

    BashSessionWorker(const BashSessionWorker&) = delete;
    BashSessionWorker& operator=(const BashSessionWorker&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Deliver one command to this existing instance. Never blocks.
    bool submitWork(const BashWorkItem& item);

    // Request the session close: the instance settles through its own shutdown
    // state and finishes.
    void requestShutdown();
    bool shutdownRequested() const;

    std::size_t commandsExecuted() const;

    // Termination of the command this instance is currently executing. It
    // requests termination and reports what actually happened: an invocation
    // whose command is not executing is refused rather than reported as
    // terminated.
    bool cancelExecution(const std::string& invocationRecordId, std::string& report);

    // The execution this instance currently runs, when one is: its invocation
    // record identity, when it started in epoch milliseconds and how long it has
    // been running. Absence stays absence; nothing is estimated.
    bool runningExecution(std::string& invocationRecordId,
                          std::int64_t& startedAtMillis,
                          std::int64_t& elapsedMillis) const;

protected:
    void execute() override;

    std::chrono::milliseconds executionWait() const override;

private:
    std::string sessionId_;
    std::shared_ptr<session::SessionStore> store_;
    std::string workingDirectory_;
    std::chrono::milliseconds pollInterval_;

    std::atomic<bool> shutdownRequested_{ false };
    std::atomic<std::size_t> commandsExecuted_{ 0 };

    mutable std::mutex workMutex_;
    std::condition_variable workAvailable_;
    std::vector<BashWorkItem> workQueue_;

    // The command currently being executed and its truthful result.
    BashWorkItem currentWork_;
    std::string currentStatus_;
    std::string currentContent_;

    // The repetition admission boundary consulted before execution. Null
    // leaves admission unguarded as before.
    ToolRepetitionGuard* repetitionGuard_ = nullptr;
    session::Submitted<session::RecentExecutionsOutcome> admissionSubmission_;
    std::string admissionOwner_;
    std::uint64_t admissionSubmitCount_ = 0;
    // True when the delivered command was intercepted before execution: its
    // result is committed as the truthful refusal.
    bool repetitionIntercepted_ = false;

    // The command's execution, owned by the one bounded, cancellable child
    // execution every shell execution in the engine uses. This worker keeps its
    // own lifecycle and settlement; the process, its output, its deadline, its
    // cancellation and its reaping belong to the shared execution.
    ::moriarty::engine::execution::ProcessExecution process_;

    mutable std::mutex executionMutex_;
    std::string runningInvocationId_;
    std::atomic<std::int64_t> executionStartedAtMillis_{ 0 };

    // The observed facts of the execution just finished, reported truthfully.
    int currentExitStatus_ = 0;
    bool currentExitedNormally_ = false;
    bool currentCancelled_ = false;
    bool currentTimedOut_ = false;
    bool currentIncompleteOutput_ = false;
    bool currentBounded_ = false;
};

}

#endif // MORIARTY_ENGINE_TOOL_WORKERS_H