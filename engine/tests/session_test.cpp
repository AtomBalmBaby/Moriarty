/**
 * Focused native verification for the Mission 10 session persistence and
 * context-management subsystem.
 *
 * One executable, dispatched by check name so each verification area has its
 * own CTest entry and its own real exit code. Every check exercises the
 * production interfaces: the session store on the existing per-scope database
 * execution boundary, the additive session schema, NOW observation, the
 * deterministic context builder, the active/candidate context manager, the
 * compaction economics evaluator, the handoff records and the native session
 * capability over the universal capability contract.
 *
 * All databases live in isolated scratch directories under the temporary
 * directory, one per process. No production database is opened, migrated,
 * modified or assumed. Deterministic fixtures are preferred over timing
 * assumptions; bounded windows are used where real threads are involved.
 */

#include <atomic>
#include <chrono>
#include <filesystem>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <unistd.h>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/json.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_capabilities.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/threaded_registry.h"

using namespace moriarty::engine;
using namespace moriarty::engine::database;
using namespace moriarty::engine::notifications;
using namespace moriarty::engine::session;
using namespace moriarty::engine::context;

namespace
{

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

// Isolated scratch root for one check, per process.
std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-session-test-" + checkName + "-" + std::to_string(getpid());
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

// Bounded completion observation over a scope's retained completions.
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

// Drive registered machines until a condition holds, bounded.
bool driveUntil(StateMachineList& machines, const std::function<bool()>& condition,
                int maxPasses = 4000)
{
    for (int pass = 0; pass < maxPasses; ++pass)
    {
        machines.processOnce();

        if (condition())
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return condition();
}

// ---------------------------------------------------------------------------
// Session fixture: one scope with the demo schema and the additive session
// schema, opened exactly as production does.
// ---------------------------------------------------------------------------

struct SessionFixture
{
    std::shared_ptr<DatabaseScope> scope;
    std::shared_ptr<SessionStore> store;
};

bool makeFixture(const std::string& root, ChangeDispatcher* dispatcher, SessionFixture& output)
{
    const std::string path = databasePath(root);

    auto scope = std::make_shared<DatabaseScope>(engineScopeName, path,
                                                 sqlite::ConnectionSettings(), 64, dispatcher);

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
                result.succeeded = false;
                result.message = outcome.message;
                return;
            }

            std::string message;

            if (!initializeSessionSchema(connection, message))
            {
                result.succeeded = false;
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
    output.store = std::make_shared<SessionStore>(scope, dispatcher);

    return true;
}

// Submit one store operation and observe its completion truthfully.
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

// Position of one committed record within retrieved history.
// Position of one committed record within retrieved history.
std::size_t positionOf(const std::vector<SessionRecord>& records, const std::string& recordId)
{
    for (std::size_t position = 0; position < records.size(); ++position)
        if (records[position].id == recordId)
            return position;

    return records.size();
}

// The originating timestamp one committed record actually carries. Absence is
// reported as absence, never inferred.
std::uint64_t committedOriginAt(SessionStore& store, const std::string& sessionId,
                                const std::string& recordId)
{
    auto history = store.fetchHistory(sessionId, 0, "", 0, "test-origin");

    if (!runStoreOperation(store, history) || history.outcome == nullptr)
        return 0;

    for (const SessionRecord& record : history.outcome->records)
        if (record.id == recordId)
            return record.originAtMs;

    return 0;
}


// A test boundary probe: promotion safety by recorded in-flight counts.
class TestBoundaryProbe final : public InferenceBoundaryProbe
{
public:
    bool requestBoundarySafe(const std::string& sessionId) const override
    {
        const auto found = inFlight_.find(sessionId);

        return found == inFlight_.end() || found->second == 0;
    }

    void setInFlight(const std::string& sessionId, std::size_t count)
    {
        inFlight_[sessionId] = count;
    }

private:
    std::unordered_map<std::string, std::size_t> inFlight_;
};

// A test emitter capturing deferred settlements.
class TestEmitter final : public protocol::InvocationEmitter
{
public:
    void emit(std::string_view, std::string_view, protocol::StreamPhase,
              const protocol::Value&) override
    {
    }

    bool defer(std::string_view correlationId, const protocol::InvocationCancellation&) override
    {
        claimed_.insert(std::string(correlationId));
        return true;
    }

    void settle(std::string_view correlationId, const protocol::InvocationOutcome& outcome) override
    {
        settlements_[std::string(correlationId)] = outcome;
    }

    bool hasSettlement(const std::string& correlationId) const
    {
        return settlements_.find(correlationId) != settlements_.end();
    }

    const protocol::InvocationOutcome* settlement(const std::string& correlationId) const
    {
        const auto found = settlements_.find(correlationId);

        return (found != settlements_.end()) ? &found->second : nullptr;
    }

    std::size_t claimedCount() const { return claimed_.size(); }

private:
    std::unordered_map<std::string, protocol::InvocationOutcome> settlements_;
        std::unordered_set<std::string> claimed_;
};

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

void checkCreateAndList()
{
    std::cout << "session-create-and-list\n";

    const std::string root = scratchRoot("create");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;
    auto created = store.createSession("session-alpha", "project-a", "Alpha session",
                                       "Establish the architecture", "{}", "test-create-1");

    require(runStoreOperation(store, created), "the session was created");
    require(created.outcome != nullptr && created.outcome->session.id == "session-alpha",
            "the session carries its stable identity");
    require(created.outcome != nullptr && !created.outcome->alreadyExisted,
            "the creation was not a repeat");

    auto repeated = store.createSession("session-alpha", "project-a", "Alpha session",
                                        "Establish the architecture", "{}", "test-create-2");

    require(runStoreOperation(store, repeated), "the repeated creation was answered");
    require(repeated.outcome != nullptr && repeated.outcome->alreadyExisted,
            "repeating creation reports the existing session, not a second one");

    auto created2 = store.createSession("session-beta", "project-b", "Beta session", "", "{}",
                                        "test-create-3");

    require(runStoreOperation(store, created2), "the second session was created");

    auto listed = store.listSessions("test-list");

    require(runStoreOperation(store, listed), "the sessions were listed");
    require(listed.outcome != nullptr && listed.outcome->sessions.size() == 2,
            "two sessions are discoverable");

    auto inspected = store.getSession("session-alpha", "test-get");

    require(runStoreOperation(store, inspected), "the session state was inspected");
    require(inspected.outcome != nullptr && inspected.outcome->found,
            "the session was found");
    require(inspected.outcome != nullptr && inspected.outcome->recordCount == 0,
            "committed record counts start at zero");

        fixture.scope->shutdown();
    cleanup(root);
}

void checkRecordCommitOnce()
{
    std::cout << "session-record-commit-once\n";

    const std::string root = scratchRoot("commit-once");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-once", "default", "Once", "", "{}", "test-c1");

    require(runStoreOperation(store, created), "the session was created");

    auto first = store.appendRecord("session-once", "record-stable-1", recordUserMessage,
                                    "user", "req-1", "", "First instruction", "{}", "test-c2");

    require(runStoreOperation(store, first), "the record was committed");
    require(first.outcome != nullptr && first.outcome->committed,
            "the completed component was committed exactly once");

    // A repeated commitment of the same stable identity is reported as
    // already-committed, never committed twice merely because several
    // consumers observed it.
    auto second = store.appendRecord("session-once", "record-stable-1", recordUserMessage,
                                     "user", "req-1", "", "First instruction", "{}", "test-c3");

    require(runStoreOperation(store, second), "the repeated commitment was answered");
    require(second.outcome != nullptr && second.outcome->duplicate && !second.outcome->committed,
            "the repeated commitment reports already-committed");

    auto history = store.fetchHistory("session-once", 0, "", 0, "test-c4");

    require(runStoreOperation(store, history), "the history was retrieved");
    require(history.outcome != nullptr && history.outcome->records.size() == 1,
            "exactly one durable record exists");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkInferenceCommitOnce()
{
    std::cout << "session-inference-commit-once\n";

    const std::string root = scratchRoot("inference-once");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-inference", "default", "Inference", "", "{}",
                                       "test-i1");

    require(runStoreOperation(store, created), "the session was created");

    InferenceCompletion completion;

    completion.requestId = "req-coherent-1";
    completion.prompt = "Do the work";
    completion.provider = "fixture";
    completion.model = "fixture-model";
    completion.succeeded = true;
    completion.text = "The work is done";
    completion.thinking = "Deliberating the approach";
    completion.finishReason = "stop";
    completion.usage.reported = true;
    completion.usage.promptTokens = 100;
    completion.usage.completionTokens = 42;
    completion.usage.totalTokens = 142;

    ToolCallCommit call;

    call.index = 0;
    call.callId = "call-1";
    call.functionName = "filesystem_read";
    call.operation = "filesystem.read";
    call.operationResolved = true;
    call.arguments = "{\"path\":\"README.md\"}";
    call.argumentsParsed = true;
    call.complete = true;

    completion.toolCalls.push_back(call);

    auto first = store.commitInferenceCompletion("session-inference", completion, "test-i2");

    require(runStoreOperation(store, first), "the coherent outcome was committed");
    require(first.outcome != nullptr && first.outcome->committedCount >= 3,
            "the response, thinking, invocation and event were committed without duplicating a user message");
    require(first.outcome != nullptr && first.outcome->duplicateCount == 0,
            "nothing was already committed");

    // The same resolved outcome observed by several consumers commits once.
    auto second = store.commitInferenceCompletion("session-inference", completion, "test-i3");

    require(runStoreOperation(store, second), "the repeated commitment was answered");
    require(second.outcome != nullptr && second.outcome->committedCount == 0 &&
            second.outcome->duplicateCount == first.outcome->committedCount,
            "a completed component is not committed multiple times");

    auto history = store.fetchHistory("session-inference", 0, "", 0, "test-i4");

    require(runStoreOperation(store, history), "the history was retrieved");
    require(history.outcome != nullptr &&
            history.outcome->records.size() == first.outcome->committedCount,
            "the durable record count matches the single commitment");

    fixture.scope->shutdown();
    cleanup(root);
}

// Mission 21: provider-reported rejected tool invocations are preserved as
// committed WAS evidence. Each rejection is one durable record carrying the
// provider's own reported facts exactly, with a stable rejection identity, so
// a repeated commitment of the same outcome reports the rejection as
// already-committed rather than duplicating it. Nothing here executes or
// translates the call: the record is evidence and the recovery direction it
// implies. Absence stays absence and is never invented.
void checkRejectedToolCallEvidence()
{
    std::cout << "session-rejected-tool-call-evidence\n";

    const std::string root = scratchRoot("rejected-evidence");
    cleanup(root);

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-rejected", "default", "Rejected", "", "{}",
                                        "test-r1");

    require(runStoreOperation(store, created), "the session was created");

    InferenceCompletion completion;

    completion.requestId = "req-rejected-1";
    completion.prompt = "Attempt the undeclared tool";
    completion.provider = "fixture";
    completion.model = "fixture-model";
    completion.succeeded = true;
    completion.text = "I attempted an undeclared tool.";
    completion.finishReason = "stop";

    RejectedCallCommit reported;

    reported.index = 0;
    reported.callId = "call-rej";
    reported.functionName = "undeclared_tool";
    reported.reason = "the function is not declared";
    reported.arguments = "{\"path\":\"notes.txt\"}";
    reported.eventId = "call-rej";
    reported.reportedAtMs = 1700000000000;

    completion.rejectedCalls.push_back(reported);

    RejectedCallCommit unreported;

    unreported.index = 1;
    unreported.functionName = "another_undeclared";
    unreported.eventId = "another_undeclared|1";

    completion.rejectedCalls.push_back(unreported);

    auto committed = store.commitInferenceCompletion("session-rejected", completion, "test-r2");

    require(runStoreOperation(store, committed), "the outcome with its rejections was committed");
    require(committed.outcome != nullptr && committed.outcome->duplicateCount == 0,
            "nothing was already committed");

    auto history = store.fetchHistory("session-rejected", 0, "", 0, "test-r3");

    require(runStoreOperation(store, history), "the history was retrieved");
    require(history.outcome != nullptr, "the history was answered");

    std::size_t committedRecords = history.outcome != nullptr ? history.outcome->records.size() : 0;

    if (history.outcome != nullptr)
    {
        std::size_t rejectionRecords = 0;

        for (const SessionRecord& record : history.outcome->records)
            if (record.kind == recordRejectedToolInvocation)
                ++rejectionRecords;

        require(rejectionRecords == 2, "each reported rejection is one durable record");

        for (const SessionRecord& record : history.outcome->records)
        {
            if (record.kind != recordRejectedToolInvocation)
                continue;

            json::Document payload;
            std::string parseMessage;

            require(json::Document::parse(record.payload, payload, parseMessage),
                    "the rejection record carries a parseable payload");

            const json::Node& root = payload.root();

            std::string functionName;
            std::string callId;
            std::string reason;
            std::string arguments;
            std::string eventId;
            std::int64_t index = -1;
            std::int64_t reportedAtMs = -1;

            if (const json::Node* node = root.member("functionName"); node != nullptr)
                node->asString(functionName, parseMessage);

            if (const json::Node* node = root.member("callId"); node != nullptr)
                node->asString(callId, parseMessage);

            if (const json::Node* node = root.member("reason"); node != nullptr)
                node->asString(reason, parseMessage);

            if (const json::Node* node = root.member("arguments"); node != nullptr)
                node->asString(arguments, parseMessage);

            if (const json::Node* node = root.member("eventId"); node != nullptr)
                node->asString(eventId, parseMessage);

            if (const json::Node* node = root.member("index"); node != nullptr)
                node->asInteger(index, parseMessage);

            if (const json::Node* node = root.member("reportedAtMs"); node != nullptr)
                node->asInteger(reportedAtMs, parseMessage);

            if (eventId == "call-rej")
            {
                require(functionName == "undeclared_tool",
                        "the rejected tool is named exactly as the provider reported it");
                require(reason == "the function is not declared",
                        "the provider's own reported reason is preserved exactly");
                require(callId == "call-rej", "the provider-assigned call identity is preserved");
                require(arguments == "{\"path\":\"notes.txt\"}",
                        "the available argument text is preserved exactly");
                require(index == 0 && reportedAtMs == 1700000000000,
                        "the reported index and report time are preserved");
            }
            else if (eventId == "another_undeclared|1")
            {
                require(functionName == "another_undeclared",
                        "the second rejection names its tool exactly as reported");
                require(reason.empty() && callId.empty() && arguments.empty(),
                        "unreported facts stay absent and are never invented");
                require(index == 1, "the reported index of the second rejection is preserved");
                require(reportedAtMs == 0, "an unreported report time stays absent, never estimated");
            }
        }
    }

    // A repeated commitment of the same resolved outcome reports the rejections
    // as already-committed rather than duplicating them.
    auto repeated = store.commitInferenceCompletion("session-rejected", completion, "test-r4");

    require(runStoreOperation(store, repeated), "the repeated commitment was answered");
    require(repeated.outcome != nullptr && repeated.outcome->committedCount == 0,
            "a completed component is not committed multiple times");

    auto afterRepeated = store.fetchHistory("session-rejected", 0, "", 0, "test-r5");

    require(runStoreOperation(store, afterRepeated), "the history was retrieved again");
    require(afterRepeated.outcome != nullptr && afterRepeated.outcome->records.size() == committedRecords,
            "no rejection record was duplicated by the repeated commitment");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkTruthfulOutcomes()
{
    std::cout << "session-truthful-outcomes\n";

    const std::string root = scratchRoot("truthful");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-truthful", "default", "Truthful", "", "{}",
                                       "test-t1");

    require(runStoreOperation(store, created), "the session was created");

    InferenceCompletion completion;

    completion.requestId = "req-failed-1";
    completion.prompt = "Try the work";
    completion.provider = "fixture";
    completion.model = "fixture-model";
    completion.succeeded = false;
    completion.errorCode = "CANCELLED";
    completion.errorMessage = "the inference request was cancelled";
    completion.errorExecuted = false;

    ToolCallCommit incomplete;

    incomplete.index = 0;
    incomplete.callId = "call-2";
    incomplete.functionName = "filesystem_write";
    incomplete.operation = "filesystem.write";
    incomplete.operationResolved = true;
    incomplete.arguments = "{\"path\":\"out.txt\",\"content\":\"partial";
    incomplete.argumentsParsed = false;
    incomplete.complete = false;
    incomplete.problem = "the arguments were not fully assembled";

    completion.toolCalls.push_back(incomplete);

    auto committed = store.commitInferenceCompletion("session-truthful", completion, "test-t2");

    require(runStoreOperation(store, committed), "the failed outcome was committed truthfully");

    auto history = store.fetchHistory("session-truthful", 0, recordEvent, 0, "test-t3");

    require(runStoreOperation(store, history), "the outcome event was retrieved");
    require(history.outcome != nullptr && history.outcome->records.size() == 1,
            "exactly one outcome event exists");

    if (history.outcome != nullptr && !history.outcome->records.empty())
    {
        const SessionRecord& event = history.outcome->records.front();

        require(event.payload.find("\"succeeded\":false") != std::string::npos,
                "the failure is recorded as a failure");
        require(event.payload.find("CANCELLED") != std::string::npos,
                "the reported cause is retained");
    }

    auto invocations = store.fetchHistory("session-truthful", 0, recordToolInvocation, 0, "test-t4");

    require(runStoreOperation(store, invocations), "the tool invocation was retrieved");

    if (invocations.outcome != nullptr && !invocations.outcome->records.empty())
    {
        const SessionRecord& invocation = invocations.outcome->records.front();

        require(invocation.payload.find("\"complete\":false") != std::string::npos,
                "an incomplete tool call is recorded as incomplete");
        require(invocation.payload.find("not fully assembled") != std::string::npos,
                "its problem is reported, never concealed");
    }

    // A missing result stays missing: no fabricated result record exists.
    auto results = store.fetchHistory("session-truthful", 0, recordToolResult, 0, "test-t5");

    require(runStoreOperation(store, results), "the result query ran");
    require(results.outcome != nullptr && results.outcome->records.empty(),
            "no result was fabricated for the unresolved invocation");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkUnresolvedToolRelationships()
{
    std::cout << "session-unresolved-tool-relationships\n";

    const std::string root = scratchRoot("unresolved");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-unresolved", "default", "Unresolved", "", "{}",
                                       "test-u1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-unresolved", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Establish the architecture", "{}", "test-u2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    auto invocation = store.appendRecord(
        "session-unresolved", "invocation-pending-1", recordToolInvocation, "assistant",
        "req-1", "", "filesystem.read",
        "{\"index\":0,\"operation\":\"filesystem.read\",\"arguments\":{\"path\":\"state.json\"},"
        "\"complete\":true}",
        "test-u3");

    require(runStoreOperation(store, invocation), "the tool invocation was committed");

    auto source = store.fetchContextSource("session-unresolved", 0, "test-u4");

    require(runStoreOperation(store, source), "the authoritative source was retrieved");

    ContextBuildResult built = ContextBuilder::build(
        "session-unresolved",
        source.outcome != nullptr ? source.outcome->records : std::vector<SessionRecord>(),
        source.outcome != nullptr ? source.outcome->todos : std::vector<TodoRecord>(),
        source.outcome != nullptr ? source.outcome->handoffs : std::vector<HandoffRecord>(),
        ContextSelectionPolicy(), ContextBudget(), false, "");

    require(built.succeeded, "the context was constructed");

    if (built.succeeded)
    {
        bool unresolvedRetained = false;

        for (const ContextItem& item : built.context.items())
            if (item.recordId == "invocation-pending-1")
                unresolvedRetained = true;

        require(unresolvedRetained,
                "the unresolved invocation relationship is retained in the context");
    }

    // The relationship resolves only when its result is actually recorded.
    auto result = store.recordToolResult("session-unresolved", "invocation-pending-1",
                                         "succeeded", "{\"content\":\"{}\"}", "{}", "test-u5");

    require(runStoreOperation(store, result), "the tool result was committed");

    auto resolved = store.fetchContextSource("session-unresolved", 0, "test-u6");

    require(runStoreOperation(store, resolved), "the source was retrieved again");

    if (resolved.outcome != nullptr)
    {
        bool relationshipResolved = false;

        for (const SessionRecord& record : resolved.outcome->records)
            if (record.kind == recordToolResult && record.parentId == "invocation-pending-1")
                relationshipResolved = true;

        require(relationshipResolved, "the invocation and its result are linked by identity");
    }

    fixture.scope->shutdown();
    cleanup(root);
}

void checkHistoryAfterFiltering()
{
    std::cout << "session-history-after-filtering\n";

    const std::string root = scratchRoot("filtering");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-filtering", "default", "Filtering", "", "{}",
                                       "test-f1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-filtering", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Keep the architecture sound", "{}",
                                      "test-f2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    // A redundant tool result: identical content repeated.
    auto result1 = store.appendRecord("session-filtering", "result-1", recordToolResult, "tool",
                                      "", "invocation-1", "identical body", "{}", "test-f3");

    require(runStoreOperation(store, result1), "the first result was committed");

    auto result2 = store.appendRecord("session-filtering", "result-2", recordToolResult, "tool",
                                      "", "invocation-2", "identical body", "{}", "test-f4");

    require(runStoreOperation(store, result2), "the redundant result was committed");

    // A distinct recent result: the current working information.
    auto result3 = store.appendRecord("session-filtering", "result-3", recordToolResult, "tool",
                                      "", "invocation-3", "current body", "{}", "test-f4b");

    require(runStoreOperation(store, result3), "the recent result was committed");

    auto source = store.fetchContextSource("session-filtering", 0, "test-f5");

    require(runStoreOperation(store, source), "the authoritative source was retrieved");

    ContextSelectionPolicy policy;

    policy.recentInteractionRecords = 1;

    ContextBuildResult built = ContextBuilder::build(
        "session-filtering",
        source.outcome != nullptr ? source.outcome->records : std::vector<SessionRecord>(),
        source.outcome != nullptr ? source.outcome->todos : std::vector<TodoRecord>(),
        source.outcome != nullptr ? source.outcome->handoffs : std::vector<HandoffRecord>(),
        policy, ContextBudget(), false, "");

    require(built.succeeded, "the context was constructed");

    if (built.succeeded)
    {
        bool redundancyExcluded = false;

        for (const ContextItem& item : built.context.excluded())
            if (item.recordId == "result-2" && item.exclusionCategory == "redundant_tool_result")
                redundancyExcluded = true;

        require(redundancyExcluded, "the redundant result is excluded with its reason tracked");

        bool missionRetained = false;

        for (const ContextItem& item : built.context.items())
            if (item.recordId == "mission-1")
                missionRetained = true;

        require(missionRetained, "the essential instruction is retained");
    }

    // Filtering never deletes authoritative history: the full history remains
    // available through the database.
    auto history = store.fetchHistory("session-filtering", 0, "", 0, "test-f6");

    require(runStoreOperation(store, history), "the history was retrieved");
        require(history.outcome != nullptr && history.outcome->records.size() == 4,
            "history remains available after context filtering");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkLargeHistoryShrinkage()
{
    std::cout << "session-large-history-shrinkage\n";

    const std::string root = scratchRoot("large");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-large", "default", "Large synthetic development",
                                       "Sustained demonstration session", "{}", "test-l1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-large", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Complete the migration and keep tests green",
                                      "{}", "test-l2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    // A sustained synthetic development history: redundant file reads,
    // repeated diagnostics, historical reasoning and tool results.

    for (int round = 0; round < 300; ++round)
    {
        const std::string roundText = std::to_string(round);

        auto read = store.appendRecord(
            "session-large", "read-" + roundText, recordToolInvocation, "assistant",
            "req-" + roundText, "", "filesystem.read",
            "{\"index\":0,\"operation\":\"filesystem.read\","
            "\"arguments\":{\"path\":\"src/same-file.ts\"},\"complete\":true}",
            "test-l3");

        if (!runStoreOperation(store, read))
            break;


        auto readResult = store.recordToolResult("session-large", "read-" + roundText,
                                                "succeeded", "the same file body, again", "{}",
                                                "test-l4");

        if (!runStoreOperation(store, readResult))
            break;


        auto thinking = store.appendRecord("session-large", "thinking-" + roundText,
                                           recordThinking, "assistant", "req-" + roundText, "",
                                           "Historical reasoning about the round", "{}", "test-l5");

        if (!runStoreOperation(store, thinking))
            break;

    }

    auto direction = store.appendRecord("session-large", "direction-1", recordUserMessage,
                                        "user", "", "", "Continue with the remaining work", "{}",
                                        "test-l6");

    require(runStoreOperation(store, direction), "the current direction was committed");

    auto source = store.fetchContextSource("session-large", 0, "test-l7");

    require(runStoreOperation(store, source), "the authoritative source was retrieved");

    std::int64_t historyChars = 0;

    if (source.outcome != nullptr)
        for (const SessionRecord& record : source.outcome->records)
            historyChars += static_cast<std::int64_t>(record.content.size()) +
                            static_cast<std::int64_t>(record.payload.size());

    ContextBudget budget;

    budget.configuredBudgetTokens = 20000;
    budget.generationReserveTokens = 4096;
    budget.estimateMarginTokens = 512;

    const auto start = std::chrono::steady_clock::now();

    ContextBuildResult built = ContextBuilder::build(
        "session-large",
        source.outcome != nullptr ? source.outcome->records : std::vector<SessionRecord>(),
        source.outcome != nullptr ? source.outcome->todos : std::vector<TodoRecord>(),
        source.outcome != nullptr ? source.outcome->handoffs : std::vector<HandoffRecord>(),
        ContextSelectionPolicy(), budget, false, "");

    const auto constructionMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    require(built.succeeded, "the large history reconstructed into a working context");

    if (built.succeeded)
    {
        std::cout << "  history records: " << (source.outcome != nullptr ? source.outcome->records.size() : 0)
                  << ", history characters: " << historyChars << '\n';
        std::cout << "  reconstructed items: " << built.context.items().size()
                  << ", consumed estimated tokens: " << built.context.consumedEstimatedTokens()
                  << ", construction time: " << constructionMs << " ms\n";
        std::cout << "  token counting is estimated, not measured; a conservative margin applies\n";

        require(built.context.consumedEstimatedTokens() <= budget.effectiveInputCeiling(),
                "the reconstructed context fits the effective budget with headroom");

        require(built.context.consumedEstimatedTokens() * 4 < historyChars,
                "the working context is substantially smaller than the original history");

        require(built.context.excluded().size() > built.context.items().size() / 2,
                "redundant and settled information was excluded, not concealed");
    }

    fixture.scope->shutdown();
    cleanup(root);
}

void checkBudgetAndHeadroom()
{
    std::cout << "session-budget-and-headroom\n";

    ContextBudget budget;

    budget.capacityTokens = 32768;
    budget.configuredBudgetTokens = 24576;
    budget.generationReserveTokens = 4096;
    budget.estimateMarginTokens = 512;

    require(budget.effectiveInputCeiling() == 24576 - 4096 - 512,
            "the effective ceiling is the configured budget minus reserve and margin");

    ContextBudget capacityLimited;

    capacityLimited.capacityTokens = 8192;
    capacityLimited.configuredBudgetTokens = 24576;
    capacityLimited.generationReserveTokens = 1024;
    capacityLimited.estimateMarginTokens = 256;

    require(capacityLimited.effectiveInputCeiling() == 8192 - 1024 - 256,
            "the physical capacity is never exceeded by the configured budget");

    ContextBudget nothingEstablished;

    require(nothingEstablished.effectiveInputCeiling() == 0,
            "absence of budget and capacity is reported as absence, never accommodated");

    InferenceContext context;

    context.setBudget(budget);
    context.setConsumedEstimatedTokens(10000);
    context.setTokenEstimated(true);

    require(context.remainingHeadroom() == budget.effectiveInputCeiling() - 10000,
            "remaining headroom is the ceiling minus consumption");
    require(context.tokenEstimated(),
            "estimated consumption is identified as an estimate");

    require(TokenEstimator::countingIsEstimate,
            "token counting is explicitly an estimate in this engine");
}

void checkEssentialFitFailure()
{
    std::cout << "session-essential-fit-failure\n";

    ContextBudget budget;

    budget.configuredBudgetTokens = 10000;
    budget.generationReserveTokens = 1000;
    budget.estimateMarginTokens = 100;

    // An essential instruction far larger than the effective ceiling.
    std::string enormous(200000, 'x');

    std::vector<SessionRecord> records;

    SessionRecord mission;

    mission.id = "mission-huge";
    mission.sessionId = "session-essential";
    mission.seq = 1;
    mission.kind = recordMissionInstruction;
    mission.role = "system";
    mission.content = enormous;

    records.push_back(mission);

    ContextBuildResult built = ContextBuilder::build(
        "session-essential", records, std::vector<TodoRecord>(), std::vector<HandoffRecord>(),
        ContextSelectionPolicy(), budget, false, "");

    require(!built.succeeded, "a context that cannot fit its essential information fails explicitly");
    require(built.failure.essentialInformationCannotFit,
            "the failure names essential information that cannot fit");
    require(!built.failure.message.empty(),
            "the failure is actionable rather than silent");

    std::cout << "  failure: " << built.failure.message << '\n';
}

void checkActiveCandidateCoexistence()
{
    std::cout << "session-active-candidate-coexistence\n";

    const std::string root = scratchRoot("candidate");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-candidate", "default", "Candidate", "", "{}",
                                       "test-ca1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-candidate", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Maintain independence", "{}", "test-ca2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    for (int index = 0; index < 30; ++index)
    {
        auto record = store.appendRecord("session-candidate", "history-" + std::to_string(index),
                                         recordUserMessage, "user", "", "",
                                         "Interaction " + std::to_string(index), "{}", "test-ca3");

        if (!runStoreOperation(store, record))
            break;
    }

    StateMachineList machines;
    TestBoundaryProbe probe;

    SessionReadinessStore storeReadiness;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    NowTracker nowTracker;

    auto managerInstance = std::make_shared<ContextManager>(machines, nullptr, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

    ContextBudget budget;

    budget.configuredBudgetTokens = 12000;

    // An independent candidate is constructed without touching any active
    // context and without pausing productive activity.
    require(manager.requestConstruction("session-candidate", budget, false, nullptr, ""),
            "the candidate construction was requested");

    require(driveUntil(machines, [&manager] { return manager.candidateContext("session-candidate") != nullptr; }),
            "the candidate context was constructed");

    require(manager.activeContext("session-candidate") == nullptr,
            "no active context exists yet; the two are independent");

    // A second construction promotes at a safe boundary.
    require(manager.requestConstruction("session-candidate", budget, true, nullptr, ""),
            "the promoting construction was requested");

    require(driveUntil(machines, [&manager] { return manager.activeContext("session-candidate") != nullptr; }),
            "the promoted context became active");

    const auto active = manager.activeContext("session-candidate");

    require(active != nullptr && active->revision() > 0,
            "the active context carries a revision");
    require(active != nullptr && active->consumedEstimatedTokens() > 0,
            "the active context reports its estimated consumption");

    machines.processOnce();

    fixture.scope->shutdown();
    cleanup(root);
}

void checkCandidateReconciliationBeforePromotion()
{
    std::cout << "session-candidate-reconciliation-before-promotion\n";

    const std::string root = scratchRoot("reconciliation");

    ChangeDispatcher dispatcher(ChangeDispatcher::defaultPublicationCapacity,
                                ChangeDispatcher::defaultSubscriptionCapacity);

    SessionFixture fixture;

    require(makeFixture(root, &dispatcher, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-reconcile", "default", "Reconcile", "", "{}",
                                       "test-r1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-reconcile", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Keep reconciled", "{}", "test-r2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    StateMachineList machines;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, &dispatcher, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

    // One opportunity registers the manager's interest in committed changes.
    machines.processOnce();

    ContextBudget budget;

    budget.configuredBudgetTokens = 12000;

    require(manager.requestConstruction("session-reconcile", budget, false, nullptr, ""),
            "the candidate construction was requested");

    require(driveUntil(machines, [&manager] { return manager.candidateContext("session-reconcile") != nullptr; }),
            "the candidate was constructed");

    // Information committed since the candidate's construction.
    auto intervening = store.appendRecord("session-reconcile", "intervening-1", recordUserMessage,
                                          "user", "", "", "New direction after the candidate", "{}",
                                          "test-r3");

    require(runStoreOperation(store, intervening), "the intervening information was committed");

    // The committed-change notification says information changed; the manager
    // retrieves authoritative records itself.
    dispatcher.drainBounded();
    machines.processOnce();

        const SessionContextState* state = manager.sessionState("session-reconcile");

    require(state != nullptr && state->candidateStale,
            "the candidate is detected stale after committed information");

    std::string message;

    require(!manager.promoteCandidate("session-reconcile", message),
            "a stale candidate is not promoted");
    require(!message.empty(),
            "the refusal reports that required information is not incorporated");

    // Rebuild incorporates the intervening committed information.
    require(manager.requestConstruction("session-reconcile", budget, false, nullptr, ""),
            "the reconciliation rebuild was requested");

    require(driveUntil(machines, [&manager] {
                                const SessionContextState* rebuilt = manager.sessionState("session-reconcile");

                return rebuilt != nullptr && !rebuilt->candidateStale &&
                       manager.candidateContext("session-reconcile") != nullptr;
            }),
            "the rebuilt candidate incorporates the committed information");

    require(manager.promoteCandidate("session-reconcile", message),
            "the reconciled candidate promotes at the safe boundary");

    dispatcher.close();
    fixture.scope->shutdown();
    cleanup(root);
}

void checkPromotionSafeBoundary()
{
    std::cout << "session-promotion-safe-boundary\n";

    const std::string root = scratchRoot("boundary");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-boundary", "default", "Boundary", "", "{}",
                                       "test-b1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-boundary", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Protect the in-flight request", "{}",
                                      "test-b2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    StateMachineList machines;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, nullptr, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

    ContextBudget budget;

    budget.configuredBudgetTokens = 12000;

    require(manager.requestConstruction("session-boundary", budget, false, nullptr, ""),
            "the candidate construction was requested");

    require(driveUntil(machines, [&manager] { return manager.candidateContext("session-boundary") != nullptr; }),
            "the candidate was constructed");

    // An in-flight inference request keeps its original context: promotion is
    // refused while a request for this session is in flight.
    probe.setInFlight("session-boundary", 1);

    std::string message;

    require(!manager.promoteCandidate("session-boundary", message),
            "promotion is refused while an inference request is in flight");
    require(message.find("safe inference request boundary") != std::string::npos,
            "the refusal names the safe-boundary requirement");

    // At a safe boundary the promotion proceeds.
    probe.setInFlight("session-boundary", 0);

    require(manager.promoteCandidate("session-boundary", message),
            "promotion proceeds at the safe request boundary");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkCompactionEconomics()
{
    std::cout << "session-compaction-economics\n";

    // Beneficial promotion: budget pressure and a smaller candidate.
    CompactionInputs beneficial;

    beneficial.activeConsumedTokens = 18000;
    beneficial.candidateConsumedTokens = 9000;
    beneficial.effectiveCeiling = 20000;
    beneficial.generationReserve = 4096;
    beneficial.growthPerInteractionTokens = 800;
    beneficial.expectedRemainingInteractions = 10;

    CompactionDecision beneficialDecision = CompactionEvaluator::evaluate(beneficial);

    require(beneficialDecision.promote,
            "projected growth approaching the ceiling makes promotion advantageous");
    require(!beneficialDecision.reasoning.empty(),
            "the reasoning behind the decision is exposed");

    bool pressureMeasuredFlagged = false;

    for (const CompactionFactor& factor : beneficialDecision.factors)
        if (factor.name == "activeConsumedTokens")
            pressureMeasuredFlagged = !factor.measured;

    require(pressureMeasuredFlagged,
            "estimated consumption is not presented as measured information");

    // Unnecessary rebuilding: measured cache reuse and no budget pressure.
    CompactionInputs cacheBeneficial;

    cacheBeneficial.activeConsumedTokens = 5000;
    cacheBeneficial.candidateConsumedTokens = 4500;
    cacheBeneficial.effectiveCeiling = 30000;
    cacheBeneficial.generationReserve = 4096;
    cacheBeneficial.measuredCacheReuseTokens = 4800;
    cacheBeneficial.prefillMeasured = true;
    cacheBeneficial.prefillTokensPerSecond = 900;

    CompactionDecision cacheDecision = CompactionEvaluator::evaluate(cacheBeneficial);

    require(!cacheDecision.promote,
            "measured prefix-cache reuse with no pressure does not justify promotion");

    bool cacheFactorMeasured = false;

    for (const CompactionFactor& factor : cacheDecision.factors)
        if (factor.name == "measuredCacheReuseTokens" && factor.measured)
            cacheFactorMeasured = true;

    require(cacheFactorMeasured,
            "reported cache reuse is carried as measured information");

    // Unavailable cache behaviour is reported as absent, never claimed.
    CompactionInputs noCacheInformation;

    noCacheInformation.activeConsumedTokens = 5000;
    noCacheInformation.candidateConsumedTokens = 4500;
    noCacheInformation.effectiveCeiling = 30000;

    CompactionDecision absentDecision = CompactionEvaluator::evaluate(noCacheInformation);

    bool cacheAbsentReported = false;

    for (const CompactionFactor& factor : absentDecision.factors)
        if (factor.name == "measuredCacheReuseTokens" && !factor.measured &&
            factor.value.find("not reported") != std::string::npos)
            cacheAbsentReported = true;

    require(cacheAbsentReported,
            "absent cache behaviour is reported as absent, never claimed");

    // Churn avoidance: repeated promotion without meaningful benefit.
    CompactionInputs churn;

    churn.activeConsumedTokens = 10000;
    churn.candidateConsumedTokens = 9800;
    churn.effectiveCeiling = 30000;
    churn.recentPromotionCount = CompactionEvaluator::promotionChurnBound;

    CompactionDecision churnDecision = CompactionEvaluator::evaluate(churn);

    require(!churnDecision.promote,
            "promotion beyond the churn bound without meaningful benefit is avoided");
}

void checkHandoffPreservesSession()
{
    std::cout << "session-handoff-preserves-session\n";

    const std::string root = scratchRoot("handoff");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-handoff", "default", "Handoff",
                                       "Complete the migration", "{}", "test-h1");

    require(runStoreOperation(store, created), "the session was created");

    auto mission = store.appendRecord("session-handoff", "mission-1", recordMissionInstruction,
                                      "system", "", "", "Complete the migration", "{}", "test-h2");

    require(runStoreOperation(store, mission), "the mission instruction was committed");

    auto userMessage = store.appendRecord("session-handoff", "user-1", recordUserMessage,
                                          "user", "", "", "Proceed carefully", "{}", "test-h3");

    require(runStoreOperation(store, userMessage), "the user message was committed");

    auto todo = store.addTodo("session-handoff", "todo-1", "Finish verification", "", "test-h4");

    require(runStoreOperation(store, todo), "the TODO was committed");

    auto handoff = store.createHandoff("session-handoff", "handoff-1",
                                       "Continuity report: the migration is half complete; "
                                       "verification remains outstanding.",
                                       "provider-b", "model-b", "test-h5");

    require(runStoreOperation(store, handoff), "the handoff was prepared and persisted");
    require(handoff.outcome != nullptr && handoff.outcome->handoff.status == handoffPrepared,
            "the prepared handoff carries its lifecycle status");

    auto activated = store.activateHandoff("handoff-1", "projection-handoff-1", "test-h6");

    require(runStoreOperation(store, activated), "the handoff was activated");

    // The session identity, complete authoritative history, TODOs and working
    // metadata are retained unchanged by the context replacement.
    auto inspected = store.getSession("session-handoff", "test-h7");

    require(runStoreOperation(store, inspected), "the session state was inspected");
    require(inspected.outcome != nullptr && inspected.outcome->found &&
            inspected.outcome->session.id == "session-handoff",
            "the session identity is retained unchanged");
    require(inspected.outcome != nullptr && inspected.outcome->recordCount == 2,
            "the complete authoritative history is retained");
    require(inspected.outcome != nullptr && inspected.outcome->todoCount == 1,
            "the TODO is retained");

    auto handoffs = store.listHandoffs("session-handoff", "test-h8");

    require(runStoreOperation(store, handoffs), "the handoff history was listed");
    require(handoffs.outcome != nullptr && handoffs.outcome->handoffs.size() == 1 &&
            handoffs.outcome->handoffs.front().status == handoffActivated,
            "the activated handoff is recorded truthfully");

    // A second activation supersedes the first without discarding it.
    auto second = store.createHandoff("session-handoff", "handoff-2",
                                      "Second continuity report.", "", "", "test-h9");

    require(runStoreOperation(store, second), "the second handoff was prepared");

    auto secondActivated = store.activateHandoff("handoff-2", "projection-handoff-2", "test-h10");

    require(runStoreOperation(store, secondActivated), "the second handoff was activated");

    auto history = store.listHandoffs("session-handoff", "test-h11");

    require(runStoreOperation(store, history), "the handoff history was listed again");

    if (history.outcome != nullptr && history.outcome->handoffs.size() == 2)
    {
        require(history.outcome->handoffs[0].status == handoffSuperseded &&
                history.outcome->handoffs[1].status == handoffActivated,
                "the superseded handoff remains an authoritative record");
    }

    fixture.scope->shutdown();
    cleanup(root);
}

void checkHandoffPendingExecutionIdentities()
{
    std::cout << "session-handoff-pending-execution-identities\n";

    const std::string root = scratchRoot("handoff-pending");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-handoff-pending", "default", "Pending", "", "{}",
                                       "test-p1");

    require(runStoreOperation(store, created), "the session was created");

    auto invocation = store.appendRecord(
        "session-handoff-pending", "invocation-pending-1", recordToolInvocation, "assistant",
        "req-1", "", "filesystem.read",
        "{\"index\":0,\"operation\":\"filesystem.read\",\"arguments\":{\"path\":\"pending.json\"},"
        "\"complete\":true}",
        "test-p2");

    require(runStoreOperation(store, invocation), "the pending invocation was committed");

    auto execution = store.recordExecution("session-handoff-pending", "filesystem.read",
                                           "invocation-pending-1", "condition-stable",
                                           "result-stable", "outcome_unrecorded", "test-p3");

    require(runStoreOperation(store, execution), "the execution record was committed");

    auto handoff = store.createHandoff("session-handoff-pending", "handoff-1",
                                       "Continuity report: one execution has no recorded outcome.",
                                       "", "", "test-p4");

    require(runStoreOperation(store, handoff), "the handoff was prepared");

    auto activated = store.activateHandoff("handoff-1", "projection-handoff-1", "test-p5");

    require(runStoreOperation(store, activated), "the handoff was activated");

    // Pending execution and result identities survive the handoff: the
    // invocation keeps its identity, its missing result stays missing, and the
    // execution record remains retrievable.
    auto history = store.fetchHistory("session-handoff-pending", 0, "", 0, "test-p6");

    require(runStoreOperation(store, history), "the history was retrieved after handoff");

    if (history.outcome != nullptr)
    {
        bool invocationSurvives = false;

        for (const SessionRecord& record : history.outcome->records)
            if (record.id == "invocation-pending-1" && record.kind == recordToolInvocation)
                invocationSurvives = true;

        require(invocationSurvives,
                "the pending invocation identity survives the handoff");
    }

    auto repetition = store.detectRepetition("session-handoff-pending", "filesystem.read", 1,
                                             "test-p7");

    require(runStoreOperation(store, repetition), "the execution record was queried after handoff");
    require(repetition.outcome != nullptr && !repetition.outcome->runs.empty(),
            "the execution record survives the handoff");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkRepetitionDetection()
{
    std::cout << "session-repetition-detection\n";

    const std::string root = scratchRoot("repetition");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-repetition", "default", "Repetition", "", "{}",
                                       "test-rep1");

    require(runStoreOperation(store, created), "the session was created");

    // The Mission 9 pattern: the same failing operation executed repeatedly
    // against unchanged relevant conditions with unchanged results.
    for (int attempt = 0; attempt < 104; ++attempt)
    {
        auto execution = store.recordExecution("session-repetition", "npm test",
                                               "invocation-failing", "conditions-unchanged",
                                               "result-failing", "failed", "test-rep2");

        if (!runStoreOperation(store, execution))
            break;
    }

    auto detected = store.detectRepetition("session-repetition", "npm test", 3, "test-rep3");

    require(runStoreOperation(store, detected), "the repetition query ran");

    if (detected.outcome != nullptr && detected.outcome->runs.size() == 1)
    {
        const RepetitionRun& run = detected.outcome->runs.front();

        require(run.count == 104, "the whole repeated sequence is identified");
        require(run.identicalResults, "the results of the repeated attempts are comparable");
        require(run.noProgress, "absence of progress is detected, not mere command counting");
    }
    else
    {
        require(false, "exactly one no-progress repetition run is identified");
    }

    // Legitimate repetition: changed circumstances do not appear as a run.
    auto changed = store.recordExecution("session-repetition", "npm test",
                                         "invocation-changed", "conditions-changed",
                                         "result-passing", "passed", "test-rep4");

    require(runStoreOperation(store, changed), "the changed-circumstance execution was recorded");

    auto detected2 = store.detectRepetition("session-repetition", "npm test", 2, "test-rep5");

    require(runStoreOperation(store, detected2), "the repetition query ran again");

    if (detected2.outcome != nullptr)
    {
        bool onlyUnchangedRunReported = detected2.outcome->runs.size() == 1 &&
                                        detected2.outcome->runs.front().noProgress;

        require(onlyUnchangedRunReported,
                "repetition against changed circumstances is legitimate, not flagged");
    }

    fixture.scope->shutdown();
    cleanup(root);
}

void checkTodos()
{
    std::cout << "session-todos\n";

    const std::string root = scratchRoot("todos");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-todos", "default", "Todos", "", "{}", "test-to1");

    require(runStoreOperation(store, created), "the session was created");

    auto added = store.addTodo("session-todos", "todo-alpha", "Establish persistence",
                               "Session records survive restart", "test-to2");

    require(runStoreOperation(store, added), "the TODO was added");

    auto added2 = store.addTodo("session-todos", "todo-beta", "Verify context management", "",
                                "test-to3");

    require(runStoreOperation(store, added2), "the second TODO was added");

    auto updated = store.updateTodoStatus("session-todos", "todo-alpha", "completed", "test-to4");

    require(runStoreOperation(store, updated), "the TODO status was updated");
    require(updated.outcome != nullptr && updated.outcome->todo.status == "completed",
            "the updated status is reported truthfully");

    auto listed = store.listTodos("session-todos", "test-to5");

    require(runStoreOperation(store, listed), "the TODOs were listed");
    require(listed.outcome != nullptr && listed.outcome->todos.size() == 2,
            "both TODOs are discoverable");

    // A repeated TODO identity is not committed twice.
    auto repeated = store.addTodo("session-todos", "todo-alpha", "Establish persistence", "",
                                  "test-to6");

    require(runStoreOperation(store, repeated), "the repeated TODO was answered");

    auto relisted = store.listTodos("session-todos", "test-to7");

    require(runStoreOperation(store, relisted), "the TODOs were listed again");
    require(relisted.outcome != nullptr && relisted.outcome->todos.size() == 2,
            "the repeated identity did not create a second TODO");

    fixture.scope->shutdown();
    cleanup(root);
}

void checkNowObservability()
{
    std::cout << "session-now-observability\n";

    NowTracker tracker;

    // NOW represents information currently being assembled. Interested
    // consumers observe it as it evolves; several observe independently.
    tracker.beginRequest("session-now", "req-now-1", "fixture", "fixture-model");

    tracker.observeThinking("session-now", "req-now-1", "Deliberating ");
    tracker.observeContent("session-now", "req-now-1", "Working ");

    inference::ProviderProgress progress;

    progress.reported = true;
    progress.total = 1000;
    progress.cache = 400;
    progress.processed = 700;
    progress.timeMs = 250;

    tracker.observePrefill("session-now", "req-now-1", progress);

    tracker.toolStarted("session-now", "req-now-1", 0, "call-1", "filesystem_read");
    tracker.toolArguments("session-now", "req-now-1", 0, "{\"path\":\"");

    inference::CanonicalToolCall settled;

    settled.index = 0;
    settled.callId = "call-1";
    settled.functionName = "filesystem_read";
    settled.complete = false;
    settled.problem = "the arguments were not fully assembled";

    tracker.toolSettled("session-now", "req-now-1", settled);

    const std::optional<SessionNow> evolving = tracker.snapshot("session-now");

    require(evolving.has_value(), "the evolving NOW information is observable");

    if (evolving.has_value() && !evolving->requests.empty())
    {
        const NowRequest& request = evolving->requests.front();

        require(request.thinking == "Deliberating " && request.content == "Working ",
                "thinking and response text evolve distinctly");
        require(request.prefillReported && request.prefillProcessed == 700 &&
                request.prefillCache == 400 &&
                request.prefillTotal == 1000 && request.prefillTimeMs == 250,
                "provider-reported progress is carried as reported, with its total and time");
        require(!request.toolCalls.empty() && !request.toolCalls.front().complete,
                "an incomplete tool call is observable as incomplete");
        require(!request.terminal, "the running request is not terminal");
        require(request.timeline.size() >= 3,
                "NOW retains logical reasoning, response, and tool records");
    }

    // Two independent consumers observe the same snapshot.
    require(tracker.snapshot("session-now").has_value() &&
            tracker.snapshot("session-now").has_value(),
            "multiple consumers retrieve the same observation independently");

    tracker.settleRequest("session-now", "req-now-1", false, "the request was cancelled");

    const std::optional<SessionNow> settledNow = tracker.snapshot("session-now");

    require(settledNow.has_value() && !settledNow->requests.empty() &&
            settledNow->requests.front().terminal &&
            settledNow->requests.front().outcome == "the request was cancelled",
            "a cancelled request remains in NOW until successful WAS commitment");
    require(tracker.activeRequestCount() == 0, "no request remains active after settlement");

    tracker.retireRequest("session-now", "req-now-1");
    const std::optional<SessionNow> retiredNow = tracker.snapshot("session-now");
    require(!retiredNow.has_value() || retiredNow->requests.empty(),
            "successful WAS commitment retires the resolved NOW request");
}
// Every NOW item states when it actually originated. These timestamps are captured
// when each item originated and are never substituted by queueing, commitment or
// session creation time; an item whose origin was never captured stays absent.
void checkNowOriginTimestamps()
{
    std::cout << "session-now-origin-timestamps\n";

    NowTracker tracker;

    tracker.queueRequest("session-origin", "req-origin-1", "fixture", "fixture-model");

    const std::uint64_t queuedAt = tracker.snapshot("session-origin")->requests.front().queuedAtMs;

    require(queuedAt > 0, "a queued request states when it was queued");

    // A later observation does not replace the captured queueing instant.
    tracker.beginRequest("session-origin", "req-origin-1", "fixture", "fixture-model");

    const std::optional<SessionNow> submitted = tracker.snapshot("session-origin");

    require(submitted.has_value() && !submitted->requests.empty() &&
            submitted->requests.front().submittedAtMs >= queuedAt &&
            submitted->requests.front().queuedAtMs == queuedAt,
            "submission states when it was submitted and does not overwrite the queueing instant");

    tracker.observeThinking("session-origin", "req-origin-1", "Deliberating ");
    tracker.observeContent("session-origin", "req-origin-1", "Working ");

    inference::ProviderProgress progress;

    progress.reported = true;
    progress.total = 1000;
    progress.cache = 400;
    progress.processed = 700;
    progress.timeMs = 250;

    tracker.observePrefill("session-origin", "req-origin-1", progress);

    tracker.toolStarted("session-origin", "req-origin-1", 0, "call-1", "filesystem_read");

    const std::optional<SessionNow> evolving = tracker.snapshot("session-origin");

    require(evolving.has_value() && !evolving->requests.empty(), "the evolving observation exists");

    if (evolving.has_value() && !evolving->requests.empty())
    {
        const NowRequest& request = evolving->requests.front();

        require(request.thinkingStartedAtMs > 0 && request.contentStartedAtMs > 0,
                "reasoning and the response each state when their generation began");
        require(request.prefillStartedAtMs > 0, "prefill states when it began");

        require(!request.toolCalls.empty() && request.toolCalls.front().startedAtMs > 0,
                "the tool call states when its generation began");
        require(request.toolCalls.front().resultAtMs == 0,
                "a call without a result states no result instant: absence stays absence");
    }

    tracker.toolResult("session-origin", "call-1", "succeeded", "the file was read");

    const std::optional<SessionNow> resourced = tracker.snapshot("session-origin");

    require(resourced.has_value() && !resourced->requests.empty() &&
            !resourced->requests.empty() &&
            resourced->requests.front().toolCalls.front().resultAtMs > 0,
            "the tool result states when the result originated");

    tracker.settleRequest("session-origin", "req-origin-1", true, "succeeded");

    const std::optional<SessionNow> settled = tracker.snapshot("session-origin");

    require(settled.has_value() && !settled->requests.empty() &&
            settled->requests.front().settledAtMs > 0,
            "the settlement states when the event occurred");
}


void checkRestartRecovery()
{
    std::cout << "session-restart-recovery\n";

    const std::string root = scratchRoot("restart");

    // First process lifetime: commit durable information.
    {
        SessionFixture fixture;

        require(makeFixture(root, nullptr, fixture), "the first fixture was established");

        SessionStore& store = *fixture.store;

        auto created = store.createSession("session-restart", "default", "Restart",
                                           "Survive the process restart", "{}", "test-re1");

        require(runStoreOperation(store, created), "the session was created");

        auto message = store.appendRecord("session-restart", "record-restart-1",
                                          recordUserMessage, "user", "", "",
                                          "Durable before the restart", "{}", "test-re2");

        require(runStoreOperation(store, message), "the record was committed");

        fixture.scope->shutdown();
    }

    // Second process lifetime: the same physical database, a new scope.
    {
        SessionFixture fixture;

        require(makeFixture(root, nullptr, fixture), "the second fixture reopened the database");

        SessionStore& store = *fixture.store;

        auto inspected = store.getSession("session-restart", "test-re3");

        require(runStoreOperation(store, inspected), "the session state was inspected");
        require(inspected.outcome != nullptr && inspected.outcome->found,
                "the session survives an actual process restart");

        auto history = store.fetchHistory("session-restart", 0, "", 0, "test-re4");

        require(runStoreOperation(store, history), "the history was retrieved");
        require(history.outcome != nullptr && history.outcome->records.size() == 1 &&
                history.outcome->records.front().content == "Durable before the restart",
                "committed information is recoverable after restart");
    }

    cleanup(root);
}

void checkIndependentProgression()
{
    std::cout << "session-independent-progression\n";

    const std::string rootA = scratchRoot("progress-a");
    const std::string rootB = scratchRoot("progress-b");

    auto scopeA = std::make_shared<DatabaseScope>("scope-a", databasePath(rootA),
                                                 sqlite::ConnectionSettings(), 8, nullptr);
    auto scopeB = std::make_shared<DatabaseScope>("scope-b", databasePath(rootB),
                                                 sqlite::ConnectionSettings(), 8, nullptr);

    // Open both scopes.
    for (const std::shared_ptr<DatabaseScope>& scope : { scopeA, scopeB })
    {
        std::uint64_t handleId = 0;
        database::SubmissionFailure failure;

        const std::string path = scope->databasePath();

        scope->submit(
            [path](sqlite::Connection& connection, database::OperationResult& result)
            {
                sqlite::ErrorInfo error;

                if (!connection.open(path, error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }

                std::string message;

                if (!initializeSessionSchema(connection, message))
                {
                    result.succeeded = false;
                    result.message = message;
                    return;
                }

                result.succeeded = true;
            },
            handleId, failure);
    }

    // A deliberately slow operation on scope A's own boundary.
    std::atomic<bool> releaseSlow{ false };

    std::uint64_t slowHandle = 0;
    database::SubmissionFailure failure;

    scopeA->submit(
        [&releaseSlow](sqlite::Connection&, database::OperationResult& result)
        {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(3000);

            while (!releaseSlow.load() && std::chrono::steady_clock::now() < deadline)
            {
                std::this_thread::yield();
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
            }

            result.succeeded = true;
        },
        slowHandle, failure);

    // Unrelated work on scope B progresses while A is occupied.
    std::uint64_t quickHandle = 0;

    require(scopeB->submit(
                [](sqlite::Connection& connection, database::OperationResult& result)
                {
                    sqlite::ErrorInfo error;

                    if (!connection.execute("SELECT 1", error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                        return;
                    }

                    result.succeeded = true;
                },
                quickHandle, failure),
            "the unrelated operation was submitted");

    database::CompletedOperation record;

    require(observeCompletion(*scopeB, quickHandle, record),
            "unrelated work completes while another scope is occupied");
    require(record.status == database::OperationStatus::Succeeded,
            "the unrelated operation succeeded");

    require(scopeA->isActive(), "the slow operation is genuinely occupying scope A");

    releaseSlow.store(true);

    require(observeCompletion(*scopeA, slowHandle, record),
            "the slow operation eventually settles");

    scopeA->shutdown();
    scopeB->shutdown();

    cleanup(rootA);
    cleanup(rootB);
}

void checkGracefulShutdown()
{
    std::cout << "session-graceful-shutdown\n";

    const std::string root = scratchRoot("shutdown");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-shutdown", "default", "Shutdown", "", "{}",
                                       "test-s1");

    require(runStoreOperation(store, created), "the session was created");

    fixture.scope->shutdown();

    // A stopped boundary refuses submissions with a report; nothing is
    // silently accommodated and no durable information is lost.
    database::SubmissionFailure failure;
    std::uint64_t handleId = 0;

    require(!fixture.scope->submit(
                [](sqlite::Connection&, database::OperationResult& result) { result.succeeded = true; },
                handleId, failure),
            "the stopped boundary refuses further submissions");
    require(!failure.message.empty(), "the refusal is reported");

    // Committed information remains recoverable after the boundary closed.
    cleanup(root);
}

void checkCapabilityInvoke()
{
    std::cout << "session-capability-invoke\n";

    const std::string root = scratchRoot("capability");

    ChangeDispatcher dispatcher(ChangeDispatcher::defaultPublicationCapacity,
                                ChangeDispatcher::defaultSubscriptionCapacity);

    SessionFixture fixture;

    require(makeFixture(root, &dispatcher, fixture), "the session fixture was established");

    StateMachineList machines;
    // Registry admitting the session's agent loop for independent execution.
    ThreadedRegistry registry;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, &dispatcher, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

        protocol::CapabilityRegistry capabilityRegistry;

        capabilities::NativeSessionCapability capability(machines, storeReadiness, engineScopeName, &nowTracker,
                                                                              &manager, &capabilityRegistry, &registry);

    protocol::ProtocolError registrationError;

        require(capabilityRegistry.registerLocal("native-engine", capability.declaration(), &capability,
                                       registrationError),
            "the session capability registers through the universal contract");

    TestEmitter emitter;

    // Create a session through the ordinary invocation mechanism.
    protocol::InvocationRequest createRequest;

    createRequest.operation = "session.create";

    protocol::Value arguments = protocol::Value::object();

    arguments.setMember("sessionId", protocol::Value::text("cap-session"));
    arguments.setMember("title", protocol::Value::text("Capability session"));

    createRequest.arguments = std::move(arguments);
    createRequest.correlationId = "cap-1";
    createRequest.emitter = &emitter;

    protocol::ProtocolError invokeError;

    protocol::InvocationOutcome createOutcome = capability.invoke(createRequest, invokeError);

    require(createOutcome.deferred, "the creation is deferred for settlement");
    require(emitter.claimedCount() == 1, "the correlation identity was claimed");

    require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("cap-1"); }),
            "the creation settled from its own execution");

    const protocol::InvocationOutcome* settled = emitter.settlement("cap-1");

    require(settled != nullptr && settled->succeeded,
            "the settled creation succeeded");

    if (settled != nullptr && settled->succeeded && settled->result.isObject())
    {
        std::string identity;

        require(settled->result.member("id") != nullptr &&
                settled->result.member("id")->isString() &&
                settled->result.member("id")->asString(identity) && identity == "cap-session",
                "the result carries the stable session identity");
    }

    // An immediate observation: NOW information.
    protocol::InvocationRequest nowRequest;

    nowRequest.operation = "session.now";

    protocol::Value nowArguments = protocol::Value::object();

    nowArguments.setMember("sessionId", protocol::Value::text("cap-session"));

    nowRequest.arguments = std::move(nowArguments);

    protocol::InvocationOutcome nowOutcome = capability.invoke(nowRequest, invokeError);

    require(nowOutcome.succeeded && nowOutcome.resultType == "session_now",
            "NOW observation is answered immediately");

    // The context inspection is immediate too.
    protocol::InvocationRequest contextRequest;

    contextRequest.operation = "session.context";

    protocol::Value contextArguments = protocol::Value::object();

    contextArguments.setMember("sessionId", protocol::Value::text("cap-session"));

    contextRequest.arguments = std::move(contextArguments);

    protocol::InvocationOutcome contextOutcome = capability.invoke(contextRequest, invokeError);

    require(contextOutcome.succeeded && contextOutcome.resultType == "session_context",
            "active and candidate context inspection is answered immediately");

    // The distinct operations remain distinct: rebuild is a deferred
    // reconstruction, not equivalent to handoff or creation.
    protocol::InvocationRequest rebuildRequest;

    rebuildRequest.operation = "session.rebuild";

    protocol::Value rebuildArguments = protocol::Value::object();

    rebuildArguments.setMember("sessionId", protocol::Value::text("cap-session"));
    rebuildArguments.setMember("budgetTokens", protocol::Value::integer(12000));
    rebuildArguments.setMember("promote", protocol::Value::boolean(true));

    rebuildRequest.arguments = std::move(rebuildArguments);
    rebuildRequest.correlationId = "cap-2";
    rebuildRequest.emitter = &emitter;

    protocol::InvocationOutcome rebuildOutcome = capability.invoke(rebuildRequest, invokeError);

    require(rebuildOutcome.deferred, "reconstruction is a deferred operation");

    require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("cap-2"); }),
            "the reconstruction settled");

    const protocol::InvocationOutcome* rebuildSettled = emitter.settlement("cap-2");

    require(rebuildSettled != nullptr && rebuildSettled->succeeded &&
            manager.activeContext("cap-session") != nullptr,
            "the reconstructed context became the active context");

    // History retrieval confirms the committed records reach the client-side
    // representation through the ordinary result contract.
    protocol::InvocationRequest historyRequest;

    historyRequest.operation = "session.history";

    protocol::Value historyArguments = protocol::Value::object();

    historyArguments.setMember("sessionId", protocol::Value::text("cap-session"));

    historyRequest.arguments = std::move(historyArguments);
    historyRequest.correlationId = "cap-3";
    historyRequest.emitter = &emitter;

    protocol::InvocationOutcome historyOutcome = capability.invoke(historyRequest, invokeError);

    require(historyOutcome.deferred, "history retrieval is deferred");

    require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("cap-3"); }),
            "the history retrieval settled");

    require(capability.invocationCount() == 5, "every invocation is accounted");

    protocol::InvocationRequest pauseRequest;
    pauseRequest.operation = "session.agent.pause";
    protocol::Value pauseArguments = protocol::Value::object();
    pauseArguments.setMember("sessionId", protocol::Value::text("cap-session"));
    pauseRequest.arguments = std::move(pauseArguments);
    protocol::InvocationOutcome pauseOutcome = capability.invoke(pauseRequest, invokeError);
    require(pauseOutcome.succeeded && pauseOutcome.result.member("paused") != nullptr
            && pauseOutcome.result.member("paused")->isBoolean(),
            "pause is exposed through the session capability");

    protocol::InvocationRequest submitRequest;
    submitRequest.operation = "session.agent.submit";
    protocol::Value submitArguments = protocol::Value::object();
    submitArguments.setMember("sessionId", protocol::Value::text("cap-session"));
    submitArguments.setMember("content", protocol::Value::text("native control test"));
    submitRequest.arguments = std::move(submitArguments);
    protocol::InvocationOutcome submitOutcome = capability.invoke(submitRequest, invokeError);
    require(submitOutcome.succeeded, "user intervention can be submitted while paused");

    protocol::InvocationRequest resumeRequest;
    resumeRequest.operation = "session.agent.resume";
    protocol::Value resumeArguments = protocol::Value::object();
    resumeArguments.setMember("sessionId", protocol::Value::text("cap-session"));
    resumeRequest.arguments = std::move(resumeArguments);
    protocol::InvocationOutcome resumeOutcome = capability.invoke(resumeRequest, invokeError);
    bool resumedPaused = true;
    if (resumeOutcome.result.member("paused") != nullptr)
        resumeOutcome.result.member("paused")->asBoolean(resumedPaused);
    require(resumeOutcome.succeeded && !resumedPaused,
            "resume reopens native agent progression");

    require(capability.invocationCount() == 8, "agent control invocations are accounted");

    // The agent loop admitted for independent execution through the registry
    // settles through its own shutdown state; its terminated execution thread
    // is joined and the instance retired before the fixture settles.
    registry.requestShutdown();
    registry.joinAndRetire();

    dispatcher.close();
    fixture.scope->shutdown();
    cleanup(root);
}

// Chronology over mixed historical and newly created information.
//
// A record committed before originating capture existed keeps no originating
// timestamp: it is ordered by its own recorded timestamp for ordering purposes
// only, and it interleaves with newly captured information by actual generation
// order instead of being pushed behind everything captured. Every newly created
// component captures its own originating timestamp.
void checkHistoricalChronology()
{
    std::cout << "session-historical-chronology\n";

    const std::string root = scratchRoot("chronology");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-chronology", "default", "Chronology", "", "{}",
                                       "test-c1");

    require(runStoreOperation(store, created), "the session was created");

    // A historical record committed before originating capture. It carries an
    // originating timestamp of none and must keep none.
    std::uint64_t legacyHandle = 0;
    database::SubmissionFailure legacyFailure;

    const bool legacy = fixture.scope->submit(
        [](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT INTO session_records (id, session_id, seq, kind, role,"
                    "request_id, parent_id, content, payload, recorded_at, origin_at_ms,"
                    "origin_seq)"
                    " VALUES ('legacy-user-1', 'session-chronology', 1, 'user_message',"
                    " 'user', '', '', 'legacy direction', '{}',"
                    " '2020-01-01T00:00:00Z', 0, 0)",
                    insert, error))
            {
                result.succeeded = false;
                result.message = error.describe();
                return;
            }

            if (!insert.run(error))
            {
                result.succeeded = false;
                result.message = error.describe();
                return;
            }

            result.succeeded = true;
        },
        legacyHandle, legacyFailure);

    require(legacy, "the historical record was submitted");

    database::CompletedOperation legacyRecord;

    require(observeCompletion(*fixture.scope, legacyHandle, legacyRecord),
            "the historical record was observed");

    // A newly created user message captures its originating timestamp.
    auto user = store.appendRecord("session-chronology", "chronology-user-1", recordUserMessage,
                                   "user", "", "", "New direction", "{}", "test-c2");

    require(runStoreOperation(store, user), "the new user message was committed");

    const std::uint64_t userOrigin = committedOriginAt(store, "session-chronology",
                                                       "chronology-user-1");

    require(userOrigin > 0, "the new user message captured its originating timestamp");

    // A newly created tool result captures its originating timestamp.
    auto toolResult = store.recordToolResult("session-chronology", "chronology-invocation-1",
                                             "succeeded", "directory listing", "{}", "test-c3");

    require(runStoreOperation(store, toolResult), "the new tool result was committed");

    const std::uint64_t toolOrigin = committedOriginAt(store, "session-chronology",
                                                      "chronology-invocation-1:result");

    require(toolOrigin > 0, "the new tool result captured its originating timestamp");

    // A resolved outcome whose components carry the originating timestamps NOW
    // captured. The outcome event captures its own originating timestamp.
    InferenceCompletion completion;

    completion.requestId = "req-chronology-1";
    completion.prompt = "New direction";
    completion.provider = "fixture";
    completion.model = "fixture-model";
    completion.succeeded = true;
    completion.text = "Resolved";
    completion.finishReason = "stop";

    TimelineCommit thinking;
    thinking.id = "req-chronology-1:thinking";
    thinking.kind = recordThinking;
    thinking.role = "assistant";
    thinking.content = "Deliberating";
    thinking.payload = "{}";
    thinking.origin.atMs = toolOrigin + 1;
    thinking.origin.seq = 1;
    completion.timeline.push_back(thinking);

    TimelineCommit response;
    response.id = "req-chronology-1:response";
    response.kind = recordAssistantResponse;
    response.role = "assistant";
    response.content = "Resolved";
    response.origin.atMs = toolOrigin + 2;
    response.origin.seq = 2;
    completion.timeline.push_back(response);

    auto committed = store.commitInferenceCompletion("session-chronology", completion,
                                                   "test-c4");

    require(runStoreOperation(store, committed), "the resolved outcome was committed");

    require(committedOriginAt(store, "session-chronology", "req-chronology-1:event") > 0,
            "the outcome event captured its originating timestamp");

    auto history = store.fetchHistory("session-chronology", 0, "", 0, "test-c5");

    require(runStoreOperation(store, history), "the mixed history was retrieved");

    if (history.outcome != nullptr)
    {
        const std::vector<SessionRecord>& records = history.outcome->records;

        require(!records.empty(), "the mixed history contains records");

        // The historical record is ordered first by its own recorded timestamp.
        // Newly captured information never sorts ahead of it.
        require(!records.empty() && records.front().id == "legacy-user-1",
                "the historical record is ordered first by its recorded timestamp");

        // Absence stays absence: no originating metadata is fabricated.
        require(!records.empty() && records.front().originAtMs == 0 &&
                records.front().originSeq == 0,
                "the historical record keeps no fabricated originating metadata");

        // Chronology is generation order, not insertion order.
        const std::size_t userPosition = positionOf(records, "chronology-user-1");
        const std::size_t toolPosition =
            positionOf(records, "chronology-invocation-1:result");
        const std::size_t responsePosition = positionOf(records, "req-chronology-1:response");

        require(userPosition < records.size() && toolPosition < records.size() &&
                responsePosition < records.size(),
                "every newly created record is present in the history");

        require(userPosition < toolPosition && toolPosition < responsePosition,
                "newly created information is ordered by its originating timestamp");

        // The captured originating timestamps survive the commitment unchanged.
        require(committedOriginAt(store, "session-chronology", "chronology-user-1") == userOrigin,
                "the user message originating timestamp survives unchanged");
    }

    fixture.scope->shutdown();
    cleanup(root);
}

// The stated purpose is available in NOW and committed alongside its invocation
// in WAS. An invocation that stated none commits none, so a missing purpose is
// never fabricated, and what was committed stays history regardless of the
// current configuration setting.
void checkPurposePersistence()
{
    std::cout << "session-purpose-persistence\n";

    const std::string root = scratchRoot("purpose");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-purpose", "default", "Purpose", "", "{}",
                                       "test-p1");

    require(runStoreOperation(store, created), "the session was created");

    // NOW carries the stated purpose while the invocation is being assembled.
    NowTracker tracker;

    tracker.beginRequest("session-purpose", "req-purpose-1", "fixture", "fixture-model");

    inference::CanonicalToolCall stated;

    stated.index = 0;
    stated.callId = "call-1";
    stated.functionName = "demo_echo";
    stated.operation = "demo.echo";
    stated.operationResolved = true;
    stated.argumentsParsed = true;
    stated.complete = true;
    stated.purpose = "Read the configuration file";

    tracker.toolSettled("session-purpose", "req-purpose-1", stated);

    const std::optional<SessionNow> evolving = tracker.snapshot("session-purpose");

    require(evolving.has_value() && !evolving->requests.empty()
                && !evolving->requests.front().toolCalls.empty()
                && evolving->requests.front().toolCalls.front().purpose == "Read the configuration file",
            "NOW carries the stated purpose for its tool call");

    InferenceCompletion completion;

    completion.requestId = "req-purpose-1";
    completion.prompt = "Read the configuration";
    completion.provider = "fixture";
    completion.model = "fixture-model";
    completion.succeeded = true;
    completion.text = "The configuration was read";
    completion.finishReason = "stop";

    protocol::Value statedArguments = protocol::Value::object();
    statedArguments.setMember("text", protocol::Value::text("config"));

    protocol::Value otherArguments = protocol::Value::object();
    otherArguments.setMember("path", protocol::Value::text("other"));

    ToolCallCommit committed;

    committed.index = 0;
    committed.callId = "call-1";
    committed.functionName = "demo_echo";
    committed.operation = "demo.echo";
    committed.operationResolved = true;
    committed.arguments = statedArguments.serialize();
    committed.argumentsParsed = true;
    committed.complete = true;
    committed.purpose = "Read the configuration file";

    ToolCallCommit unstated;

    unstated.index = 1;
    unstated.callId = "call-2";
    unstated.functionName = "demo_stat";
    unstated.operation = "demo.stat";
    unstated.operationResolved = true;
    unstated.arguments = otherArguments.serialize();
    unstated.argumentsParsed = true;
    unstated.complete = true;

    completion.toolCalls.push_back(committed);
    completion.toolCalls.push_back(unstated);

    auto submission = store.commitInferenceCompletion("session-purpose", completion, "test-p2");

    require(runStoreOperation(store, submission), "the resolved outcome was committed");

    auto history = store.fetchHistory("session-purpose", 0, "", 0, "test-p3");

    require(runStoreOperation(store, history), "the history was retrieved");

    bool purposeCommitted = false;
    bool purposeFabricated = false;

    if (history.outcome != nullptr)
        for (const SessionRecord& record : history.outcome->records)
        {
            if (record.kind != recordToolInvocation)
                continue;

            json::Document document;
            std::string parseMessage;

            if (!json::Document::parse(record.payload, document, parseMessage) || !document.valid())
                continue;

            const json::Node* indexNode = document.root().member("index");
            std::int64_t index = 0;

            if (indexNode != nullptr)
                indexNode->asInteger(index, parseMessage);

            const json::Node* purpose = document.root().member("purpose");
            std::string text;

            if (index == 0)
                purposeCommitted = purpose != nullptr && purpose->isString()
                    && purpose->asString(text, parseMessage)
                    && text == "Read the configuration file";
            else
                purposeFabricated = purpose != nullptr;
        }

    require(purposeCommitted, "the stated purpose is committed alongside its invocation");
    require(!purposeFabricated, "an invocation that stated no purpose commits none");

    // Context management carries exactly what the record committed.
    auto source = store.fetchContextSource("session-purpose", 0, "test-p4");

    require(runStoreOperation(store, source), "the authoritative source was retrieved");

    ContextBuildResult built = ContextBuilder::build(
        "session-purpose",
        source.outcome != nullptr ? source.outcome->records : std::vector<SessionRecord>(),
        source.outcome != nullptr ? source.outcome->todos : std::vector<TodoRecord>(),
        source.outcome != nullptr ? source.outcome->handoffs : std::vector<HandoffRecord>(),
        ContextSelectionPolicy(), ContextBudget(), false, "");

    require(built.succeeded, "the context was constructed");

    bool statedAvailable = false;

    if (built.succeeded)
        for (const ContextItem& item : built.context.items())
        {
            if (item.kind != recordToolInvocation)
                continue;

            json::Document document;
            std::string parseMessage;

            if (!json::Document::parse(item.payload, document, parseMessage) || !document.valid())
                continue;

            const json::Node* purpose = document.root().member("purpose");
            std::string committedPurpose;

            if (purpose != nullptr && purpose->isString())
                purpose->asString(committedPurpose, parseMessage);

            // Context management carries exactly what its record committed:
            // nothing is invented and nothing is dropped.
            require(item.purpose == committedPurpose,
                    "context management carries the purpose its record committed");

            if (committedPurpose == "Read the configuration file")
                statedAvailable = item.purpose == committedPurpose;
        }

    require(statedAvailable, "the stated purpose is available to context management");

    fixture.scope->shutdown();
    cleanup(root);
}
}


// Mission 11.6: promotion changes the projected inference messages without
// changing WAS. The promoted projection incorporates committed information;
// authoritative history is untouched.
void checkPromotionChangesProjectionWithoutChangingWas()
{
    std::cout << "session-promotion-changes-projection-without-changing-was\n";

    const std::string root = scratchRoot("promotion-projection");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-projection", "default", "Projection", "", "{}",
                                       "test-pp1");

    require(runStoreOperation(store, created), "the session was created");

    auto first = store.appendRecord("session-projection", "first-1", recordUserMessage,
                                    "user", "", "", "First direction", "{}", "test-pp2");

    require(runStoreOperation(store, first), "the first direction was committed");

    StateMachineList machines;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, nullptr, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

    ContextBudget budget;

    budget.configuredBudgetTokens = 12000;

    // The active context is established for the session.
    require(manager.requestConstruction("session-projection", budget, true, nullptr, ""),
            "the promoting construction was requested");

    require(driveUntil(machines, [&manager] { return manager.activeContext("session-projection") != nullptr; }),
            "the active context was constructed for the session");

    const std::shared_ptr<InferenceContext> initial = manager.activeContext("session-projection");

    require(initial != nullptr && initial->revision() > 0,
            "the active context carries an immutable revision");
    require(initial != nullptr && initial->canonicalMessages().size() == 1,
            "the active context projects exactly the one committed direction");

    // Information committed since the active context's construction.
    auto second = store.appendRecord("session-projection", "second-1", recordUserMessage,
                                     "user", "", "", "Second direction", "{}", "test-pp3");

    require(runStoreOperation(store, second), "the second direction was committed");

    // A coherent candidate incorporates the committed information and is
    // reconciled and promoted at a safe inference request boundary.
    require(manager.requestConstruction("session-projection", budget, false, nullptr, ""),
            "the candidate construction was requested");

    require(driveUntil(machines, [&manager] { return manager.candidateContext("session-projection") != nullptr; }),
            "the candidate was constructed");

    std::string message;

    require(manager.promoteCandidate("session-projection", message),
            "the reconciled candidate promotes at the safe boundary");

    const std::shared_ptr<InferenceContext> promoted = manager.activeContext("session-projection");

    require(promoted != nullptr && promoted->revision() > initial->revision(),
            "the promoted projection carries a newer immutable revision");

    require(promoted != nullptr && promoted->canonicalMessages().size() == 2,
            "promotion changes the projected inference messages: the committed direction is now included");

    // WAS is authoritative historical information and remains untouched: the
    // promotion neither rewrites nor erases any committed record.
    auto history = store.fetchHistory("session-projection", 0, "", 0, "test-pp4");

    require(runStoreOperation(store, history) && history.outcome != nullptr,
            "the authoritative history was retrieved");

    if (history.outcome != nullptr)
        require(history.outcome->records.size() == 2,
                "promotion did not change authoritative history: both committed directions remain");

    fixture.scope->shutdown();
    cleanup(root);
}

// The body of one committed tool result. Large enough that a whole committed history
// of the session below cannot be carried by a single native protocol frame.
std::string sustainedResultBody()
{
    return std::string(30000, 'x');
}

// One committed record rendered exactly as the history capability renders it.
protocol::Value committedRecordValue(const SessionRecord& record)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(record.id));
    value.setMember("seq", protocol::Value::integer(record.seq));
    value.setMember("kind", protocol::Value::text(record.kind));
    value.setMember("role", protocol::Value::text(record.role));
    value.setMember("requestId", protocol::Value::text(record.requestId));
    value.setMember("parentId", protocol::Value::text(record.parentId));
    value.setMember("content", protocol::Value::text(record.content));
    value.setMember("payload", protocol::Value::text(record.payload));
    value.setMember("recordedAt", protocol::Value::text(record.recordedAt));

    if (record.originAtMs != 0)
        value.setMember("originAtMs", protocol::Value::integer(static_cast<std::int64_t>(record.originAtMs)));

    if (record.originSeq != 0)
        value.setMember("originSeq", protocol::Value::integer(record.originSeq));

    return value;
}

// Whether one response carrying these records frames into exactly one native
// protocol frame. This is the boundary the affected session crossed.
bool framesAsOneResponse(const std::vector<SessionRecord>& records)
{
    protocol::Value array = protocol::Value::array(std::vector<protocol::Value>());

    for (const SessionRecord& record : records)
        array.push(committedRecordValue(record));

    protocol::Value content = protocol::Value::object();
    content.setMember("records", std::move(array));

    protocol::Message response;
    response.kind = protocol::MessageKind::Result;
    response.hasId = true;
    response.id = "framing-probe";
    response.hasSettlement = true;
    response.succeeded = true;
    response.resultType = "session_history";
    response.content = std::move(content);

    protocol::ProtocolError encodeError;
    const std::string payload = protocol::encodeMessage(response, encodeError);

    if (!encodeError.isNone())
        return false;

    protocol::FrameEncoder encoder(protocol::defaultMaximumFrameBytes);

    std::string frame;
    protocol::ProtocolError frameError;

    return encoder.encode(payload, frame, frameError);
}

void checkHistoryWindowDelivery()
{
    std::cout << "session-history-window-delivery\n";

    const std::string root = scratchRoot("window");

    ChangeDispatcher dispatcher(ChangeDispatcher::defaultPublicationCapacity,
                                ChangeDispatcher::defaultSubscriptionCapacity);

    SessionFixture fixture;

    require(makeFixture(root, &dispatcher, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-windows", "default", "Windowed history delivery",
                                       "A sustained session whose committed history exceeds one frame",
                                       "{}", "test-w1");

    require(runStoreOperation(store, created), "the session was created");

    // A sustained committed history: 200 large tool results, roughly six megabytes of
    // committed content. This is the shape of the history that stopped displaying.
    const int committedCount = 200;
    bool allCommitted = true;

    for (int index = 0; index < committedCount; ++index)
    {
        const std::string number = std::to_string(index);

        auto result = store.appendRecord("session-windows", "result-" + number, recordToolResult,
                                         "tool", "", "invocation-" + number, sustainedResultBody(),
                                         "{}", "test-w2");

        if (!runStoreOperation(store, result))
        {
            allCommitted = false;
            break;
        }
    }

    require(allCommitted, "every committed record was committed");

    // The retrieval boundary itself is sound: the database holds the whole history.
    auto whole = store.fetchHistory("session-windows", 0, "", 0, "test-w3");

    require(runStoreOperation(store, whole), "the unbounded retrieval succeeds in the database");

    require(whole.outcome != nullptr &&
            whole.outcome->records.size() == static_cast<std::size_t>(committedCount),
            "the database holds the whole committed history");

    if (whole.outcome != nullptr)
    {
        // The boundary that failed: one response carrying the whole committed history
        // cannot be framed, so it was never delivered and its correlation was never
        // settled. The refusal is stated here rather than assumed.
        require(!framesAsOneResponse(whole.outcome->records),
                "one response for the whole committed history exceeds the protocol frame bound");
    }

    // The correction: the same committed history retrieved window by window through
    // the ordinary capability contract, so every window frames into one frame.
    StateMachineList machines;
    ThreadedRegistry registry;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, &dispatcher, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    ContextManager& manager = *managerInstance;

    protocol::CapabilityRegistry capabilityRegistry;

    capabilities::NativeSessionCapability capability(machines, storeReadiness, engineScopeName,
                                                     &nowTracker, &manager, &capabilityRegistry, &registry);

    protocol::ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(), &capability,
                                             registrationError),
            "the session capability registers through the universal contract");

    TestEmitter emitter;

    std::int64_t offset = 0;
    std::int64_t retrieved = 0;
    std::int64_t previousOffset = -1;
    bool monotonic = true;
    bool everyWindowFramed = true;
    bool allSettled = true;
    bool completed = false;
    int windowCount = 0;
    bool totalReported = false;
    std::int64_t reportedTotal = -1;

    for (;;)
    {
        protocol::InvocationRequest request;

        request.operation = "session.history";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("sessionId", protocol::Value::text("session-windows"));
        arguments.setMember("offset", protocol::Value::integer(offset));
        arguments.setMember("limit", protocol::Value::integer(256));

        request.arguments = std::move(arguments);

        const std::string correlationId = "hist-" + std::to_string(windowCount + 1);

        request.correlationId = correlationId;
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        if (!driveUntil(machines, [&emitter, correlationId]
                        { return emitter.hasSettlement(correlationId); }))
        {
            allSettled = false;
            break;
        }

        const protocol::InvocationOutcome* settled = emitter.settlement(correlationId);

        if (settled == nullptr || !settled->succeeded || !settled->result.isObject())
        {
            allSettled = false;
            break;
        }

        const protocol::Value& result = settled->result;

        std::int64_t count = 0;
        std::int64_t nextOffset = 0;
        bool complete = false;

        if (result.member("count") == nullptr || !result.member("count")->asInteger(count))
        {
            allSettled = false;
            break;
        }

        if (result.member("nextOffset") == nullptr || !result.member("nextOffset")->asInteger(nextOffset))
        {
            allSettled = false;
            break;
        }

        if (result.member("complete") == nullptr || !result.member("complete")->asBoolean(complete))
        {
            allSettled = false;
            break;
        }

        // The retrieval filter's own reported committed count. A consumer
        // presenting progress states this reported information; it is an actual
        // count observed from the store, never an assumption.
        std::int64_t windowTotal = -1;

        if (result.member("total") != nullptr && result.member("total")->asInteger(windowTotal))
        {
            totalReported = true;
            reportedTotal = windowTotal;
        }

        // Each window is one protocol frame, so the delivered response frames.
        const protocol::Value* records = result.member("records");

        if (records == nullptr || !records->isArray())
        {
            everyWindowFramed = false;
            break;
        }

        std::vector<SessionRecord> windowRecords;

        for (const protocol::Value& element : records->elements())
        {
            SessionRecord record;

            std::string id;
            std::int64_t seq = 0;

            if (element.member("id") != nullptr)
                element.member("id")->asString(id);

            if (element.member("seq") != nullptr)
                element.member("seq")->asInteger(seq);

            record.id = id;
            record.seq = seq;

            windowRecords.push_back(std::move(record));
        }

        if (!framesAsOneResponse(windowRecords))
            everyWindowFramed = false;

        if (previousOffset >= 0 && nextOffset <= previousOffset)
            monotonic = false;

        previousOffset = nextOffset;
        retrieved += count;
        ++windowCount;

        if (complete)
        {
            completed = true;
            break;
        }

        // A window that advances nothing is reported rather than looped over.
        if (count == 0)
            break;

        offset = nextOffset;

        if (windowCount > 64)
            break;
    }

    require(allSettled, "every history window settled through its own execution");
    require(everyWindowFramed, "every history window frames into exactly one protocol frame");
    require(monotonic, "the window offset advances monotonically");
    require(completed, "the windowed retrieval reports the committed history is complete");
    require(retrieved == committedCount,
            "the whole committed history is retrieved window by window, none truncated away");
    require(totalReported && reportedTotal == static_cast<std::int64_t>(committedCount),
            "every history window reports the committed count the retrieval filter matches");

    std::cout << "  windows: " << windowCount << "\n";

    fixture.scope->shutdown();
    cleanup(root);
}

// A window never reorders the committed history and never skips a record: the
// chronological order an unbounded retrieval applies is the order the windows
// present, and every committed record appears exactly once.
void checkHistoryWindowChronology()
{
    std::cout << "session-history-window-chronology\n";

    const std::string root = scratchRoot("window-chronology");

    SessionFixture fixture;

    require(makeFixture(root, nullptr, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto created = store.createSession("session-window-chronology", "default", "Window chronology",
                                       "Chronology preserved across windows", "{}", "test-c1");

    require(runStoreOperation(store, created), "the session was created");

    for (int index = 0; index < 60; ++index)
    {
        const std::string number = std::to_string(index);

        auto invocation = store.appendRecord("session-window-chronology", "invocation-" + number,
                                            recordToolInvocation, "assistant", "req-" + number, "",
                                            "filesystem.read",
                                            "{\"index\":0,\"operation\":\"filesystem.read\"}",
                                            "test-c2");

        if (!runStoreOperation(store, invocation))
        {
            require(false, "the invocation was committed");
            break;
        }

        auto result = store.recordToolResult("session-window-chronology", "invocation-" + number,
                                            "succeeded", "the committed body " + number, "{}",
                                            "test-c3");

        if (!runStoreOperation(store, result))
        {
            require(false, "the result was committed");
            break;
        }
    }

    auto unbounded = store.fetchHistory("session-window-chronology", 0, "", 0, "test-c4");

    require(runStoreOperation(store, unbounded), "the unbounded retrieval succeeded");

    if (unbounded.outcome == nullptr)
    {
        fixture.scope->shutdown();
        cleanup(root);
        return;
    }

    std::vector<std::string> expected;

    for (const SessionRecord& record : unbounded.outcome->records)
        expected.push_back(record.id);

    std::vector<std::string> windowed;
    std::int64_t offset = 0;
    bool complete = false;

    for (int window = 0; window < 32 && !complete; ++window)
    {
        auto fetched = store.fetchHistoryWindow("session-window-chronology", "", 0, offset, 17, "test-c5");

        if (!runStoreOperation(store, fetched))
        {
            require(false, "the window was retrieved");
            break;
        }

        if (fetched.outcome == nullptr)
            break;

        for (const SessionRecord& record : fetched.outcome->records)
            windowed.push_back(record.id);

        complete = fetched.outcome->complete;
        offset = fetched.outcome->nextOffset;
    }

    require(complete, "the last window reports the committed history is complete");

    require(windowed == expected,
            "windows present the committed history in the same order as an unbounded retrieval");

    require(windowed.size() == expected.size(),
            "every committed record appears exactly once across the windows");

    fixture.scope->shutdown();
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 13.3: session-level reasoning budget persistence regression.
// ---------------------------------------------------------------------------

// The setting is owned by the engine session: committed through the existing
// persistence boundary, restored when the session's loop is established, and
// independent per session. Switching sessions, reconnecting and restarting the
// engine all restore what the operator last selected; absence stays absence.
void checkReasoningBudgetPersistence()
{
    std::cout << "session-reasoning-budget-persistence\n";

    const std::string root = scratchRoot("reasoning-budget");

    // First process lifetime: establish a session, set its budget, and let the
    // setting be committed through the capability's persistence boundary.
    {
        SessionFixture fixture;

        require(makeFixture(root, nullptr, fixture), "the session fixture was established");

        StateMachineList machines;
        ThreadedRegistry registry;
        TestBoundaryProbe probe;
        SessionReadinessStore storeReadiness;
        NowTracker nowTracker;

        storeReadiness.publishReady(engineScopeName, fixture.store);

        auto managerInstance = std::make_shared<ContextManager>(machines, nullptr, engineScopeName,
                                                                storeReadiness, &nowTracker, &probe,
                                                                ContextSelectionPolicy());
        machines.admit(managerInstance);

        protocol::CapabilityRegistry capabilityRegistry;

        capabilities::NativeSessionCapability capability(machines, storeReadiness, engineScopeName,
                                                         &nowTracker, managerInstance.get(),
                                                         &capabilityRegistry, &registry);

        protocol::ProtocolError registrationError;

        require(capabilityRegistry.registerLocal("native-engine", capability.declaration(), &capability,
                                                registrationError),
            "the session capability registers through the universal contract");

        TestEmitter emitter;

        protocol::InvocationRequest createRequest;
        createRequest.operation = "session.create";
        protocol::Value arguments = protocol::Value::object();
        arguments.setMember("sessionId", protocol::Value::text("budget-session"));
        arguments.setMember("title", protocol::Value::text("Budget session"));
        createRequest.arguments = std::move(arguments);
        createRequest.correlationId = "budget-create-1";
        createRequest.emitter = &emitter;

        protocol::InvocationOutcome createOutcome = capability.invoke(createRequest, registrationError);

        require(createOutcome.deferred, "the creation is deferred for settlement");
        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("budget-create-1"); }),
            "the creation settled from its own execution");

        // Establishing the session's loop restores its persisted setting; with
        // nothing persisted, the setting stays Auto.
        std::shared_ptr<agent::AgentLoop> loop = capability.ensureAgentLoop("budget-session");

        require(loop != nullptr, "the session's agent loop was established");

        require(!loop->reasoningBudgetTokens().has_value(),
            "an unpersisted setting stays Auto: absence is never invented");

        // Set the ladder rung Ultra (8192) through the capability operation.
        protocol::InvocationRequest settingRequest;
        settingRequest.operation = "session.agent.reasoning_budget";
        protocol::Value settingArguments = protocol::Value::object();
        settingArguments.setMember("sessionId", protocol::Value::text("budget-session"));
        settingArguments.setMember("tokens", protocol::Value::integer(8192));
        settingRequest.arguments = std::move(settingArguments);
        settingRequest.correlationId = "budget-set-1";
        settingRequest.emitter = &emitter;

        protocol::InvocationOutcome settingOutcome = capability.invoke(settingRequest, registrationError);

        require(settingOutcome.succeeded && !settingOutcome.deferred,
            "the setting operation answered immediately");

        const protocol::Value* result = settingOutcome.result.member("reasoningBudgetTokens");

        require(result != nullptr && result->isInteger(),
            "the answer carries the setting the engine holds");

        std::int64_t held = 0;

        require(result != nullptr && result->asInteger(held) && held == 8192,
            "the engine holds the Ultra rung");
        require(loop->reasoningBudgetTokens().has_value() && *loop->reasoningBudgetTokens() == 8192,
            "the loop holds the Ultra rung");

        // The setting is committed through the existing persistence boundary.
        const protocol::Value* persisted = settingOutcome.result.member("reasoningBudgetPersisted");

        bool persistedAccepted = false;

        require(persisted != nullptr && persisted->isBoolean()
                    && persisted->asBoolean(persistedAccepted) && persistedAccepted,
            "the setting's persistence submission was accepted");

        // The durable store carries the value under its own key.
        SessionStore& store = *fixture.store;

        auto stored = store.getSessionMetadata("budget-session", "reasoning_budget_tokens", "test-rb1");

        require(runStoreOperation(store, stored), "the persisted setting was read");
        require(stored.outcome != nullptr && stored.outcome->found
                    && stored.outcome->value == "8192",
            "the store carries the operator's last selection");

        registry.requestShutdown();
        registry.joinAndRetire();

        fixture.scope->shutdown();
    }

    // Second process lifetime: the same physical database. Re-establishing the
    // session's loop restores the persisted setting from the authoritative
    // store; an unestablished second session stays Auto.
    {
        SessionFixture fixture;

        require(makeFixture(root, nullptr, fixture), "the second fixture reopened the database");

        StateMachineList machines;
        ThreadedRegistry registry;
        TestBoundaryProbe probe;
        SessionReadinessStore storeReadiness;
        NowTracker nowTracker;

        storeReadiness.publishReady(engineScopeName, fixture.store);

        auto managerInstance = std::make_shared<ContextManager>(machines, nullptr, engineScopeName,
                                                                storeReadiness, &nowTracker, &probe,
                                                                ContextSelectionPolicy());
        machines.admit(managerInstance);

        protocol::CapabilityRegistry capabilityRegistry;

        capabilities::NativeSessionCapability capability(machines, storeReadiness, engineScopeName,
                                                         &nowTracker, managerInstance.get(),
                                                         &capabilityRegistry, &registry);

        protocol::ProtocolError registrationError;

        require(capabilityRegistry.registerLocal("native-engine", capability.declaration(), &capability,
                                                registrationError),
            "the session capability registers through the universal contract");

        std::shared_ptr<agent::AgentLoop> loop = capability.ensureAgentLoop("budget-session");

        require(loop != nullptr, "the session's agent loop was re-established");

        // The restore is asynchronous through the persistence boundary: drive
        // the machines until the loop holds the persisted value.
        require(driveUntil(machines, [loop] { return loop->reasoningBudgetTokens().has_value(); }),
            "the persisted setting was restored onto the re-established loop");

        require(loop->reasoningBudgetTokens().has_value() && *loop->reasoningBudgetTokens() == 8192,
            "the restored setting is the operator's last selection (Ultra)");

        // A different session is independent: its setting stays Auto.
        std::shared_ptr<agent::AgentLoop> other = capability.ensureAgentLoop("other-session");

        require(other != nullptr, "the second session's loop was established");
        require(!other->reasoningBudgetTokens().has_value(),
            "another session's setting stays Auto: settings are independent");

        registry.requestShutdown();
        registry.joinAndRetire();

        fixture.scope->shutdown();
    }

    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 13.3 regression: originating-session defaulting for session-scoped
// model operations.
// ---------------------------------------------------------------------------

// The originating session is the default target: a model-originated invocation
// carries the session identity through the serving request authoritatively, so
// TODO creation, updates and retrieval default to that session and the rename
// acts on it. An explicit identity continues to support intentional
// cross-session operations, and creation establishes a separate, independent
// session. TODO changes are published through the existing committed-change
// boundary.
void checkOriginSessionDefaulting()
{
    std::cout << "session-origin-defaulting\n";

    const std::string root = scratchRoot("origin-defaulting");

    ChangeDispatcher dispatcher(ChangeDispatcher::defaultPublicationCapacity,
                                ChangeDispatcher::defaultSubscriptionCapacity);

    SessionFixture fixture;

    require(makeFixture(root, &dispatcher, fixture), "the session fixture was established");

    SessionStore& store = *fixture.store;

    auto originCreated = store.createSession("origin-session", "default", "Origin", "", "{}",
                                             "test-origin-1");

    require(runStoreOperation(store, originCreated), "the originating session was created");

    auto otherCreated = store.createSession("other-session", "default", "Other", "", "{}",
                                            "test-origin-2");

    require(runStoreOperation(store, otherCreated), "the explicit target session was created");

    // A consumer of the TODO change indications: TODO mutations are published
    // through the existing committed-change boundary.
    SubscriptionInterest interest;
    interest.scopeName = engineScopeName;
    interest.categories = { "session_todos" };

    std::string subscriptionMessage;

    const SubscriptionId todoWatch = dispatcher.subscribe("todo-watch", interest, 16,
                                                           subscriptionMessage);

    require(todoWatch != subscriptionIdNone,
            "the TODO-change consumer registered through the existing infrastructure");

    StateMachineList machines;
    ThreadedRegistry registry;
    TestBoundaryProbe probe;
    SessionReadinessStore storeReadiness;
    NowTracker nowTracker;

    storeReadiness.publishReady(engineScopeName, fixture.store);

    auto managerInstance = std::make_shared<ContextManager>(machines, &dispatcher, engineScopeName,
                                                            storeReadiness, &nowTracker, &probe,
                                                            ContextSelectionPolicy());

    machines.admit(managerInstance);

    protocol::CapabilityRegistry capabilityRegistry;

    capabilities::NativeSessionCapability capability(machines, storeReadiness, engineScopeName,
                                                    &nowTracker, managerInstance.get(),
                                                    &capabilityRegistry, &registry);

    protocol::ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(), &capability,
                                            registrationError),
            "the session capability registers through the universal contract");

    TestEmitter emitter;

    // The model-originated TODO creation: no sessionId argument. The serving
    // request carries the originating session identity authoritatively, so the
    // TODO belongs to that session.
    {
        protocol::InvocationRequest request;

        request.operation = "session.todo.add";
        request.sessionId = "origin-session";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("todoId", protocol::Value::text("todo-1"));
        arguments.setMember("title", protocol::Value::text("Track the work"));

        request.arguments = std::move(arguments);
        request.correlationId = "origin-add-1";
        request.emitter = &emitter;

        protocol::InvocationOutcome outcome = capability.invoke(request, registrationError);

        require(outcome.deferred, "the model-originated TODO creation is deferred");

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-add-1"); }),
                "the TODO creation settled from its own execution");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-add-1");

        require(settled != nullptr && settled->succeeded,
                "the model-originated TODO creation succeeded");
    }

    // The authoritative store: the TODO belongs to the originating session and
    // to no other session.
    {
        auto originTodos = store.listTodos("origin-session", "test-origin-3");

        require(runStoreOperation(store, originTodos), "the originating session's TODOs were read");
        require(originTodos.outcome != nullptr && originTodos.outcome->todos.size() == 1,
                "the model-originated TODO belongs to the originating session");

        auto otherTodos = store.listTodos("other-session", "test-origin-4");

        require(runStoreOperation(store, otherTodos), "the other session's TODOs were read");
        require(otherTodos.outcome != nullptr && otherTodos.outcome->todos.empty(),
                "no TODO was associated with the other session");
    }

    // The model-originated TODO update: no sessionId argument; the update acts
    // on the originating session's TODO.
    {
        protocol::InvocationRequest request;

        request.operation = "session.todo.update";
        request.sessionId = "origin-session";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("todoId", protocol::Value::text("todo-1"));
        arguments.setMember("status", protocol::Value::text("completed"));

        request.arguments = std::move(arguments);
        request.correlationId = "origin-update-1";
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-update-1"); }),
                "the model-originated TODO update settled");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-update-1");

        require(settled != nullptr && settled->succeeded,
                "the model-originated TODO update succeeded");

        auto originTodos = store.listTodos("origin-session", "test-origin-5");

        require(runStoreOperation(store, originTodos), "the originating session's TODOs were re-read");
        require(originTodos.outcome != nullptr && !originTodos.outcome->todos.empty() &&
                    originTodos.outcome->todos.front().status == "completed",
                "the originating session's TODO reached completed in the authoritative records");
    }

    // The model-originated TODO retrieval defaults to the originating session.
    {
        protocol::InvocationRequest request;

        request.operation = "session.todo.list";
        request.sessionId = "origin-session";
        request.correlationId = "origin-list-1";
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-list-1"); }),
                "the model-originated TODO retrieval settled");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-list-1");

        std::int64_t count = -1;

        require(settled != nullptr && settled->succeeded &&
                    settled->result.member("count") != nullptr &&
                    settled->result.member("count")->asInteger(count) && count == 1,
                "the model-originated TODO retrieval reports the originating session's TODOs");
    }

    // The rename of the current session: no sessionId argument; the rename acts
    // on the originating session and never creates another session.
    {
        protocol::InvocationRequest request;

        request.operation = "session.rename";
        request.sessionId = "origin-session";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("title", protocol::Value::text("Renamed originating session"));

        request.arguments = std::move(arguments);
        request.correlationId = "origin-rename-1";
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-rename-1"); }),
                "the rename settled from its own execution");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-rename-1");

        require(settled != nullptr && settled->succeeded,
                "the rename of the current session succeeded");

        auto origin = store.getSession("origin-session", "test-origin-6");

        require(runStoreOperation(store, origin), "the originating session was read back");
        require(origin.outcome != nullptr && origin.outcome->found &&
                    origin.outcome->session.title == "Renamed originating session",
                "the rename changed the title of the existing originating session");

        auto other = store.getSession("other-session", "test-origin-7");

        require(runStoreOperation(store, other), "the other session was read back");
        require(other.outcome != nullptr && other.outcome->session.title == "Other",
                "the rename never touched another session");
    }

    // An explicit identity continues to support an intentional cross-session
    // operation: the TODO lands in the explicitly named session, not the
    // originating one.
    {
        protocol::InvocationRequest request;

        request.operation = "session.todo.add";
        request.sessionId = "origin-session";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("sessionId", protocol::Value::text("other-session"));
        arguments.setMember("todoId", protocol::Value::text("todo-cross"));
        arguments.setMember("title", protocol::Value::text("Cross-session task"));

        request.arguments = std::move(arguments);
        request.correlationId = "origin-cross-1";
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-cross-1"); }),
                "the explicit cross-session TODO creation settled");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-cross-1");

        require(settled != nullptr && settled->succeeded,
                "the explicit cross-session TODO creation succeeded");

        auto otherTodos = store.listTodos("other-session", "test-origin-8");

        require(runStoreOperation(store, otherTodos), "the explicitly named session's TODOs were read");
        require(otherTodos.outcome != nullptr && otherTodos.outcome->todos.size() == 1 &&
                    otherTodos.outcome->todos.front().id == "todo-cross",
                "the explicit identity targeted the other session intentionally");

        auto originTodos = store.listTodos("origin-session", "test-origin-9");

        require(runStoreOperation(store, originTodos), "the originating session's TODOs were re-read");
        require(originTodos.outcome != nullptr && originTodos.outcome->todos.size() == 1,
                "the cross-session TODO never leaked into the originating session");
    }

    // Creation establishes a separate, independent session: it never defaults to
    // the originating session.
    {
        protocol::InvocationRequest request;

        request.operation = "session.create";
        request.sessionId = "origin-session";

        protocol::Value arguments = protocol::Value::object();

        arguments.setMember("title", protocol::Value::text("Separate independent session"));

        request.arguments = std::move(arguments);
        request.correlationId = "origin-create-1";
        request.emitter = &emitter;

        capability.invoke(request, registrationError);

        require(driveUntil(machines, [&emitter] { return emitter.hasSettlement("origin-create-1"); }),
                "the separate session creation settled");

        const protocol::InvocationOutcome* settled = emitter.settlement("origin-create-1");

        require(settled != nullptr && settled->succeeded,
                "the separate session creation succeeded");

        if (settled != nullptr && settled->succeeded && settled->result.isObject())
        {
            std::string identity;
            bool alreadyExisted = true;

            require(settled->result.member("id") != nullptr &&
                        settled->result.member("id")->asString(identity) &&
                        identity != "origin-session" && identity != "other-session",
                    "creation established a separate identity, never the originating session");

            require(settled->result.member("alreadyExisted") != nullptr &&
                        settled->result.member("alreadyExisted")->asBoolean(alreadyExisted) &&
                        !alreadyExisted,
                    "the separate session was newly established, not an existing one");
        }
    }

    // An agent operation without an identity argument targets the originating
    // session: the observational status reports that session's state truthfully.
    {
        protocol::InvocationRequest request;

        request.operation = "session.agent.status";
        request.sessionId = "origin-session";

        protocol::InvocationOutcome outcome = capability.invoke(request, registrationError);

        require(outcome.succeeded && outcome.result.isObject() &&
                    outcome.result.member("sessionId") != nullptr &&
                    outcome.result.member("sessionId")->isString(),
                "the agent status observation defaulted to the originating session");

        std::string reported;

        if (outcome.result.member("sessionId") != nullptr)
            outcome.result.member("sessionId")->asString(reported);

        require(reported == "origin-session",
                "the agent status observation reports the originating session identity");
    }

    // TODO changes were published through the existing committed-change
    // boundary: the interested consumer observes the inserted and updated
    // indications. Publication precedes the completion record, so the settled
    // invocations above have already published.
    {
        dispatcher.drainBounded();

        std::vector<ChangeNotification> indications;

        const bool observed = dispatcher.takeNotifications(todoWatch, indications, 16);

        require(observed && !indications.empty(),
                "the TODO changes were published to the interested consumer");

        bool sawInsert = false;
        bool sawUpdate = false;

        for (const ChangeNotification& indication : indications)
        {
            if (indication.category == "session_todos" &&
                indication.nature == ChangeNature::Inserted)
                sawInsert = true;

            if (indication.category == "session_todos" &&
                indication.nature == ChangeNature::Updated)
                sawUpdate = true;
        }

        require(sawInsert, "the TODO creation was published as an inserted change");
        require(sawUpdate, "the TODO update was published as an updated change");
    }

    registry.requestShutdown();
    registry.joinAndRetire();

    fixture.scope->shutdown();
    cleanup(root);
}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: session_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "session-create-and-list") checkCreateAndList();
    else if (check == "session-record-commit-once") checkRecordCommitOnce();
    else if (check == "session-inference-commit-once") checkInferenceCommitOnce();
    else if (check == "session-rejected-tool-call-evidence") checkRejectedToolCallEvidence();
    else if (check == "session-truthful-outcomes") checkTruthfulOutcomes();
    else if (check == "session-unresolved-tool-relationships") checkUnresolvedToolRelationships();
    else if (check == "session-history-after-filtering") checkHistoryAfterFiltering();
    else if (check == "session-large-history-shrinkage") checkLargeHistoryShrinkage();
    else if (check == "session-history-window-delivery") checkHistoryWindowDelivery();
    else if (check == "session-history-window-chronology") checkHistoryWindowChronology();
    else if (check == "session-budget-and-headroom") checkBudgetAndHeadroom();
    else if (check == "session-essential-fit-failure") checkEssentialFitFailure();
    else if (check == "session-active-candidate-coexistence") checkActiveCandidateCoexistence();
    else if (check == "session-candidate-reconciliation-before-promotion") checkCandidateReconciliationBeforePromotion();
    else if (check == "session-promotion-safe-boundary") checkPromotionSafeBoundary();
    else if (check == "session-promotion-changes-projection-without-changing-was") checkPromotionChangesProjectionWithoutChangingWas();
    else if (check == "session-compaction-economics") checkCompactionEconomics();
    else if (check == "session-handoff-preserves-session") checkHandoffPreservesSession();
    else if (check == "session-handoff-pending-execution-identities") checkHandoffPendingExecutionIdentities();
    else if (check == "session-repetition-detection") checkRepetitionDetection();
    else if (check == "session-todos") checkTodos();
    else if (check == "session-now-observability") checkNowObservability();
    else if (check == "session-now-origin-timestamps") checkNowOriginTimestamps();
    else if (check == "session-restart-recovery") checkRestartRecovery();
    else if (check == "session-independent-progression") checkIndependentProgression();
    else if (check == "session-graceful-shutdown") checkGracefulShutdown();
    else if (check == "session-capability-invoke") checkCapabilityInvoke();
    else if (check == "session-historical-chronology") checkHistoricalChronology();
    else if (check == "session-purpose-persistence") checkPurposePersistence();
    else if (check == "session-reasoning-budget-persistence") checkReasoningBudgetPersistence();
    else if (check == "session-origin-defaulting") checkOriginSessionDefaulting();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << failures << " check(s) failed\n";
        return 1;
    }

    std::cout << "all checks passed\n";
    return 0;
}