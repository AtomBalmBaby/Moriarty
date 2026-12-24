//
// Tool worker implementations (Mission 11.1, §8).
//
// Each worker runs in its own execution thread, owns its own progression and
// publishes its result through the existing persistence boundary. The simple
// worker finishes once its result is published; the persistent Bash worker
// retains its identity and execution context for the lifetime of its session.
//

#include "moriarty/engine/tool_workers.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/tool_repetition.h"

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <thread>

#include <unistd.h>
#include <sys/wait.h>

namespace moriarty::engine::workers
{

// ---------------------------------------------------------------------------
// ToolWorker
// ---------------------------------------------------------------------------

ToolWorker::ToolWorker(std::string sessionId,
                       std::string invocationRecordId,
                       std::string operation,
                       std::string functionName,
                       std::string callId,
                       protocol::Value arguments,
                       protocol::CapabilityRegistry* registry,
                       std::shared_ptr<session::SessionStore> store,
                       ToolRepetitionGuard* repetitionGuard)
    : sessionId_(std::move(sessionId)),
      invocationRecordId_(std::move(invocationRecordId)),
      operation_(std::move(operation)),
      functionName_(std::move(functionName)),
      callId_(std::move(callId)),
      arguments_(std::move(arguments)),
      registry_(registry),
      store_(std::move(store)),
      repetitionGuard_(repetitionGuard)
{
    state = worker::INITIALISE;
}

ToolWorker::~ToolWorker() = default;

std::string ToolWorker::implementationName() const
{
    return "native-tool-worker";
}

std::string ToolWorker::describeState(StateValue value) const
{
    switch (value)
    {
        case system::INITIALIZING:
            return "initializing";
        case worker::INITIALISE:
            return "initialise: resolving the invocation through the capability registry";
        case worker::EXECUTE:
            return "execute: invoking the assigned operation";
        case worker::AWAIT_SETTLEMENT:
            return "await-settlement: observing the deferred capability settlement";
        case worker::PUBLISH_RESULT:
            return "publish-result: committing the result and its execution evidence";
        case worker::ADMIT:
            return "admit: observing the session's lookback-window actual tool executions";
        case system::SHUTDOWN:
            return "shutdown";
        case system::ERROR:
            return "error";
        case system::FINISHED:
            return "finished";
        default:
            return "unknown";
    }
}

const std::string& ToolWorker::invocationRecordId() const
{
    return invocationRecordId_;
}

void ToolWorker::requestCancellation()
{
    // Cancellation is requested, not asserted: the request reaches the
    // deferred capability's own execution through the cancellation it
    // supplied through defer(); that execution reports what actually
    // happened.
    cancellationRequested_.store(true);

    protocol::InvocationCancellation cancellation;

    {
        std::lock_guard<std::mutex> lock(settlementMutex_);
        cancellation = deferredCancellation_;
    }

    if (cancellation)
        cancellation();
}

bool ToolWorker::settled() const
{
    std::lock_guard<std::mutex> lock(settlementMutex_);
    return settled_;
}

const std::string& ToolWorker::resultStatus() const
{
    // The settled values are written once under the settlement mutex before
    // the settlement becomes visible and are never rewritten, so the
    // returned reference stays valid for the instance's lifetime.
    std::lock_guard<std::mutex> lock(settlementMutex_);
    return resultStatus_;
}

const std::string& ToolWorker::resultContent() const
{
    std::lock_guard<std::mutex> lock(settlementMutex_);
    return resultContent_;
}

void ToolWorker::emit(std::string_view, std::string_view, protocol::StreamPhase,
                      const protocol::Value&)
{
    // The worker is not a stream producer for presentation; its result is
    // published through the existing persistence boundary.
}

bool ToolWorker::defer(std::string_view correlationId,
                       const protocol::InvocationCancellation& cancellation)
{
    if (correlationId.empty())
        return false;

    // The capability claims this worker's correlation identity for deferred
    // settlement, optionally with a cancellation request that reaches the
    // capability's own execution. The request is retained here so a
    // cancellation requested afterwards propagates through it.
    std::lock_guard<std::mutex> lock(settlementMutex_);

    deferredCancellation_ = cancellation;

    if (cancellationRequested_.load() && cancellation)
        cancellation();

    return true;
}

void ToolWorker::settle(std::string_view correlationId, const protocol::InvocationOutcome& outcome)
{
    // The settlement arrives from the capability's own execution context. It
    // establishes nothing about the outcome; the worker reports what actually
    // happened.
    if (std::string(correlationId) != "tool-worker-" + invocationRecordId_)
        return;

    std::lock_guard<std::mutex> lock(settlementMutex_);

    settled_ = true;
    settledOutcome_ = outcome;

    resultStatus_ = outcome.succeeded ? "succeeded" : "failed";
    resultContent_ = outcome.succeeded ? outcome.result.serialize() : outcome.error.describe();
}

std::chrono::milliseconds ToolWorker::executionWait() const
{
    return std::chrono::milliseconds(10);
}

void ToolWorker::execute()
{
    switch (state)
    {
        case worker::INITIALISE:
        {
            if (registry_ == nullptr)
            {
                resultStatus_ = "unrecognized";
                resultContent_ = "the capability registry is unavailable";
                state = worker::PUBLISH_RESULT;
                break;
            }

            bool local = false;
            protocol::ProtocolError error;

            if (!registry_->hasOperationForSession(operation_, sessionId_, local, error))
            {
                resultStatus_ = "unrecognized";
                resultContent_ = "the operation was not available for this session's project: " + error.describe();
                state = worker::PUBLISH_RESULT;
                break;
            }

            // The repetition admission boundary is consulted before execution
            // when a guard is established; otherwise the invocation proceeds
            // exactly as before.
            state = (repetitionGuard_ != nullptr && store_ != nullptr)
                ? worker::ADMIT : worker::EXECUTE;
        }

        break;

        case worker::ADMIT:
        {
            if (!admissionSubmission_.submitted())
            {
                admissionOwner_ = "tool-admit-" + invocationRecordId_ + "-" +
                                  std::to_string(++admissionSubmitCount_);

                admissionSubmission_ = repetitionGuard_->observe(*store_, sessionId_,
                                                               admissionOwner_);

                if (!admissionSubmission_.submitted())
                {
                    // The admission retrieval could not be submitted; the
                    // invocation proceeds and the failure is reported by its
                    // absence, never accommodated.
                    state = worker::EXECUTE;
                    break;
                }
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(admissionOwner_, record))
                return;

            const bool observed = record.status == database::OperationStatus::Succeeded &&
                                  admissionSubmission_.outcome != nullptr &&
                                  admissionSubmission_.outcome->succeeded;

            // The observed outcome is held before the submission is consumed.
            const std::shared_ptr<session::RecentExecutionsOutcome> outcome =
                admissionSubmission_.outcome;

            // The submission is consumed here whatever the observation reported.
            admissionSubmission_ = session::Submitted<session::RecentExecutionsOutcome>{};

            if (!observed)
            {
                // A retrieval that failed is reported by its absence: the
                // invocation proceeds without interception rather than being
                // refused on an unavailable observation.
                state = worker::EXECUTE;
                break;
            }
            // The authoritative retrieval refreshes the guard's reported
            // per-session lookback setting.
            repetitionGuard_->rememberLookback(sessionId_, outcome->lookback,
                                              outcome->lookbackPersisted);

            const RepetitionDecision decision = repetitionGuard_->decide(
                operation_, arguments_, outcome->executions);

            if (decision.intercepted)
            {
                // The occurrence is published for the Mission Commander before
                // the refusal is committed; the intervention proceeds regardless
                // of Auto-continue and of the commander's availability.
                repetitionGuard_->publishIntervention(sessionId_, invocationRecordId_,
                                                      operation_, decision);

                repetitionIntercepted_ = true;

                std::lock_guard<std::mutex> lock(settlementMutex_);

                resultStatus_ = "refused";
                resultContent_ = repetitionWarning;

                state = worker::PUBLISH_RESULT;
                break;
            }

            state = worker::EXECUTE;
        }

        break;

        case worker::EXECUTE:
        {
            protocol::InvocationRequest request;

            request.operation = operation_;
            request.arguments = arguments_;
            request.correlationId = "tool-worker-" + invocationRecordId_;
            // The session this worker executes for. Capabilities that resolve a
            // workspace use it through the project association (Mission 11.7, §5).
            request.sessionId = sessionId_;
            request.emitter = this;

            protocol::InvocationOutcome outcome;
            protocol::ProtocolError error;

            if (!registry_->invoke(request, outcome, error))
            {
                resultStatus_ = "refused";
                resultContent_ = "capability invocation was refused: " + error.describe();
                state = worker::PUBLISH_RESULT;
                break;
            }

            // Mission 11.8 execution provenance: established by the registry at
            // dispatch — the participant that actually executed and the project it
            // acted against. A deferred settlement later reports what happened;
            // the provenance is this dispatch's established fact.

            executionOrigin_ = outcome.executionOrigin;
            executionProject_ = outcome.executionProject;

            if (outcome.deferred)
            {
                state = worker::AWAIT_SETTLEMENT;
                break;
            }

            std::lock_guard<std::mutex> lock(settlementMutex_);

            settled_ = true;
            settledOutcome_ = outcome;
            resultStatus_ = outcome.succeeded ? "succeeded" : "failed";
            resultContent_ = outcome.succeeded ? outcome.result.serialize()
                                              : outcome.error.describe();

            state = worker::PUBLISH_RESULT;
        }

        break;

        case worker::AWAIT_SETTLEMENT:
        {
            // No own work: the settlement arrives from the capability's own
            // execution context. The worker returns promptly while waiting.
            if (settled())
                state = worker::PUBLISH_RESULT;
        }

        break;

        case worker::PUBLISH_RESULT:
        {
            publishStep();
        }

        break;

        case system::SHUTDOWN:
        {
            requestCancellation();
            state = system::FINISHED;
        }

        break;

        case system::ERROR:
        {
            requestCancellation();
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

void ToolWorker::publishStep()
{
    if (store_ == nullptr)
    {
        // No persistence boundary: the result stays missing and is reported by
        // its absence, never invented.
        state = system::FINISHED;
        return;
    }

    switch (publishStep_)
    {
        case PublishStep::Result:
        {
            if (!resultSubmission_.submitted())
            {
                resultOwner_ = "tool-worker-result-" + invocationRecordId_;

                std::string status;
                std::string content;

                {
                    std::lock_guard<std::mutex> lock(settlementMutex_);
                    status = resultStatus_;
                    content = resultContent_;
                }

                // Mission 11.8: the execution origin is recorded through the
                // existing result metadata, so the operator can establish whether
                // the operation ran natively or through a particular connected
                // participant. Absence stays absence.
                protocol::Value metadata = protocol::Value::object();

                if (!executionOrigin_.empty())
                    metadata.setMember("executionOrigin", protocol::Value::text(executionOrigin_));

                if (!executionProject_.empty())
                    metadata.setMember("executionProject", protocol::Value::text(executionProject_));

                // The truthful refusal marker: the repetition intervention
                // refused this invocation before execution, and the result is
                // the corrective warning delivered through the ordinary
                // tool-result path.
                if (repetitionIntercepted_)
                    metadata.setMember("intervention",
                                       protocol::Value::text("tool-repetition-refused"));

                resultSubmission_ = store_->recordToolResult(sessionId_, invocationRecordId_,
                                                              status, content, metadata.serialize(),
                                                              resultOwner_);

                if (!resultSubmission_.submitted())
                {
                    state = system::FINISHED;
                    return;
                }
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(resultOwner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded ||
                resultSubmission_.outcome == nullptr || !resultSubmission_.outcome->succeeded)
            {
                // The commitment failure is truthful: the result stays missing.
                state = system::FINISHED;
                return;
            }

            // An intercepted invocation was never executed: no execution
            // record is committed for it. The corrective result stands as the
            // truthful correlated record and the worker finishes.
            publishStep_ = repetitionIntercepted_ ? PublishStep::Done : PublishStep::Execution;
        }

        break;

        case PublishStep::Execution:
        {
            if (!executionSubmission_.submitted())
            {
                executionOwner_ = "tool-worker-exec-" + invocationRecordId_;

                const std::string fingerprint = operation_ + ":" + arguments_.serialize();

                std::string status;
                std::string content;

                {
                    std::lock_guard<std::mutex> lock(settlementMutex_);
                    status = resultStatus_;
                    content = resultContent_;
                }

                executionSubmission_ = store_->recordExecution(sessionId_, operation_,
                                                                invocationRecordId_, fingerprint,
                                                                status + ":" + content,
                                                                status, executionOwner_);

                if (!executionSubmission_.submitted())
                {
                    state = system::FINISHED;
                    return;
                }
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(executionOwner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded ||
                executionSubmission_.outcome == nullptr || !executionSubmission_.outcome->succeeded)
            {
                state = system::FINISHED;
                return;
            }

            state = system::FINISHED;
        }

        break;

        default:
        {
            state = system::FINISHED;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// BashSessionWorker
// ---------------------------------------------------------------------------

// The wall-clock time in epoch milliseconds, when one execution started.
// Elapsed measurement uses the monotonic clock the execution owns; this is only
// the durable wall-clock stamp an outstanding invocation carries across a
// restart.
std::int64_t epochMillisNow()
{
    return std::chrono::duration_cast<std::chrono::milliseconds>
        (std::chrono::system_clock::now().time_since_epoch()).count();
}

BashSessionWorker::BashSessionWorker(std::string sessionId,
                                     std::shared_ptr<session::SessionStore> store,
                                     std::string workingDirectory,
                                     std::chrono::milliseconds pollInterval,
                                     ToolRepetitionGuard* repetitionGuard,
                                     const ::moriarty::engine::execution::ProcessSettings&
                                         executionSettings)
    : sessionId_(std::move(sessionId)),
      store_(std::move(store)),
      workingDirectory_(std::move(workingDirectory)),
      pollInterval_(pollInterval),
      repetitionGuard_(repetitionGuard),
      // The one bounded, cancellable child execution every shell execution in
      // the engine uses. This worker keeps its own lifecycle and settlement.
      process_(executionSettings, workingDirectory_)
{
    state = bash::WAIT;
}

BashSessionWorker::~BashSessionWorker() = default;

std::string BashSessionWorker::implementationName() const
{
    return "native-bash-session-worker";
}

std::string BashSessionWorker::describeState(StateValue value) const
{
    switch (value)
    {
        case system::INITIALIZING:
            return "initializing";
        case bash::WAIT:
            return "wait: awaiting the next command delivered to this session";
        case bash::EXECUTE:
            return "execute: running the delivered command";
        case bash::RUNNING:
            return "running: progressing one bounded increment of the delivered command";
        case bash::PUBLISH_RESULT:
            return "publish-result: committing the command's result";
        case bash::ADMIT:
            return "admit: observing the session's lookback-window actual tool executions";
        case bash::SHUTDOWN:
            return "shutdown: settling the session";
        case system::SHUTDOWN:
            return "shutdown";
        case system::ERROR:
            return "error";
        case system::FINISHED:
            return "finished";
        default:
            return "unknown";
    }
}

bool BashSessionWorker::submitWork(const BashWorkItem& item)
{
    if (shutdownRequested_.load())
        return false;

    {
        std::lock_guard<std::mutex> lock(workMutex_);
        workQueue_.push_back(item);
    }

    workAvailable_.notify_one();

    return true;
}

void BashSessionWorker::requestShutdown()
{
    shutdownRequested_.store(true);
    workAvailable_.notify_all();
}

bool BashSessionWorker::shutdownRequested() const
{
    return shutdownRequested_.load();
}

std::size_t BashSessionWorker::commandsExecuted() const
{
    return commandsExecuted_.load(std::memory_order_relaxed);
}

bool BashSessionWorker::cancelExecution(const std::string& invocationRecordId,
                                         std::string& report)
{
    report.clear();

    if (shutdownRequested_.load())
    {
        report = "the bash session is closing; no execution can be terminated";
        return false;
    }

    std::string running;
    std::int64_t startedAtMillis = 0;
    std::int64_t elapsedMillis = 0;

    // The named invocation must be the one actually executing: an identity that
    // is not running is refused rather than reported as terminated.
    if (!runningExecution(running, startedAtMillis, elapsedMillis) || running != invocationRecordId)
    {
        report = "no command of this session is executing for that invocation";
        return false;
    }

    // The request reaches the child's whole process group: the command's
    // descendants hold its output open, so terminating the command alone would
    // leave its output read waiting for output that never arrives. This requests
    // termination; it does not assert it, and the execution reports what actually
    // happened through its own committed result.
    process_.requestCancellation();

    report = "termination requested for the execution of " + running;
    return true;
}

bool BashSessionWorker::runningExecution(std::string& invocationRecordId,
                                         std::int64_t& startedAtMillis,
                                         std::int64_t& elapsedMillis) const
{
    invocationRecordId.clear();
    startedAtMillis = 0;
    elapsedMillis = 0;

    if (!process_.running())
        return false;

    std::lock_guard<std::mutex> lock(executionMutex_);

    invocationRecordId = runningInvocationId_;
    startedAtMillis = executionStartedAtMillis_.load();
    elapsedMillis = process_.elapsedMillis();

    return !invocationRecordId.empty();
}

std::chrono::milliseconds BashSessionWorker::executionWait() const
{
    // The WAIT state performs its own bounded blocking wait; the interval
    // between opportunities stays short.
    return std::chrono::milliseconds(5);
}

void BashSessionWorker::execute()
{
    switch (state)
    {
        case bash::WAIT:
        {
            BashWorkItem item;

            {
                std::unique_lock<std::mutex> lock(workMutex_);

                workAvailable_.wait_for(lock, pollInterval_, [this]
                {
                    return shutdownRequested_.load() || !workQueue_.empty();
                });

                if (shutdownRequested_.load())
                {
                    state = bash::SHUTDOWN;
                    break;
                }

                if (workQueue_.empty())
                    break;

                item = std::move(workQueue_.front());
                workQueue_.erase(workQueue_.begin());
            }

            currentWork_ = std::move(item);
            // The repetition admission boundary is consulted before execution
            // when a guard is established; otherwise the command proceeds
            // exactly as before.
            state = (repetitionGuard_ != nullptr && store_ != nullptr)
                ? bash::ADMIT : bash::EXECUTE;
        }

        break;

        case bash::ADMIT:
        {
            if (!admissionSubmission_.submitted())
            {
                admissionOwner_ = "bash-admit-" + currentWork_.invocationRecordId + "-" +
                                  std::to_string(++admissionSubmitCount_);

                admissionSubmission_ = repetitionGuard_->observe(*store_, sessionId_,
                                                               admissionOwner_);

                if (!admissionSubmission_.submitted())
                {
                    // The admission retrieval could not be submitted; the
                    // command proceeds and the failure is reported by its
                    // absence, never accommodated.
                    state = bash::EXECUTE;
                    break;
                }
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(admissionOwner_, record))
                return;

            const bool observed = record.status == database::OperationStatus::Succeeded &&
                                  admissionSubmission_.outcome != nullptr &&
                                  admissionSubmission_.outcome->succeeded;

            // The observed outcome is held before the submission is consumed;
            // the next command submits its own observation.
            const std::shared_ptr<session::RecentExecutionsOutcome> outcome =
                admissionSubmission_.outcome;

            admissionSubmission_ = session::Submitted<session::RecentExecutionsOutcome>{};

            if (!observed)
            {
                // A retrieval that failed is reported by its absence: the
                // command proceeds without interception.
                state = bash::EXECUTE;
                break;
            }

            const RepetitionDecision decision = repetitionGuard_->decide(
                currentWork_.operation, currentWork_.arguments, outcome->executions);

            if (decision.intercepted)
            {
                repetitionGuard_->publishIntervention(sessionId_, currentWork_.invocationRecordId,
                                                      currentWork_.operation, decision);

                repetitionIntercepted_ = true;

                currentStatus_ = "refused";
                currentContent_ = repetitionWarning;

                state = bash::PUBLISH_RESULT;
                break;
            }

            state = bash::EXECUTE;
        }

        break;

        case bash::EXECUTE:
        {
            // The command runs through the one bounded, cancellable child
            // execution every shell execution in the engine uses. A resolved
            // project workspace is its working directory (Mission 11.7 defect
            // correction): the child chdirs before its exec, so the engine's
            // process-wide working directory is never changed and another
            // project's directory is never inherited.
            //
            // This state returns promptly after submission. The work is
            // progressed in bounded increments across ordinary scheduling
            // opportunities: a blocking read to end-of-file is not an acceptable
            // representation of an operation, and inheriting an interactive
            // stdin is how a command could block its own output read forever
            // while its result was never committed.
            std::string failureMessage;

            // The deadline this command's execution is given, taken from the one
            // authoritative deadline policy for its operation address.
            process_.setDeadline(currentWork_.deadline);
            if (!process_.start(currentWork_.command, failureMessage))
            {
                currentStatus_ = "failed";
                currentContent_ = failureMessage;
                state = bash::PUBLISH_RESULT;
                break;
            }

            commandsExecuted_.fetch_add(1, std::memory_order_relaxed);

            // The execution this instance currently runs, so an operator can
            // cancel it and the deadline monitor can age it.
            {
                std::lock_guard<std::mutex> lock(executionMutex_);
                runningInvocationId_ = currentWork_.invocationRecordId;
                executionStartedAtMillis_.store(epochMillisNow());
            }

            state = bash::RUNNING;
        }

        break;

        case bash::RUNNING:
        {
            // One bounded, non-blocking pumping opportunity of the shared
            // execution: it reads the output now available, reaps without
            // blocking, applies a cancellation request and enforces the
            // execution's own deadline.
            process_.pump();

            if (!process_.settled())
                break;

            // The observed facts of the execution, reported truthfully.
            const ::moriarty::engine::execution::ProcessOutcome process =
                process_.outcome();

            currentExitStatus_ = process.exitStatus;
            currentExitedNormally_ = process.exitedNormally;
            currentCancelled_ = process.cancelled;
            currentTimedOut_ = process.timedOut;
            currentIncompleteOutput_ = process.incompleteOutput;
            currentBounded_ = process.bounded;

            currentStatus_ = process.reaped && process.exitedNormally &&
                              process.exitStatus == 0 && !process.cancelled &&
                              !process.timedOut
                              ? "succeeded" : "failed";

            // The command's actual output. Nothing is fabricated for an
            // execution whose outcome is unknown.
            currentContent_ = process.output;

            {
                std::lock_guard<std::mutex> lock(executionMutex_);
                runningInvocationId_.clear();
                executionStartedAtMillis_.store(0);
            }

            state = shutdownRequested_.load() ? bash::SHUTDOWN : bash::PUBLISH_RESULT;
        }

        break;

        case bash::PUBLISH_RESULT:
        {
            if (store_ != nullptr)
            {
                const std::string owner = "bash-result-" + currentWork_.invocationRecordId;

                // Mission 11.8: the persistent Bash session executes natively in
                // the engine; its execution origin and the project its working
                // directory belongs to are recorded through the existing result
                // metadata. Absence stays absence.
                protocol::Value metadata = protocol::Value::object();
                metadata.setMember("executionOrigin", protocol::Value::text("native-engine"));

                // The truthful refusal marker: the repetition intervention
                // refused this command before execution, and the result is the
                // corrective warning delivered through the ordinary tool-result
                // path.
                if (repetitionIntercepted_)
                    metadata.setMember("intervention",
                                       protocol::Value::text("tool-repetition-refused"));

                if (!workingDirectory_.empty())
                {
                    const std::string projectId = projects::projectIdForWorkspace(workingDirectory_);

                    if (!projectId.empty())
                        metadata.setMember("executionProject", protocol::Value::text(projectId));
                }

                // Cancellation and an expired deadline are distinct causes and
                // are reported as such, never collapsed into one outcome.
                if (currentCancelled_)
                    metadata.setMember("termination",
                                       protocol::Value::text("operator-cancellation"));
                else if (currentTimedOut_)
                    metadata.setMember("termination",
                                       protocol::Value::text("execution-deadline"));

                if (currentIncompleteOutput_)
                    metadata.setMember("incompleteOutput", protocol::Value::boolean(true));

                if (currentBounded_)
                    metadata.setMember("outputBounded", protocol::Value::boolean(true));

                auto submitted = store_->recordToolResult(sessionId_, currentWork_.invocationRecordId,
                                                           currentStatus_, currentContent_, metadata.serialize(), owner);

                if (submitted.submitted())
                {
                    database::CompletedOperation record;
                    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);

                    while (std::chrono::steady_clock::now() < deadline)
                    {
                        if (store_->scope()->takeCompletedFor(owner, record))
                            break;

                        std::this_thread::yield();
                        std::this_thread::sleep_for(std::chrono::milliseconds(5));
                    }
                }
            }

            currentWork_ = BashWorkItem();
            currentStatus_.clear();
            currentContent_.clear();
            repetitionIntercepted_ = false;

            state = shutdownRequested_.load() ? bash::SHUTDOWN : bash::WAIT;
        }

        break;

        case bash::SHUTDOWN:
        {
            // Cleanup still receives its opportunities: a command still
            // executing is ended so nothing outlives its session.
            if (process_.running())
                process_.terminate();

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

}