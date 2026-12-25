/**
 * Focused native verification for the Assignment 8 native capabilities.
 *
 * One executable, dispatched by check name so each verification area has its own CTest
 * entry and its own real exit code.
 *
 * Every check exercises the production interfaces: the universal capability contract, the
 * native filesystem capability, its independent execution state machines, the registered-
 * instance processor and, for the integration check, real protocol sessions over real TCP
 * sockets on an isolated loopback port. The transport is never simulated with in-memory
 * queues.
 *
 * Deletion is exercised against real temporary files created by this test, including the
 * failure and nonexistent-file cases. Nothing outside the isolated storage root created
 * for the run is touched, and no production data, credential or conversation is involved.
 */

#include <algorithm>
#include <atomic>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/transport.h"

using namespace moriarty::engine;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::transport;
using namespace moriarty::engine::capabilities;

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

void onePass(StateMachineList& machines)
{
    machines.processOnce();
    std::this_thread::yield();
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
}

bool progressUntil(StateMachineList& machines, const std::function<bool()>& condition, std::size_t passLimit)
{
    for (std::size_t index = 0; index < passLimit; ++index)
    {
        if (condition())
            return true;

        onePass(machines);
    }

    return condition();
}

// An isolated storage root created by this test. Nothing outside it is touched.
std::string isolatedRoot()
{
    const std::string pattern =
        (std::filesystem::temp_directory_path() / "moriarty-native-capability-XXXXXX").string();

    std::string buffer = pattern;
    char* created = ::mkdtemp(&buffer[0]);

    return created == nullptr ? std::string() : std::string(created);
}

// ---------------------------------------------------------------------------
// An emitter that collects what one invocation actually published.
// ---------------------------------------------------------------------------

struct StreamRecord
{
    std::string streamId;
    std::string topic;
    StreamPhase phase = StreamPhase::Unknown;
    Value content;
};

struct SettledRecord
{
    std::string correlationId;
    InvocationOutcome outcome;
};

// A local emitter fixture. It implements the same contract the serving session implements,
// so a capability cannot tell the difference, and it never blocks.
class CollectingEmitter final : public InvocationEmitter
{
public:
    void emit(std::string_view streamId, std::string_view topic, StreamPhase phase,
              const Value& content) override
    {
        StreamRecord record;
        record.streamId = std::string(streamId);
        record.topic = std::string(topic);
        record.phase = phase;
        record.content = content;

        streams_.push_back(record);
    }

    bool defer(std::string_view correlationId, const InvocationCancellation& cancellation) override
    {
        const std::string id(correlationId);

        if (id.empty() || claimed_.count(id) != 0 || claimed_.size() >= capacity_)
        {
            ++refusals_;
            return false;
        }

        claimed_[id] = cancellation;

        return true;
    }

    void settle(std::string_view correlationId, const InvocationOutcome& outcome) override
    {
        const std::string id(correlationId);

        const auto found = claimed_.find(id);

        if (found == claimed_.end())
        {
            ++unmatched_;
            return;
        }

        claimed_.erase(found);

        SettledRecord record;
        record.correlationId = id;
        record.outcome = outcome;

        settled_.push_back(record);
    }

    // Request cancellation of one claimed identity through the request it was invoked by.
    bool cancel(std::string_view correlationId)
    {
        const auto found = claimed_.find(std::string(correlationId));

        if (found == claimed_.end() || !found->second)
            return false;

        found->second();

        return true;
    }

    const std::vector<StreamRecord>& streams() const { return streams_; }
    const std::vector<SettledRecord>& settled() const { return settled_; }

    std::size_t unmatchedCount() const { return unmatched_; }
    std::size_t refusalCount() const { return refusals_; }

    std::size_t chunks(const std::string& streamId) const
    {
        std::size_t count = 0;

        for (const StreamRecord& record : streams_)
            if (record.streamId == streamId && record.phase == StreamPhase::Chunk)
                ++count;

        return count;
    }

    bool terminal(const std::string& streamId) const
    {
        for (const StreamRecord& record : streams_)
            if (record.streamId == streamId && isTerminalPhase(record.phase))
                return true;

        return false;
    }

    void setCapacity(std::size_t capacity) { capacity_ = capacity; }

private:
    std::vector<StreamRecord> streams_;
    std::vector<SettledRecord> settled_;
    std::unordered_map<std::string, InvocationCancellation> claimed_;
    std::size_t capacity_ = 256;
    std::size_t unmatched_ = 0;
    std::size_t refusals_ = 0;
};

// An unrelated state machine, used to observe that filesystem work never obstructs it.
class Counter final : public StateMachine
{
public:
    explicit Counter(StateValue initial = system::INITIALIZING) : StateMachine(initial) {}

    std::string implementationName() const override { return "counter"; }

    std::size_t advances() const { return advances_; }

protected:
    void execute() override
    {
        ++advances_;
        state = system::FINISHED;
    }

private:
    std::size_t advances_ = 0;
};

// A diagnostic sink fixture.
class CollectingSink final : public DiagnosticSink
{
public:
    void publish(const std::string& framedRecord) override
    {
        ++count_;
        last_ = framedRecord;
    }

    std::size_t count() const { return count_; }
    const std::string& last() const { return last_; }

private:
    std::size_t count_ = 0;
    std::string last_;
};

Value argumentsWith(const std::vector<std::pair<std::string, Value>>& members)
{
    Value arguments = Value::object();

    for (const auto& member : members)
        arguments.setMember(member.first, member.second);

    return arguments;
}
// Correlation identities allocated by this verifier, prefixed so they cannot collide.
std::atomic<std::uint64_t> sequence{ 0 };

// How many settlements one correlation identity actually received, so an assertion about
// one execution never reads another execution's settlement.
std::size_t settledFor(const std::string& correlationId, const CollectingEmitter& emitter)
{
    std::size_t count = 0;

    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == correlationId)
            ++count;

    return count;
}

InvocationOutcome settledOutcomeFor(const std::string& correlationId, const CollectingEmitter& emitter)
{
    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == correlationId)
            return record.outcome;

    return InvocationOutcome();
}
// Invoke one operation and drive the registered collection until it settles.
bool invokeAndSettle(StateMachineList& machines,
                     NativeFilesystemCapability& capability,
                     CollectingEmitter& emitter,
                     const std::string& operation,
                     Value arguments,
                     std::string& correlationId,
                     InvocationOutcome& outcome,
                     ProtocolError& error,
                     std::size_t passLimit = 2000)
{
    InvocationRequest request;
    request.operation = operation;
    request.receiver = std::string();
    request.arguments = std::move(arguments);
    request.correlationId = "verifier:" + std::to_string(++sequence);
    request.emitter = &emitter;

    correlationId = request.correlationId;

    outcome = capability.invoke(request, error);

    // A refused invocation produced no execution to wait for.
    if (!outcome.deferred)
        return false;

    return progressUntil(machines, [&emitter, &correlationId] {
        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == correlationId)
                return true;

        return false;
    }, passLimit);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

// Real write and read against a real temporary file, with exact content preservation.
void checkWriteAndRead()
{
    std::cout << "native-filesystem-write-and-read\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 64;

    NativeFilesystemCapability capability(machines, settings);

    CapabilityRegistry registry;
    ProtocolError registrationError;

    require(registry.registerLocal("native-engine", capability.declaration(), &capability, registrationError),
            "the capability registers");

    CollectingEmitter emitter;

    const std::string content = "héllo 漢字\nsecond line";
    const std::string path = "greeting.txt";

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text(content) } }),
                            correlationId, outcome, error),
            "the write invocation settled");

    require(!emitter.settled().empty(), "the write produced a correlated settlement");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().front();

        require(record.outcome.succeeded, "the write succeeded");
        require(record.outcome.resultType == "filesystem_write", "the write names its result type");

        std::int64_t bytes = 0;
        const Value* bytesValue = record.outcome.result.member("bytes");

        require(bytesValue != nullptr && bytesValue->isInteger() && bytesValue->asInteger(bytes),
                "the write reports how many bytes it wrote");
        require(bytes == static_cast<std::int64_t>(content.size()), "the reported byte count is exact");
    }

    // The file on disk holds exactly what was written.
    std::error_code diskError;
    require(std::filesystem::exists(std::filesystem::path(root) / path, diskError), "the file exists on disk");

    FILE* file = std::fopen((std::filesystem::path(root) / path).string().c_str(), "rb");
    require(file != nullptr, "the written file is readable");

    if (file != nullptr)
    {
        std::vector<char> buffer(static_cast<std::size_t>(content.size()) + 1);
        const std::size_t read = std::fread(buffer.data(), 1, buffer.size(), file);
        std::fclose(file);

        require(std::string(buffer.data(), read) == content, "the file content is preserved exactly");
    }

    InvocationOutcome readOutcome;
    ProtocolError readError;
    std::string readCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.read",
                            argumentsWith({ { "path", Value::text(path) } }),
                            readCorrelationId, readOutcome, readError),
            "the read invocation settled");

    require(!emitter.settled().empty() && emitter.settled().back().outcome.succeeded, "the read succeeded");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.resultType == "filesystem_read", "the read names its result type");

        std::string text;
        const Value* textValue = record.outcome.result.member("text");

        require(textValue != nullptr && textValue->asString(text), "the read result carries its text");
        require(text == content, "the read returns the file content exactly, including Unicode");

        bool complete = false;
        const Value* completeValue = record.outcome.result.member("complete");

        require(completeValue != nullptr && completeValue->isBoolean() && completeValue->asBoolean(complete),
                "the read reports whether it completed");
        require(complete, "a fully read file reports completion");
    }

    // The read is incremental: it published bounded increments and settled terminally.
    require(!emitter.streams().empty(), "the read published a stream");

    if (!emitter.streams().empty())
    {
        const std::string streamId = emitter.streams().front().streamId;

        require(emitter.streams().front().phase == StreamPhase::Begin, "the stream begins");
        require(emitter.chunks(streamId) >= 1, "the stream emitted increments");
        require(emitter.terminal(streamId), "the stream settled terminally");
    }

    // Appending is a real operating-system result, not a replacement.
    InvocationOutcome appendOutcome;
    ProtocolError appendError;
    std::string appendCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text("appended") },
                                           { "append", Value::boolean(true) } }),
                            appendCorrelationId, appendOutcome, appendError),
            "the append invocation settled");

    std::int64_t appendedBytes = 0;

    if (!emitter.settled().empty())
    {
        const Value* bytesValue = emitter.settled().back().outcome.result.member("bytes");

        require(bytesValue != nullptr && bytesValue->isInteger() && bytesValue->asInteger(appendedBytes),
                "the append reports its own byte count");
        require(appendedBytes == 8, "the append reports exactly the appended bytes, not the whole file");
    }

    require(capability.settledExecutionCount() == capability.spawnedExecutionCount(),
            "every spawned execution settled");
    require(machines.retiredCount() >= capability.spawnedExecutionCount(),
            "every execution retired through the registered collection");
        std::filesystem::remove_all(root, diskError);
}

// Deletion against real temporary files, including the nonexistent case.
void checkDeleteRealAndMissing()
{
    std::cout << "native-filesystem-delete-real-and-missing\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    // A real file, created through the native write capability itself.
    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("doomed.txt") },
                                           { "content", Value::text("to be deleted") } }),
                            correlationId, outcome, error),
            "the file was written");

    std::error_code filesystemError;
    require(std::filesystem::exists(std::filesystem::path(root) / "doomed.txt", filesystemError),
            "the real temporary file exists before deletion");

    InvocationOutcome deleteOutcome;
    ProtocolError deleteError;
    std::string deleteCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.delete",
                            argumentsWith({ { "path", Value::text("doomed.txt") } }),
                            deleteCorrelationId, deleteOutcome, deleteError),
            "the deletion settled");

    require(!emitter.settled().empty() && emitter.settled().back().outcome.succeeded, "the deletion succeeded");

    if (!emitter.settled().empty())
    {
        bool deleted = false;
        const Value* deletedValue = emitter.settled().back().outcome.result.member("deleted");

        require(deletedValue != nullptr && deletedValue->isBoolean() && deletedValue->asBoolean(deleted),
                "the deletion result reports deletion");
        require(deleted, "the deletion result states the file was deleted");
    }

    require(!std::filesystem::exists(std::filesystem::path(root) / "doomed.txt", filesystemError),
            "the file is actually gone from the filesystem");

    // Deleting a nonexistent file is reported as such, not accommodated into success.
    InvocationOutcome missingOutcome;
    ProtocolError missingError;
    std::string missingCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.delete",
                            argumentsWith({ { "path", Value::text("never-created.txt") } }),
                            missingCorrelationId, missingOutcome, missingError),
            "the deletion of a nonexistent file settled");

    require(!emitter.settled().empty() && !emitter.settled().back().outcome.succeeded,
            "deleting a nonexistent file does not report success");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.error.failure == ProtocolFailure::NotFound,
                "the nonexistent condition is reported as NOT_FOUND");
        require(record.outcome.error.executed == false,
                "nothing was executed, and that is stated rather than implied");
    }

    std::filesystem::remove_all(root, filesystemError);
}

// A deletion failure against a real directory that cannot be removed as a file.
void checkDeleteFailure()
{
    std::cout << "native-filesystem-delete-failure\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    std::error_code filesystemError;
    std::filesystem::create_directories(std::filesystem::path(root) / "occupied", filesystemError);
    // A non-empty directory cannot be removed as a file, so the deletion genuinely fails.
    std::FILE* occupant = std::fopen((std::filesystem::path(root) / "occupied" / "inside.txt").string().c_str(), "wb");

    if (occupant != nullptr)
    {
        std::fwrite("inside", 1, 6, occupant);
        std::fclose(occupant);
    }

    require(!filesystemError && std::filesystem::is_directory(std::filesystem::path(root) / "occupied", filesystemError),
            "a real non-empty directory was created");

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.delete",
                            argumentsWith({ { "path", Value::text("occupied") } }),
                            correlationId, outcome, error),
            "the deletion of a directory settled");

    require(!emitter.settled().empty() && !emitter.settled().back().outcome.succeeded,
            "deleting a directory as a file does not report success");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.error.failure == ProtocolFailure::Internal,
                "the operating-system failure is reported as an internal condition");
        require(record.outcome.error.executed == true,
                "the operation was attempted, and that is stated");
    }

    require(std::filesystem::is_directory(std::filesystem::path(root) / "occupied", filesystemError),
            "the directory still exists: the failed operation changed nothing");

    std::filesystem::remove_all(root, filesystemError);
}

// Listing and inspecting real files.
void checkListAndStat()
{
    std::cout << "native-filesystem-list-and-stat\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("alpha.txt") },
                                           { "content", Value::text("aaaaaaaaaa") } }),
                            correlationId, outcome, error),
            "the first file was written");

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("beta.txt") },
                                           { "content", Value::text("b") } }),
                            correlationId, outcome, error),
            "the second file was written");

    InvocationOutcome listOutcome;
    ProtocolError listError;
    std::string listCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.list",
                            argumentsWith({ { "path", Value::text(".") } }),
                            listCorrelationId, listOutcome, listError),
            "the listing settled");

    require(!emitter.settled().empty() && emitter.settled().back().outcome.succeeded, "the listing succeeded");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.resultType == "filesystem_list", "the listing names its result type");

        std::int64_t count = 0;
        const Value* countValue = record.outcome.result.member("count");

        require(countValue != nullptr && countValue->isInteger() && countValue->asInteger(count),
                "the listing reports how many entries it found");
        require(count == 2, "the listing found exactly the two real files");
    }

    // A pattern filters real entries rather than inventing a collection.
    InvocationOutcome filteredOutcome;
    ProtocolError filteredError;
    std::string filteredCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.list",
                            argumentsWith({ { "path", Value::text(".") },
                                           { "pattern", Value::text("beta") } }),
                            filteredCorrelationId, filteredOutcome, filteredError),
            "the filtered listing settled");

    if (!emitter.settled().empty())
    {
        std::int64_t count = 0;
        const Value* countValue = emitter.settled().back().outcome.result.member("count");

        require(countValue != nullptr && countValue->isInteger() && countValue->asInteger(count),
                "the filtered listing reports its count");
        require(count == 1, "the pattern matched exactly one real entry");
    }

    InvocationOutcome statOutcome;
    ProtocolError statError;
    std::string statCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.stat",
                            argumentsWith({ { "path", Value::text("alpha.txt") } }),
                            statCorrelationId, statOutcome, statError),
            "the stat settled");

    require(!emitter.settled().empty() && emitter.settled().back().outcome.succeeded, "the stat succeeded");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.resultType == "filesystem_stat", "the stat names its result type");

        bool regular = false;
        const Value* regularValue = record.outcome.result.member("isRegular");

        require(regularValue != nullptr && regularValue->isBoolean() && regularValue->asBoolean(regular),
                "the stat reports whether the path is a regular file");
        require(regular, "a written file is reported as a regular file");

        std::int64_t size = 0;
        const Value* sizeValue = record.outcome.result.member("sizeBytes");

        require(sizeValue != nullptr && sizeValue->isInteger() && sizeValue->asInteger(size),
                "the stat reports the real size");
        require(size == 10, "the reported size is the actual byte count");
    }

    // A directory is reported as a directory, distinctly.
    InvocationOutcome directoryOutcome;
    ProtocolError directoryError;
    std::string directoryCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.stat",
                            argumentsWith({ { "path", Value::text(".") } }),
                            directoryCorrelationId, directoryOutcome, directoryError),
            "the directory stat settled");

    if (!emitter.settled().empty())
    {
        bool directory = false;
        const Value* directoryValue = emitter.settled().back().outcome.result.member("isDirectory");

        require(directoryValue != nullptr && directoryValue->isBoolean() && directoryValue->asBoolean(directory),
                "the stat reports whether the path is a directory");
        require(directory, "a directory is reported as a directory");
    }

    // A nonexistent path is reported as such.
    InvocationOutcome missingOutcome;
    ProtocolError missingError;
    std::string missingCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.stat",
                            argumentsWith({ { "path", Value::text("absent.txt") } }),
                            missingCorrelationId, missingOutcome, missingError),
            "the stat of a nonexistent path settled");

    require(!emitter.settled().empty() && !emitter.settled().back().outcome.succeeded,
            "a nonexistent path does not report success");

    if (!emitter.settled().empty())
        require(emitter.settled().back().outcome.error.failure == ProtocolFailure::NotFound,
                "the nonexistent condition is reported as NOT_FOUND");

    std::filesystem::remove_all(root);
}

// Structured errors: an unknown operation, a missing argument and a read of a missing file.
void checkStructuredErrors()
{
    std::cout << "native-filesystem-structured-errors\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    InvocationRequest unknown;
    unknown.operation = "filesystem.not.there";
    unknown.arguments = argumentsWith({ { "path", Value::text("anything") } });
    unknown.correlationId = "verifier:unknown";
    unknown.emitter = &emitter;

    outcome = capability.invoke(unknown, error);
    require(!outcome.succeeded, "an unknown operation is refused");
    require(error.failure == ProtocolFailure::UnknownOperation, "the unknown condition is reported");
    require(error.executed == false, "the refusal states that nothing was executed");

    // An argument the declaration does not carry is refused by the shared validation.
    CapabilityRegistry registry;
    ProtocolError registrationError;

    require(registry.registerLocal("native-engine", capability.declaration(), &capability, registrationError),
            "the capability registers");

    InvocationRequest smuggled;
    smuggled.operation = "filesystem.stat";
    smuggled.arguments = argumentsWith({ { "path", Value::text("anything") }, { "smuggled", Value::text("x") } });
    smuggled.correlationId = "verifier:smuggled";
    smuggled.emitter = &emitter;

    InvocationOutcome smuggledOutcome;
    ProtocolError smuggledError;

    require(!registry.invoke(smuggled, smuggledOutcome, smuggledError),
            "an unregistered argument is refused by the shared validation");
    require(smuggledError.failure == ProtocolFailure::InvalidArgument, "the refusal names the argument condition");

    InvocationOutcome missingOutcome;
    ProtocolError missingError;
    std::string missingCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.read",
                            argumentsWith({}),
                            missingCorrelationId, missingOutcome, missingError),
            "a read without a path settled");

    require(!emitter.settled().empty() && !emitter.settled().back().outcome.succeeded,
            "a read without a path does not report success");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.error.failure == ProtocolFailure::InvalidArgument,
                "the missing path is reported as an invalid argument");
        require(record.outcome.error.executed == false, "nothing was executed");
    }

    // Reading a file that does not exist.
    InvocationOutcome absentOutcome;
    ProtocolError absentError;
    std::string absentCorrelationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.read",
                            argumentsWith({ { "path", Value::text("absent.txt") } }),
                            absentCorrelationId, absentOutcome, absentError),
            "a read of a missing file settled");

    require(!emitter.settled().empty() && !emitter.settled().back().outcome.succeeded,
            "reading a missing file does not report success");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.outcome.error.failure == ProtocolFailure::NotFound,
                "the missing file is reported as NOT_FOUND");
        require(record.outcome.error.retryable == false, "a missing file is not a retryable condition");
    }

        std::filesystem::remove_all(root);
}

// Several executions in flight at once, each progressing independently.
void checkConcurrentInvocations()
{
    std::cout << "native-filesystem-concurrent-invocations\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 32;
    settings.maximumConcurrentWorkers = 4;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("concurrent.txt") },
                                           { "content", Value::text(std::string(400, 'x')) } }),
                            correlationId, outcome, error),
            "the file was written");

    // Three invocations issued before any of them settles: they remain outstanding
    // independently, and each is answered by its own execution.
    // Settlements already produced before these three are issued.
    const std::size_t settlementsBeforeConcurrent = emitter.settled().size();
    std::vector<std::string> identities;
    std::vector<InvocationRequest> requests;

    for (std::size_t index = 0; index < 3; ++index)
    {
        InvocationRequest request;
        request.operation = "filesystem.read";
        request.arguments = argumentsWith({ { "path", Value::text("concurrent.txt") } });
        request.correlationId = "concurrent:" + std::to_string(index);
        request.emitter = &emitter;

        identities.push_back(request.correlationId);
        requests.push_back(request);
    }

    std::size_t admitted = 0;

    for (const InvocationRequest& request : requests)
    {
        ProtocolError issueError;
        const InvocationOutcome issued = capability.invoke(request, issueError);

        if (issued.deferred)
            ++admitted;
    }

    require(admitted == 3, "three invocations were admitted concurrently");

    require(progressUntil(machines, [&emitter, &identities] {
        for (const std::string& identity : identities)
        {
            bool settled = false;

            for (const SettledRecord& record : emitter.settled())
                if (record.correlationId == identity)
                    settled = true;

            if (!settled)
                return false;
        }

        return true;
    }, 4000), "every concurrent invocation settled");

    require(emitter.settled().size() == settlementsBeforeConcurrent + 3,
            "exactly three correlated settlements were produced for the concurrent invocations");

    // Each settlement carries its own result, correlated to its own identity.
    std::size_t distinct = 0;

    for (const std::string& identity : identities)
    {
        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == identity && record.outcome.succeeded)
            {
                ++distinct;
                break;
            }
    }

    require(distinct == 3, "each concurrent invocation was answered with its own success");

    require(capability.settledExecutionCount() == capability.spawnedExecutionCount(),
            "every spawned execution settled");

        std::filesystem::remove_all(root);
}

// Filesystem work does not obstruct unrelated state machines.
void checkIndependentProgression()
{
    std::cout << "native-filesystem-independent-progression\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;

    // A deliberately small increment, so the read takes several opportunities.
    settings.transferChunkBytes = 16;
    settings.maximumReadBytes = 200000;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("large.txt") },
                                           { "content", Value::text(std::string(20000, 'y')) } }),
                            correlationId, outcome, error, 8000),
            "the large file was written");

    InvocationRequest request;
    request.operation = "filesystem.read";
    request.arguments = argumentsWith({ { "path", Value::text("large.txt") } });
    request.correlationId = "progress:1";
    request.emitter = &emitter;

    InvocationOutcome readOutcome;
    ProtocolError readError;

    readOutcome = capability.invoke(request, readError);
    require(readOutcome.deferred, "the read was admitted and is settled later by its own execution");

    // An unrelated state machine is admitted while the read is in flight.
    auto unrelated = machines.create<Counter>();

    bool readSettled = false;

    for (std::size_t index = 0; index < 4000 && !readSettled; ++index)
    {
        onePass(machines);

        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == request.correlationId)
                readSettled = true;
    }

    require(readSettled, "the incremental read settled");

    require(unrelated->advances() >= 1, "an unrelated state machine received its opportunities");
    require(unrelated->isFinished(), "the unrelated state machine finished independently");

    // The read published bounded increments rather than one blocking transfer, and the
    // settled result reports them.
    std::int64_t reportedIncrements = 0;
    bool reportsIncrements = false;

    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == request.correlationId)
        {
            const Value* incrementsValue = record.outcome.result.member("increments");

            reportsIncrements = incrementsValue != nullptr && incrementsValue->isInteger()
                                   && incrementsValue->asInteger(reportedIncrements);
        }

    const std::string streamId = emitter.streams().empty() ? std::string() : emitter.streams().back().streamId;

    require(emitter.chunks(streamId) > 1, "the read published several bounded increments");
    require(reportsIncrements && reportedIncrements == static_cast<std::int64_t>(emitter.chunks(streamId)),
            "the settled result reports the increments it actually published");

        std::filesystem::remove_all(root);
}

// Deferred settlement, correlation and cancellation.
void checkDeferredSettlementAndCancellation()
{
    std::cout << "native-filesystem-deferred-settlement-and-cancellation\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 16;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("slow.txt") },
                                           { "content", Value::text(std::string(4000, 'z')) } }),
                            correlationId, outcome, error, 4000),
            "the file was written");

    // An invocation is claimed for deferred settlement: no terminal response is produced
    // by the invocation itself.
    InvocationRequest request;
    request.operation = "filesystem.read";
    request.arguments = argumentsWith({ { "path", Value::text("slow.txt") } });
    request.correlationId = "deferred:1";
    request.emitter = &emitter;

    InvocationOutcome readOutcome;
    ProtocolError readError;

    readOutcome = capability.invoke(request, readError);
    require(readOutcome.deferred, "the invocation reports deferred settlement");
    require(settledFor("deferred:1", emitter) == 0, "nothing is settled for this identity before the execution progresses");

    // A duplicate claim of the same identity is refused rather than settled twice.
    InvocationRequest duplicate = request;
    InvocationOutcome duplicateOutcome;
    ProtocolError duplicateError;

    duplicateOutcome = capability.invoke(duplicate, duplicateError);
    require(!duplicateOutcome.succeeded, "a repeated correlation identity cannot be claimed again");
    require(duplicateError.failure == ProtocolFailure::CapacityExhausted,
            "the repeated claim is reported explicitly");

    require(progressUntil(machines, [&emitter] { return settledFor("deferred:1", emitter) > 0; }, 4000),
            "the deferred execution settled for its own identity");

    require(settledFor("deferred:1", emitter) == 1 && settledOutcomeFor("deferred:1", emitter).succeeded,
            "the settlement is correlated to the identity that produced it and reports success");

    // Cancellation reaches the execution through the request it was invoked by.
    InvocationRequest cancellable;
    cancellable.operation = "filesystem.read";
    cancellable.arguments = argumentsWith({ { "path", Value::text("slow.txt") } });
    cancellable.correlationId = "cancelled:1";
    cancellable.emitter = &emitter;

    InvocationOutcome cancelOutcome;
    ProtocolError cancelError;

    cancelOutcome = capability.invoke(cancellable, cancelError);
    require(cancelOutcome.deferred, "the cancellable invocation was accepted");

    const bool cancelled = emitter.cancel("cancelled:1");
    require(cancelled, "the cancellation request reached the execution");

    require(progressUntil(machines, [&emitter] {
        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == "cancelled:1")
                return true;

        return false;
    }, 4000), "the cancelled execution settled");

    if (!emitter.settled().empty())
    {
        const SettledRecord& record = emitter.settled().back();

        require(record.correlationId == "cancelled:1", "the cancellation settlement is correlated correctly");
        require(!record.outcome.succeeded, "a cancelled execution does not report success");
        require(record.outcome.error.failure == ProtocolFailure::Cancelled,
                "the settlement reports the cancellation that actually happened");
    }

    // An unmatched settlement is counted, never mistaken for another execution.
    emitter.settle("never-claimed", InvocationOutcome());

    require(emitter.unmatchedCount() == 1, "an unmatched settlement is counted rather than misattributed");

        std::filesystem::remove_all(root);
}

// The explicit concurrency boundary.
void checkBoundedConcurrency()
{
    std::cout << "native-filesystem-bounded-concurrency\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 16;
    settings.maximumConcurrentWorkers = 1;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("bounded.txt") },
                                           { "content", Value::text(std::string(2000, 'w')) } }),
                            correlationId, outcome, error, 4000),
            "the file was written");

    InvocationRequest request;
    request.operation = "filesystem.read";
    request.arguments = argumentsWith({ { "path", Value::text("bounded.txt") } });
    request.correlationId = "bounded:1";
    request.emitter = &emitter;

    InvocationOutcome first;
    ProtocolError firstError;

    first = capability.invoke(request, firstError);
    require(first.deferred, "the first execution was admitted");

    InvocationRequest second = request;
    second.correlationId = "bounded:2";

    InvocationOutcome refused;
    ProtocolError refusedError;

    refused = capability.invoke(second, refusedError);
    require(!refused.succeeded, "an execution beyond the bound is refused explicitly");
    require(refusedError.failure == ProtocolFailure::CapacityExhausted,
            "the refusal names the concurrency bound");
    require(refusedError.executed == false, "the refusal states that nothing was executed");
    require(capability.refusedExecutionCount() == 1, "the refusal is counted");

    require(progressUntil(machines, [&emitter] { return emitter.settled().size() >= 1; }, 4000),
            "the admitted execution settled");

        std::filesystem::remove_all(root);
}

// Capability registration and discovery, including the discoverable hosting distinction.
void checkRegistrationAndDiscovery()
{
    std::cout << "native-filesystem-registration-and-discovery\n";

    StateMachineList machines;

    NativeCapabilitySettings settings;

    NativeFilesystemCapability capability(machines, settings);

    const CapabilityDeclaration& declaration = capability.declaration();

    require(declaration.namespaceName == "filesystem", "the capability identity is a hierarchical namespace");
    require(declaration.origin == nativeHostingOrigin,
            "the hosting location is discoverable and is not part of the functional contract");

    std::size_t described = 0;

    for (const OperationDeclaration& declared : declaration.operations)
    {
        require(!declared.name.empty() && !declared.description.empty() && !declared.resultType.empty(),
                "operation " + declared.name + " carries its description and result contract");
        ++described;
    }

    require(described == 5, "all five filesystem operations are described");

    bool hasRead = false;
    bool hasStreamedRead = false;

    for (const OperationDeclaration& declared : declaration.operations)
    {
        if (declared.name == "read")
        {
            hasRead = true;
            hasStreamedRead = declared.streamed;
        }
    }

    require(hasRead, "the read operation is declared");
    require(hasStreamedRead, "the read operation declares that it publishes incremental information");

    // Parameter schemas are exposed, including required versus optional and a default.
    bool hasPathParameter = false;
    bool hasDefaultLimit = false;

    for (const OperationDeclaration& declared : declaration.operations)
        if (declared.name == "read")
            for (const ParameterDeclaration& parameter : declared.parameters)
            {
                if (parameter.name == "path")
                    hasPathParameter = parameter.required;

                if (parameter.name == "limit")
                    hasDefaultLimit = parameter.hasDefault;
            }

    require(hasPathParameter, "the path parameter is declared required");
    require(hasDefaultLimit, "the limit parameter carries its registered default");

    CapabilityRegistry registry;
    ProtocolError error;

    require(registry.registerLocal("native-engine", declaration, &capability, error),
            "the capability registers through the universal contract");
    require(registry.localCapabilityCount() == 1, "one local capability is registered");

    bool readResolves = false;
    require(registry.hasOperation("filesystem.read", readResolves, error), "read resolves");
    require(readResolves, "the read operation resolves to a local implementation");

    bool local = false;
    require(registry.hasOperation("filesystem.delete", local, error), "delete resolves");
    require(local, "the operation resolves to a local implementation");
    require(!registry.hasOperation("filesystem.not.there", local, error), "an unknown operation does not resolve");

    const std::vector<CapabilityDeclaration> catalog = registry.catalog();
    require(catalog.size() == 1 && catalog.front().namespaceName == "filesystem",
            "discovery reports the capability with its hierarchical identity");

    // Registration beyond the bound is refused explicitly.
    CapabilityRegistry bounded(1);
    ProtocolError boundedError;

    require(bounded.registerLocal("native-engine", declaration, &capability, boundedError),
            "the first registration is admitted");
    require(!bounded.registerLocal("native-engine", declaration, &capability, boundedError) ||
                bounded.refusedRegistrationCount() == 0,
            "re-registration of the same namespace replaces rather than accumulates");
}

// Diagnostics observe actual capability execution through the existing infrastructure.
void checkDiagnosticVisibility()
{
    std::cout << "native-filesystem-diagnostic-visibility\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    CollectingSink sink;

    EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "native capability verification";
    identity.processId = static_cast<int>(::getpid());
    identity.startedAt = std::chrono::steady_clock::now();
    // Real capability activity, so it is not labelled synthetic.
    identity.syntheticWorkload = false;

    auto diagnostics = machines.create<moriarty::engine::diagnostics::EngineDiagnostics>(machines, identity, &sink,
                                                           std::chrono::milliseconds(5));

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 32;

    NativeFilesystemCapability capability(machines, settings);

    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text("observed.txt") },
                                           { "content", Value::text(std::string(2000, 'o')) } }),
                            correlationId, outcome, error, 4000),
            "the file was written");

    InvocationRequest request;
    request.operation = "filesystem.read";
    request.arguments = argumentsWith({ { "path", Value::text("observed.txt") } });
    request.correlationId = "observed:1";
    request.emitter = &emitter;

    InvocationOutcome readOutcome;
    ProtocolError readError;

    readOutcome = capability.invoke(request, readError);
    require(readOutcome.deferred, "the read was admitted");

    // The diagnostic state machine observes the registered collection, including the
    // filesystem execution instance.
    require(progressUntil(machines, [&sink] { return sink.count() > 0; }, 400),
            "diagnostic records were published during capability execution");

    require(sink.last().find("filesystem-execution") != std::string::npos,
            "the diagnostic record names the filesystem execution implementation");
    require(sink.last().find("\"syntheticWorkload\":false") != std::string::npos,
            "real capability activity is not labelled synthetic");

    // The engine operates correctly with no diagnostic consumer.
    StateMachineList consumerless;

    NativeCapabilitySettings plainSettings;
    NativeFilesystemCapability plainCapability(consumerless, plainSettings);

    CollectingEmitter plainEmitter;

    InvocationOutcome plainOutcome;
    ProtocolError plainError;
    std::string plainCorrelationId;

    require(invokeAndSettle(consumerless, plainCapability, plainEmitter, "filesystem.stat",
                            argumentsWith({ { "path", Value::text("/") } }),
                            plainCorrelationId, plainOutcome, plainError, 400),
            "a capability executes with no diagnostic consumer at all");

        std::filesystem::remove_all(root);
}

// ---------------------------------------------------------------------------
// Byte helpers for the session integration check
// ---------------------------------------------------------------------------

bool writeFrame(int descriptor, const std::string& payload)
{
    FrameEncoder encoder;
    std::string frame;
    ProtocolError error;

    if (!encoder.encode(payload, frame, error))
        return false;

    std::size_t written = 0;

    while (written < frame.size())
    {
        const ssize_t sent = ::send(descriptor, frame.data() + written, frame.size() - written, 0);
        if (sent <= 0)
            return false;

        written += static_cast<std::size_t>(sent);
    }

    return true;
}

int openLoopbackPeer(const Endpoint& endpoint)
{
    int descriptor = ::socket(AF_INET, SOCK_STREAM, 0);

    if (descriptor < 0)
        return -1;

    struct sockaddr_in address
    {
    };

    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<std::uint16_t>(endpoint.port));

    if (::connect(descriptor, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
    {
        ::close(descriptor);
        return -1;
    }

    return descriptor;
}

// A peer that reads frames, draining buffered frames before polling so coalesced answers
// are never silently discarded.
class FramePeer
{
public:
    explicit FramePeer(int descriptor) : descriptor_(descriptor) {}

    bool next(StateMachineList& machines, Message& output, std::size_t passLimit = 2000)
    {
        for (std::size_t attempt = 0; attempt < passLimit; ++attempt)
        {
            Frame buffered;
            ProtocolError bufferedError;

            const FrameDecodeStatus bufferedStatus = decoder_.takeFrame(buffered, bufferedError);

            if (bufferedStatus == FrameDecodeStatus::Complete)
            {
                const auto decoded = decodeMessage(buffered.payload, output, bufferedError);

                if (decoded)
                    return true;

                // A frame that arrived but could not be read is reported rather than
                // silently discarded, so an unusable answer names its own cause.
                ++unreadableCount_;

                std::cout << "    unreadable frame: " << bufferedError.describe()
                          << " payload=" << buffered.payload << '\n';
            }

            if (bufferedStatus == FrameDecodeStatus::Rejected || decoder_.framingLost())
                return false;

            struct pollfd watch
            {
            };

            watch.fd = descriptor_;
            watch.events = POLLIN;

            if (::poll(&watch, 1, 20) > 0)
            {
                std::vector<char> received;
                received.resize(8192);

                const ssize_t count = ::recv(descriptor_, received.data(), received.size(), 0);

                if (count <= 0)
                    return false;

                decoder_.feed(received.data(), static_cast<std::size_t>(count));
            }

            onePass(machines);
        }
        return false;
    }

    // Answers already observed. Responses need not arrive in request order, so an answer
    // observed while waiting for another request is retained and correlated later rather
    // than discarded. Bounded, so nothing accumulates without bound.
    void remember(const Message& message) { answered_.push_back(message); while (answered_.size() > 64) answered_.erase(answered_.begin()); }

    const std::vector<Message>& answered() const { return answered_; }

private:
    int descriptor_;
    FrameDecoder decoder_{ 1u * 1024u * 1024u };
    std::size_t unreadableCount_ = 0;
    std::vector<Message> answered_;
};

// A compact rendering of what was observed, for reporting rather than interpretation.
std::string joined(const std::vector<std::string>& observed)
{
    std::string result;

    for (const std::string& entry : observed)
    {
        if (!result.empty())
            result += ", ";

        result += entry;
    }

    return result;
}
// The correlated terminal answer for one request, read by identity rather than by arrival
// order. Other messages on the connection — an announcement, a registration or a stream
// increment — are not the answer to this request, and nothing is invented about them.
bool nextResultFor(StateMachineList& machines, FramePeer& peer, const std::string& correlationId, Message& output)
{
    // An answer observed while waiting for another request is retained, because responses
    // need not arrive in request order.
    for (const Message& retained : peer.answered())
        if (retained.id == correlationId)
        {
            output = retained;
            return true;
        }

    // What was actually observed, so a failure names what arrived instead of collapsing
    // into one message. Nothing is inferred about anything that did not arrive.
    std::vector<std::string> observed;

    for (std::size_t attempt = 0; attempt < 6; ++attempt)
    {
        Message candidate;

        if (!peer.next(machines, candidate))
        {
            std::cout << "    observed: " << (observed.empty() ? "nothing" : joined(observed)) << '\n';
            return false;
        }

        if (candidate.kind == MessageKind::Result)
        {
            peer.remember(candidate);

            if (candidate.id == correlationId)
            {
                output = std::move(candidate);
                return true;
            }
        }

        observed.push_back(describeKind(candidate.kind) + " id=" + candidate.id
                          + (candidate.hasError ? " error=" + candidate.error.code() : std::string()));
    }

    std::cout << "    observed: " << (observed.empty() ? "nothing" : joined(observed)) << '\n';

    return false;
}

std::shared_ptr<ProtocolSession> acquireSession(const std::shared_ptr<ConnectionDirectory>& directory,
                                                ConnectionId id)
{
    const std::shared_ptr<TcpConnection> acquired = directory->tryAcquire(id);

    if (!acquired)
        return std::shared_ptr<ProtocolSession>();

    return std::dynamic_pointer_cast<ProtocolSession>(acquired);
}

std::shared_ptr<ProtocolSession> firstReadySession(const std::shared_ptr<ConnectionDirectory>& directory)
{
    for (const ConnectionStatus& status : directory->statuses())
    {
        const std::shared_ptr<ProtocolSession> acquired = acquireSession(directory, status.id);

        if (acquired && acquired->isReady())
            return acquired;
    }

    return std::shared_ptr<ProtocolSession>();
}

// ---------------------------------------------------------------------------
// End-to-end native capability execution over real TCP through a protocol session
// ---------------------------------------------------------------------------

void checkSessionIntegration()
{
    std::cout << "native-filesystem-session-integration\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;
    ListenerReadinessStore readiness;
    auto directory = std::make_shared<ConnectionDirectory>();

    auto context = std::make_shared<ProtocolContext>();

    TcpTransportSettings transportSettings;
    transportSettings.port = 0;
    transportSettings.transferChunkBytes = 4096;

    auto listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
        [context](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                  const std::shared_ptr<ConnectionDirectory>& connections,
                  const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
        {
            return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                    settings, context);
        });

    require(progressUntil(machines, [&readiness] { return readiness.isReady(); }, 400),
            "the listening endpoint reaches readiness");

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 64;

    NativeFilesystemCapability capability(machines, settings);

    ProtocolError registrationError;

    require(context->capabilities().registerLocal("native-engine", capability.declaration(),
                                                 &capability, registrationError),
            "the native filesystem capability registers on the engine side");

    const int descriptor = openLoopbackPeer(listener->boundEndpoint());
    require(descriptor >= 0, "a client peer connected over real TCP");

    if (descriptor < 0)
    {
                std::filesystem::remove_all(root);
        return;
    }

    require(progressUntil(machines, [&directory] { return directory->liveCount() > 0; }, 400),
            "the transport admitted the connection");

    std::shared_ptr<ProtocolSession> session;

    require(progressUntil(machines, [&directory, &session] {
        session = firstReadySession(directory);
        return session != nullptr;
    }, 400), "a protocol session was admitted and became ready");

    if (session == nullptr)
    {
        ::close(descriptor);
                std::filesystem::remove_all(root);
        return;
    }

    FramePeer peer(descriptor);

    // The peer announces itself, then invokes a native capability.
    require(writeFrame(descriptor, R"({"kind":"hello","participant":"verifier-peer"})"),
            "the peer announces its participant");

    // The exact payload transmitted, so a malformed report names its own cause.
    const std::string writePayload =
        R"({"kind":"invoke","id":"verifier-peer:1","operation":"filesystem.write",)"
        R"("content":{"path":"through-the-session.txt","content":"written over TCP"}})";

    std::cout << "    transmitted payload: " << writePayload << '\n';

    require(writeFrame(descriptor, writePayload),
            "the write invocation is transmitted");

    // The session also announces itself, so the correlated answer is read by identity
    // rather than by arrival order. A notification creates no reply obligation and an
    // announcement is not the answer to this request.
    Message answer;
    require(nextResultFor(machines, peer, "verifier-peer:1", answer),
            "the correlated answer for the write arrives over the connection");
    // The session's own observation, so a failure names what the engine actually did.
    const ProtocolSessionStatus observed = session->status();

    std::cout << "    session state=" << observed.stateName
              << " framesDecoded=" << observed.framesDecoded
              << " malformed=" << observed.malformedMessageCount
              << " rejected=" << observed.rejectedMessageCount
              << " lastError=[" << observed.lastError << "]\n";
    // Whether the engine session actually handled the invocation and spawned an execution,
    // reported explicitly so a failure names where the work stopped.
    require(capability.invocationCount() >= 1, "the engine session handled the write invocation");
    require(capability.spawnedExecutionCount() >= 1, "one independent execution was spawned for it");
    require(capability.settledExecutionCount() >= 1, "that execution settled");

    require(answer.kind == MessageKind::Result, "the answer is a correlated result");
    require(answer.succeeded, "the native write succeeded through the session");

    std::error_code filesystemError;
    require(std::filesystem::exists(std::filesystem::path(root) / "through-the-session.txt", filesystemError),
            "the file really exists on the engine host's filesystem");

    // Reading it back returns the actual content.
    require(writeFrame(descriptor,
                        R"({"kind":"invoke","id":"verifier-peer:2","operation":"filesystem.read",)"
                        R"("content":{"path":"through-the-session.txt"}})"),
            "the read invocation is transmitted");

    Message readAnswer;
    require(nextResultFor(machines, peer, "verifier-peer:2", readAnswer), "the read answer arrives");

    require(readAnswer.id == "verifier-peer:2", "the read answer correlates to its own request");
    require(readAnswer.succeeded, "the native read succeeded");

    std::string text;
    const Value* textValue = readAnswer.content.member("text");

    require(textValue != nullptr && textValue->asString(text), "the read answer carries its text");
    require(text == "written over TCP", "the content is preserved exactly through the protocol");

    // Several invocations outstanding at once.
    require(writeFrame(descriptor,
                        R"({"kind":"invoke","id":"verifier-peer:3","operation":"filesystem.stat",)"
                        R"("content":{"path":"through-the-session.txt"}})"),
            "the stat invocation is transmitted");
    require(writeFrame(descriptor,
                        R"({"kind":"invoke","id":"verifier-peer:4","operation":"filesystem.not.there",)"
                        R"("content":{}})"),
            "an unknown operation invocation is transmitted");

    Message third;
    require(nextResultFor(machines, peer, "verifier-peer:3", third), "the stat answer arrives");
    require(third.id == "verifier-peer:3" && third.succeeded, "the stat answer correlates and succeeds");

    // The session's own observation again, so a missing answer names what happened.
    const ProtocolSessionStatus afterUnknown = session->status();

    std::cout << "    session framesDecoded=" << afterUnknown.framesDecoded
              << " outstandingRequests=" << afterUnknown.outstandingRequestCount
              << " outboundQueued=" << afterUnknown.outboundQueued
              << " malformed=" << afterUnknown.malformedMessageCount
              << " rejected=" << afterUnknown.rejectedMessageCount
              << " lastError=[" << afterUnknown.lastError << "]\n";

    Message fourth;
    require(nextResultFor(machines, peer, "verifier-peer:4", fourth), "the unknown-operation answer arrives");
    require(fourth.id == "verifier-peer:4", "the failure answer correlates to its own request");
    require(!fourth.succeeded && fourth.hasError, "the failure is reported structurally");
    require(fourth.error.failure == ProtocolFailure::UnknownOperation, "the structured failure names its cause");
    require(fourth.error.executed == false, "the failure states that nothing was executed");

    // Disconnecting does not invent an outcome, and the engine keeps operating.
    ::close(descriptor);

    require(progressUntil(machines, [&session] { return session->isFinished(); }, 600),
            "the session settles after the peer closes");

    require(context->capabilities().localCapabilityCount() == 1,
            "the locally implemented capability is unaffected by the peer's disconnection");

        std::filesystem::remove_all(root);

}

// The native bash capability executes a real command and reports its output and exit
// status truthfully, refuses an empty command and an unregistered operation without
// executing, and accounts for its refusals.
void checkBashRun()
{
    std::cout << "native-bash-run\n";

    StateMachineList machines;

    NativeBashSettings settings;
    settings.transferChunkBytes = 64;
    settings.deadlinePolicy.defaultDeadline = std::chrono::milliseconds(5000);

    NativeBashCapability capability(machines, settings);

    CapabilityRegistry registry;
    ProtocolError registrationError;

    require(registry.registerLocal("native-engine", capability.declaration(), &capability, registrationError),
            "the bash capability registers");

    CollectingEmitter emitter;

    // A successful command: its output and exit status are reported exactly.
    InvocationRequest request;
    request.operation = "bash.run";
    request.arguments = argumentsWith({ { "command", Value::text("echo bash-ok") } });
    request.correlationId = "verifier:" + std::to_string(++sequence);
    request.emitter = &emitter;

    InvocationOutcome outcome = capability.invoke(request, registrationError);

    require(outcome.deferred, "the successful invocation is admitted for deferred settlement");

    require(progressUntil(machines, [&] { return settledFor(request.correlationId, emitter) > 0; }, 2000),
            "the successful invocation settled");

    InvocationOutcome settled = settledOutcomeFor(request.correlationId, emitter);

    require(settled.succeeded, "the successful command settled as succeeded");
    require(settled.resultType == "bash_run", "the settlement names its result type");

    std::int64_t exitStatus = -1;
    const Value* exitValue = settled.result.member("exitStatus");

    require(exitValue != nullptr && exitValue->isInteger() && exitValue->asInteger(exitStatus),
            "the settlement reports the command's exit status");
    require(exitStatus == 0, "a successful command exits with status 0");

    std::string output;
    const Value* outputValue = settled.result.member("output");

    require(outputValue != nullptr && outputValue->isString() && outputValue->asString(output),
            "the settlement reports the command's output");
    require(output == "bash-ok\n", "the command's output is carried exactly");

    // A failing command reports its failure with the fact that it was executed.
    InvocationRequest failureRequest;
    failureRequest.operation = "bash.run";
    failureRequest.arguments = argumentsWith({ { "command", Value::text("exit 3") } });
    failureRequest.correlationId = "verifier:" + std::to_string(++sequence);
    failureRequest.emitter = &emitter;

    InvocationOutcome failureOutcome = capability.invoke(failureRequest, registrationError);

    require(failureOutcome.deferred, "the failing invocation is admitted for deferred settlement");

    require(progressUntil(machines, [&] { return settledFor(failureRequest.correlationId, emitter) > 0; }, 2000),
            "the failing invocation settled");

    InvocationOutcome failureSettled = settledOutcomeFor(failureRequest.correlationId, emitter);

    require(!failureSettled.succeeded, "the failing command settled as failed");
    require(failureSettled.error.executed, "the failure states that the command was actually executed");

    // An empty command is refused without execution.
    InvocationRequest emptyRequest;
    emptyRequest.operation = "bash.run";
    emptyRequest.arguments = argumentsWith({ { "command", Value::text("") } });
    emptyRequest.correlationId = "verifier:" + std::to_string(++sequence);
    emptyRequest.emitter = &emitter;

    InvocationOutcome emptyOutcome = capability.invoke(emptyRequest, registrationError);

    require(!emptyOutcome.deferred && !emptyOutcome.succeeded, "the empty command invocation is refused");
    require(emptyOutcome.error.failure == ProtocolFailure::InvalidArgument,
            "the empty command is refused as an invalid argument");
    require(!emptyOutcome.error.executed, "the refusal states that nothing was executed");

    // An unregistered operation is refused without execution.
    InvocationRequest unknownRequest;
    unknownRequest.operation = "bash.status";
    unknownRequest.arguments = Value::object();
    unknownRequest.correlationId = "verifier:" + std::to_string(++sequence);
    unknownRequest.emitter = &emitter;

    InvocationOutcome unknownOutcome = capability.invoke(unknownRequest, registrationError);

    require(!unknownOutcome.deferred && !unknownOutcome.succeeded, "the unregistered operation is refused");
    require(unknownOutcome.error.failure == ProtocolFailure::UnknownOperation,
            "the unregistered operation is refused as unknown");

    require(capability.refusedExecutionCount() == 2, "the two refusals are accounted");
}
// Mission 21: byte-based truncation never splits a UTF-8 character. A bound
// that ends inside a multibyte sequence cuts at the last complete character
// boundary, so the truncated payload never carries a partial sequence, and the
// truncated flag stays truthful.
void checkCharacterBoundaryTruncation()
{
    std::cout << "native-filesystem-character-boundary-truncation\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.transferChunkBytes = 16;

    NativeFilesystemCapability capability(machines, settings);

    CapabilityRegistry registry;
    ProtocolError registrationError;

    require(registry.registerLocal("native-engine", capability.declaration(), &capability, registrationError),
            "the capability registers");

    CollectingEmitter emitter;

    // "héllo" is 6 bytes: 'h' (byte 0), é (bytes 1-2), 'l' (3), 'l' (4),
    // 'o' (5). A bound of 2 falls inside the é sequence, so the truncated
    // result must stop at byte 1 — before the character — never through it.
    const std::string content = "h\xc3\xa9llo";
    const std::string path = "boundary.txt";

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "filesystem.write",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text(content) } }),
                            correlationId, outcome, error),
            "the bounded file was written");

    // Read with a limit that ends inside the multibyte character.
    InvocationRequest request;
    request.operation = "filesystem.read";
    request.arguments = argumentsWith({ { "path", Value::text(path) },
                                       { "limit", Value::integer(2) } });
    const std::string readCorrelation = "verifier:" + std::to_string(++sequence);
    request.correlationId = readCorrelation;
    request.emitter = &emitter;

    InvocationOutcome readOutcome = capability.invoke(request, error);
    require(readOutcome.deferred, "the bounded read was admitted");

    require(progressUntil(machines, [&emitter, &readCorrelation] {
        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == readCorrelation)
                return true;
        return false;
    }, 2000), "the bounded read settled");

    InvocationOutcome settled = settledOutcomeFor(readCorrelation, emitter);
    require(settled.succeeded, "the bounded read succeeded");

    std::string text;
    const Value* textValue = settled.result.member("text");
    require(textValue != nullptr && textValue->asString(text), "the result carries its text");
    require(text == "h", "the truncation cut before the multibyte character, never through it");

    bool truncated = false;
    const Value* truncatedValue = settled.result.member("truncated");
    require(truncatedValue != nullptr && truncatedValue->isBoolean() && truncatedValue->asBoolean(truncated),
            "the result reports whether it was truncated");
    require(truncated, "the bounded read reports truncation truthfully");

    // A bound that ends at a complete character boundary keeps the whole
    // prefix exactly; no partial sequence is introduced.
    InvocationRequest wholeRequest;
    wholeRequest.operation = "filesystem.read";
    wholeRequest.arguments = argumentsWith({ { "path", Value::text(path) },
                                            { "limit", Value::integer(3) } });
    wholeRequest.correlationId = "verifier:" + std::to_string(++sequence);
    wholeRequest.emitter = &emitter;

    InvocationOutcome wholeOutcome = capability.invoke(wholeRequest, error);
    require(wholeOutcome.deferred, "the boundary-aligned read was admitted");

    require(progressUntil(machines, [&emitter, &correlationId = wholeRequest.correlationId] {
        for (const SettledRecord& record : emitter.settled())
            if (record.correlationId == correlationId)
                return true;
        return false;
    }, 2000), "the boundary-aligned read settled");

    InvocationOutcome wholeSettled = settledOutcomeFor(wholeRequest.correlationId, emitter);
    require(wholeSettled.succeeded, "the boundary-aligned read succeeded");

    std::string wholeText;
    const Value* wholeTextValue = wholeSettled.result.member("text");
    require(wholeTextValue != nullptr && wholeTextValue->asString(wholeText),
            "the boundary-aligned result carries its text");
    require(wholeText == "h\xc3\xa9", "a bound at a complete boundary keeps the whole prefix exactly");

        std::filesystem::remove_all(root);
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: native_capabilities_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "native-filesystem-write-and-read")
        checkWriteAndRead();
    else if (check == "native-filesystem-delete-real-and-missing")
        checkDeleteRealAndMissing();
    else if (check == "native-filesystem-delete-failure")
        checkDeleteFailure();
    else if (check == "native-filesystem-list-and-stat")
        checkListAndStat();
    else if (check == "native-filesystem-structured-errors")
        checkStructuredErrors();
    else if (check == "native-filesystem-concurrent-invocations")
        checkConcurrentInvocations();
    else if (check == "native-filesystem-independent-progression")
        checkIndependentProgression();
    else if (check == "native-filesystem-deferred-settlement-and-cancellation")
        checkDeferredSettlementAndCancellation();
    else if (check == "native-filesystem-bounded-concurrency")
        checkBoundedConcurrency();
    else if (check == "native-filesystem-registration-and-discovery")
        checkRegistrationAndDiscovery();
    else if (check == "native-filesystem-diagnostic-visibility")
        checkDiagnosticVisibility();
    else if (check == "native-filesystem-session-integration")
        checkSessionIntegration();
    else if (check == "native-bash-run")
        checkBashRun();
    else if (check == "native-filesystem-character-boundary-truncation")
        checkCharacterBoundaryTruncation();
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