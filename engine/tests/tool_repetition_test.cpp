//
// Focused native verification for the tool repetition intervention.
//
// Every check runs the actual production interfaces: the SessionStore's single
// bounded retrieval over the existing session database, the deterministic
// admission decision, the real ToolWorker state machine through the real
// native filesystem capability, and the real Mission Commander observation.
// The guard is consulted at the common tool-dispatch admission boundary, so
// native and remotely supplied capabilities are covered identically; the
// remote path is exercised through the registry's own remote router.
//
// The corrective warning is committed truthfully as the refused invocation's
// correlated result through the existing persistence boundary; it is never an
// executed tool result, so it never counts toward a later repetition. No
// separate repetition-history database, no duplicated in-memory history, no
// continuously running detector and no repetition logic in AgentLoop exists.
//
// Every database lives in an isolated scratch directory created by the test
// itself; no production database, provider configuration or credential is
// touched.
//

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>
#include <unistd.h>

#include "moriarty/engine/agent_loop.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/json.h"
#include "moriarty/engine/mission_commander.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/threaded_registry.h"
#include "moriarty/engine/tool_repetition.h"
#include "moriarty/engine/tool_workers.h"

using namespace moriarty::engine;
using namespace moriarty::engine::database;
using namespace moriarty::engine::session;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::workers;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::queue;
using namespace moriarty::engine::agent;
using namespace moriarty::engine::commander;
using namespace moriarty::engine::sqlite;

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

std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-tool-repetition-test-" + checkName + "-" + std::to_string(getpid());
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

// The isolated store: an actual SQLite database in the scratch directory with
// the versioned schema and the additive session schema, exactly as production
// establishes it.
struct StoreFixture
{
    std::shared_ptr<DatabaseScope> scope;
    std::shared_ptr<SessionStore> store;
    std::uint64_t observationCounter = 0;

    bool assemble(const std::string& root, const std::string& scopeName)
    {
        std::filesystem::create_directories(root);

        const std::string path = (std::filesystem::path(root) / (scopeName + ".db")).string();

        scope = std::make_shared<DatabaseScope>(scopeName, path, ConnectionSettings(), 64, nullptr);

        std::uint64_t handleId = 0;
        SubmissionFailure failure;

        const bool submitted = scope->submit(
            [path](Connection& connection, OperationResult& result)
            {
                ErrorInfo error;

                if (!connection.open(path, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!connection.applySettings(ConnectionSettings(), error))
                {
                    result.message = error.describe();
                    return;
                }

                SchemaOutcome schema;

                if (!initializeSchema(connection, demonstrationSchemaVersion, schema))
                {
                    result.message = schema.message;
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
            handleId, failure, "fixture-schema");

        if (!submitted)
            return false;

        if (!waitCompleted("fixture-schema", handleId, 10000))
            return false;

        store = std::make_shared<SessionStore>(scope, nullptr);

        return true;
    }

    bool waitCompleted(const std::string& owner, std::uint64_t handleId, int timeoutMs)
    {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == handleId)
                return record.status == OperationStatus::Succeeded;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        return false;
    }

    bool createSession(const std::string& sessionId)
    {
        const std::string owner = "test-create-" + std::to_string(++observationCounter);
        auto submitted = store->createSession(sessionId, "rep-test", sessionId, std::string(), "{}", owner);

        return submitted.submitted() && waitCompleted(owner, submitted.handle, 10000);
    }

    // One committed tool invocation, exactly as an inference commitment writes
    // it: the effective operation and the committed argument object.
    bool commitInvocation(const std::string& sessionId, const std::string& recordId,
                          const std::string& callId, const std::string& functionName,
                          const std::string& operation, const Value& arguments)
    {
        Value payload = Value::object();
        payload.setMember("index", Value::integer(0));
        payload.setMember("callId", Value::text(callId));
        payload.setMember("functionName", Value::text(functionName));
        payload.setMember("operation", Value::text(operation));
        payload.setMember("operationResolved", Value::boolean(true));
        payload.setMember("receiver", Value::text(""));
        payload.setMember("arguments", arguments);
        payload.setMember("argumentsParsed", Value::boolean(true));
        payload.setMember("complete", Value::boolean(true));
        payload.setMember("problem", Value::text(""));

        const std::string owner = "test-invocation-" + std::to_string(++observationCounter);
        auto submitted = store->appendRecord(sessionId, recordId, recordToolInvocation, "assistant",
                                             std::string(), std::string(), functionName,
                                             payload.serialize(), owner);

        return submitted.submitted() && waitCompleted(owner, submitted.handle, 10000);
    }

    // One committed tool result correlated to its invocation through the
    // authoritative correlation identity.
    bool commitResult(const std::string& sessionId, const std::string& invocationRecordId,
                      const std::string& status, const std::string& content,
                      const std::string& metadataPayload)
    {
        const std::string owner = "test-result-" + std::to_string(++observationCounter);
        auto submitted = store->recordToolResult(sessionId, invocationRecordId, status, content,
                                                metadataPayload, owner);

        return submitted.submitted() && waitCompleted(owner, submitted.handle, 10000);
    }

    std::vector<RecentExecution> recentExecutions(const std::string& sessionId)
    {
        const std::string owner = "test-recent-" + std::to_string(++observationCounter);
        auto submitted = store->fetchRecentExecutions(sessionId, repetitionThreshold, owner);

        if (!submitted.submitted() || !waitCompleted(owner, submitted.handle, 10000))
            return {};

        return submitted.outcome->executions;
    }
};

Value readArguments(const std::string& path)
{
    Value arguments = Value::object();
    arguments.setMember("path", Value::text(path));
    return arguments;
}

}

// ---------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------

void checkAdmissionQuery()
{
    std::cout << "repetition-admission-query\n";

    const std::string root = scratchRoot("admission-query");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-admission"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-admission"))
        return;

    require(fixture.createSession("rep-query"), "the session was created");

    const std::string path = root + "/note.txt";
    {
        std::ofstream file(path);
        file << "hello from the agent";
    }

    // Three equivalent invocations with three equivalent committed results.
    require(fixture.commitInvocation("rep-query", "inv-1", "call-1", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the first invocation was committed");
    require(fixture.commitResult("rep-query", "inv-1", "succeeded", "hello from the agent", "{}"),
            "the first result was committed");
    require(fixture.commitInvocation("rep-query", "inv-2", "call-2", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the second invocation was committed");
    require(fixture.commitResult("rep-query", "inv-2", "succeeded", "hello from the agent", "{}"),
            "the second result was committed");
    require(fixture.commitInvocation("rep-query", "inv-3", "call-3", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the third invocation was committed");
    require(fixture.commitResult("rep-query", "inv-3", "succeeded", "hello from the agent", "{}"),
            "the third result was committed");

    const std::vector<RecentExecution> recent = fixture.recentExecutions("rep-query");

    require(recent.size() == 3, "the bounded retrieval returned the last three actual executions");
    require(recent.size() == 3 && recent[0].seq < recent[1].seq && recent[1].seq < recent[2].seq,
            "the executions are returned in chronological order");
    require(recent.size() == 3 && recent[0].invocationId == "inv-1" && recent[2].invocationId == "inv-3",
            "each execution carries its invocation identity");
    require(recent.size() == 3 && recent[0].operation == "filesystem.read",
            "the effective operation was read from the committed invocation payload");
    require(recent.size() == 3 && recent[0].status == "succeeded" && recent[0].content == "hello from the agent",
            "the truthful result status and content were read from the correlated result");
    require(recent.size() == 3 && recent[0].resultId == "inv-1:result",
            "the result identity preserves the invocation correlation");

    const RepetitionDecision decision = ToolRepetitionGuard::decide(
        "filesystem.read", readArguments(path), recent);

    require(decision.intercepted, "the fourth equivalent invocation would be intercepted");
    require(decision.repetitionCount == 3, "the repetition count is the observed consecutive count");
    require(decision.precedingInvocationIds.size() == 3 &&
            decision.precedingInvocationIds[0] == "inv-1" &&
            decision.precedingInvocationIds[2] == "inv-3",
            "the preceding equivalent results are referenced");
    require(!decision.reason.empty(), "the intervention reason is reported");

    // A different operation or different arguments does not match.
    require(!ToolRepetitionGuard::decide("filesystem.write", readArguments(path), recent).intercepted,
            "a different operation does not match the sequence");
    require(!ToolRepetitionGuard::decide("filesystem.read", readArguments(root + "/other.txt"), recent).intercepted,
            "changed arguments interrupt the matching sequence");

    // Fewer than three observed executions never intercept.
    require(!ToolRepetitionGuard::decide("filesystem.read", readArguments(path),
                                         std::vector<RecentExecution>(recent.begin(), recent.end() - 1)).intercepted,
            "fewer than three executions never intercept");

    cleanup(root);
}

void checkInterleavedNotTriggered()
{
    std::cout << "repetition-interleaved-not-triggered\n";

    const std::string root = scratchRoot("interleaved");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-interleaved"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-interleaved"))
        return;

    require(fixture.createSession("rep-interleave"), "the session was created");

    const std::string notePath = root + "/note.txt";
    const std::string otherPath = root + "/other.txt";

    // A matching run interrupted by an unrelated execution: the last three
    // executions overall are not three consecutive matching ones.
    require(fixture.commitInvocation("rep-interleave", "inv-a", "call-a", "filesystem_read",
                                     "filesystem.read", readArguments(notePath)),
            "the first matching invocation was committed");
    require(fixture.commitResult("rep-interleave", "inv-a", "succeeded", "note content", "{}"),
            "its result was committed");
    require(fixture.commitInvocation("rep-interleave", "inv-b", "call-b", "filesystem_read",
                                     "filesystem.read", readArguments(otherPath)),
            "the unrelated execution was committed");
    require(fixture.commitResult("rep-interleave", "inv-b", "succeeded", "other content", "{}"),
            "its result was committed");
    require(fixture.commitInvocation("rep-interleave", "inv-c", "call-c", "filesystem_read",
                                     "filesystem.read", readArguments(notePath)),
            "the second matching invocation was committed");
    require(fixture.commitResult("rep-interleave", "inv-c", "succeeded", "note content", "{}"),
            "its result was committed");
    require(fixture.commitInvocation("rep-interleave", "inv-d", "call-d", "filesystem_read",
                                     "filesystem.read", readArguments(notePath)),
            "the third matching invocation was committed");
    require(fixture.commitResult("rep-interleave", "inv-d", "succeeded", "note content", "{}"),
            "its result was committed");

    const std::vector<RecentExecution> recent = fixture.recentExecutions("rep-interleave");

    require(recent.size() == 3, "the last three executions overall were selected before any filtering");
    require(recent.size() == 3 && recent[0].invocationId == "inv-b",
            "the unrelated execution is among the selected last three");

    const RepetitionDecision decision = ToolRepetitionGuard::decide(
        "filesystem.read", readArguments(notePath), recent);

    require(!decision.intercepted,
            "three matching operations separated by an unrelated execution do not trigger the guard");

    cleanup(root);
}

void checkChangedResultPreventsInterception()
{
    std::cout << "repetition-changed-result-prevents-interception\n";

    const std::string root = scratchRoot("changed-result");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-changed-result"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-changed-result"))
        return;

    require(fixture.createSession("rep-changed"), "the session was created");

    const std::string path = root + "/note.txt";

    require(fixture.commitInvocation("rep-changed", "inv-1", "call-1", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the first invocation was committed");
    require(fixture.commitResult("rep-changed", "inv-1", "succeeded", "first content", "{}"),
            "its result was committed");
    require(fixture.commitInvocation("rep-changed", "inv-2", "call-2", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the second invocation was committed");
    require(fixture.commitResult("rep-changed", "inv-2", "succeeded", "first content", "{}"),
            "its result was committed");
    require(fixture.commitInvocation("rep-changed", "inv-3", "call-3", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the third invocation was committed");
    // A genuinely changed result interrupts the matching sequence.
    require(fixture.commitResult("rep-changed", "inv-3", "succeeded", "changed content", "{}"),
            "its result was committed with changed content");

    const std::vector<RecentExecution> recent = fixture.recentExecutions("rep-changed");

    require(recent.size() == 3, "the last three executions were retrieved");

    const RepetitionDecision decision = ToolRepetitionGuard::decide(
        "filesystem.read", readArguments(path), recent);

    require(!decision.intercepted,
            "genuinely changed results prevent inappropriate interception");

    cleanup(root);
}

void checkSessionIsolation()
{
    std::cout << "repetition-session-isolation\n";

    const std::string root = scratchRoot("isolation");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-isolation"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-isolation"))
        return;

    require(fixture.createSession("rep-session-x"), "session X was created");
    require(fixture.createSession("rep-session-y"), "session Y was created");

    const std::string path = root + "/note.txt";

    for (int index = 1; index <= 3; ++index)
    {
        const std::string invocationId = "inv-x-" + std::to_string(index);

        require(fixture.commitInvocation("rep-session-x", invocationId, "call-x-" + std::to_string(index),
                                         "filesystem_read", "filesystem.read", readArguments(path)),
                "session X invocation " + std::to_string(index) + " was committed");
        require(fixture.commitResult("rep-session-x", invocationId, "succeeded", "x content", "{}"),
                "session X result " + std::to_string(index) + " was committed");
    }

    const std::vector<RecentExecution> recentX = fixture.recentExecutions("rep-session-x");
    const std::vector<RecentExecution> recentY = fixture.recentExecutions("rep-session-y");

    require(recentX.size() == 3, "session X's executions are observed");
    require(recentY.empty(), "session Y observes no executions: repetition state does not leak between sessions");

    const RepetitionDecision decisionY = ToolRepetitionGuard::decide(
        "filesystem.read", readArguments(path), recentY);

    require(!decisionY.intercepted, "session Y is not intercepted by session X's history");

    // Session Y's own equivalent executions establish its own sequence.

    for (int index = 1; index <= 3; ++index)
    {
        const std::string invocationId = "inv-y-" + std::to_string(index);

        require(fixture.commitInvocation("rep-session-y", invocationId, "call-y-" + std::to_string(index),
                                         "filesystem_read", "filesystem.read", readArguments(path)),
                "session Y invocation " + std::to_string(index) + " was committed");
        require(fixture.commitResult("rep-session-y", invocationId, "succeeded", "y content", "{}"),
                "session Y result " + std::to_string(index) + " was committed");
    }

    const std::vector<RecentExecution> recentYAfter = fixture.recentExecutions("rep-session-y");

    require(recentYAfter.size() == 3, "session Y observes its own three executions");
    require(ToolRepetitionGuard::decide("filesystem.read", readArguments(path), recentYAfter).intercepted,
            "session Y's own equivalent sequence is intercepted independently");

    cleanup(root);
}

void checkRefusedResultIsNotAnExecution()
{
    std::cout << "repetition-refused-result-is-not-an-execution\n";

    const std::string root = scratchRoot("refused");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-refused"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-refused"))
        return;

    require(fixture.createSession("rep-refused"), "the session was created");

    const std::string path = root + "/note.txt";

    for (int index = 1; index <= 3; ++index)
    {
        const std::string invocationId = "inv-" + std::to_string(index);

        require(fixture.commitInvocation("rep-refused", invocationId, "call-" + std::to_string(index),
                                         "filesystem_read", "filesystem.read", readArguments(path)),
                "invocation " + std::to_string(index) + " was committed");
        require(fixture.commitResult("rep-refused", invocationId, "succeeded", "hello from the agent", "{}"),
                "result " + std::to_string(index) + " was committed");
    }

    // The fourth equivalent invocation is refused before execution: its
    // corrective response is committed truthfully, correlated to the
    // invocation, and never counted as an executed tool result.
    require(fixture.commitInvocation("rep-refused", "inv-4", "call-4", "filesystem_read",
                                     "filesystem.read", readArguments(path)),
            "the refused invocation was committed");
    require(fixture.commitResult("rep-refused", "inv-4", "refused", repetitionWarning,
                                 "{\"intervention\":\"tool-repetition-refused\"}"),
            "the corrective response was committed truthfully and correlated");

    const std::vector<RecentExecution> recent = fixture.recentExecutions("rep-refused");

    require(recent.size() == 3, "the corrective record is not mistaken for an executed tool result");
    require(ToolRepetitionGuard::decide("filesystem.read", readArguments(path), recent).intercepted,
            "a retry of the equivalent invocation is still intercepted");

    // The corrective record stands in the committed history with its
    // correlation intact.
    const std::string owner = "test-history-" + std::to_string(++fixture.observationCounter);
    auto history = fixture.store->fetchHistory("rep-refused", 0, recordToolResult, 16, owner);

    bool foundRefused = false;
    bool warningPresent = false;

    if (history.submitted() && fixture.waitCompleted(owner, history.handle, 10000) && history.outcome != nullptr)
    {
        for (const SessionRecord& record : history.outcome->records)
        {
            if (record.id == "inv-4:result" && record.parentId == "inv-4")
                foundRefused = true;

            if (record.content == repetitionWarning)
                warningPresent = true;
        }
    }

    require(foundRefused, "the corrective result is committed correlated to its invocation");
    require(warningPresent, "the corrective warning stands in the committed history");

    cleanup(root);
}

void checkWorkerNative()
{
    std::cout << "repetition-worker-native\n";

    const std::string root = scratchRoot("worker-native");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-worker"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-worker"))
        return;

    require(fixture.createSession("rep-worker-session"), "the session was created");

    const std::string path = root + "/note.txt";
    {
        std::ofstream file(path);
        file << "hello from the agent";
    }

    StateMachineList machines;
    ThreadedRegistry workers;

    NativeCapabilitySettings capabilitySettings;
    capabilitySettings.baseDirectory = root;

    auto filesystem = std::make_unique<NativeFilesystemCapability>(machines, capabilitySettings);

    CapabilityRegistry capabilities;
    ProtocolError registrationError;

    require(capabilities.registerLocal("native-engine", filesystem->declaration(), filesystem.get(),
                                       registrationError),
            "the native filesystem capability was registered");

    // The Mission Commander of the session: it observes and records the
    // intervention occurrence; no supervisory decision is established in
    // response.
    OutgoingInferenceQueue queue;
    AgentLoopSettings loopSettings;

    auto loop = std::make_shared<AgentLoop>(workers, loopSettings, "rep-worker-session",
                                            fixture.store, &capabilities, &queue, nullptr, nullptr, nullptr);

    std::vector<std::string> publishedOccurrences;

    auto commander = std::make_shared<MissionCommander>(
        "rep-worker-session", fixture.store, MissionCommanderSettings(), loop, &queue,
        nullptr, nullptr,
        [&publishedOccurrences](const protocol::Value& content)
        {
            publishedOccurrences.push_back(content.serialize());
        });

    MissionCommanderRegistry commanderRegistry;
    commanderRegistry.publish("rep-worker-session", commander);

    ToolRepetitionGuard guard(&commanderRegistry);

    for (int index = 1; index <= 3; ++index)
        require(fixture.commitInvocation("rep-worker-session", "inv-" + std::to_string(index),
                                         "call-" + std::to_string(index), "filesystem_read",
                                         "filesystem.read", readArguments(path)),
                "invocation " + std::to_string(index) + " was committed");

    // Three equivalent invocations execute through the real capability and
    // return equivalent results.
    for (int index = 1; index <= 3; ++index)
    {
        auto worker = std::make_shared<ToolWorker>(
            "rep-worker-session", "inv-" + std::to_string(index), "filesystem.read",
            "filesystem_read", "call-" + std::to_string(index), readArguments(path),
            &capabilities, fixture.store, &guard);

        workers.registerThread("tool-worker-rep-" + std::to_string(index), worker);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
        bool finished = false;

        while (std::chrono::steady_clock::now() < deadline)
        {
            machines.processOnce();

            if (static_cast<StateValue>(worker->currentState()) == system::FINISHED)
            {
                finished = true;
                break;
            }

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }

        require(finished, "worker " + std::to_string(index) + " finished");
        require(worker->resultStatus() == "succeeded",
                "worker " + std::to_string(index) + " executed and succeeded");
        require(worker->resultContent().find("hello from the agent") != std::string::npos,
                "worker " + std::to_string(index) + " returned the equivalent result");
    }

    require(filesystem->invocationCount() == 3, "exactly three capability invocations were executed");

    // The fourth equivalent invocation is intercepted before execution.
    auto fourth = std::make_shared<ToolWorker>(
        "rep-worker-session", "inv-4", "filesystem.read", "filesystem_read", "call-4",
        readArguments(path), &capabilities, fixture.store, &guard);

    workers.registerThread("tool-worker-rep-4", fourth);

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    bool finished = false;

    while (std::chrono::steady_clock::now() < deadline)
    {
        machines.processOnce();

        if (static_cast<StateValue>(fourth->currentState()) == system::FINISHED)
        {
            finished = true;
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }

    require(finished, "the fourth worker finished");
    require(fourth->resultStatus() == "refused", "the fourth equivalent invocation was refused before execution");
    require(fourth->resultContent() == repetitionWarning,
            "the corrective warning was returned through the normal tool-result mechanism");
    require(filesystem->invocationCount() == 3, "the refused invocation was not executed");

    // A different subsequent invocation executes normally.
    auto different = std::make_shared<ToolWorker>(
        "rep-worker-session", "inv-5", "filesystem.read", "filesystem_read", "call-5",
        readArguments(root + "/other.txt"), &capabilities, fixture.store, &guard);

    workers.registerThread("tool-worker-rep-5", different);

    finished = false;

    while (std::chrono::steady_clock::now() < deadline)
    {
        machines.processOnce();

        if (static_cast<StateValue>(different->currentState()) == system::FINISHED)
        {
            finished = true;
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }

    require(finished, "the different invocation finished");
    require(different->resultStatus() == "failed",
            "a different subsequent invocation executes normally (the missing file is reported truthfully)");
    require(filesystem->invocationCount() == 4, "the different invocation was executed");

    // The Mission Commander received the intervention occurrence.
    require(!publishedOccurrences.empty(), "the intervention occurrence was published through the notification infrastructure");

    if (!publishedOccurrences.empty())
    {
        json::Document document;
        std::string message;

        require(json::Document::parse(publishedOccurrences.front(), document, message),
                "the published occurrence is coherent JSON");

        if (document.valid())
        {
            const json::Node& root = document.root();

            std::string kind;
            std::string sessionId;
            std::string invocationId;
            std::string operation;
            std::string capability;
            std::int64_t repetitionCount = 0;
            std::int64_t occurredAtMs = 0;

            if (const json::Node* member = root.member("kind"))
                member->asString(kind, message);
            if (const json::Node* member = root.member("sessionId"))
                member->asString(sessionId, message);
            if (const json::Node* member = root.member("invocationId"))
                member->asString(invocationId, message);
            if (const json::Node* member = root.member("operation"))
                member->asString(operation, message);
            if (const json::Node* member = root.member("capability"))
                member->asString(capability, message);
            if (const json::Node* member = root.member("repetitionCount"))
                member->asInteger(repetitionCount, message);
            if (const json::Node* member = root.member("occurredAtMs"))
                member->asInteger(occurredAtMs, message);

            require(kind == "repetition-intervention", "the occurrence identifies the intervention");
            require(sessionId == "rep-worker-session", "the occurrence carries the session identity");
            require(invocationId == "inv-4", "the occurrence carries the invocation identity");
            require(operation == "filesystem.read", "the occurrence carries the capability operation");
            require(capability == "filesystem", "the occurrence carries the capability namespace");
            require(repetitionCount == 3, "the occurrence carries the repetition count");
            require(occurredAtMs > 0, "the occurrence carries its timestamp");

            if (const json::Node* members = root.member("precedingInvocationIds"))
                require(members->size() == 3, "the occurrence references the preceding equivalent results");
            else
                require(false, "the occurrence references the preceding equivalent results");
        }
    }

    const CommanderStatus status = commander->status();

    require(!status.records.empty(), "the Mission Commander recorded the occurrence");

    if (!status.records.empty())
        require(status.records.front().decision == "repetition-intervention-observed" &&
                    status.records.front().obligationId == "inv-4",
                "the recorded occurrence carries the decision and the invocation identity");

    workers.requestShutdown();
    workers.joinAndRetire();

    cleanup(root);
}

void checkWorkerRemote()
{
    std::cout << "repetition-worker-remote\n";

    const std::string root = scratchRoot("worker-remote");
    cleanup(root);

    StoreFixture fixture;
    require(fixture.assemble(root, "rep-remote"), "the isolated store was assembled");

    if (!fixture.assemble(root, "rep-remote"))
        return;

    require(fixture.createSession("rep-remote-session"), "the session was created");

    StateMachineList machines;
    ThreadedRegistry workers;
    CapabilityRegistry capabilities;

    // One remotely registered capability: the same universal contract serves a
    // local capability and a remotely supplied one identically, so the
    // admission boundary covers both.
    CapabilityDeclaration declaration;
    declaration.namespaceName = "remote";
    declaration.description = "Fixture participant capability exercised through the registry's remote router.";
    declaration.origin = "fixture-participant";

    OperationDeclaration echo;
    echo.name = "echo";
    echo.description = "Echo the supplied text.";
    echo.resultType = "text";

    ParameterDeclaration text;
    text.name = "text";
    text.type = "string";
    text.description = "The text to echo.";
    text.required = true;
    echo.parameters.push_back(text);

    declaration.operations.push_back(echo);

    ProtocolError registrationError;

    require(capabilities.registerRemote("fixture-participant",
                                        std::vector<CapabilityDeclaration>{ declaration },
                                        std::string(), registrationError),
            "the remote capability was registered");

    std::size_t remoteInvocations = 0;

    capabilities.setRemoteRouter([&](const InvocationRequest& request, InvocationOutcome& output,
                                    ProtocolError& error)
    {
        ++remoteInvocations;

        if (request.emitter == nullptr || request.correlationId.empty())
        {
            error.failure = ProtocolFailure::Internal;
            error.message = "the remote invocation carries no emitter";
            error.executed = false;
            return false;
        }

        if (!request.emitter->defer(request.correlationId, InvocationCancellation()))
        {
            error.failure = ProtocolFailure::Internal;
            error.message = "the correlation identity could not be claimed";
            error.executed = false;
            return false;
        }

        // The participant settles from its own execution context: the same
        // result for the same text, so equivalent results are observable.
        InvocationOutcome settled;
        settled.succeeded = true;
        settled.result = Value::text("echoed: hello");
        settled.executionOrigin = "fixture-participant";

        output.deferred = true;

        request.emitter->settle(request.correlationId, settled);

        return true;
    });

    ToolRepetitionGuard guard(nullptr);

    for (int index = 1; index <= 3; ++index)
    {
        Value arguments = Value::object();
        arguments.setMember("text", Value::text("hello"));

        require(fixture.commitInvocation("rep-remote-session", "inv-" + std::to_string(index),
                                         "call-" + std::to_string(index), "remote_echo",
                                         "remote.echo", arguments),
                "remote invocation " + std::to_string(index) + " was committed");
        // The results are committed by the workers themselves as they execute,
        // exactly as production does; pre-committing them would make every
        // worker observe a completed equivalent sequence before it runs.
    }

    // Three equivalent remote invocations execute and return equivalent
    // results; the fourth equivalent invocation is intercepted before
    // execution, without reaching the participant.
    for (int index = 1; index <= 4; ++index)
    {
        Value arguments = Value::object();
        arguments.setMember("text", Value::text("hello"));

        auto worker = std::make_shared<ToolWorker>(
            "rep-remote-session", "inv-" + std::to_string(index), "remote.echo",
            "remote_echo", "call-" + std::to_string(index), arguments,
            &capabilities, fixture.store, &guard);

        workers.registerThread("tool-worker-remote-" + std::to_string(index), worker);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
        bool finished = false;

        while (std::chrono::steady_clock::now() < deadline)
        {
            machines.processOnce();

            if (static_cast<StateValue>(worker->currentState()) == system::FINISHED)
            {
                finished = true;
                break;
            }

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }

        require(finished, "remote worker " + std::to_string(index) + " finished");

        if (index < 4)
        {
            require(worker->resultStatus() == "succeeded",
                    "remote worker " + std::to_string(index) + " executed and succeeded");
            require(worker->resultContent() == "\"echoed: hello\"",
                    "remote worker " + std::to_string(index) + " returned the equivalent result");
        }
        else
        {
            require(worker->resultStatus() == "refused",
                    "the fourth equivalent remote invocation was intercepted before execution");
            require(worker->resultContent() == repetitionWarning,
                    "the corrective warning reached the model through the normal result mechanism");
        }
    }

    require(remoteInvocations == 3, "the participant executed exactly three invocations; the fourth was never routed");

    workers.requestShutdown();
    workers.joinAndRetire();

    cleanup(root);
}

void checkQueryPlan()
{
    std::cout << "repetition-query-plan\n";

    const std::string root = scratchRoot("query-plan");
    cleanup(root);

    std::filesystem::create_directories(root);

    const std::string path = (std::filesystem::path(root) / "rep-plan.db").string();

    Connection connection;
    ErrorInfo error;

    require(connection.open(path, error), "the scratch database was opened");

    if (error.code != 0)
        return;

    require(connection.applySettings(ConnectionSettings(), error), "the connection settings were applied");

    SchemaOutcome schema;
    require(initializeSchema(connection, demonstrationSchemaVersion, schema), "the versioned schema was initialized");

    std::string message;
    require(initializeSessionSchema(connection, message), "the additive session schema was initialized");

    // The exact bounded retrieval the admission boundary issues.
    const std::string sql =
        "EXPLAIN QUERY PLAN "
        "SELECT inv.id, inv.seq, inv.payload, res.id, res.content, res.payload"
        " FROM (SELECT rec.id, rec.session_id, rec.seq, rec.payload"
        " FROM session_records rec"
        " WHERE rec.session_id = ? AND rec.kind = 'tool_invocation'"
        " AND EXISTS (SELECT 1 FROM session_records res"
        " WHERE res.parent_id = rec.id AND res.session_id = rec.session_id"
        " AND res.kind = 'tool_result'"
        " AND (res.payload LIKE '{\"status\":\"succeeded\",%'"
        " OR res.payload LIKE '{\"status\":\"failed\",%'))"
        " ORDER BY rec.seq DESC"
        " LIMIT ?) inv"
        " JOIN session_records res"
        " ON res.parent_id = inv.id AND res.session_id = inv.session_id"
        " AND res.kind = 'tool_result'"
        " WHERE (res.payload LIKE '{\"status\":\"succeeded\",%'"
        " OR res.payload LIKE '{\"status\":\"failed\",%')"
        " ORDER BY inv.seq ASC";

    Statement statement;
    require(connection.prepare(sql, statement, error), "the query plan was prepared");

    std::vector<std::string> plan;

    while (statement.step(error))
        plan.push_back(statement.columnText(3));

    for (const std::string& line : plan)
        std::cout << "  PLAN: " << line << '\n';

    require(!plan.empty(), "the query plan was observed");

    bool probeUsesIndex = false;

    for (const std::string& line : plan)
        if (line.find("session_records_parent_lookup") != std::string::npos)
            probeUsesIndex = true;

    require(probeUsesIndex,
            "the correlated-result probe uses the parent-lookup index, so retrieval cost does not grow with the history");

    connection.close();
    cleanup(root);
}

int main(int argc, char** argv)
{
    const std::string check = argc > 1 ? argv[1] : std::string();

    if (check == "repetition-admission-query")
        checkAdmissionQuery();
    else if (check == "repetition-interleaved-not-triggered")
        checkInterleavedNotTriggered();
    else if (check == "repetition-changed-result-prevents-interception")
        checkChangedResultPreventsInterception();
    else if (check == "repetition-session-isolation")
        checkSessionIsolation();
    else if (check == "repetition-refused-result-is-not-an-execution")
        checkRefusedResultIsNotAnExecution();
    else if (check == "repetition-worker-native")
        checkWorkerNative();
    else if (check == "repetition-worker-remote")
        checkWorkerRemote();
    else if (check == "repetition-query-plan")
        checkQueryPlan();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << failures << " checks failed\n";
        return 1;
    }

    std::cout << "all checks passed\n";
    return 0;
}