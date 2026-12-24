//
// execution_monitor.cpp — the independent execution deadline monitor.
//
// The monitor observes the session's authoritative records through the same
// asynchronous submission pattern the agentic loop and the Mission Commander
// use, so no blocking retrieval occupies its progression. It requests
// cancellation through the responsible execution subsystem and verifies that a
// settlement actually arrived within the policy's bounded grace; a failure that
// never settles is reported once to the Mission Commander.
//

#include "moriarty/engine/execution_monitor.h"
#include "moriarty/engine/database.h"

// The two dispositions of an unrecoverable invocation. They are never collapsed
// into one: a confirmed cancellation whose result never committed is a settlement
// failure of an execution that was actually terminated, while an outcome that is
// unknown states that no execution answers the invocation and nothing was
// committed for it.
constexpr const char* dispositionCancellationUnsettled = "cancellation-unsettled";
constexpr const char* dispositionOutcomeUnknown = "outcome-unknown";
#include "moriarty/engine/json.h"

namespace moriarty::engine::execution
{

ExecutionDeadlineMonitor::ExecutionDeadlineMonitor(
    std::string sessionId,
    std::shared_ptr<session::SessionStore> store,
    DeadlinePolicy policy,
    std::function<bool(const std::string&, std::string&)> canceller,
    std::function<void(const protocol::Value&)> reporter,
    std::function<bool(const std::string&, const std::string&, const std::string&,
                       std::string&)> settler,
    std::chrono::milliseconds pollingInterval)
    : sessionId_(std::move(sessionId)),
      store_(std::move(store)),
      policy_(std::move(policy)),
      canceller_(std::move(canceller)),
      reporter_(std::move(reporter)),
      settler_(std::move(settler)),
      pollingInterval_(pollingInterval)
{
    state = monitor::OBSERVE;
}

ExecutionDeadlineMonitor::~ExecutionDeadlineMonitor() = default;

std::string ExecutionDeadlineMonitor::implementationName() const
{
    return "native-execution-deadline-monitor";
}

std::string ExecutionDeadlineMonitor::describeState(StateValue value) const
{
    switch (value)
    {
        case monitor::OBSERVE:
            return "observe: retrieving the session's authoritative records";
        case monitor::EVALUATE:
            return "evaluate: measuring outstanding invocations against their deadlines";
        case monitor::SHUTDOWN:
            return "shutdown";
        case moriarty::engine::system::FINISHED:
            return "finished";
        default:
            return "unknown";
    }
}

const DeadlinePolicy& ExecutionDeadlineMonitor::policy() const
{
    return policy_;
}

std::size_t ExecutionDeadlineMonitor::monitoredCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return monitored_.size();
}

std::size_t ExecutionDeadlineMonitor::cancellationRequestedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return cancellationRequestedCount_;
}

std::size_t ExecutionDeadlineMonitor::reportedFailureCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return reportedFailureCount_;
}

std::chrono::milliseconds ExecutionDeadlineMonitor::executionWait() const
{
    return std::chrono::milliseconds(5);
}

ExecutionDeadlineMonitor::HistoryObservation ExecutionDeadlineMonitor::observeHistory()
{
    if (store_ == nullptr)
        return HistoryObservation::Failed;

    const auto now = std::chrono::steady_clock::now();
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastObserveAt_);

    // An outstanding observation is checked for its completion on every
    // opportunity first: the polling interval only governs when a fresh
    // observation is submitted while one is still outstanding.
    if (history_.submitted())
    {
        database::CompletedOperation record;

        if (store_->scope()->takeCompletedFor(historyOwner_, record))
        {
            if (record.status != database::OperationStatus::Succeeded ||
                history_.outcome == nullptr || !history_.outcome->succeeded)
                return HistoryObservation::Failed;

            processObservedRecords(history_.outcome->records);
            history_.outcome = nullptr;

            return HistoryObservation::Observed;
        }

        if (elapsed < pollingInterval_)
            return HistoryObservation::Pending;
    }

    historyOwner_ = "deadline-monitor-" + sessionId_ + "-"
                    + std::to_string(++historySubmitCount_);
    history_ = store_->fetchHistory(sessionId_, observedSeq_, std::string(), 256, historyOwner_);
    lastObserveAt_ = now;

    return history_.submitted() ? HistoryObservation::Pending : HistoryObservation::Failed;
}

void ExecutionDeadlineMonitor::processObservedRecords(const std::vector<session::SessionRecord>& records)
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (const session::SessionRecord& record : records)
    {
        if (record.seq > observedSeq_)
            observedSeq_ = record.seq;

        if (processedRecordIds_.count(record.id) != 0)
            continue;

        processedRecordIds_.insert(record.id);

        if (record.kind == session::recordToolInvocation)
        {
            // The invocation's own operation address and its own originating time
            // are read from its committed record: durable information, never
            // estimated. An origin that was never captured stays zero, so no
            // deadline is invented for it and it is never actioned on a guess.
            std::string operation;

            json::Document document;
            std::string parseMessage;

            if (json::Document::parse(record.payload, document, parseMessage))
            {
                if (const json::Node* member = document.root().member("operation"))
                {
                    std::string operationText;
                    std::string textMessage;

                    if (member->asString(operationText, textMessage))
                        operation = operationText;
                }
            }
            MonitoredInvocation invocation;
            invocation.id = record.id;
            invocation.operation = operation;
            invocation.originAtMillis =
                record.originAtMs > 0 ? static_cast<std::int64_t>(record.originAtMs) : 0;

            monitored_[record.id] = std::move(invocation);
        }
        else if (record.kind == session::recordToolResult && !record.parentId.empty())
        {
            // The invocation's result is committed: it has settled and is no
            // longer monitored. Nothing stale is actioned against it.
            monitored_.erase(record.parentId);
        }
    }
}

void ExecutionDeadlineMonitor::evaluateDeadlines()
{
    std::lock_guard<std::mutex> lock(mutex_);

    const std::int64_t nowMillis = wallClockMillis();

    for (auto& entry : monitored_)
    {
        MonitoredInvocation& invocation = entry.second;

        // An origin that was never captured stays absence: no deadline is
        // invented for it, so it is never actioned on a guess.
        if (invocation.originAtMillis <= 0)
            continue;

        // A settlement that already arrived is not actioned.
        const std::int64_t deadlineMillis =
            invocation.originAtMillis + policy_.deadlineFor(invocation.operation).count();

        if (nowMillis < deadlineMillis)
            continue;

        if (!invocation.cancellationRequested)
        {
            requestCancellation(invocation);
            continue;
        }

        // The cancellation was requested and no settlement arrived within the
        // policy's bounded grace. That is a failure of the execution itself — its
        // own deadline handling may never have executed. The invocation is brought
        // to a truthful terminal settlement so it stops gating delivery, and the
        // failure is reported once: a confirmed cancellation whose result never
        // committed is distinguished from an execution whose outcome is unknown.
        if (invocation.reported)
            continue;

        const auto since = std::chrono::duration_cast<std::chrono::milliseconds>
            (std::chrono::steady_clock::now() - invocation.requestedAt);

        if (since < policy_.settlementGrace)
            continue;

        if (invocation.cancellationConfirmed)
            reportUnresolved(invocation, dispositionCancellationUnsettled,
                "the cancellation was confirmed but no tool result was committed "
                "for this invocation within the settlement grace of "
                + std::to_string(policy_.settlementGrace.count()) + " ms"
                + " (requested " + std::to_string(since.count()) + " ms ago)");
        else
            reportUnresolved(invocation, dispositionOutcomeUnknown,
                "no running execution answers this invocation and no tool result"
                " was committed for it; its execution outcome is unknown");
    }
}

void ExecutionDeadlineMonitor::requestCancellation(const MonitoredInvocation& invocation)
{
    // Cancellation is directed through the responsible execution subsystem. It
    // requests cancellation; it does not assert it, and the subsystem reports
    // what actually happened.
    std::string report;
    const bool acted = canceller_ != nullptr && canceller_(invocation.id, report);

    MonitoredInvocation& monitored = monitored_[invocation.id];
    monitored.cancellationRequested = true;
    // What the responsible subsystem actually reported, never asserted here.
    monitored.cancellationConfirmed = acted;
    monitored.requestedAt = std::chrono::steady_clock::now();

    ++cancellationRequestedCount_;
}

void ExecutionDeadlineMonitor::reportUnresolved(const MonitoredInvocation& invocation,
                                               const std::string& disposition,
                                               const std::string& reason)
{
    // Execution lifecycle recovery first: the invocation reaches a truthful
    // terminal settlement through the ordinary persistence boundary, so it stops
    // gating inference scheduling. No supervisory gate is bypassed — once the
    // invocation is settled, the existing delivery mechanism carries corrective
    // instructions normally.
    MonitoredInvocation& monitored = monitored_[invocation.id];

    if (!monitored.terminalSettled && settler_ != nullptr)
    {
        std::string settlementReport;

        if (settler_(invocation.id, disposition, reason, settlementReport))
            monitored.terminalSettled = true;
    }

    if (reporter_ == nullptr)
        return;

    monitored.reported = true;

    ++reportedFailureCount_;
    protocol::Value occurrence = protocol::Value::object();
    occurrence.setMember("sessionId", protocol::Value::text(sessionId_));
    occurrence.setMember("invocationId", protocol::Value::text(invocation.id));
    occurrence.setMember("operation", protocol::Value::text(invocation.operation));
    occurrence.setMember("originAtMillis", protocol::Value::integer(invocation.originAtMillis));
    occurrence.setMember("deadlineMillis",
        protocol::Value::integer(invocation.originAtMillis
            + policy_.deadlineFor(invocation.operation).count()));
    occurrence.setMember("ageMillis", protocol::Value::integer(wallClockMillis() - invocation.originAtMillis));
    occurrence.setMember("reason", protocol::Value::text(reason));
    occurrence.setMember("occurredAtMs", protocol::Value::integer(wallClockMillis()));
    occurrence.setMember("disposition", protocol::Value::text(disposition));
    occurrence.setMember("terminalSettled",
                         protocol::Value::boolean(monitored.terminalSettled));

    reporter_(occurrence);
}

void ExecutionDeadlineMonitor::execute()
{
    switch (state)
    {
        case monitor::OBSERVE:
        {
            const auto observation = observeHistory();

            if (observation == HistoryObservation::Observed)
                state = monitor::EVALUATE;
            else if (observation == HistoryObservation::Failed)
            {
                // A retrieval that failed is reported by its absence: the monitor
                // waits and observes again on its next opportunity. Nothing is
                // invented about the invocations it could not see.
            }
        }

        break;

        case monitor::EVALUATE:
        {
            evaluateDeadlines();
            state = monitor::OBSERVE;
        }

        break;

        case monitor::SHUTDOWN:
        {
            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            state = moriarty::engine::system::FINISHED;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

}