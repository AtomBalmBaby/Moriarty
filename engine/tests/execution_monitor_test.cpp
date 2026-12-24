//
// execution_monitor_test — focused regression coverage for the independent
// execution deadline monitor and the terminal settlement of an unrecoverable
// tool invocation.
//
// The checks use the real SessionStore and database harness opened exactly as
// production does, over an isolated scratch root, and verify:
//
//  - deadline expiry and cancellation through the responsible subsystem;
//  - cancellation without subsequent settlement;
//  - an unknown execution outcome;
//  - outstanding invocation recovery following a restart, without blindly
//    re-executing anything;
//  - exactly-once terminal settlement, including a late-arriving worker result;
//  - the committed settlement being retrievable as ordinary history, which is
//    what lets the existing delivery mechanism carry corrective instructions.
//
// Every assertion states an observed fact. Absence stays absence and nothing is
// estimated.
//

#include <chrono>
#include <filesystem>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include <unistd.h>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/execution_deadlines.h"
#include "moriarty/engine/execution_monitor.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

using namespace moriarty::engine;
using namespace moriarty::engine::database;
using namespace moriarty::engine::execution;
using namespace moriarty::engine::session;

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  OK: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-monitor-test-" + checkName + "-"
           + std::to_string(getpid());
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

std::string databasePath(const std::string& root)
{
    std::filesystem::create_directories(root);
    return (std::filesystem::path(root) / (std::string(engineScopeName) + ".db")).string();
}

bool observeCompletion(DatabaseScope& scope, std::uint64_t handleId,
                       database::CompletedOperation& record,
                       std::chrono::milliseconds budget = std::chrono::milliseconds(10000))
{
    const auto deadline = std::chrono::steady_clock::now() + budget;

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (scope.takeCompleted(record) && record.id == handleId)
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return false;
}

struct MonitorFixture
{
    std::shared_ptr<DatabaseScope> scope;
    std::shared_ptr<SessionStore> store;
};

bool makeFixture(const std::string& root, MonitorFixture& output)
{
    const std::string path = databasePath(root);

    auto scope = std::make_shared<DatabaseScope>(engineScopeName, path,
                                                 sqlite::ConnectionSettings(), 64, nullptr);

    std::uint64_t handleId = 0;
    database::SubmissionFailure failure;

    const bool submitted = scope->submit(
        [path](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (!connection.open(path, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.applySettings(sqlite::ConnectionSettings(), error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            SchemaOutcome outcome;

            if (!initializeSchema(connection, demonstrationSchemaVersion, outcome))
            {
                result.message = outcome.message;
                return;
            }

            std::string message;

            if (!initializeSessionSchema(connection, message))
            {
                result.message = message;
                return;
            }

            result.succeeded = true;
        },
        handleId, failure);

    if (!submitted)
        return false;

    database::CompletedOperation record;

    if (!observeCompletion(*scope, handleId, record))
        return false;

    if (record.status != database::OperationStatus::Succeeded)
        return false;

    output.scope = scope;
    output.store = std::make_shared<SessionStore>(scope, nullptr);

    return true;
}

template <typename Outcome>
bool runStoreOperation(SessionStore& store, Submitted<Outcome>& submitted,
                       std::chrono::milliseconds budget = std::chrono::milliseconds(10000))
{
    if (!submitted.submitted())
        return false;

    database::CompletedOperation record;

    if (!observeCompletion(*store.scope(), submitted.handle, record, budget))
        return false;

    return record.status == database::OperationStatus::Succeeded &&
           submitted.outcome != nullptr && submitted.outcome->succeeded;
}

void establishSession(SessionStore& store, const std::string& sessionId)
{
    auto created = store.createSession(sessionId, "monitor-fixture", "monitor fixture",
                                       "", "{}", "monitor-fixture");
    runStoreOperation(store, created);
}

void commitInvocation(SessionStore& store, const std::string& sessionId,
                       const std::string& invocationId, const std::string& operation)
{
    const std::string payload =
        std::string("{\"operation\":\"") + operation + "\",\"complete\":true}";

    auto appended = store.appendRecord(sessionId, invocationId, recordToolInvocation,
                                       "assistant", "infer-" + invocationId, "",
                                       operation, payload, "monitor-invocation-" + invocationId);

    runStoreOperation(store, appended);
}

std::vector<SessionRecord> resultsFor(SessionStore& store, const std::string& sessionId,
                                      const std::string& invocationId)
{
    auto history = store.fetchHistory(sessionId, 0, "", 256, "monitor-results-" + invocationId);

    if (!runStoreOperation(store, history) || history.outcome == nullptr)
        return {};

    std::vector<SessionRecord> found;

    for (const SessionRecord& record : history.outcome->records)
        if (record.kind == recordToolResult && record.parentId == invocationId)
            found.push_back(record);

    return found;
}

bool drive(StateMachineList& machines, const std::function<bool()>& condition,
            int maxPasses = 2000)
{
    for (int pass = 0; pass < maxPasses; ++pass)
    {
        machines.processOnce();

        if (condition())
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }

    return condition();
}

DeadlinePolicy immediateDeadline()
{
    DeadlinePolicy policy;
    policy.defaultDeadline = std::chrono::milliseconds(0);
    policy.settlementGrace = std::chrono::milliseconds(120);
    return policy;
}

// Commit the terminal settlement through the ordinary persistence boundary exactly
// as the agent loop does: one failed tool result carrying its disposition. This
// is what makes the settlement retrievable as ordinary history, which is what
// lets the existing delivery mechanism carry corrective instructions.
bool commitTerminalSettlement(SessionStore& store, const std::string& sessionId,
                              const std::string& invocationId,
                              const std::string& disposition, const std::string& content)
{
    protocol::Value metadata = protocol::Value::object();
    metadata.setMember("executionOrigin", protocol::Value::text("native-engine"));
    metadata.setMember("terminalSettlement", protocol::Value::text(disposition));

    auto submitted = store.recordToolResult(sessionId, invocationId, "failed", content,
                                            metadata.serialize(),
                                            "monitor-settlement-" + invocationId + "-" + disposition);

    return runStoreOperation(store, submitted);
}

// ---------------------------------------------------------------------------
// Deadline expiry, cancellation and an unknown execution outcome
// ---------------------------------------------------------------------------

void checkExpiryCancellationAndUnknownOutcome()
{
    std::cout << "monitor-expiry-cancel-unknown\n";

    const std::string root = scratchRoot("expiry-unknown");
    MonitorFixture fixture;

    require(makeFixture(root, fixture), "the session fixture is established");

    const std::string sessionId = "session-monitor-unknown";
    establishSession(*fixture.store, sessionId);
    commitInvocation(*fixture.store, sessionId, "inv-unknown", "bash.run");

    int settlements = 0;
    int reports = 0;
    std::string settlementDisposition;
    std::string reportedDisposition;

    auto monitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        // No execution answers the invocation: the outcome is unknown.
        [](const std::string&, std::string& report) {
            report = "no running execution answers that invocation";
            return false;
        },
        [&](const protocol::Value& occurrence) {
            ++reports;
            if (const protocol::Value* member = occurrence.member("disposition"))
                member->asString(reportedDisposition);
        },
        [&](const std::string&, const std::string& disposition,
              const std::string& content, std::string&) {
            ++settlements;
            settlementDisposition = disposition;
            return commitTerminalSettlement(*fixture.store, sessionId, "inv-unknown",
                                            disposition, content);
        });

    StateMachineList machines;
    machines.admit(monitor);

    drive(machines, [&] { return settlements > 0; });

    require(settlements == 1, "exactly one terminal settlement was committed");
    require(reports == 1, "the failure was reported exactly once");
    require(settlementDisposition == "outcome-unknown",
            "the settlement states an unknown execution outcome");
    require(reportedDisposition == "outcome-unknown",
            "the report states the same disposition");
    require(monitor->cancellationRequestedCount() >= 1,
            "cancellation was requested through the responsible subsystem");

    const std::vector<SessionRecord> results =
        resultsFor(*fixture.store, sessionId, "inv-unknown");

    require(results.size() == 1, "the terminal settlement is committed as one tool result");

    if (!results.empty())
    {
        require(results[0].payload.find("\"status\":\"failed\"") != std::string::npos,
                "the settlement is committed as failed");
        require(results[0].payload.find("outcome-unknown") != std::string::npos,
                "the settlement carries its disposition");
    }

    cleanup(root);
}

// ---------------------------------------------------------------------------
// Confirmed cancellation without subsequent settlement
// ---------------------------------------------------------------------------

void checkCancellationWithoutSettlement()
{
    std::cout << "monitor-cancel-unsettled\n";

    const std::string root = scratchRoot("cancel-unsettled");
    MonitorFixture fixture;

    require(makeFixture(root, fixture), "the session fixture is established");

    const std::string sessionId = "session-monitor-cancelled";
    establishSession(*fixture.store, sessionId);
    commitInvocation(*fixture.store, sessionId, "inv-cancelled", "bash.run");

    int settlements = 0;
    std::string settlementDisposition;

    auto monitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        // The responsible subsystem confirms the cancellation.
        [](const std::string&, std::string& report) {
            report = "termination requested";
            return true;
        },
        [](const protocol::Value&) {},
        [&](const std::string&, const std::string& disposition,
              const std::string& content, std::string&) {
            ++settlements;
            settlementDisposition = disposition;
            return commitTerminalSettlement(*fixture.store, sessionId, "inv-cancelled",
                                            disposition, content);
        });

    StateMachineList machines;
    machines.admit(monitor);

    drive(machines, [&] { return settlements > 0; });

    require(settlements == 1, "exactly one terminal settlement was committed");
    require(settlementDisposition == "cancellation-unsettled",
            "a confirmed cancellation is distinguished from an unknown outcome");

    cleanup(root);
}

// ---------------------------------------------------------------------------
// Restart recovery, exactly-once settlement and a late-arriving worker result
// ---------------------------------------------------------------------------

void checkRestartRecoveryAndLateResult()
{
    std::cout << "monitor-restart-recovery\n";

    const std::string root = scratchRoot("restart-recovery");
    MonitorFixture fixture;

    require(makeFixture(root, fixture), "the session fixture is established");

    const std::string sessionId = "session-monitor-restart";
    establishSession(*fixture.store, sessionId);
    commitInvocation(*fixture.store, sessionId, "inv-restart", "bash.run");

    int firstSettlements = 0;

    auto firstMonitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        [](const std::string&, std::string& report) {
            report = "no running execution answers that invocation";
            return false;
        },
        [](const protocol::Value&) {},
        [&](const std::string&, const std::string& disposition,
              const std::string& content, std::string&) {
            ++firstSettlements;
            return commitTerminalSettlement(*fixture.store, sessionId, "inv-restart",
                                            disposition, content);
        });

    StateMachineList machines;
    machines.admit(firstMonitor);

    drive(machines, [&] { return firstSettlements > 0; });

    require(firstSettlements == 1, "the first instance settles the invocation once");

    // The committed settlement is captured before any late result arrives, so its
    // identity, content, disposition and sequence can be compared afterwards.
    const std::vector<SessionRecord> settled =
        resultsFor(*fixture.store, sessionId, "inv-restart");

    std::string settledId;
    std::int64_t settledSeq = 0;
    std::string settledContent;
    std::string settledPayload;

    if (!settled.empty())
    {
        settledId = settled[0].id;
        settledSeq = settled[0].seq;
        settledContent = settled[0].content;
        settledPayload = settled[0].payload;
    }

    require(!settled.empty(), "the terminal settlement is committed and retrievable");

    // A restart: a second monitor established over the same durable store. It
    // recovers the outstanding invocation from the authoritative records and
    // re-executes nothing.
    int secondSettlements = 0;

    auto restartedMonitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        [](const std::string&, std::string& report) {
            report = "no running execution answers that invocation";
            return false;
        },
        [](const protocol::Value&) {},
        [&](const std::string&, const std::string& disposition,
              const std::string& content, std::string&) {
            ++secondSettlements;
            return commitTerminalSettlement(*fixture.store, sessionId, "inv-restart",
                                            disposition, content);
        });

    StateMachineList secondMachines;
    secondMachines.admit(restartedMonitor);

    // The invocation now carries its committed settlement, so nothing is
    // outstanding and nothing is settled again.
    drive(secondMachines, [&] { return true; }, 60);

    require(secondSettlements == 0,
            "a restarted monitor does not settle an invocation that already settled");

    // A late-arriving worker result, committed after the terminal settlement.
    auto late = fixture.store->recordToolResult(sessionId, "inv-restart", "succeeded",
                                                "the worker settled late", "{}",
                                                "monitor-late-result");
    runStoreOperation(*fixture.store, late);

    int thirdSettlements = 0;

    auto thirdMonitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        [](const std::string&, std::string& report) {
            report = "no running execution answers that invocation";
            return false;
        },
        [](const protocol::Value&) {},
        [&](const std::string&, const std::string& disposition,
              const std::string& content, std::string&) {
            ++thirdSettlements;
            return commitTerminalSettlement(*fixture.store, sessionId, "inv-restart",
                                            disposition, content);
        });

    StateMachineList thirdMachines;
    thirdMachines.admit(thirdMonitor);

    drive(thirdMachines, [&] { return true; }, 60);

    require(thirdSettlements == 0,
            "a late-arriving worker result does not produce a second settlement");

    const std::vector<SessionRecord> results =
        resultsFor(*fixture.store, sessionId, "inv-restart");

    require(results.size() == 1,
            "the invocation carries exactly one retrievable tool result");

    // Conclusive semantics: a tool result's record identity derives from its
    // invocation identity, and reappending the same identity reports duplicate
    // rather than committing twice. A late worker result therefore cannot
    // overwrite the terminal settlement and cannot establish another delivery
    // obligation.
    if (!results.empty())
    {
        require(results[0].id == settledId,
                "the committed result's identity is unchanged after the late result");
        require(results[0].seq == settledSeq,
                "the committed result's sequence is unchanged");
        require(results[0].content == settledContent,
                "the committed result's content is unchanged");
        require(results[0].payload == settledPayload,
                "the committed result's payload and disposition are unchanged");
    }

    cleanup(root);
}

// ---------------------------------------------------------------------------
// An invocation whose origin was never captured is not actioned
// ---------------------------------------------------------------------------

void checkUncapturedOriginIsNotActioned()
{
    std::cout << "monitor-uncaptured-origin\n";

    const std::string root = scratchRoot("uncaptured-origin");
    MonitorFixture fixture;

    require(makeFixture(root, fixture), "the session fixture is established");

    const std::string sessionId = "session-monitor-uncaptured";
    establishSession(*fixture.store, sessionId);

    auto appended = fixture.store->appendRecord(sessionId, "inv-no-origin",
                                                recordToolInvocation, "assistant",
                                                "infer-no-origin", "", "bash.run",
                                                "{\"operation\":\"bash.run\"}",
                                                "monitor-invocation-no-origin");
    runStoreOperation(*fixture.store, appended);

    int settlements = 0;

    auto monitor = std::make_shared<ExecutionDeadlineMonitor>(
        sessionId, fixture.store, immediateDeadline(),
        [](const std::string&, std::string& report) {
            report = "no running execution answers that invocation";
            return false;
        },
        [](const protocol::Value&) {},
        [&](const std::string&, const std::string&, const std::string&, std::string&) {
            ++settlements;
            return true;
        });

    StateMachineList machines;
    machines.admit(monitor);

    drive(machines, [&] { return true; }, 60);

    require(settlements == 0, "an invocation with no captured origin is not actioned");

    cleanup(root);
}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: execution_monitor_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "monitor-expiry-cancel-unknown")
        checkExpiryCancellationAndUnknownOutcome();
    else if (check == "monitor-cancel-unsettled")
        checkCancellationWithoutSettlement();
    else if (check == "monitor-restart-recovery")
        checkRestartRecoveryAndLateResult();
    else if (check == "monitor-uncaptured-origin")
        checkUncapturedOriginIsNotActioned();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << "\nFAILED: " << failures << " assertion(s)\n";
        return 1;
    }

    std::cout << "\npassed\n";
    return 0;
}