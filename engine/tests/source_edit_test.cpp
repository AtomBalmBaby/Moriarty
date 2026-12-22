/**
 * Focused native verification for the Mission 11.9 native source-editing
 * capability.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code.
 *
 * Every check exercises the production interfaces: the universal capability
 * contract, the native source-editing capability, its independent execution state
 * machines, the registered-instance processor, the established project registry
 * and workspace resolution, and the model-facing adapter catalog. Operations run
 * against real temporary files created inside an isolated storage root by the
 * test itself; nothing outside it is touched and no production data is involved.
 * No VS Code instance is connected or required.
 */

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <functional>
#include <iostream>
#include <string>
#include <thread>
#include <unistd.h>

#include "moriarty/engine/model_tool_adapter.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

using namespace moriarty::engine;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::projects;
using namespace moriarty::engine::inference;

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
        (std::filesystem::temp_directory_path() / "moriarty-source-edit-XXXXXX").string();

    std::string buffer = pattern;
    char* created = ::mkdtemp(&buffer[0]);

    return created == nullptr ? std::string() : std::string(created);
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

// ---------------------------------------------------------------------------
// Plain file helpers.
// ---------------------------------------------------------------------------

std::string readFileText(const std::string& path)
{
    std::FILE* file = std::fopen(path.c_str(), "rb");

    if (file == nullptr)
        return std::string();

    std::string text;
    char buffer[4096];
    std::size_t read = 0;

    while ((read = std::fread(buffer, 1, sizeof(buffer), file)) > 0)
        text.append(buffer, read);

    std::fclose(file);

    return text;
}

void writeFileText(const std::string& path, const std::string& content)
{
    std::FILE* file = std::fopen(path.c_str(), "wb");

    if (file == nullptr)
        return;

    std::fwrite(content.data(), 1, content.size(), file);
    std::fclose(file);
}

// Whether the directory holds any leftover temporary edit file.
bool directoryHasTemporaryFile(const std::string& root)
{
    std::error_code ignored;

    for (const std::filesystem::directory_entry& entry :
         std::filesystem::directory_iterator(root, ignored))
        if (entry.path().filename().string().find(".moriarty-source-edit-") != std::string::npos)
            return true;

    return false;
}

// ---------------------------------------------------------------------------
// An emitter that collects what one invocation actually settled.
// ---------------------------------------------------------------------------

struct SettledRecord
{
    std::string correlationId;
    InvocationOutcome outcome;
};

class CollectingEmitter final : public InvocationEmitter
{
public:
    void emit(std::string_view streamId, std::string_view topic, StreamPhase phase,
              const Value& content) override
    {
        (void)streamId;
        (void)topic;
        (void)phase;
        (void)content;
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

    const std::vector<SettledRecord>& settled() const { return settled_; }

    std::size_t unmatchedCount() const { return unmatched_; }
    std::size_t refusalCount() const { return refusals_; }

private:
    std::vector<SettledRecord> settled_;
    std::unordered_map<std::string, InvocationCancellation> claimed_;
    std::size_t capacity_ = 256;
    std::size_t unmatched_ = 0;
    std::size_t refusals_ = 0;
};

Value argumentsWith(const std::vector<std::pair<std::string, Value>>& members)
{
    Value arguments = Value::object();

    for (const auto& member : members)
        arguments.setMember(member.first, member.second);

    return arguments;
}

// One edit operation object, built flat so its fields stay readable.
Value lineEdit(const std::string& operation)
{
    Value edit = Value::object();
    edit.setMember("operation", Value::text(operation));

    return edit;
}

void setLine(Value& edit, long long line)
{
    edit.setMember("line", Value::integer(line));
}

void setRange(Value& edit, long long startLine, long long endLine)
{
    edit.setMember("start_line", Value::integer(startLine));
    edit.setMember("end_line", Value::integer(endLine));
}

void setContentLines(Value& edit, const std::vector<std::string>& texts)
{
    std::vector<Value> elements;

    for (const std::string& text : texts)
        elements.push_back(Value::text(text));

    edit.setMember("content", Value::array(std::move(elements)));
}

void setContentText(Value& edit, const std::string& text)
{
    edit.setMember("content", Value::text(text));
}

// One edit invocation's arguments, built flat.
Value editArguments(const std::string& path, const std::string& fingerprint,
                    const std::vector<Value>& edits)
{
    Value arguments = Value::object();
    arguments.setMember("path", Value::text(path));
    arguments.setMember("expected_hash", Value::text(fingerprint));
    arguments.setMember("edits", Value::array(edits));

    return arguments;
}

// Correlation identities allocated by this verifier, prefixed so they cannot collide.
std::atomic<std::uint64_t> sequence{ 0 };

// Invoke one operation and drive the registered collection until it settles.
bool invokeAndSettle(StateMachineList& machines,
                     NativeSourceEditCapability& capability,
                     CollectingEmitter& emitter,
                     const std::string& operation,
                     Value arguments,
                     std::string& correlationId,
                     InvocationOutcome& outcome,
                     ProtocolError& error,
                     const std::string& sessionId = std::string(),
                     std::size_t passLimit = 2000)
{
    InvocationRequest request;
    request.operation = operation;
    request.arguments = std::move(arguments);
    request.correlationId = "verifier:" + std::to_string(++sequence);
    request.sessionId = sessionId;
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

InvocationOutcome lastSettled(CollectingEmitter& emitter, const std::string& correlationId)
{
    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == correlationId)
            return record.outcome;

    return InvocationOutcome();
}

std::string memberText(const Value& object, const std::string& name)
{
    const Value* member = object.member(name);

    if (member == nullptr || !member->isString())
        return std::string();

    std::string text;
    member->asString(text);

    return text;
}

std::int64_t memberInteger(const Value& object, const std::string& name)
{
    const Value* member = object.member(name);

    if (member == nullptr || !member->isInteger())
        return -1;

    std::int64_t integer = 0;
    member->asInteger(integer);

    return integer;
}

bool memberBoolean(const Value& object, const std::string& name)
{
    const Value* member = object.member(name);

    if (member == nullptr || !member->isBoolean())
        return false;

    bool boolean = false;
    member->asBoolean(boolean);

    return boolean;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

// File creation and whole-content replacement, with exact preservation and
// explicit replacement semantics for an existing file.
void checkCreateAndReplace()
{
    std::cout << "source-edit-create-and-replace\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string initial = "alpha\nbeta\n";
    const std::string path = root + "/demo.txt";

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text(initial) } }),
                            correlationId, outcome, error),
            "the create invocation settled");

    InvocationOutcome created = lastSettled(emitter, correlationId);

    require(created.succeeded, "the create succeeded");
    require(created.resultType == "source_create", "the create names its result type");
    require(memberBoolean(created.result, "created"), "the create result states creation");
    require(memberInteger(created.result, "bytes") == static_cast<std::int64_t>(initial.size()),
            "the create result reports the exact byte count");
    require(memberText(created.result, "content_hash") == contentFingerprint(initial),
            "the create result reports the whole-document fingerprint");
    require(memberInteger(created.result, "total_lines") == 2,
            "the created file has two source lines");
    require(readFileText(path) == initial, "the created file holds exactly the content");

    // Whole-content replacement against the fingerprint the create reported.
    const std::string replacement = "alpha\nbeta revised\ngamma\n";

    require(invokeAndSettle(machines, capability, emitter, "source.replace",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "expected_hash", Value::text(contentFingerprint(initial)) },
                                           { "content", Value::text(replacement) } }),
                            correlationId, outcome, error),
            "the replace invocation settled");

    InvocationOutcome replaced = lastSettled(emitter, correlationId);

    require(replaced.succeeded, "the replace succeeded");
    require(memberText(replaced.result, "previous_hash") == contentFingerprint(initial),
            "the replace result reports the previous fingerprint");
    require(memberText(replaced.result, "content_hash") == contentFingerprint(replacement),
            "the replace result reports the resulting fingerprint");
    require(memberBoolean(replaced.result, "atomic"), "the replacement is atomic");
    require(readFileText(path) == replacement, "the replaced file holds exactly the new content");

    // Replacing a nonexistent file is reported as such, with actionable recovery.
    require(invokeAndSettle(machines, capability, emitter, "source.replace",
                            argumentsWith({ { "path", Value::text(root + "/missing.txt") },
                                           { "expected_hash", Value::text(contentFingerprint("x")) },
                                           { "content", Value::text("y") } }),
                            correlationId, outcome, error),
            "the replace of a nonexistent file settled");

    InvocationOutcome missing = lastSettled(emitter, correlationId);

    require(!missing.succeeded, "replacing a nonexistent file does not report success");
    require(missing.error.failure == ProtocolFailure::NotFound,
            "the nonexistent condition is reported as NOT_FOUND");
    require(missing.error.message.find("source.create") != std::string::npos,
            "the recovery names the create operation instead of requiring deletion");

    // Creating an existing file is refused with explicit replacement semantics;
    // deletion is never a prerequisite.
    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text("overwrite attempt") } }),
                            correlationId, outcome, error),
            "the create of an existing file settled");

    InvocationOutcome refused = lastSettled(emitter, correlationId);

    require(!refused.succeeded, "creating an existing file does not report success");
    require(refused.error.failure == ProtocolFailure::InvalidArgument,
            "the existing file is refused as an invalid argument");
    require(!refused.error.executed, "nothing was executed, and that is stated");
    require(refused.error.message.find("already exists") != std::string::npos &&
            refused.error.message.find("Deletion is not required") != std::string::npos,
            "the refusal states explicit replacement semantics without requiring deletion");
    require(readFileText(path) == replacement, "the refused create left the file untouched");

    require(capability.settledExecutionCount() == capability.spawnedExecutionCount(),
            "every spawned execution settled");

    cleanup(root);
}

// Reading with line numbers and the whole-document fingerprint.
void checkReadLinesAndFingerprint()
{
    std::cout << "source-edit-read-lines-and-fingerprint\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string content = "alpha\nbeta\ncgamma\n";
    const std::string path = root + "/read.txt";

    writeFileText(path, content);

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(path) } }),
                            correlationId, outcome, error),
            "the read invocation settled");

    InvocationOutcome read = lastSettled(emitter, correlationId);

    require(read.succeeded, "the read succeeded");
    require(read.resultType == "source_read", "the read names its result type");
    require(memberText(read.result, "content_hash") == contentFingerprint(content),
            "the read reports the whole-document fingerprint");
    require(memberInteger(read.result, "total_lines") == 3, "the read reports the total line count");
    require(!memberBoolean(read.result, "truncated"), "a complete read is not truncated");

    const Value* linesValue = read.result.member("lines");

    require(linesValue != nullptr && linesValue->isArray() && linesValue->size() == 3,
            "the read returns every source line");

    if (linesValue != nullptr && linesValue->isArray() && linesValue->size() == 3)
    {
        const Value* first = linesValue->element(0);
        const Value* last = linesValue->element(2);

        require(first != nullptr && memberInteger(*first, "number") == 1 &&
                memberText(*first, "text") == "alpha",
                "the first line carries its number and its exact content");
        require(last != nullptr && memberInteger(*last, "number") == 3 &&
                memberText(*last, "text") == "cgamma",
                "the last line carries its number and its exact content");
    }

    // A nonexistent file is reported as such.
    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(root + "/never.txt") } }),
                            correlationId, outcome, error),
            "the read of a nonexistent file settled");

    InvocationOutcome missing = lastSettled(emitter, correlationId);

    require(!missing.succeeded && missing.error.failure == ProtocolFailure::NotFound,
            "reading a nonexistent file is reported as NOT_FOUND");

    cleanup(root);
}

// Bounded line ranges.
void checkBoundedRange()
{
    std::cout << "source-edit-bounded-range\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/range.txt";
    writeFileText(path, "one\ntwo\nthree\nfour\nfive\n");

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "start_line", Value::integer(2) },
                                           { "end_line", Value::integer(4) } }),
                            correlationId, outcome, error),
            "the bounded read settled");

    InvocationOutcome bounded = lastSettled(emitter, correlationId);

    require(bounded.succeeded, "the bounded read succeeded");
    require(memberInteger(bounded.result, "total_lines") == 5,
            "the bounded read still reports the whole-document line count");
    require(memberInteger(bounded.result, "start_line") == 2 &&
            memberInteger(bounded.result, "end_line") == 4,
            "the bounded read echoes its requested range");

    const Value* linesValue = bounded.result.member("lines");

    require(linesValue != nullptr && linesValue->size() == 3,
            "the bounded read returns exactly the requested lines");

    if (linesValue != nullptr && linesValue->size() == 3)
    {
        require(memberText(*linesValue->element(0), "text") == "two" &&
                memberInteger(*linesValue->element(0), "number") == 2 &&
                memberText(*linesValue->element(2), "text") == "four",
                "the returned lines keep their original numbers and content");
    }

    // Omitting end_line reads to the end without truncation.
    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "start_line", Value::integer(4) } }),
                            correlationId, outcome, error),
            "the open-ended read settled");

    InvocationOutcome open = lastSettled(emitter, correlationId);

    require(open.succeeded && memberInteger(open.result, "end_line") == 5 &&
            !memberBoolean(open.result, "truncated"),
            "omitting end_line reads to the end without truncation");

    // An end beyond the document is clamped and reported as truncated.
    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "start_line", Value::integer(3) },
                                           { "end_line", Value::integer(9) } }),
                            correlationId, outcome, error),
            "the beyond-document read settled");

    InvocationOutcome beyond = lastSettled(emitter, correlationId);

    require(beyond.succeeded && memberBoolean(beyond.result, "truncated") &&
            memberInteger(beyond.result, "end_line") == 5,
            "an end beyond the document is clamped and reported as truncated");

    // An invalid range is refused.
    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "start_line", Value::integer(3) },
                                           { "end_line", Value::integer(2) } }),
                            correlationId, outcome, error),
            "the invalid range read settled");

    InvocationOutcome invalid = lastSettled(emitter, correlationId);

    require(!invalid.succeeded && invalid.error.failure == ProtocolFailure::InvalidArgument,
            "an invalid inclusive range is refused");

    cleanup(root);
}

// Each supported line edit operation.
void checkLineOperations()
{
    std::cout << "source-edit-line-operations\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/ops.txt";
    writeFileText(path, "one\ntwo\nthree\n");

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;
    std::string fingerprint = contentFingerprint("one\ntwo\nthree\n");

    // Replace a range.
    Value replace = lineEdit("replace");
    setRange(replace, 2, 2);
    setContentLines(replace, { "TWO" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { replace }),
                            correlationId, outcome, error),
            "the replace invocation settled");

    InvocationOutcome replaced = lastSettled(emitter, correlationId);

    require(replaced.succeeded, "the range replace succeeded");
    require(readFileText(path) == "one\nTWO\nthree\n", "the replaced line holds exactly the new content");
    require(memberInteger(replaced.result, "edits_applied") == 1, "one edit was applied");
    fingerprint = memberText(replaced.result, "content_hash");

    // Delete a range.
    Value deletion = lineEdit("delete");
    setRange(deletion, 1, 1);

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { deletion }),
                            correlationId, outcome, error),
            "the delete invocation settled");

    require(lastSettled(emitter, correlationId).succeeded, "the range delete succeeded");
    require(readFileText(path) == "TWO\nthree\n", "the deleted line is actually gone");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // Insert before an existing line.
    Value insertion = lineEdit("insert_before");
    setLine(insertion, 2);
    setContentLines(insertion, { "zero" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { insertion }),
                            correlationId, outcome, error),
            "the insert_before invocation settled");

    require(lastSettled(emitter, correlationId).succeeded, "insert_before succeeded");
    require(readFileText(path) == "TWO\nzero\nthree\n", "the inserted line precedes the named line");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // Insert after the last line.
    Value append = lineEdit("insert_after");
    setLine(append, 3);
    setContentLines(append, { "four" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { append }),
                            correlationId, outcome, error),
            "the insert_after invocation settled");

    require(lastSettled(emitter, correlationId).succeeded, "insert_after succeeded");
    require(readFileText(path) == "TWO\nzero\nthree\nfour\n", "the inserted line follows the named line");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // The line shorthand replaces exactly one line.
    Value shorthand = lineEdit("replace");
    setLine(shorthand, 2);
    setContentLines(shorthand, { "zulu" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { shorthand }),
                            correlationId, outcome, error),
            "the line-shorthand replace settled");

    require(lastSettled(emitter, correlationId).succeeded, "the line shorthand succeeded");
    require(readFileText(path) == "TWO\nzulu\nthree\nfour\n",
            "the line shorthand replaces exactly the named line");

    cleanup(root);
}

// Exact text replacement, line-specific and document-wide.
void checkReplaceText()
{
    std::cout << "source-edit-replace-text\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/text.txt";
    writeFileText(path, "greeting hello world\nsecond line\n");

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;
    std::string fingerprint = contentFingerprint("greeting hello world\nsecond line\n");

    // Line-specific exact replacement.
    Value specific = lineEdit("replace_text");
    setLine(specific, 1);
    specific.setMember("old_text", Value::text("hello"));
    setContentText(specific, "hi");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { specific }),
                            correlationId, outcome, error),
            "the line-specific replace_text settled");

    require(lastSettled(emitter, correlationId).succeeded, "the line-specific replacement succeeded");
    require(readFileText(path) == "greeting hi world\nsecond line\n",
            "the exact substring was replaced and the surrounding whitespace preserved");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // Document-wide unique replacement.
    Value unique = lineEdit("replace_text");
    unique.setMember("match_scope", Value::text("unique"));
    unique.setMember("old_text", Value::text("second"));
    setContentText(unique, "SECOND");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { unique }),
                            correlationId, outcome, error),
            "the unique replace_text settled");

    require(lastSettled(emitter, correlationId).succeeded, "the unique replacement succeeded");
    require(readFileText(path) == "greeting hi world\nSECOND line\n",
            "the unique document-wide replacement landed");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // An empty replacement removes the exact text.
    Value removal = lineEdit("replace_text");
    setLine(removal, 1);
    removal.setMember("old_text", Value::text("greeting "));
    setContentText(removal, "");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { removal }),
                            correlationId, outcome, error),
            "the removal replacement settled");

    require(lastSettled(emitter, correlationId).succeeded, "the empty replacement succeeded");
    require(readFileText(path) == "hi world\nSECOND line\n",
            "an empty content removes old_text exactly");
    fingerprint = memberText(lastSettled(emitter, correlationId).result, "content_hash");

    // old_text not on the named line: reported with where it actually is.
    writeFileText(path, "needle here\nother line\n");
    fingerprint = contentFingerprint("needle here\nother line\n");

    Value mispositioned = lineEdit("replace_text");
    setLine(mispositioned, 2);
    mispositioned.setMember("old_text", Value::text("needle"));
    setContentText(mispositioned, "x");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { mispositioned }),
                            correlationId, outcome, error),
            "the mispositioned replace_text settled");

    InvocationOutcome misplaced = lastSettled(emitter, correlationId);

    require(!misplaced.succeeded, "old_text on another line does not report success");
    require(misplaced.error.message.find("is not on line 2") != std::string::npos &&
            misplaced.error.message.find("line 1") != std::string::npos,
            "the refusal names the actual line holding old_text");
    require(readFileText(path) == "needle here\nother line\n", "nothing was changed");

    // old_text occurring multiple times on one line is ambiguous.
    Value repeated = lineEdit("replace_text");
    setLine(repeated, 1);
    repeated.setMember("old_text", Value::text("e"));
    setContentText(repeated, "x");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { repeated }),
                            correlationId, outcome, error),
            "the multiply repeated old_text settled");

    InvocationOutcome ambiguous = lastSettled(emitter, correlationId);

    require(!ambiguous.succeeded &&
            ambiguous.error.message.find("names no single target") != std::string::npos,
            "old_text occurring multiple times on a line names no single target");
    require(readFileText(path) == "needle here\nother line\n", "nothing was changed");

    // Document-wide unique matching rejects multiple occurrences.
    writeFileText(path, "tap tap\n");
    fingerprint = contentFingerprint("tap tap\n");

    Value duplicated = lineEdit("replace_text");
    duplicated.setMember("match_scope", Value::text("unique"));
    duplicated.setMember("old_text", Value::text("tap"));
    setContentText(duplicated, "top");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { duplicated }),
                            correlationId, outcome, error),
            "the ambiguous unique replace_text settled");

    InvocationOutcome uniqueAmbiguous = lastSettled(emitter, correlationId);

    require(!uniqueAmbiguous.succeeded &&
            uniqueAmbiguous.error.message.find("candidate line") != std::string::npos,
            "multiple document-wide matches are reported with candidate lines");
    require(readFileText(path) == "tap tap\n", "nothing was changed");

    // Conflicting targeting is refused.
    Value conflicting = lineEdit("replace_text");
    setLine(conflicting, 1);
    conflicting.setMember("match_scope", Value::text("unique"));
    conflicting.setMember("old_text", Value::text("tap"));
    setContentText(conflicting, "top");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { conflicting }),
                            correlationId, outcome, error),
            "the conflicting targeting settled");

    InvocationOutcome conflict = lastSettled(emitter, correlationId);

    require(!conflict.succeeded &&
            conflict.error.message.find("conflicting replace_text targeting") != std::string::npos,
            "line plus match_scope is refused as conflicting targeting");

    // A newline-bearing old_text cannot cross a line boundary.
    Value crossing = lineEdit("replace_text");
    setLine(crossing, 1);
    crossing.setMember("old_text", Value::text("ta\np"));
    setContentText(crossing, "top");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { crossing }),
                            correlationId, outcome, error),
            "the newline-bearing old_text settled");

    InvocationOutcome newline = lastSettled(emitter, correlationId);

    require(!newline.succeeded &&
            newline.error.message.find("cannot hold a carriage return or a newline") != std::string::npos,
            "old_text cannot cross a line boundary");
    require(readFileText(path) == "tap tap\n", "nothing was changed");

    cleanup(root);
}

// Multiple coordinated edits against one original snapshot.
void checkMultipleEditsOneSnapshot()
{
    std::cout << "source-edit-multiple-edits-one-snapshot\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/multi.txt";
    const std::string original = "first\nsecond\nthird\nfourth\nfifth\n";

    writeFileText(path, original);

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    // Edits supplied bottom-first, against one snapshot; application is
    // normalised, so the supplied order need not be canonical.
    Value replaceFourth = lineEdit("replace");
    setRange(replaceFourth, 4, 4);
    setContentLines(replaceFourth, { "4th revised" });

    Value deleteFifth = lineEdit("delete");
    setRange(deleteFifth, 5, 5);

    Value insertZeroth = lineEdit("insert_before");
    setLine(insertZeroth, 1);
    setContentLines(insertZeroth, { "zeroth" });

    Value replaceThird = lineEdit("replace_text");
    setLine(replaceThird, 3);
    replaceThird.setMember("old_text", Value::text("third"));
    setContentText(replaceThird, "MIDDLE");

    std::vector<Value> edits;
    edits.push_back(replaceFourth);
    edits.push_back(deleteFifth);
    edits.push_back(insertZeroth);
    edits.push_back(replaceThird);

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, contentFingerprint(original), edits),
                            correlationId, outcome, error),
            "the coordinated edit invocation settled");

    InvocationOutcome coordinated = lastSettled(emitter, correlationId);

    require(coordinated.succeeded, "the coordinated edit succeeded");
    require(memberInteger(coordinated.result, "edits_applied") == 4, "all four edits were applied");

    const std::string expected = "zeroth\nfirst\nsecond\nMIDDLE\n4th revised\n";

    require(readFileText(path) == expected,
            "every edit landed against the same snapshot in deterministic order");
    require(memberText(coordinated.result, "content_hash") == contentFingerprint(expected),
            "the result reports the resulting fingerprint");
    require(memberText(coordinated.result, "previous_hash") == contentFingerprint(original),
            "the result reports the original fingerprint");

    const Value* changes = coordinated.result.member("changes");

    require(changes != nullptr && changes->size() == 4,
            "the result reports every actual change in the order the edits were supplied");

    if (changes != nullptr && changes->size() == 4)
    {
        require(memberText(*changes->element(0), "operation") == "replace" &&
                memberInteger(*changes->element(0), "start_line") == 4 &&
                memberInteger(*changes->element(0), "end_line") == 4,
                "change 1 reports its resolved range");
        require(memberText(*changes->element(1), "operation") == "delete" &&
                memberInteger(*changes->element(1), "start_line") == 5,
                "change 2 reports the deleted range");
        require(memberText(*changes->element(2), "operation") == "insert_before" &&
                memberInteger(*changes->element(2), "line") == 1,
                "change 3 reports its insertion line");
        require(memberText(*changes->element(3), "operation") == "replace_text" &&
                memberInteger(*changes->element(3), "line") == 3,
                "change 4 reports its exact-text line");
    }

    cleanup(root);
}

// Stale fingerprints and unusable fingerprints.
void checkStaleFingerprint()
{
    std::cout << "source-edit-stale-fingerprint\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/stale.txt";
    const std::string original = "alpha\nbeta\n";

    writeFileText(path, original);

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    // The file changes outside the invocation after the fingerprint was taken.
    const std::string external = "alpha\nbeta\ngamma\n";
    writeFileText(path, external);

    Value staleEdit = lineEdit("replace");
    setLine(staleEdit, 1);
    setContentLines(staleEdit, { "ALPHA" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, contentFingerprint(original), { staleEdit }),
                            correlationId, outcome, error),
            "the stale edit settled");

    InvocationOutcome stale = lastSettled(emitter, correlationId);

    require(!stale.succeeded, "a stale fingerprint does not report success");
    require(stale.error.failure == ProtocolFailure::InvalidArgument,
            "the stale condition is reported as an invalid argument");
    require(stale.error.message.find("the file changed since the fingerprint was taken") != std::string::npos &&
            stale.error.message.find(contentFingerprint(external)) != std::string::npos,
            "the stale report names the current fingerprint for recovery");
    require(readFileText(path) == external, "no changes were applied to the changed file");

    // The same for a whole-content replacement.
    require(invokeAndSettle(machines, capability, emitter, "source.replace",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "expected_hash", Value::text(contentFingerprint(original)) },
                                           { "content", Value::text("replaced") } }),
                            correlationId, outcome, error),
            "the stale replace settled");

    require(!lastSettled(emitter, correlationId).succeeded,
            "a stale replacement does not report success");
    require(readFileText(path) == external, "the replacement left the changed file untouched");

    // A missing expected_hash is mandatory.
    require(invokeAndSettle(machines, capability, emitter, "source.replace",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "content", Value::text("replaced") } }),
                            correlationId, outcome, error),
            "the missing-fingerprint replace settled");

    InvocationOutcome missing = lastSettled(emitter, correlationId);

    require(!missing.succeeded &&
            missing.error.message.find("expected_hash is mandatory") != std::string::npos,
            "a missing expected_hash is refused with its recovery");

    // An unsupported algorithm is reported, not accommodated.
    require(invokeAndSettle(machines, capability, emitter, "source.replace",
                            argumentsWith({ { "path", Value::text(path) },
                                           { "expected_hash", Value::text("xxh64:0000000000000000") },
                                           { "content", Value::text("replaced") } }),
                            correlationId, outcome, error),
            "the unsupported-algorithm replace settled");

    InvocationOutcome unsupported = lastSettled(emitter, correlationId);

    require(!unsupported.succeeded &&
            unsupported.error.message.find("unsupported content fingerprint algorithm") != std::string::npos,
            "an unsupported fingerprint algorithm is reported explicitly");

    cleanup(root);
}

// Ambiguous, overlapping and no-op edits, and failed-edit atomicity.
void checkAmbiguousAndOverlapping()
{
    std::cout << "source-edit-ambiguous-and-overlapping-edits\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    const std::string path = root + "/overlap.txt";
    const std::string original = "one\ntwo\nthree\n";
    const std::string fingerprint = contentFingerprint(original);

    writeFileText(path, original);

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    // Overlapping ranges.
    Value firstRange = lineEdit("replace");
    setRange(firstRange, 1, 2);
    setContentLines(firstRange, { "x" });

    Value secondRange = lineEdit("replace");
    setRange(secondRange, 2, 3);
    setContentLines(secondRange, { "y" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { firstRange, secondRange }),
                            correlationId, outcome, error),
            "the overlapping edits settled");

    InvocationOutcome overlapping = lastSettled(emitter, correlationId);

    require(!overlapping.succeeded &&
            overlapping.error.message.find("Edits overlap") != std::string::npos,
            "overlapping edits are refused");
    require(readFileText(path) == original, "no partial modification occurred");

    // Inserts at the same boundary: insert_after line 1 and insert_before
    // line 2 name the same offset, so they are refused as one insertion.
    Value insertBefore = lineEdit("insert_before");
    setLine(insertBefore, 2);
    setContentLines(insertBefore, { "p" });

    Value insertAfter = lineEdit("insert_after");
    setLine(insertAfter, 1);
    setContentLines(insertAfter, { "q" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { insertBefore, insertAfter }),
                            correlationId, outcome, error),
            "the touched-boundary inserts settled");

    InvocationOutcome touched = lastSettled(emitter, correlationId);

    require(!touched.succeeded &&
            touched.error.message.find("same/touched boundary") != std::string::npos,
            "inserts at the same or touched boundary are refused");
    require(readFileText(path) == original, "no partial modification occurred");

    // Ambiguous inclusive range targeting.
    Value ambiguousRange = lineEdit("replace");
    setLine(ambiguousRange, 1);
    ambiguousRange.setMember("start_line", Value::integer(1));
    ambiguousRange.setMember("end_line", Value::integer(2));
    setContentLines(ambiguousRange, { "x" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { ambiguousRange }),
                            correlationId, outcome, error),
            "the ambiguous range settled");

    InvocationOutcome ambiguous = lastSettled(emitter, correlationId);

    require(!ambiguous.succeeded &&
            ambiguous.error.message.find("Ambiguous inclusive range") != std::string::npos,
            "combining line with a range field is refused");

    // An unknown operation.
    Value unknownOperation = lineEdit("swap");
    setLine(unknownOperation, 1);
    setContentLines(unknownOperation, { "x" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { unknownOperation }),
                            correlationId, outcome, error),
            "the unknown operation settled");

    InvocationOutcome unknown = lastSettled(emitter, correlationId);

    require(!unknown.succeeded &&
            unknown.error.message.find("Unknown line operation") != std::string::npos,
            "an unknown operation is refused by name");

    // An unexpected field for the operation.
    Value unexpectedField = lineEdit("delete");
    setLine(unexpectedField, 1);
    setContentLines(unexpectedField, { "x" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { unexpectedField }),
                            correlationId, outcome, error),
            "the unexpected field settled");

    InvocationOutcome unexpected = lastSettled(emitter, correlationId);

    require(!unexpected.succeeded &&
            unexpected.error.message.find("Unexpected field") != std::string::npos,
            "an unexpected field for the operation is refused");

    // A no-op edit performs no mutation.
    Value noop = lineEdit("replace");
    setRange(noop, 1, 1);
    setContentLines(noop, { "one" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { noop }),
                            correlationId, outcome, error),
            "the no-op edit settled");

    InvocationOutcome noMutation = lastSettled(emitter, correlationId);

    require(!noMutation.succeeded &&
            noMutation.error.message.find("No mutation was performed") != std::string::npos,
            "an edit that changes nothing reports no mutation");
    require(readFileText(path) == original, "the file is untouched");

    // Failed-edit atomicity: one valid edit and one invalid edit leave nothing.
    Value validEdit = lineEdit("replace");
    setLine(validEdit, 1);
    setContentLines(validEdit, { "ONE" });

    Value invalidEdit = lineEdit("delete");
    setRange(invalidEdit, 2, 9);

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(path, fingerprint, { validEdit, invalidEdit }),
                            correlationId, outcome, error),
            "the partially invalid edit settled");

    InvocationOutcome partial = lastSettled(emitter, correlationId);

    require(!partial.succeeded, "the partially invalid edit does not report success");
    require(readFileText(path) == original,
            "validation failure produced no partial modification");
    require(!directoryHasTemporaryFile(root), "no temporary file was left behind");

    require(capability.settledExecutionCount() == capability.spawnedExecutionCount(),
            "every spawned execution settled");

    cleanup(root);
}

// Unicode, whitespace and line-ending preservation.
void checkUnicodeWhitespaceLineEndings()
{
    std::cout << "source-edit-unicode-whitespace-line-endings\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    // A CRLF document keeps its line endings through an edit.
    const std::string crlfPath = root + "/crlf.txt";
    const std::string crlfOriginal = "alpha\r\nb\u00e9ta\r\n";

    writeFileText(crlfPath, crlfOriginal);

    Value crlfEdit = lineEdit("replace");
    setLine(crlfEdit, 2);
    setContentLines(crlfEdit, { "b\u00e9ta revised" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(crlfPath, contentFingerprint(crlfOriginal), { crlfEdit }),
                            correlationId, outcome, error),
            "the CRLF edit settled");

    require(lastSettled(emitter, correlationId).succeeded, "the CRLF edit succeeded");

    const std::string crlfExpected = "alpha\r\nb\u00e9ta revised\r\n";

    require(readFileText(crlfPath) == crlfExpected,
            "the CRLF document keeps its line endings and its Unicode content exactly");
    require(memberText(lastSettled(emitter, correlationId).result, "eol") == "\r\n",
            "the edit result reports the document's own line ending");

    // A read returns the lines exactly, without inventing a line for the ending.
    require(invokeAndSettle(machines, capability, emitter, "source.read",
                            argumentsWith({ { "path", Value::text(crlfPath) } }),
                            correlationId, outcome, error),
            "the CRLF read settled");

    InvocationOutcome crlfRead = lastSettled(emitter, correlationId);

    require(crlfRead.succeeded && memberInteger(crlfRead.result, "total_lines") == 2,
            "a CRLF document has two source lines");

    const Value* crlfLines = crlfRead.result.member("lines");

    require(crlfLines != nullptr && crlfLines->size() == 2 &&
            memberText(*crlfLines->element(0), "text") == "alpha" &&
            memberText(*crlfLines->element(1), "text") == "b\u00e9ta revised",
            "the CRLF lines are returned with their content exact");

    // An LF document without a trailing newline keeps that semantics.
    const std::string unterminatedPath = root + "/unterminated.txt";
    writeFileText(unterminatedPath, "alpha\nbeta");

    Value appendEdit = lineEdit("insert_after");
    setLine(appendEdit, 2);
    setContentLines(appendEdit, { "gamma" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(unterminatedPath, contentFingerprint("alpha\nbeta"),
                                          { appendEdit }),
                            correlationId, outcome, error),
            "the unterminated insert settled");

    require(lastSettled(emitter, correlationId).succeeded, "the insert succeeded");
    require(readFileText(unterminatedPath) == "alpha\nbeta\ngamma",
            "inserting after an unterminated last line terminates it without adding a trailing newline");

    // Deleting an unterminated last line removes its preceding separator.
    Value deleteEdit = lineEdit("delete");
    setRange(deleteEdit, 3, 3);

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(unterminatedPath, contentFingerprint("alpha\nbeta\ngamma"),
                                          { deleteEdit }),
                            correlationId, outcome, error),
            "the unterminated delete settled");

    require(lastSettled(emitter, correlationId).succeeded, "the delete succeeded");
    require(readFileText(unterminatedPath) == "alpha\nbeta",
            "deleting the unterminated last line restores the original semantics");

    // Indentation and whitespace survive an exact replacement inside a line.
    const std::string indentedPath = root + "/indented.txt";
    const std::string indented = "    let value = 1;\n\treturn value;\n";

    writeFileText(indentedPath, indented);

    Value indentedEdit = lineEdit("replace_text");
    setLine(indentedEdit, 1);
    indentedEdit.setMember("old_text", Value::text("1"));
    setContentText(indentedEdit, "2");

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments(indentedPath, contentFingerprint(indented), { indentedEdit }),
                            correlationId, outcome, error),
            "the indented replacement settled");

    require(lastSettled(emitter, correlationId).succeeded, "the indented replacement succeeded");
    require(readFileText(indentedPath) == "    let value = 2;\n\treturn value;\n",
            "indentation, tabs and surrounding whitespace are preserved exactly");

    // Wide Unicode content survives creation and reading.
    const std::string unicodePath = root + "/unicode.txt";
    const std::string unicode = "h\u00e9llo \u6f22\u5b57 \U0001F600\n";

    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text(unicodePath) },
                                           { "content", Value::text(unicode) } }),
                            correlationId, outcome, error),
            "the Unicode create settled");

    require(readFileText(unicodePath) == unicode, "wide Unicode content is preserved exactly");
    require(memberText(lastSettled(emitter, correlationId).result, "content_hash") ==
            contentFingerprint(unicode),
            "the fingerprint covers the Unicode bytes exactly");

    cleanup(root);
}

// Project isolation across distinct worktrees.
void checkProjectIsolation()
{
    std::cout << "source-edit-project-isolation\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    const std::string worktreeA = root + "/worktree-a";
    const std::string worktreeB = root + "/worktree-b";

    std::filesystem::create_directories(worktreeA);
    std::filesystem::create_directories(worktreeB);

    ProjectRegistry registry;
    WorkspaceResolver resolver(&registry);

    ProjectInfo projectA;
    ProjectInfo projectB;
    std::string canonical;
    std::string message;

    require(canonicalWorkspacePath(worktreeA, canonical, message), "worktree A canonicalizes");
    projectA.id = projectIdForWorkspace(canonical);
    projectA.name = "worktree-a";
    projectA.workspaceRoot = canonical;
    projectLocalPaths(canonical, projectA.configPath, projectA.databasePath);
    projectA.createdAt = currentTimestamp();

    require(canonicalWorkspacePath(worktreeB, canonical, message), "worktree B canonicalizes");
    projectB.id = projectIdForWorkspace(canonical);
    projectB.name = "worktree-b";
    projectB.workspaceRoot = canonical;
    projectLocalPaths(canonical, projectB.configPath, projectB.databasePath);
    projectB.createdAt = currentTimestamp();

    require(projectA.id != projectB.id, "distinct worktrees are distinct projects");
    require(registry.admit(projectA, message), "worktree A project is admitted");
    require(registry.admit(projectB, message), "worktree B project is admitted");

    resolver.rememberSessionProject("session-a", projectA.id);
    resolver.rememberSessionProject("session-b", projectB.id);

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;
    settings.workspaceResolver = &resolver;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    // A relative path resolves against the originating session's own workspace.
    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text("notes.txt") },
                                           { "content", Value::text("a notes\n") } }),
                            correlationId, outcome, error, "session-a"),
            "session A creation settled");

    require(lastSettled(emitter, correlationId).succeeded, "session A creation succeeded");
    require(readFileText(worktreeA + "/notes.txt") == "a notes\n",
            "session A's relative path landed in worktree A");
    require(!std::filesystem::exists(worktreeB + "/notes.txt"),
            "worktree B is untouched by session A");

    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text("notes.txt") },
                                           { "content", Value::text("b notes\n") } }),
                            correlationId, outcome, error, "session-b"),
            "session B creation settled");

    require(lastSettled(emitter, correlationId).succeeded, "session B creation succeeded");
    require(readFileText(worktreeB + "/notes.txt") == "b notes\n",
            "session B's relative path landed in worktree B");
    require(readFileText(worktreeA + "/notes.txt") == "a notes\n",
            "no cross-project contamination occurred");

    // An edit resolves against the same originating project.
    Value projectEdit = lineEdit("replace");
    setLine(projectEdit, 1);
    setContentLines(projectEdit, { "A notes revised" });

    require(invokeAndSettle(machines, capability, emitter, "source.edit",
                            editArguments("notes.txt", contentFingerprint("a notes\n"), { projectEdit }),
                            correlationId, outcome, error, "session-a"),
            "session A edit settled");

    require(lastSettled(emitter, correlationId).succeeded, "session A edit succeeded");
    require(readFileText(worktreeA + "/notes.txt") == "A notes revised\n",
            "the edit landed in session A's own worktree");

    cleanup(root);
}

// Authorization boundaries: unassociated sessions and absolute paths.
void checkAuthorizationBoundaries()
{
    std::cout << "source-edit-authorization-boundaries\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    ProjectRegistry registry;
    WorkspaceResolver resolver(&registry);

    // An explicitly unassociated session: its relative paths resolve against the
    // configured base directory, and no association is invented.
    resolver.rememberSessionProject("session-c", "default");

    const projects::WorkspaceResolution unassociated = resolver.resolve("session-c");

    require(!unassociated.resolved, "the unassociated session resolves to no project");

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;
    settings.workspaceResolver = &resolver;

    NativeSourceEditCapability capability(machines, settings);
    CollectingEmitter emitter;

    InvocationOutcome outcome;
    ProtocolError error;
    std::string correlationId;

    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text("fallback.txt") },
                                           { "content", Value::text("fallback\n") } }),
                            correlationId, outcome, error, "session-c"),
            "the unassociated session creation settled");

    require(lastSettled(emitter, correlationId).succeeded, "the unassociated creation succeeded");
    require(readFileText(root + "/fallback.txt") == "fallback\n",
            "an unassociated session's relative path resolves against the base directory");

    // A session without any recorded association at all behaves the same way;
    // the absence is never accommodated with an invented workspace.
    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text("unrecorded.txt") },
                                           { "content", Value::text("unrecorded\n") } }),
                            correlationId, outcome, error, "session-unknown"),
            "the unrecorded session creation settled");

    require(lastSettled(emitter, correlationId).succeeded, "the unrecorded creation succeeded");
    require(readFileText(root + "/unrecorded.txt") == "unrecorded\n",
            "an invocation without a resolved association uses the base directory");

    // An absolute path is used exactly as supplied: no editor file-operation
    // restriction is applied by the native engine.
    const std::string absolute = root + "/absolute.txt";

    require(invokeAndSettle(machines, capability, emitter, "source.create",
                            argumentsWith({ { "path", Value::text(absolute) },
                                           { "content", Value::text("absolute\n") } }),
                            correlationId, outcome, error, "session-c"),
            "the absolute path creation settled");

    require(lastSettled(emitter, correlationId).succeeded, "the absolute creation succeeded");
    require(readFileText(absolute) == "absolute\n",
            "the absolute path was used exactly as supplied");

    cleanup(root);
}

// Registration, discovery and the model-facing catalog.
void checkRegistrationAndCatalog()
{
    std::cout << "source-edit-registration-and-catalog\n";

    const std::string root = isolatedRoot();
    require(!root.empty(), "an isolated storage root was created");

    if (root.empty())
        return;

    StateMachineList machines;

    SourceEditSettings settings;
    settings.baseDirectory = root;

    NativeSourceEditCapability capability(machines, settings);

    CapabilityRegistry registry;
    ProtocolError registrationError;

    require(registry.registerLocal("native-engine", capability.declaration(), &capability,
                                   registrationError),
            "the source capability registers through the universal contract");

    const std::vector<CapabilityDeclaration> catalog = registry.catalogFor("session-catalog");

    bool carried = false;
    std::size_t operationCount = 0;

    for (const CapabilityDeclaration& declaration : catalog)
        if (declaration.namespaceName == sourceNamespace)
        {
            carried = true;
            operationCount = declaration.operations.size();
        }

    require(carried, "the source namespace appears in the session's project-aware catalog");
    require(operationCount == 4, "the catalog carries read, create, replace and edit");

    ModelToolAdapter adapter;

    std::vector<Value> tools;
    std::string message;

    const std::size_t encoded = adapter.encodeCatalog(catalog, tools, message,
                                                     universalCommonParameters());

    require(encoded == operationCount && message.empty(),
            "every source operation encodes into the model-facing catalog");

    bool hasEditFunction = false;

    for (const Value& tool : tools)
    {
        const Value* function = tool.member("function");

        if (function != nullptr && memberText(*function, "name") == "source_edit")
            hasEditFunction = true;
    }

    require(hasEditFunction, "the model-facing function name presents the dotted address");

    ResolvedOperation resolved;
    std::string resolveMessage;

    require(adapter.resolveOperation("source_edit", resolved, resolveMessage) &&
            resolved.operation == "source.edit",
            "a model call resolves back to the exact canonical operation");

    // The universal purpose parameter is invocation metadata, not an operation
    // argument: it is extracted and the operation arguments carry no universal
    // parameter.
    Value purposeEdit = lineEdit("replace");
    setLine(purposeEdit, 1);
    setContentLines(purposeEdit, { "y" });

    Value arguments = argumentsWith({ { "path", Value::text("x.txt") },
                                      { "expected_hash", Value::text(contentFingerprint("x\n")) },
                                      { "edits", Value::array(std::vector<Value>{ purposeEdit }) },
                                      { "purpose", Value::text("rename the first line") } });

    const CanonicalToolCall call = adapter.translateCall(0, "call-1", "source_edit",
                                                         arguments.serialize());

    require(call.complete && call.operationResolved,
            "the model call translates into a complete canonical invocation");
    require(call.purpose == "rename the first line",
            "the stated purpose is carried as invocation metadata");
    require(call.arguments.member("purpose") == nullptr,
            "the operation arguments carry no universal parameter");

    cleanup(root);
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: source_edit_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "source-edit-create-and-replace")
        checkCreateAndReplace();
    else if (check == "source-edit-read-lines-and-fingerprint")
        checkReadLinesAndFingerprint();
    else if (check == "source-edit-bounded-range")
        checkBoundedRange();
    else if (check == "source-edit-line-operations")
        checkLineOperations();
    else if (check == "source-edit-replace-text")
        checkReplaceText();
    else if (check == "source-edit-multiple-edits-one-snapshot")
        checkMultipleEditsOneSnapshot();
    else if (check == "source-edit-stale-fingerprint")
        checkStaleFingerprint();
    else if (check == "source-edit-ambiguous-and-overlapping-edits")
        checkAmbiguousAndOverlapping();
    else if (check == "source-edit-unicode-whitespace-line-endings")
        checkUnicodeWhitespaceLineEndings();
    else if (check == "source-edit-project-isolation")
        checkProjectIsolation();
    else if (check == "source-edit-authorization-boundaries")
        checkAuthorizationBoundaries();
    else if (check == "source-edit-registration-and-catalog")
        checkRegistrationAndCatalog();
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