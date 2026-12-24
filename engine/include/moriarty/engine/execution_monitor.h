#ifndef MORIARTY_ENGINE_EXECUTION_MONITOR_H
#define MORIARTY_ENGINE_EXECUTION_MONITOR_H

//
// execution_monitor.h — the independent execution deadline monitor.
//
// One independent state machine monitors the dispatched tool invocations of one
// session against their execution deadlines, using the existing authoritative
// execution records and the existing submission pattern. It is not a second
// execution path and it never executes anything: on expiry it requests
// cancellation through the responsible execution subsystem, verifies that a
// settlement actually arrived, and reports an unresolved cancellation or a
// settlement failure to the Mission Commander.
//
// Why it exists independently of any individual tool implementation: an
// execution worker's own deadline handling can fail to run — a worker that never
// progresses, or one whose internal timeout branch is never reached, leaves an
// invocation outstanding forever. This monitor does not depend on that
// machinery working. It measures the invocation itself against the one
// authoritative deadline policy, so a worker whose own handling never executes is
// still bounded.
//
// Deadlines are durable wall-clock deadlines measured against a committed
// record's own originating time, so they survive an engine restart. Outstanding
// invocations are recovered from the authoritative records on establishment, and
// nothing is re-executed: an invocation whose result is not committed is
// monitored and cancellable, never blindly rerun by this monitor.
//

#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>

#include "moriarty/engine/execution_deadlines.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::execution
{

// Implementation-specific states of one deadline monitor.
namespace monitor
{

enum State : StateValue
{
    // Bounded observation of the session's authoritative history through the
    // existing submission pattern. Outgoing: EVALUATE when records were observed.
    OBSERVE = 0x0100,

    // Measure outstanding invocations against the one authoritative deadline
    // policy, request cancellation for one whose deadline has expired, and
    // verify settlement. Outgoing: OBSERVE.
    EVALUATE = 0x0101,

    // Settle outstanding obligations and finish. Outgoing: FINISHED.
    SHUTDOWN = 0x0102
};

}

// One dispatched invocation this monitor is watching.
struct MonitoredInvocation
{
    std::string id;
    std::string operation;

    // The invocation's own originating time in epoch milliseconds from its
    // committed record. Zero when that origin was never captured.
    std::int64_t originAtMillis = 0;

    // Whether cancellation has been requested for this invocation.
    bool cancellationRequested = false;

    // When cancellation was requested, on the monotonic clock.
    std::chrono::steady_clock::time_point requestedAt{};

    // Whether an unresolved failure was already reported for this invocation, so
    // the same failure is never reported repeatedly.
    bool reported = false;

    // Whether the cancellation request was actually acted on by the responsible
    // execution subsystem. This is what distinguishes a confirmed cancellation
    // whose result never committed from an execution whose outcome is unknown.
    bool cancellationConfirmed = false;

    // Whether a truthful terminal settlement was already committed for this
    // invocation, so the recovery happens once and never repeats.
    bool terminalSettled = false;
};

class ExecutionDeadlineMonitor final : public StateMachine
{
public:
    ExecutionDeadlineMonitor(std::string sessionId,
                             std::shared_ptr<session::SessionStore> store,
                             DeadlinePolicy policy,
                             // Requests cancellation of one invocation through the
                             // responsible execution subsystem and reports what
                             // actually happened.
                             std::function<bool(const std::string&, std::string&)> canceller = {},
                              // Reports an unresolved cancellation or settlement
                              // failure to the Mission Commander.
                              std::function<void(const protocol::Value&)> reporter = {},
                              // Brings one unrecoverable invocation to a truthful
                              // terminal settlement through the ordinary persistence
                              // boundary. This is execution lifecycle recovery, not an
                              // exception to inference scheduling.
                              std::function<bool(const std::string&, const std::string&,
                                                const std::string&, std::string&)> settler = {},
                              std::chrono::milliseconds pollingInterval = std::chrono::milliseconds(250));

    ~ExecutionDeadlineMonitor() override;

    ExecutionDeadlineMonitor(const ExecutionDeadlineMonitor&) = delete;
    ExecutionDeadlineMonitor& operator=(const ExecutionDeadlineMonitor&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The deadline policy this monitor measures against.
    const DeadlinePolicy& policy() const;

    // Accounting for verification only: counts and observed facts, never
    // invented values.
    std::size_t monitoredCount() const;
    std::size_t cancellationRequestedCount() const;
    std::size_t reportedFailureCount() const;

protected:
    void execute() override;

    std::chrono::milliseconds executionWait() const override;

private:
    enum class HistoryObservation
    {
        Pending,
        Observed,
        Failed
    };

    HistoryObservation observeHistory();
    void processObservedRecords(const std::vector<session::SessionRecord>& records);
    void evaluateDeadlines();
    void requestCancellation(const MonitoredInvocation& invocation);
    void reportUnresolved(const MonitoredInvocation& invocation,
                          const std::string& disposition, const std::string& reason);

    std::string sessionId_;
    std::shared_ptr<session::SessionStore> store_;
    DeadlinePolicy policy_;

    std::function<bool(const std::string&, std::string&)> canceller_;
    std::function<void(const protocol::Value&)> reporter_;
    std::function<bool(const std::string&, const std::string&, const std::string&,
                       std::string&)> settler_;
    std::chrono::milliseconds pollingInterval_;

    mutable std::mutex mutex_;
    std::unordered_map<std::string, MonitoredInvocation> monitored_;
    std::unordered_set<std::string> processedRecordIds_;
    std::size_t cancellationRequestedCount_ = 0;
    std::size_t reportedFailureCount_ = 0;
    std::size_t terminalSettlementCount_ = 0;

    // Authoritative history observation through the existing submission pattern.
    session::Submitted<session::HistoryOutcome> history_;
    std::string historyOwner_;
    std::uint64_t historySubmitCount_ = 0;
    std::int64_t observedSeq_ = 0;
    std::chrono::steady_clock::time_point lastObserveAt_{};
};

}

#endif // MORIARTY_ENGINE_EXECUTION_MONITOR_H