//
// Native filesystem capability implementation.
//
// Standard C++ and operating-system facilities are used directly. No VS Code file-operation
// restriction is reproduced here: the operating system and this capability's own explicit
// resource boundaries apply. Every actual operating-system result is returned, including a
// genuine failure, and a nonexistent file is reported as such rather than accommodated.
//
// Each execution is an ordinary independently registered state machine that owns its own
// progression, timeout, result and cleanup. Blocking file work is progressed in bounded
// increments across scheduling opportunities, so it never obstructs unrelated state
// machines and never blocks the processing context.
//

#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/process_execution.h"
#include "moriarty/engine/text_sanitize.h"
#include <fstream>

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <utility>
#include <vector>
#include <algorithm>
#include <openssl/evp.h>
#include <chrono>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>

namespace moriarty::engine::capabilities
{

namespace
{

protocol::ParameterDeclaration parameter(const std::string& name, const std::string& type,
                                         const std::string& description, bool required,
                                         bool hasDefault = false, protocol::Value defaultValue = protocol::Value())
{
    protocol::ParameterDeclaration declaration;

    declaration.name = name;
    declaration.type = type;
    declaration.description = description;
    declaration.required = required;
    declaration.hasDefault = hasDefault;

    if (hasDefault)
        declaration.defaultValue = std::move(defaultValue);

    return declaration;
}

protocol::OperationDeclaration operation(const std::string& name, const std::string& description,
                                         const std::string& resultType,
                                         std::vector<protocol::ParameterDeclaration> parameters,
                                         bool streamed)
{
    protocol::OperationDeclaration declaration;

    declaration.name = name;
    declaration.description = description;
    declaration.resultType = resultType;
    declaration.parameters = std::move(parameters);
    declaration.streamed = streamed;
    declaration.receiverDependent = false;

    return declaration;
}

protocol::ProtocolError failure(protocol::ProtocolFailure kind, const std::string& message,
                                bool executed, bool retryable)
{
    protocol::ProtocolError error;

    error.failure = kind;
    error.message = message;
    error.executed = executed;
    error.retryable = retryable;

    return error;
}

// A monotonic stream identity, allocated by this implementation and never reused.
std::atomic<std::uint64_t> streamSequence{ 0 };

std::string nextStreamId()
{
    return "filesystem-stream-" + std::to_string(streamSequence.fetch_add(1));
}

std::int64_t integerArgument(const protocol::Value& arguments, const std::string& name, std::int64_t fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    std::int64_t integer = 0;

    if (value->isInteger() && value->asInteger(integer))
        return integer;

    return fallback;
}

std::string stringArgument(const protocol::Value& arguments, const std::string& name, const std::string& fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    std::string text;

    if (value->isString() && value->asString(text))
        return text;

    return fallback;
}

bool booleanArgument(const protocol::Value& arguments, const std::string& name, bool fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    bool boolean = false;

    if (value->isBoolean() && value->asBoolean(boolean))
        return boolean;

    return fallback;
}

// One refusal. The outcome carries the structured failure and the caller's error reports the
// same failure, so a refusal is stated consistently at both surfaces rather than only at
// one of them.
protocol::InvocationOutcome refusal(protocol::ProtocolError& error, protocol::ProtocolFailure kind,
                                   const std::string& message, bool executed, bool retryable)
{
    error = failure(kind, message, executed, retryable);

    protocol::InvocationOutcome outcome;

    outcome.succeeded = false;
    outcome.error = error;

    return outcome;
}

void closeFile(std::FILE*& file)
{
    if (file == nullptr)
        return;

    std::fclose(file);
    file = nullptr;
}

std::string posixError(int code)
{
    return "operating-system error " + std::to_string(code);
}

// The requested bound, limited by the configured maximum rather than silently
// accommodated beyond it.
std::size_t boundedRequest(std::int64_t requested, std::size_t maximum)
{
    if (requested <= 0)
        return maximum;

    const std::size_t value = static_cast<std::size_t>(requested);

    return value < maximum ? value : maximum;
}

}

FilesystemOperation filesystemOperationFromName(std::string_view name)
{
    if (name == "read")
        return FilesystemOperation::Read;

    if (name == "write")
        return FilesystemOperation::Write;

    if (name == "delete")
        return FilesystemOperation::Delete;

    if (name == "list")
        return FilesystemOperation::List;

    if (name == "stat")
        return FilesystemOperation::Stat;

    return FilesystemOperation::Unknown;
}

bool NativeCapabilitySettings::validate(std::string& message) const
{
    message.clear();

    if (maximumReadBytes == 0 || maximumWriteBytes == 0 || maximumListEntries == 0)
    {
        message = "a filesystem boundary must be positive";
        return false;
    }

    if (transferChunkBytes == 0)
    {
        message = "the transfer increment must be positive";
        return false;
    }

    if (maximumConcurrentWorkers == 0)
    {
        message = "the concurrent execution bound must be positive";
        return false;
    }

    if (operationTimeout.count() <= 0)
    {
        message = "the execution timeout must be positive";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// One filesystem execution
// ---------------------------------------------------------------------------

FilesystemWorker::FilesystemWorker(const StateMachineList& machines,
                                   NativeCapabilitySettings settings,
                                   NativeFilesystemCapability* owner,
                                   FilesystemOperation operation,
                                   std::string path,
                                   protocol::Value arguments,
                                   std::string correlationId,
                                   protocol::InvocationEmitter* emitter)
    : machines_(machines),
      settings_(std::move(settings)),
      owner_(owner),
      operation_(operation),
      path_(std::move(path)),
      arguments_(std::move(arguments)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      bound_(settings_.maximumReadBytes)
{
    state = filesystem::VALIDATE;
}

FilesystemWorker::~FilesystemWorker()
{
    // Owned runtime resources are released here as well, so an execution that never
    // reached settlement cannot leave a descriptor open.
    closeFile(file_);
}

std::string FilesystemWorker::implementationName() const
{
    return "filesystem-execution";
}

std::string FilesystemWorker::describeState(StateValue value) const
{
    switch (value)
    {
        case filesystem::VALIDATE:
            return "filesystem:VALIDATE";

        case filesystem::EXECUTE:
            return "filesystem:EXECUTE";

        case filesystem::PROGRESS:
            return "filesystem:PROGRESS";

        case filesystem::SETTLE:
            return "filesystem:SETTLE";

        case moriarty::engine::system::SHUTDOWN:
            return "system:SHUTDOWN";

        case moriarty::engine::system::ERROR:
            return "system:ERROR";

        case moriarty::engine::system::FINISHED:
            return "system:FINISHED";

        default:
            return "filesystem:unknown";
    }
}

FilesystemOperation FilesystemWorker::operation() const
{
    return operation_;
}

std::string FilesystemWorker::path() const
{
    return path_;
}

void FilesystemWorker::requestCancellation()
{
    // A request, not an assertion. The execution reports what actually happened.
    cancellationRequested_.store(true);
}

bool FilesystemWorker::cancellationRequested() const
{
    return cancellationRequested_.load();
}

std::size_t FilesystemWorker::incrementsEmitted() const
{
    return incrementsEmitted_;
}

std::size_t FilesystemWorker::bytesTransferred() const
{
    return transferred_;
}

bool FilesystemWorker::settled() const
{
    return settled_;
}

protocol::InvocationOutcome FilesystemWorker::outcome() const
{
    return outcome_;
}

bool FilesystemWorker::timedOut() const
{
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - stateEnteredAt());

    return elapsed >= settings_.operationTimeout;
}

void FilesystemWorker::validate()
{
    if (path_.empty())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "a filesystem operation requires a path", false, true);

        return;
    }

    // A relative path resolves against the engine's working directory. An absolute path
    // is used exactly as supplied: no editor restriction is applied here.
    if (!std::filesystem::path(path_).is_absolute() && !settings_.baseDirectory.empty())
        path_ = (std::filesystem::path(settings_.baseDirectory) / std::filesystem::path(path_))
                    .lexically_normal().string();

    if (operation_ == FilesystemOperation::Unknown)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::UnknownOperation,
                                 "the filesystem capability does not provide this operation", false, false);
    }
}

void FilesystemWorker::executeOperation()
{
    const std::string path = path_;

    switch (operation_)
    {
        case FilesystemOperation::Read:
        {
            file_ = std::fopen(path.c_str(), "rb");

            if (file_ == nullptr)
            {
                const int code = errno;

                outcome_.succeeded = false;
                outcome_.error = failure(code == ENOENT ? protocol::ProtocolFailure::NotFound
                                                        : protocol::ProtocolFailure::Internal,
                                         code == ENOENT ? "no such file: " + path
                                                         : "the file could not be opened: " + path +
                                                               " (" + posixError(code) + ")",
                                         false,
                                         code == ENOENT ? false : true);

                return;
            }

            bound_ = boundedRequest(integerArgument(arguments_, "limit",
                                                  static_cast<std::int64_t>(settings_.maximumReadBytes)),
                                    settings_.maximumReadBytes);

            streamId_ = nextStreamId();
            streamOpen_ = true;

            if (emitter_ != nullptr)
                emitter_->emit(streamId_, "filesystem", protocol::StreamPhase::Begin, protocol::Value::null());
        }

        break;

        case FilesystemOperation::Write:
        {
            const std::string content = stringArgument(arguments_, "content", std::string());
            const bool append = booleanArgument(arguments_, "append", false);

            if (content.size() > settings_.maximumWriteBytes)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                         "the content exceeds the configured write bound of " +
                                         std::to_string(settings_.maximumWriteBytes) + " bytes",
                                         false,
                                         false);

                return;
            }

            file_ = std::fopen(path.c_str(), append ? "ab" : "wb");

            if (file_ == nullptr)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the file could not be opened for writing: " + path,
                                         false,
                                         true);

                return;
            }

            accumulated_ = content;
            transferred_ = 0;
            bound_ = settings_.maximumWriteBytes;

            streamId_ = nextStreamId();
            streamOpen_ = true;

            if (emitter_ != nullptr)
                emitter_->emit(streamId_, "filesystem", protocol::StreamPhase::Begin, protocol::Value::null());
        }

        break;

        case FilesystemOperation::Delete:
        {
            std::error_code error;

            const bool existed = std::filesystem::exists(path, error);

            if (error)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the path could not be examined: " + path + " (" + error.message() + ")",
                                         false,
                                         true);

                return;
            }

            if (!existed)
            {
                // A nonexistent file is a real result, reported as such rather than
                // accommodated into a success.
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::NotFound,
                                         "no such file: " + path,
                                         false,
                                         false);

                return;
            }

            const bool removed = std::filesystem::remove(path, error);

            if (!removed)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the file could not be deleted: " + path + " (" + error.message() + ")",
                                         true,
                                         true);

                return;
            }

            protocol::Value result = protocol::Value::object();
            result.setMember("path", protocol::Value::text(path));
            result.setMember("deleted", protocol::Value::boolean(true));

            outcome_.succeeded = true;
            outcome_.resultType = "filesystem_delete";
            outcome_.result = std::move(result);
        }

        break;

        case FilesystemOperation::Stat:
        {
            std::error_code error;

            const std::filesystem::file_status status = std::filesystem::status(path, error);

            if (error || status.type() == std::filesystem::file_type::not_found)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::NotFound,
                                         "no such file: " + path,
                                         false,
                                         false);

                return;
            }

            protocol::Value result = protocol::Value::object();

            result.setMember("path", protocol::Value::text(path));
            result.setMember("exists", protocol::Value::boolean(true));
            result.setMember("isDirectory",
                             protocol::Value::boolean(status.type() == std::filesystem::file_type::directory));
            result.setMember("isRegular",
                             protocol::Value::boolean(status.type() == std::filesystem::file_type::regular));

            std::error_code symlinkError;
            result.setMember("isSymbolicLink", protocol::Value::boolean(std::filesystem::is_symlink(path, symlinkError)));

            std::uintmax_t size = 0;

            std::error_code sizeError;

            if (std::filesystem::is_regular_file(path, sizeError))
                size = std::filesystem::file_size(path, sizeError);

            const std::int64_t asInteger = static_cast<std::int64_t>(size);

            if (protocol::integerIsExactlyRepresentable(asInteger))
                result.setMember("sizeBytes", protocol::Value::integer(asInteger));

            std::error_code timeError;
            const auto written = std::filesystem::last_write_time(path, timeError);

            if (!timeError)
            {
                const std::int64_t milliseconds = std::chrono::duration_cast<std::chrono::milliseconds>(
                    written.time_since_epoch()).count();

                if (protocol::integerIsExactlyRepresentable(milliseconds))
                    result.setMember("modifiedAtMs", protocol::Value::integer(milliseconds));
            }

            outcome_.succeeded = true;
            outcome_.resultType = "filesystem_stat";
            outcome_.result = std::move(result);
        }

        break;

        case FilesystemOperation::List:
        {
            std::error_code error;

            if (!std::filesystem::is_directory(path, error))
            {
                outcome_.succeeded = false;
                outcome_.error = failure(error ? protocol::ProtocolFailure::Internal
                                              : protocol::ProtocolFailure::NotFound,
                                         error ? "the directory could not be examined: " + path + " (" + error.message() + ")"
                                              : "not a directory: " + path,
                                         false,
                                         error ? true : false);

                return;
            }

            const std::size_t bound = boundedRequest(integerArgument(arguments_, "limit",
                                                                     static_cast<std::int64_t>(settings_.maximumListEntries)),
                                                     settings_.maximumListEntries);
            const std::string pattern = stringArgument(arguments_, "pattern", std::string());

            protocol::Value entries = protocol::Value::array(std::vector<protocol::Value>());
            std::size_t listed = 0;
            std::size_t skipped = 0;

            for (const std::filesystem::directory_entry& entry :
                 std::filesystem::directory_iterator(path, error))
            {
                if (error)
                    break;

                const std::string name = entry.path().filename().string();

                if (!pattern.empty() && name.find(pattern) == std::string::npos)
                {
                    ++skipped;
                    continue;
                }

                if (listed >= bound)
                {
                    ++skipped;
                    continue;
                }

                protocol::Value item = protocol::Value::object();
                item.setMember("name", protocol::Value::text(name));
                item.setMember("isDirectory", protocol::Value::boolean(entry.is_directory()));
                item.setMember("isRegular", protocol::Value::boolean(entry.is_regular_file()));

                std::error_code sizeError;
                const std::uintmax_t size = entry.is_regular_file() ? entry.file_size(sizeError) : 0;
                const std::int64_t asInteger = static_cast<std::int64_t>(size);

                if (!sizeError && protocol::integerIsExactlyRepresentable(asInteger))
                    item.setMember("sizeBytes", protocol::Value::integer(asInteger));

                entries.push(std::move(item));
                ++listed;
            }

            protocol::Value result = protocol::Value::object();
            result.setMember("path", protocol::Value::text(path));
            result.setMember("entries", std::move(entries));
            result.setMember("count", protocol::Value::integer(static_cast<std::int64_t>(listed)));
            result.setMember("skipped", protocol::Value::integer(static_cast<std::int64_t>(skipped)));
            result.setMember("bounded", protocol::Value::boolean(skipped > 0));

            outcome_.succeeded = true;
            outcome_.resultType = "filesystem_list";
            outcome_.result = std::move(result);
        }

        break;

        default:
        {
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::UnknownOperation,
                                    "the filesystem capability does not provide this operation", false, false);
        }

        break;
    }
}

void FilesystemWorker::progress()
{
    if (cancellationRequested_.load())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Cancelled,
                                 "the filesystem execution was cancelled",
                                 transferred_ > 0,
                                 false);

        return;
    }

    if (timedOut())
    {
        // The execution owns its own timeout. It reports the elapsed fact rather than
        // inventing an outcome.
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 "the filesystem execution exceeded its own timeout of " +
                                 std::to_string(settings_.operationTimeout.count()) + " ms",
                                 transferred_ > 0,
                                 true);

        return;
    }

    const std::size_t chunk = settings_.transferChunkBytes;

    if (operation_ == FilesystemOperation::Read)
    {
        std::vector<char> buffer(chunk);
        const std::size_t read = std::fread(buffer.data(), 1, chunk, file_);

        accumulated_.append(buffer.data(), read);
        transferred_ += read;

        if (emitter_ != nullptr && read > 0)
        {
            protocol::Value increment = protocol::Value::object();
            increment.setMember("streamId", protocol::Value::text(streamId_));
            increment.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(read)));
            increment.setMember("totalBytes", protocol::Value::integer(static_cast<std::int64_t>(transferred_)));
            increment.setMember("text", protocol::Value::text(std::string(buffer.data(), read)));

            emitter_->emit(streamId_, "filesystem", protocol::StreamPhase::Chunk, std::move(increment));
            ++incrementsEmitted_;
        }

        // Mission 21: byte-based truncation must not split a UTF-8 character.
        // The accumulated text reaches the bound at a complete character
        // boundary: a bounded read never carries a partial multibyte sequence
        // into its reported result.
        const std::size_t boundedSize = text::truncateAtCharacterBoundary(
            accumulated_, bound_);
        const bool boundReached = accumulated_.size() >= bound_;
        const bool exhausted = read < chunk;
        const bool failed = ferror(file_) != 0;

        if (failed)
        {
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the file could not be read completely: " + path_,
                                     true,
                                     true);

            return;
        }

        if (exhausted || boundReached)
        {
            protocol::Value result = protocol::Value::object();
            result.setMember("path", protocol::Value::text(path_));
            result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(transferred_)));
            result.setMember("text", protocol::Value::text(accumulated_.substr(0, boundedSize)));
            result.setMember("truncated", protocol::Value::boolean(boundReached));
            result.setMember("complete", protocol::Value::boolean(exhausted && !boundReached));
            result.setMember("increments", protocol::Value::integer(static_cast<std::int64_t>(incrementsEmitted_)));

            outcome_.succeeded = true;
            outcome_.resultType = "filesystem_read";
            outcome_.result = std::move(result);
        }
    }
    else
    {
        const std::size_t remaining = accumulated_.size() - transferred_;
        const std::size_t requested = remaining < chunk ? remaining : chunk;

        const std::size_t written = std::fwrite(accumulated_.data() + transferred_, 1, requested, file_);
        transferred_ += written;

        if (emitter_ != nullptr && written > 0)
        {
            protocol::Value increment = protocol::Value::object();
            increment.setMember("streamId", protocol::Value::text(streamId_));
            increment.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(written)));
            increment.setMember("totalBytes", protocol::Value::integer(static_cast<std::int64_t>(transferred_)));

            emitter_->emit(streamId_, "filesystem", protocol::StreamPhase::Chunk, std::move(increment));
            ++incrementsEmitted_;
        }

        // A partial write is only a failure when nothing more can be written. Otherwise
        // the remaining bounded increment continues at the next opportunity.
        if (ferror(file_) != 0 || (written < requested && transferred_ >= accumulated_.size()))
        {
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the file could not be written completely: " + path_,
                                     transferred_ > 0,
                                     true);

            return;
        }

        // Blocking write work is progressed in bounded increments, so an incomplete
        // transfer is not a completed result and is not settled here.
        if (transferred_ < accumulated_.size())
            return;


        protocol::Value result = protocol::Value::object();
        result.setMember("path", protocol::Value::text(path_));
        result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(transferred_)));
        result.setMember("appended", protocol::Value::boolean(booleanArgument(arguments_, "append", false)));
        result.setMember("increments", protocol::Value::integer(static_cast<std::int64_t>(incrementsEmitted_)));

        outcome_.succeeded = true;
        outcome_.resultType = "filesystem_write";
        outcome_.result = std::move(result);
    }
}

void FilesystemWorker::settle(const protocol::InvocationOutcome& settled)
{
    if (settled_)
        return;

    settled_ = true;
    outcome_ = settled;

    // Owned runtime resources are released before the outcome is reported, so a settled
    // execution accounts for what it owns.
    closeFile(file_);

    if (streamOpen_ && emitter_ != nullptr)
    {
        protocol::Value terminal = protocol::Value::object();
        terminal.setMember("streamId", protocol::Value::text(streamId_));
        terminal.setMember("settled", protocol::Value::boolean(settled.succeeded));

        emitter_->emit(streamId_, "filesystem",
                       settled.succeeded ? protocol::StreamPhase::End : protocol::StreamPhase::Fail,
                       std::move(terminal));

        streamOpen_ = false;
    }

    if (emitter_ != nullptr && !correlationId_.empty())
        emitter_->settle(correlationId_, outcome_);

    if (owner_ != nullptr)
        owner_->recordExecutionSettled();
}

void FilesystemWorker::execute()
{
    switch (state)
    {
        case filesystem::VALIDATE:
        {
            validate();

            if (!outcome_.error.isNone())
                state = filesystem::SETTLE;
            else
                state = filesystem::EXECUTE;
        }

        break;

        case filesystem::EXECUTE:
        {
            executeOperation();

            // An operation that completed inside one opportunity has its result already;
            // blocking file work continues in bounded increments.
            if (!outcome_.error.isNone() || !outcome_.resultType.empty())
                state = filesystem::SETTLE;
            else
                state = filesystem::PROGRESS;
        }

        break;

        case filesystem::PROGRESS:
        {
            progress();

            if (!outcome_.error.isNone() || !outcome_.resultType.empty())
                state = filesystem::SETTLE;
        }

        break;

        case filesystem::SETTLE:
        {
            settle(outcome_);

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            // Shutdown does not relieve an execution of settling its responsibilities.
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the filesystem execution was shut down before it settled",
                                         transferred_ > 0,
                                         false);
            }

            state = filesystem::SETTLE;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the filesystem execution entered error handling",
                                         transferred_ > 0,
                                         false);
            }

            state = filesystem::SETTLE;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// The native filesystem capability
// ---------------------------------------------------------------------------

NativeFilesystemCapability::NativeFilesystemCapability(StateMachineList& machines,
                                                        NativeCapabilitySettings settings)
    : machines_(machines), settings_(std::move(settings))
{
}

const protocol::CapabilityDeclaration& NativeFilesystemCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = filesystemNamespace;
        declaration.description =
            "Native filesystem operations performed by the C++ engine against the filesystem of the "
            "machine hosting the engine. Reading, writing, deleting, listing and inspecting are real "
            "operating-system operations. No editor file-operation restriction is applied.";
        declaration.origin = nativeHostingOrigin;

        declaration.operations.push_back(operation(
            "read",
            "Read a file and publish its content in bounded increments, then settle.",
            "filesystem_read",
            {
                parameter("path", "string", "The path to read. Absolute, or relative to the engine working directory.", true),
                parameter("limit", "integer", "The maximum number of bytes to read.", false, true,
                          protocol::Value::integer(static_cast<std::int64_t>(4u * 1024u * 1024u)))
            },
            true));

        declaration.operations.push_back(operation(
            "write",
            "Write content to a file, creating it when absent, in bounded increments.",
            "filesystem_write",
            {
                parameter("path", "string", "The path to write.", true),
                parameter("content", "string", "The content to write. Unicode is preserved exactly.", true),
                parameter("append", "boolean", "Append instead of replacing.", false, false)
            },
            true));

        declaration.operations.push_back(operation(
            "delete",
            "Delete a file. A nonexistent file is reported as such rather than accommodated.",
            "filesystem_delete",
            {
                parameter("path", "string", "The path to delete.", true)
            },
            false));

        declaration.operations.push_back(operation(
            "list",
            "List the entries of a directory, bounded by the requested and configured limits.",
            "filesystem_list",
            {
                parameter("path", "string", "The directory to list.", true),
                parameter("pattern", "string", "A substring each entry name must contain.", false, false),
                parameter("limit", "integer", "The maximum number of entries to report.", false, false)
            },
            false));

        declaration.operations.push_back(operation(
            "stat",
            "Inspect a path: existence, kind, size and last modification.",
            "filesystem_stat",
            {
                parameter("path", "string", "The path to inspect.", true)
            },
            false));

        return declaration;
    }();

    return declared;
}

std::size_t NativeFilesystemCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeFilesystemCapability::spawnedExecutionCount() const
{
    return spawnedExecutionCount_;
}

std::size_t NativeFilesystemCapability::settledExecutionCount() const
{
    return settledExecutionCount_;
}

std::size_t NativeFilesystemCapability::refusedExecutionCount() const
{
    return refusedExecutionCount_;
}

std::size_t NativeFilesystemCapability::cancelledExecutionCount() const
{
    return cancelledExecutionCount_;
}

std::size_t NativeFilesystemCapability::deferredRefusalCount() const
{
    return deferredRefusalCount_;
}

std::size_t NativeFilesystemCapability::maximumConcurrentExecutions() const
{
    return settings_.maximumConcurrentWorkers;
}

void NativeFilesystemCapability::recordExecutionSettled()
{
    if (inFlight_ > 0)
        --inFlight_;

    ++settledExecutionCount_;
}

protocol::InvocationOutcome NativeFilesystemCapability::invoke(const protocol::InvocationRequest& request,
                                                               protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    std::string message;

    if (!settings_.validate(message))
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal, message, false, false);
    }

    // The operation is dispatched on its own name within the namespace, so one registration
    // serves every operation and no separate protocol path exists per operation.
    const std::string suffix = request.operation.size() > std::string(filesystemNamespace).size() + 1
                                ? request.operation.substr(std::string(filesystemNamespace).size() + 1)
                                : std::string();

    const FilesystemOperation operation = filesystemOperationFromName(suffix);

    if (operation == FilesystemOperation::Unknown)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::UnknownOperation,
                        "the filesystem capability does not provide " + request.operation, false, false);
    }

    const std::string path = stringArgument(request.arguments, "path", std::string());

    // The explicit concurrency boundary. An execution beyond it is refused explicitly
    // rather than accommodated, and nothing is invented about it.
    if (inFlight_ >= settings_.maximumConcurrentWorkers)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the concurrent filesystem execution bound of " +
                        std::to_string(settings_.maximumConcurrentWorkers) + " is exhausted",
                        false, true);
    }

    if (request.emitter == nullptr)
    {
        // Without an emitter there is nowhere to report the outcome, so the invocation is
        // refused explicitly rather than executed with an unreportable result.
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal,
                        "this invocation provides no emitter to settle its outcome", false, false);
    }

    if (request.correlationId.empty())
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                        "this invocation carries no correlation identity to settle", false, false);
    }

    // The identity is claimed before any execution is admitted, so an execution can never
    // exist whose outcome has no correlated destination. A weak reference cell lets a
    // cancellation request reach the execution without this capability owning it.
    auto workerReference = std::make_shared<std::weak_ptr<FilesystemWorker>>();

    if (!request.emitter->defer(request.correlationId, [workerReference] {
            const std::shared_ptr<FilesystemWorker> execution = workerReference->lock();

            if (execution != nullptr)
                execution->requestCancellation();
        }))
    {
        ++deferredRefusalCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the deferred settlement capacity is exhausted", false, true);
    }

    // Workspace-relative paths resolve against the originating session's
    // project workspace when the association resolves (Mission 11.7, §5). An
    // absolute path is used exactly as supplied; baseDirectory remains the
    // fallback for an invocation without a resolved association.
    NativeCapabilitySettings workerSettings = settings_;

    if (settings_.workspaceResolver != nullptr && !request.sessionId.empty())
    {
        const projects::WorkspaceResolution resolution =
            settings_.workspaceResolver->resolve(request.sessionId);

        if (resolution.resolved)
            workerSettings.baseDirectory = resolution.workspaceRoot;
    }

    // One independent execution per invocation. It owns its own progression, timing,
    // result and cleanup, and it settles this identity when it finishes.
    const std::shared_ptr<FilesystemWorker> worker = machines_.create<FilesystemWorker>(
        machines_, workerSettings, this, operation, path, request.arguments,
        request.correlationId, request.emitter);

    *workerReference = worker;

    ++spawnedExecutionCount_;
    ++inFlight_;

    protocol::InvocationOutcome outcome;

    outcome.deferred = true;

    return outcome;
}

// ---------------------------------------------------------------------------
// The native bash capability implementation
//
// The command runs as an independent child process with a non-blocking output pipe, so
// bounded output reads never obstruct the processing context and never block the
// invocation. Every actual execution result is reported, including a genuine command
// failure, and the reported output is bounded by the configuration rather than silent.
// ---------------------------------------------------------------------------

bool NativeBashSettings::validate(std::string& message) const
{
    if (transferChunkBytes == 0)
    {
        message = "the bash output transfer chunk must be positive";
        return false;
    }

    if (maximumOutputBytes == 0)
    {
        message = "the bash output bound must be positive";
        return false;
    }

    if (maximumConcurrentWorkers == 0)
    {
        message = "the concurrent bash execution bound must be positive";
        return false;
    }

    std::string policyMessage;

    if (!deadlinePolicy.validate(policyMessage))
    {
        message = "the bash execution deadline policy is not usable: " + policyMessage;
        return false;
    }

    if (descendantGrace.count() < 0)
    {
        message = "the descendant grace must not be negative";
        return false;
    }

    return true;
}

BashExecutionWorker::BashExecutionWorker(const StateMachineList& machines,
                                         NativeBashSettings settings,
                                         NativeBashCapability* owner,
                                         std::string command,
                                         std::string workingDirectory,
                                         std::string correlationId,
                                         protocol::InvocationEmitter* emitter)
    : machines_(machines),
      settings_(std::move(settings)),
      owner_(owner),
      command_(std::move(command)),
      workingDirectory_(std::move(workingDirectory)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      // The one bounded, cancellable child execution every shell execution in
      // the engine uses. This worker keeps its own lifecycle, validation and
      // settlement; the process, its output, its deadline, its cancellation and
      // its reaping belong to the shared execution.
      process_(execution::ProcessSettings{ settings_.transferChunkBytes,
                                           settings_.maximumOutputBytes,
                                           // The deadline is taken from the one
                                           // authoritative policy for this
                                           // capability's own operation address.
                                           settings_.deadlinePolicy.deadlineFor(
                                               std::string(bashNamespace) + ".run"),
                                           settings_.descendantGrace },
               workingDirectory_)
{
    state = bashExecution::VALIDATE;
}

BashExecutionWorker::~BashExecutionWorker()
{
    // The shared execution releases its owned descriptor on settlement. Its own
    // destructor only guards against a leaked descriptor should an execution
    // never settle; nothing else is owned here.
    // Shutdown does not relieve an execution of settling its responsibilities.
}


std::string BashExecutionWorker::implementationName() const
{
    return "native-bash-execution-worker";
}

std::string BashExecutionWorker::describeState(StateValue value) const
{
    switch (value)
    {
        case bashExecution::VALIDATE:
            return "validate: requiring a non-empty command";

        case bashExecution::START:
            return "start: starting the command as an independent child";

        case bashExecution::PROGRESS:
            return "progress: reading bounded command output and reaping the child";

        case bashExecution::SETTLE:
            return "settle: reporting the known outcome and releasing owned resources";

        case moriarty::engine::system::SHUTDOWN:
            return "shutdown";

        case moriarty::engine::system::ERROR:
            return "error";

        case moriarty::engine::system::FINISHED:
            return "finished";

        default:
            return "unknown";
    }
}

void BashExecutionWorker::requestCancellation()
{
    // Cancellation reaches the child's whole process group: the command's
    // descendants hold its output open, so terminating the command alone would
    // leave the read waiting for output that never arrives. It requests
    // termination; it does not assert it.
    process_.requestCancellation();
}

bool BashExecutionWorker::cancellationRequested() const
{
    return process_.cancellationRequested();
}

std::size_t BashExecutionWorker::bytesRead() const
{
    return process_.bytesRead();
}


bool BashExecutionWorker::settled() const
{
    return settled_;
}

protocol::InvocationOutcome BashExecutionWorker::outcome() const
{
    return outcome_;
}

void BashExecutionWorker::validate()
{
    if (command_.empty())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "a non-empty command is required", false, false);
    }
}

void BashExecutionWorker::start()
{
    std::string failureMessage;

    // The shared execution starts the command as an independent child in its own
    // process group with non-interactive stdin, so a command that reads stdin
    // receives end-of-file instead of inheriting an interactive stdin that never
    // ends. That inheritance is how a command could block an output read forever
    // while its result was never committed.
    if (!process_.start(command_, failureMessage))
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 failureMessage, false, false);
        return;
    }
}

void BashExecutionWorker::progress()
{
    // One bounded, non-blocking pumping opportunity of the shared execution: it
    // reads the output now available, reaps without blocking, applies a
    // cancellation request and enforces the execution's own deadline. No
    // blocking work occupies the processing context.
    process_.pump();

    const execution::ProcessOutcome process = process_.outcome();

    // An infrastructure failure is reported truthfully, never accommodated with
    // an invented result.
    if (!process.failure.empty() && outcome_.error.isNone())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 process.failure, true, false);
    }

    // The child is reaped and its output pipe is drained: the outcome is known.
    if (process_.settled())
        state = bashExecution::SETTLE;
}


void BashExecutionWorker::settle(const protocol::InvocationOutcome& settledOutcome)
{
    if (settled_)
        return;

    settled_ = true;
    outcome_ = settledOutcome;

    // The shared execution owns the descriptor and releases it once its outcome
    // is known. An execution reaching settlement without one is ended here, so
    // a settled execution accounts for what it owns.
    if (!process_.settled())
        process_.terminate();

    if (emitter_ != nullptr && !correlationId_.empty())
        emitter_->settle(correlationId_, outcome_);

    if (owner_ != nullptr)
        owner_->recordExecutionSettled();
}

void BashExecutionWorker::execute()
{
    switch (state)
    {
        case bashExecution::VALIDATE:
        {
            validate();

            if (!outcome_.error.isNone())
                state = bashExecution::SETTLE;
            else
                state = bashExecution::START;
        }

        break;

        case bashExecution::START:
        {
            start();

            if (!outcome_.error.isNone())
                state = bashExecution::SETTLE;
            else
                state = bashExecution::PROGRESS;
        }

        break;

        case bashExecution::PROGRESS:
        {
            progress();

            if (!outcome_.error.isNone())
                state = bashExecution::SETTLE;
        }

        break;

        case bashExecution::SETTLE:
        {
            // The outcome is composed from the execution's observed facts,
            // never invented.
            protocol::InvocationOutcome settledOutcome;

            if (!outcome_.error.isNone())
            {
                settledOutcome = outcome_;
            }
            else
            {
                const execution::ProcessOutcome process = process_.outcome();

                // An expired deadline ends the execution and is reported
                // truthfully rather than waiting indefinitely.
                if (process.timedOut)
                {
                    settledOutcome.succeeded = false;
                    settledOutcome.error = failure(protocol::ProtocolFailure::Internal,
                        "the command execution exceeded its deadline of " +
                        std::to_string(settings_.deadlinePolicy.deadlineFor(std::string(bashNamespace) + ".run").count()) +
                        " milliseconds", true, false);
                }
                // Cancellation is not synonymous with an ordinary outcome.
                else if (process.cancelled)
                {
                    settledOutcome.succeeded = false;
                    settledOutcome.error = failure(protocol::ProtocolFailure::Internal,
                        "the command execution was terminated by cancellation",
                        true, false);
                }
                else if (process.reaped && process.exitedNormally && process.exitStatus == 0)
                {
                    settledOutcome.succeeded = true;
                    settledOutcome.resultType = "bash_run";

                    protocol::Value result = protocol::Value::object();
                    result.setMember("exitStatus", protocol::Value::integer(process.exitStatus));
                    result.setMember("output", protocol::Value::text(process.output));
                    result.setMember("bounded", protocol::Value::boolean(process.bounded));

                    // A descendant that survived its command held the output open
                    // and was terminated after a bounded grace, so the reported
                    // output may be incomplete. That is stated, not concealed.
                    if (process.incompleteOutput)
                        result.setMember("incompleteOutput", protocol::Value::boolean(true));

                    settledOutcome.result = std::move(result);
                }
                else if (process.reaped)
                {
                    settledOutcome.succeeded = false;

                    const std::string cause = process.exitedNormally
                        ? "the command exited with status " + std::to_string(process.exitStatus)
                        : "the command was terminated by signal " + std::to_string(process.exitStatus);

                    settledOutcome.error =
                        failure(protocol::ProtocolFailure::Internal, cause, true, false);
                }
                else if (!process.failure.empty())
                {
                    settledOutcome.succeeded = false;
                    settledOutcome.error = failure(protocol::ProtocolFailure::Internal,
                                                  process.failure, process.started, false);
                }
                // A fatal runtime loss can prevent cleanup. The absence of an
                // outcome remains explicit rather than being fabricated.
                else
                {
                    settledOutcome.succeeded = false;
                    settledOutcome.error =
                        failure(protocol::ProtocolFailure::Internal,
                                "the command execution ended without a settled outcome",
                                process.started, false);
                }
            }

            settle(settledOutcome);

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            // Shutdown does not relieve an execution of settling its
            // responsibilities.
            if (!settled_)
            {
                protocol::InvocationOutcome settledOutcome;

                settledOutcome.succeeded = false;
                settledOutcome.error =
                    failure(protocol::ProtocolFailure::Internal,
                            "the bash execution was shut down before it settled",
                            process_.outcome().started, false);

                // Cleanup still receives its opportunities: the child's process
                // group is ended so no command outlives its execution.
                process_.terminate();

                settle(settledOutcome);
            }

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (!settled_)
            {
                protocol::InvocationOutcome settledOutcome;

                settledOutcome.succeeded = false;
                settledOutcome.error =
                    failure(protocol::ProtocolFailure::Internal,
                            "the bash execution entered error handling",
                            process_.outcome().started, false);

                settle(settledOutcome);
            }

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

// ---------------------------------------------------------------------------
// The native bash capability
// ---------------------------------------------------------------------------

NativeBashCapability::NativeBashCapability(StateMachineList& machines,
                                           NativeBashSettings settings)
    : machines_(machines), settings_(std::move(settings))
{
}

const protocol::CapabilityDeclaration& NativeBashCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = bashNamespace;
        declaration.description =
            "Native shell execution performed by the C++ engine against the machine hosting the "
            "engine. One command runs as an independent child; its output and exit status are "
            "reported truthfully. No editor command policy is applied.";
        declaration.origin = nativeHostingOrigin;

        declaration.operations.push_back(operation(
            "run",
            "Run one command and report its output and exit status. The command runs in its own "
            "independent execution; bounded output is accumulated and reported.",
            "bash_run",
            {
                parameter("command", "string", "The command to run.", true)
            },
            false));

        return declaration;
    }();

    return declared;
}

std::size_t NativeBashCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeBashCapability::spawnedExecutionCount() const
{
    return spawnedExecutionCount_;
}

std::size_t NativeBashCapability::settledExecutionCount() const
{
    return settledExecutionCount_;
}

std::size_t NativeBashCapability::refusedExecutionCount() const
{
    return refusedExecutionCount_;
}

std::size_t NativeBashCapability::maximumConcurrentExecutions() const
{
    return settings_.maximumConcurrentWorkers;
}

void NativeBashCapability::recordExecutionSettled()
{
    if (inFlight_ > 0)
        --inFlight_;

    ++settledExecutionCount_;
}

protocol::InvocationOutcome NativeBashCapability::invoke(const protocol::InvocationRequest& request,
                                                          protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    std::string message;

    if (!settings_.validate(message))
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal, message, false, false);
    }

    // The operation is dispatched on its own name within the namespace, so one
    // registration serves the operation and no separate protocol path exists.
    const std::string suffix = request.operation.size() > std::string(bashNamespace).size() + 1
                                ? request.operation.substr(std::string(bashNamespace).size() + 1)
                                : std::string();

    if (suffix != "run")
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::UnknownOperation,
                        "the bash capability does not provide " + request.operation,
                        false, false);
    }

    const std::string command = stringArgument(request.arguments, "command", std::string());

    if (command.empty())
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidArgument,
                        "a non-empty command is required", false, false);
    }

    // The command's working directory: the originating session's project
    // workspace when the association resolves (Mission 11.7, §5). An
    // invocation without a session, or without a resolved association, runs
    // in the engine's working directory as before; the absence is never
    // accommodated with an invented workspace.
    std::string workingDirectory;

    if (settings_.workspaceResolver != nullptr && !request.sessionId.empty())
    {
        const projects::WorkspaceResolution resolution =
            settings_.workspaceResolver->resolve(request.sessionId);

        if (resolution.resolved)
        {
            std::error_code directoryError;

            if (!std::filesystem::is_directory(resolution.workspaceRoot, directoryError)
                || directoryError)
            {
                ++refusedExecutionCount_;

                return refusal(error, protocol::ProtocolFailure::Internal,
                                "the project workspace of session '" + request.sessionId
                                + "' does not name an existing directory: "
                                + resolution.workspaceRoot,
                                false, true);
            }

            workingDirectory = resolution.workspaceRoot;
        }
    }

    // The explicit concurrency boundary. An execution beyond it is refused explicitly
    // rather than accommodated, and nothing is invented about it.
    if (inFlight_ >= settings_.maximumConcurrentWorkers)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the concurrent bash execution bound of " +
                        std::to_string(settings_.maximumConcurrentWorkers) + " is exhausted",
                        false, true);
    }

    if (request.emitter == nullptr)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal,
                        "this invocation provides no emitter to settle its outcome",
                        false, false);
    }

    if (request.correlationId.empty())
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                        "this invocation carries no correlation identity to settle",
                        false, false);
    }

    // The identity is claimed before any execution is admitted, so an execution can never
    // exist whose outcome has no correlated destination.
    auto workerReference = std::make_shared<std::weak_ptr<BashExecutionWorker>>();

    if (!request.emitter->defer(request.correlationId, [workerReference] {
            const std::shared_ptr<BashExecutionWorker> execution = workerReference->lock();

            if (execution != nullptr)
                execution->requestCancellation();
        }))
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the deferred settlement capacity is exhausted", false, true);
    }

    // One independent execution per invocation. It owns its own progression, timing,
    // result and cleanup, and it settles this identity when it finishes.
    const std::shared_ptr<BashExecutionWorker> worker = machines_.create<BashExecutionWorker>(
        machines_, settings_, this, command, workingDirectory, request.correlationId,
        request.emitter);

    *workerReference = worker;

    ++spawnedExecutionCount_;
    ++inFlight_;

    protocol::InvocationOutcome outcome;

    outcome.deferred = true;

    return outcome;
}


// ---------------------------------------------------------------------------
// Native source-editing capability implementation (Mission 11.9).
//
// The edit semantics ported from the legacy implementation are preserved:
// fingerprint verification before planning, per-operation validation with
// actionable recovery messages, rejection of overlapping or ambiguously
// targeted edits, deterministic bottom-to-top application against the original
// snapshot, no-mutation detection, and atomic replacement through a temporary
// file and rename. Whitespace, indentation, line endings, UTF-8 content and
// trailing-newline semantics are preserved exactly: a terminal newline is not an
// extra source line, and inserted or replaced lines carry the document's own
// line ending.
// ---------------------------------------------------------------------------

std::string contentFingerprint(const std::string& bytes)
{
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int digestLength = 0;

    EVP_MD_CTX* context = EVP_MD_CTX_new();

    if (context == nullptr)
        return std::string();

    EVP_DigestInit_ex(context, EVP_sha256(), nullptr);
    EVP_DigestUpdate(context, bytes.data(), bytes.size());
    EVP_DigestFinal_ex(context, digest, &digestLength);
    EVP_MD_CTX_free(context);

    static const char* hexadecimalDigits = "0123456789abcdef";

    std::string hex;
    hex.reserve(digestLength * 2);

    for (unsigned int index = 0; index < digestLength; ++index)
    {
        hex.push_back(hexadecimalDigits[(digest[index] >> 4) & 0x0f]);
        hex.push_back(hexadecimalDigits[digest[index] & 0x0f]);
    }

    return "sha256:" + hex;
}

bool verifyContentFingerprint(const std::string& bytes, const std::string& fingerprint,
                              std::string& message)
{
    message.clear();

    std::string algorithm;
    std::string digest;

    const std::size_t separator = fingerprint.find(':');

    if (separator == std::string::npos)
    {
        // A bare digest: its length names the algorithm.
        if (fingerprint.size() == 64)
            algorithm = "sha256";
        else
        {
            message = "the fingerprint is not a content fingerprint this capability can check";
            return false;
        }

        digest = fingerprint;
    }
    else
    {
        algorithm = fingerprint.substr(0, separator);
        digest = fingerprint.substr(separator + 1);

        for (char& character : algorithm)
            character = static_cast<char>(std::tolower(static_cast<unsigned char>(character)));
    }

    if (algorithm != "sha256")
    {
        message = "unsupported content fingerprint algorithm: " + algorithm +
                  "; this capability fingerprints documents with sha256";
        return false;
    }

    if (digest.size() != 64)
    {
        message = "invalid sha256 content fingerprint";
        return false;
    }

    for (char character : digest)
    {
        const bool hexadecimal = (character >= '0' && character <= '9') ||
                                 (character >= 'a' && character <= 'f') ||
                                 (character >= 'A' && character <= 'F');

        if (!hexadecimal)
        {
            message = "invalid sha256 content fingerprint";
            return false;
        }
    }

    std::string lowered = digest;

    for (char& character : lowered)
        character = static_cast<char>(std::tolower(static_cast<unsigned char>(character)));

    return contentFingerprint(bytes) == "sha256:" + lowered;
}

SourceOperation sourceOperationFromName(std::string_view name)
{
    if (name == "read")
        return SourceOperation::Read;

    if (name == "create")
        return SourceOperation::Create;

    if (name == "append")
        return SourceOperation::Append;

    if (name == "replace")
        return SourceOperation::Replace;

    if (name == "edit")
        return SourceOperation::Edit;

    return SourceOperation::Unknown;
}

bool SourceEditSettings::validate(std::string& message) const
{
    message.clear();

    if (maximumReadBytes == 0 || maximumWriteBytes == 0)
    {
        message = "a source-editing boundary must be positive";
        return false;
    }

    if (maximumEdits == 0)
    {
        message = "the edit bound must be positive";
        return false;
    }

    if (transferChunkBytes == 0)
    {
        message = "the transfer increment must be positive";
        return false;
    }

    if (maximumConcurrentWorkers == 0)
    {
        message = "the concurrent execution bound must be positive";
        return false;
    }

    if (operationTimeout.count() <= 0)
    {
        message = "the execution timeout must be positive";
        return false;
    }

    return true;
}

namespace
{

// The document split: a terminal newline is not an extra source line, every
// line keeps its own content exactly, and each line's offsets address the
// original text.
struct SourceDocument
{
    std::string text;
    std::vector<std::string> lines;
    std::vector<std::size_t> starts;
    std::vector<std::size_t> ends;
    bool terminated = false;
};

std::string documentEol(const std::string& text)
{
    if (text.find("\r\n") != std::string::npos)
        return "\r\n";

    if (text.find('\r') != std::string::npos)
        return "\r";

    return "\n";
}

SourceDocument splitSourceDocument(const std::string& text)
{
    SourceDocument document;
    document.text = text;

    if (text.empty())
        return document;

    std::size_t position = 0;

    while (position < text.size())
    {
        const std::size_t newline = text.find('\n', position);
        const std::size_t carriage = text.find('\r', position);

        if (newline == std::string::npos && carriage == std::string::npos)
        {
            document.lines.push_back(text.substr(position));
            document.starts.push_back(position);
            document.ends.push_back(text.size());
            document.terminated = false;
            position = text.size();
            break;
        }

        const std::size_t terminator = (newline == std::string::npos) ? carriage
                                      : (carriage == std::string::npos) ? newline
                                      : std::min(newline, carriage);

        document.lines.push_back(text.substr(position, terminator - position));
        document.starts.push_back(position);

        const std::size_t terminatorLength =
            (text[terminator] == '\r' && terminator + 1 < text.size() &&
             text[terminator + 1] == '\n') ? 2 : 1;

        document.ends.push_back(terminator + terminatorLength);
        document.terminated = true;
        position = terminator + terminatorLength;
    }

    return document;
}

// One planned edit. Every offset addresses the original snapshot.
struct SourceEditPatch
{
    std::size_t start = 0;
    std::size_t end = 0;
    std::string text;
    std::string operation;
    int editIndex = 0;
    long long startLine = 0;
    long long endLine = 0;
    long long line = 0;
};

// How many times needle appears in haystack, counted left to right; the first
// offset is reported when at least one occurrence exists.
std::size_t countOccurrences(const std::string& haystack, const std::string& needle,
                             std::size_t& firstOffset)
{
    std::size_t count = 0;
    firstOffset = std::string::npos;

    if (needle.empty() || needle.size() > haystack.size())
        return 0;

    for (std::size_t from = 0; from <= haystack.size() - needle.size();)
    {
        const std::size_t offset = haystack.find(needle, from);

        if (offset == std::string::npos)
            break;

        if (count == 0)
            firstOffset = offset;

        ++count;
        from = offset + 1;
    }

    return count;
}

// The one-based line containing a zero-based offset in the original text.
long long lineOfOffset(const SourceDocument& document, std::size_t offset)
{
    long long line = 1;

    for (std::size_t index = 0; index < document.starts.size(); ++index)
    {
        if (document.starts[index] <= offset)
            line = static_cast<long long>(index) + 1;
        else
            break;
    }

    return line;
}

bool memberIsPresent(const protocol::Value& object, const std::string& name)
{
    const protocol::Value* member = object.member(name);
    return member != nullptr && !member->isNull();
}

bool integerMember(const protocol::Value& object, const std::string& name, long long& output)
{
    const protocol::Value* member = object.member(name);

    if (member == nullptr || member->isNull())
        return false;

    std::int64_t integer = 0;

    if (!member->isInteger() || !member->asInteger(integer))
        return false;

    if (integer < -9007199254740955LL || integer > 9007199254740955LL)
        return false;

    output = static_cast<long long>(integer);

    return true;
}

// Plans every edit against the original snapshot. All edits are validated
// before any patch is produced; overlapping or ambiguously targeted edits are
// rejected; the successful result is normalised bottom-to-top, so a range that
// changes the line count cannot move a range above it and the caller need not
// supply ranges in any order.
std::vector<SourceEditPatch> planSourceEdits(const SourceDocument& document,
                                             const protocol::Value& edits,
                                             std::size_t maximumEdits,
                                             protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    std::vector<SourceEditPatch> patches;

    auto invalid = [&](const std::string& message)
    {
        error = failure(protocol::ProtocolFailure::InvalidArgument, message, false, true);
        return false;
    };

    if (!edits.isArray() || edits.size() == 0)
    {
        invalid("edits must be a nonempty JSON array of operation objects, not a string or another value.");
        return patches;
    }

    if (edits.size() > maximumEdits)
    {
        error = failure(protocol::ProtocolFailure::CapacityExhausted,
                        "the invocation supplies more edits than the configured bound of " +
                        std::to_string(maximumEdits), false, true);
        return patches;
    }

    const std::string eol = documentEol(document.text);
    const std::size_t totalLines = document.lines.size();

    for (std::size_t index = 0; index < edits.size(); ++index)
    {
        const std::string name = "Edit " + std::to_string(index + 1) + ": ";
        const protocol::Value* element = edits.element(index);

        if (element == nullptr || !element->isObject())
        {
            invalid(name + "each edit must be an operation object.");
            return patches;
        }

        const protocol::Value& edit = *element;

        const protocol::Value* operationValue = edit.member("operation");

        if (operationValue == nullptr || operationValue->isNull())
        {
            invalid(name + "Unknown line operation (no \"operation\" field). Set \"operation\" to one of"
                          " replace, delete, insert_before, insert_after, replace_text.");
            return patches;
        }

        std::string operation;

        if (!operationValue->isString() || !operationValue->asString(operation))
        {
            invalid(name + "operation must be a string; use \"operation\", not \"type\" or \"op\".");
            return patches;
        }

        const bool insertion = operation == "insert_before" || operation == "insert_after";
        const bool substring = operation == "replace_text";

        if (!insertion && !substring && operation != "replace" && operation != "delete")
        {
            invalid(name + "Unknown line operation (\"operation\": " + operation + "). Set \"operation\" to"
                          " one of replace, delete, insert_before, insert_after, replace_text.");
            return patches;
        }

        // The fields this operation accepts; nothing else is read, and no
        // operation falls back to another.
        std::vector<std::string> allowed = { "operation" };

        if (substring)
            allowed = { "operation", "line", "match_scope", "old_text", "content" };
        else if (insertion)
            allowed = { "operation", "line", "content" };
        else
            allowed = { "operation", "line", "start_line", "end_line" };

        if (operation != "delete")
            allowed.push_back("content");

        std::vector<std::string> unexpected;

        for (const std::string& key : edit.keys())
        {
            if (std::find(allowed.begin(), allowed.end(), key) == allowed.end())
                unexpected.push_back(key);
        }

        if (!unexpected.empty())
        {
            std::string joined;
            for (const std::string& key : unexpected)
                joined += (joined.empty() ? "" : ", ") + key;

            std::string allowedJoined;
            for (const std::string& key : allowed)
                allowedJoined += (allowedJoined.empty() ? "" : ", ") + key;

            invalid(name + "Unexpected field" + (unexpected.size() > 1 ? "s" : "") +
                      " for " + operation + " operation: " + joined +
                      ". Allowed fields: " + allowedJoined + ".");
            return patches;
        }

        if (substring)
        {
            const protocol::Value* contentValue = edit.member("content");

            if (contentValue == nullptr || contentValue->isNull() || !contentValue->isString())
            {
                invalid(name + "replace_text needs content as a string; an empty string removes old_text.");
                return patches;
            }

            std::string replacement;
            contentValue->asString(replacement);

            const protocol::Value* oldTextValue = edit.member("old_text");

            if (oldTextValue == nullptr || oldTextValue->isNull() || !oldTextValue->isString())
            {
                invalid(name + "replace_text needs a nonempty old_text.");
                return patches;
            }

            std::string oldText;
            oldTextValue->asString(oldText);

            if (oldText.empty())
            {
                invalid(name + "replace_text needs a nonempty old_text.");
                return patches;
            }

            if (oldText.find('\r') != std::string::npos || oldText.find('\n') != std::string::npos ||
                replacement.find('\r') != std::string::npos || replacement.find('\n') != std::string::npos)
            {
                invalid(name + "replace_text old_text and content cannot hold a carriage return or a"
                          " newline; the match must stay within one line.");
                return patches;
            }

            bool unique = false;

            if (memberIsPresent(edit, "match_scope"))
            {
                std::string scope;
                edit.member("match_scope")->asString(scope);

                if (scope != "unique")
                {
                    invalid(name + "match_scope must be \"unique\" or omitted.");
                    return patches;
                }

                unique = true;
            }

            if (unique && memberIsPresent(edit, "line"))
            {
                invalid(name + "conflicting replace_text targeting: use line for line-specific matching"
                          " or match_scope=\"unique\" for document-wide matching, never both.");
                return patches;
            }

            SourceEditPatch patch;
            patch.operation = "replace_text";
            patch.editIndex = static_cast<int>(index) + 1;
            patch.text = replacement;

            if (unique)
            {
                std::size_t firstOffset = 0;
                const std::size_t count = countOccurrences(document.text, oldText, firstOffset);

                if (count == 0)
                {
                    invalid(name + "replace_text found no exact, case-sensitive match for old_text in the"
                              " fingerprint-verified document snapshot. Nothing was changed.");
                    return patches;
                }

                if (count > 1)
                {
                    std::vector<long long> candidateLines;
                    bool omitted = false;

                    for (std::size_t from = 0; from <= document.text.size() - oldText.size();)
                    {
                        const std::size_t offset = document.text.find(oldText, from);

                        if (offset == std::string::npos)
                            break;

                        const long long candidate = lineOfOffset(document, offset);

                        if (candidateLines.size() < 20)
                        {
                            if (std::find(candidateLines.begin(), candidateLines.end(), candidate)
                                == candidateLines.end())
                                candidateLines.push_back(candidate);
                        }
                        else
                            omitted = true;

                        from = offset + 1;
                    }

                    std::string joined;
                    for (long long candidate : candidateLines)
                        joined += (joined.empty() ? "" : ", ") + std::to_string(candidate);

                    invalid(name + "replace_text found " + std::to_string(count) +
                              " matching occurrences on candidate line" +
                              (candidateLines.size() > 1 ? "s " : " ") + joined +
                              (omitted ? ", with additional candidate lines omitted" : "") +
                              ". Refine or use line-specific replace_text; nothing was changed.");
                    return patches;
                }

                patch.start = firstOffset;
                patch.end = firstOffset + oldText.size();
                patch.line = lineOfOffset(document, firstOffset);
                patches.push_back(patch);
                continue;
            }

            long long line = 0;

            if (!integerMember(edit, "line", line))
            {
                invalid(name + "replace_text line must be an integer.");
                return patches;
            }

            if (line < 1 || line > static_cast<long long>(totalLines))
            {
                invalid(name + "replace_text needs a line from 1 through " +
                          std::to_string(totalLines) + " in the snapshot expected_hash names.");
                return patches;
            }

            const std::size_t lineStart = document.starts[static_cast<std::size_t>(line) - 1];
            const std::size_t lineEnd = document.ends[static_cast<std::size_t>(line) - 1];
            const std::string lineContent = document.text.substr(lineStart, lineEnd - lineStart);

            std::size_t matchOffset = 0;
            const std::size_t hits = countOccurrences(lineContent, oldText, matchOffset);

            if (hits == 0)
            {
                std::vector<long long> elsewhere;

                for (std::size_t other = 0; other < document.lines.size(); ++other)
                {
                    if (static_cast<long long>(other) + 1 == line)
                        continue;

                    if (document.lines[other].find(oldText) != std::string::npos)
                        elsewhere.push_back(static_cast<long long>(other) + 1);
                }

                std::string note;

                if (!elsewhere.empty())
                {
                    std::string joined;
                    for (long long entry : elsewhere)
                        joined += (joined.empty() ? "" : ", ") + std::to_string(entry);

                    note = std::string(" (it is on line") + (elsewhere.size() > 1 ? "s " : " ") + joined + ")";
                }

                invalid(name + "old_text is not on line " + std::to_string(line) + note +
                          ". Matching is literal and case-sensitive, and no other line is searched."
                          " Nothing was changed.");
                return patches;
            }

            if (hits > 1)
            {
                invalid(name + "old_text occurs " + std::to_string(hits) +
                          " times on line " + std::to_string(line) +
                          ", so it names no single target. Use a substring that matches once; nothing"
                          " was changed.");
                return patches;
            }

            patch.start = lineStart + matchOffset;
            patch.end = patch.start + oldText.size();
            patch.line = line;
            patches.push_back(patch);
            continue;
        }

        std::string content;

        if (operation != "delete")
        {
            // Mission 20: content accepts an ordinary multiline string — the
            // preferred shape — or the legacy array of complete lines. A string's
            // newlines are preserved as line separators and its lines are rejoined
            // with the document's own line ending, so indentation, blank lines and
            // intended source formatting survive exactly. A trailing newline is not
            // an extra line. The array shape stays accepted unchanged.
            const protocol::Value* contentValue = edit.member("content");

            if (contentValue == nullptr || contentValue->isNull())
            {
                invalid(name + "content is mandatory for " + operation + "; supply an ordinary"
                          " multiline string, for example \"content\": \"first line\nsecond line\n\","
                          " or the legacy array of complete lines. Use delete to remove lines.");
                return patches;
            }

            std::vector<std::string> contentLines;

            if (contentValue->isString())
            {
                std::string contentText;
                contentValue->asString(contentText);

                if (contentText.empty())
                {
                    invalid(name + "content must not be empty; use delete to remove lines.");
                    return patches;
                }

                contentLines = splitSourceDocument(contentText).lines;
            }
            else if (contentValue->isArray() && contentValue->size() > 0)
            {
                for (const protocol::Value& line : contentValue->elements())
                {
                    if (!line.isString())
                    {
                        invalid("content must be a nonempty array of complete lines without newline"
                                " characters; use delete to remove lines.");
                        return patches;
                    }

                    std::string lineText;
                    line.asString(lineText);

                    if (lineText.find('\r') != std::string::npos || lineText.find('\n') != std::string::npos)
                    {
                        invalid("content lines cannot hold a carriage return or a newline; send complete"
                                " lines and use delete to remove lines.");
                        return patches;
                    }

                    contentLines.push_back(lineText);
                }
            }
            else
            {
                invalid(name + "content must be a string or a nonempty array of complete lines."
                        " An ordinary multiline string is preferred, for example"
                        " \"content\": \"first line\nsecond line\n\"; use delete to remove lines.");
                return patches;
            }

            for (std::size_t position = 0; position < contentLines.size(); ++position)
            {
                if (position != 0)
                    content += eol;

                content += contentLines[position];
            }
        }

        if (insertion)
        {
            const bool before = operation == "insert_before";
            long long line = 0;

            if (!integerMember(edit, "line", line))
            {
                invalid(name + operation + " line must be an integer.");
                return patches;
            }

            const long long minimum = before ? 1 : (totalLines > 0 ? 1 : 0);
            const long long maximum = before ? static_cast<long long>(totalLines) + 1
                                             : static_cast<long long>(totalLines);

            if (line < minimum || line > maximum)
            {
                invalid(name + "Invalid insertion line; expected " + std::to_string(minimum) +
                          " through " + std::to_string(maximum) + ".");
                return patches;
            }

            SourceEditPatch patch;
            patch.operation = operation;
            patch.editIndex = static_cast<int>(index) + 1;
            patch.line = line;

            if (document.text.empty())
            {
                patch.text = content;
                patches.push_back(patch);
                continue;
            }

            const long long boundary = before ? line - 1 : line;
            const std::size_t offset =
                boundary < static_cast<long long>(document.lines.size())
                    ? document.starts[static_cast<std::size_t>(boundary)]
                    : document.text.size();

            patch.start = offset;
            patch.end = offset;

            // The inserted lines carry the document's own line ending, and an
            // insertion after an unterminated last line terminates that line.
            patch.text = (boundary < static_cast<long long>(document.lines.size()) ||
                          document.terminated) ? content + eol : eol + content;

            patches.push_back(patch);
            continue;
        }

        const bool hasLine = memberIsPresent(edit, "line");
        const bool hasStart = memberIsPresent(edit, "start_line");
        const bool hasEnd = memberIsPresent(edit, "end_line");

        if (hasLine && (hasStart || hasEnd))
        {
            invalid(name + "Ambiguous inclusive range: use line as shorthand for start_line=end_line,"
                      " or use start_line and end_line, never combine line with either range field.");
            return patches;
        }

        long long startLine = 0;
        long long endLine = 0;

        if (hasLine)
        {
            if (!integerMember(edit, "line", startLine))
            {
                invalid(name + "line must be an integer.");
                return patches;
            }

            if (startLine < 1 || startLine > static_cast<long long>(totalLines))
            {
                invalid(name + "Invalid line shorthand; expected 1 through " +
                          std::to_string(totalLines) + ".");
                return patches;
            }

            endLine = startLine;
        }
        else
        {
            if (!hasStart || !hasEnd)
            {
                invalid(name + "Invalid inclusive range: replace and delete require start_line and"
                          " end_line, or line as shorthand for both.");
                return patches;
            }

            if (!integerMember(edit, "start_line", startLine) ||
                !integerMember(edit, "end_line", endLine))
            {
                invalid(name + "start_line and end_line must be integers.");
                return patches;
            }

            if (startLine < 1 || startLine > static_cast<long long>(totalLines) ||
                endLine < startLine || endLine > static_cast<long long>(totalLines))
            {
                invalid(name + "Invalid inclusive range; expected lines 1 through " +
                          std::to_string(totalLines) + ".");
                return patches;
            }
        }

        SourceEditPatch patch;
        patch.operation = operation;
        patch.editIndex = static_cast<int>(index) + 1;
        patch.startLine = startLine;
        patch.endLine = endLine;

        patch.start = document.starts[static_cast<std::size_t>(startLine) - 1];
        patch.end = document.ends[static_cast<std::size_t>(endLine) - 1];

        if (operation == "delete")
        {
            // Removing an unterminated last line also removes its preceding separator.
            if (endLine == static_cast<long long>(totalLines) && !document.terminated &&
                patch.start > 0)
            {
                if (patch.start >= 2 && document.text.compare(patch.start - 2, 2, "\r\n") == 0)
                    patch.start -= 2;
                else
                    patch.start -= 1;
            }

            patch.text = std::string();
            patches.push_back(patch);
            continue;
        }

        patch.text = content + ((patch.end < document.text.size() || document.terminated)
                                ? eol : std::string());

        patches.push_back(patch);
    }

    // Deterministic ordering and overlap rejection, exactly as the legacy
    // semantics: edits that overlap or insert at the same or touched boundary
    // are refused rather than accommodated.
    std::stable_sort(patches.begin(), patches.end(),
                     [](const SourceEditPatch& left, const SourceEditPatch& right)
                     {
                         return left.start < right.start ||
                                (left.start == right.start && left.end < right.end);
                     });

    for (std::size_t position = 1; position < patches.size(); ++position)
    {
        const SourceEditPatch& previous = patches[position - 1];
        const SourceEditPatch& current = patches[position];

        if (current.start < previous.end ||
            (current.start == previous.end &&
             (previous.start == previous.end || current.start == current.end)))
        {
            error = failure(protocol::ProtocolFailure::InvalidArgument,
                            "Edits overlap or insert at the same/touched boundary. Combine them"
                            " into one operation; nothing was changed.", false, true);
            return std::vector<SourceEditPatch>();
        }
    }

    // Every range addresses the snapshot expected_hash names, so the order
    // applied is normalised bottom-to-top.
    std::reverse(patches.begin(), patches.end());

    return patches;
}

// Applies the patches, already normalised bottom-to-top, to the original text.
std::string applySourcePatches(const std::string& text, const std::vector<SourceEditPatch>& patches)
{
    std::string result = text;

    for (const SourceEditPatch& patch : patches)
        result = result.substr(0, patch.start) + patch.text + result.substr(patch.end);

    return result;
}

// The expected_hash precondition (Mission 20): absent and unusable are each
// reported as they are; a stale fingerprint is distinguished from an unusable
// one so the committed-history EXISTS recovery can run for it. The stale
// report still names the current fingerprint for recovery.
enum class FingerprintVerdict
{
    // The supplied fingerprint matches the current document bytes.
    Match,

    // No fingerprint was supplied.
    Missing,

    // The fingerprint is unusable: an unsupported algorithm or malformed digest.
    Unusable,

    // The fingerprint is well formed but does not match the current document.
    Stale
};

FingerprintVerdict resolveExpectedFingerprint(const std::string& fingerprint, const std::string& text,
                                              std::string& detail)
{
    detail.clear();

    if (fingerprint.empty())
        return FingerprintVerdict::Missing;

    std::string message;

    if (!verifyContentFingerprint(text, fingerprint, message))
    {
        if (!message.empty())
        {
            detail = message;
            return FingerprintVerdict::Unusable;
        }

        return FingerprintVerdict::Stale;
    }

    return FingerprintVerdict::Match;
}

// The refusal of an unusable or missing expected_hash, exactly as before.
protocol::ProtocolError expectedHashRefusal(FingerprintVerdict verdict, const std::string& detail)
{
    if (verdict == FingerprintVerdict::Missing)
        return failure(protocol::ProtocolFailure::InvalidArgument,
                        "expected_hash is mandatory; supply the whole-document fingerprint"
                        " from source.read.", false, true);

    return failure(protocol::ProtocolFailure::InvalidArgument,
                    "the expected_hash is not a usable content fingerprint: " + detail,
                    false, true);
}

// The stale refusal retained when no committed-history match exists: it names
// the current fingerprint for recovery.
protocol::ProtocolError staleFingerprintRefusal(const std::string& fingerprint, const std::string& text)
{
    return failure(protocol::ProtocolFailure::InvalidArgument,
                    "the file changed since the fingerprint was taken: expected " + fingerprint +
                    ", current " + contentFingerprint(text) +
                    ". Reread the file and use the current fingerprint; no changes were applied.",
                    false, true);
}

// The warning carried in the result when a stale fingerprint is recovered
// through the committed WAS records (Mission 20).
const char* staleFingerprintWarning =
    "WARNING: Your supplied file fingerprint was stale.\n"
    "Reading the file before further edits is recommended\n"
    "to prevent errors.";

// The atomic replacement: the complete content is written to a temporary file
// in the target's own directory, synchronised, and renamed over the target.
// A failure before the rename leaves the target untouched; the temporary file
// is removed. Nothing is partially modified.
std::atomic<std::uint64_t> temporarySequence{ 0 };

bool writeAtomically(const std::string& path, const std::string& content, std::string& message)
{
    message.clear();

    const std::string temporary = path + ".moriarty-source-edit-" +
        std::to_string(static_cast<unsigned long>(::getpid())) + "-" +
        std::to_string(temporarySequence.fetch_add(1));

    std::FILE* file = std::fopen(temporary.c_str(), "wb");

    if (file == nullptr)
    {
        message = "the temporary file could not be created: " + temporary +
                  " (" + posixError(errno) + ")";
        return false;
    }

    const std::size_t written = std::fwrite(content.data(), 1, content.size(), file);
    const bool flushed = std::fflush(file) == 0;
    const bool synchronised = ::fsync(::fileno(file)) == 0;

    std::fclose(file);

    if (written != content.size() || !flushed)
    {
        std::remove(temporary.c_str());
        message = "the content could not be written completely to " + temporary;
        return false;
    }

    if (!synchronised)
    {
        std::remove(temporary.c_str());
        message = "the content could not be synchronised: " + posixError(errno);
        return false;
    }

    if (::rename(temporary.c_str(), path.c_str()) != 0)
    {
        std::remove(temporary.c_str());
        message = "the replacement could not be committed to " + path +
                  " (" + posixError(errno) + ")";
        return false;
    }

    return true;
}

// Reads the whole file within the configured read bound. A file beyond it, a
// nonexistent file and an unreadable file are each reported as they are.
protocol::ProtocolError readWholeSourceFile(const std::string& path, std::size_t maximumBytes,
                                            std::string& text)
{
    std::error_code sizeError;
    const std::uintmax_t size = std::filesystem::file_size(path, sizeError);

    if (!sizeError && size > maximumBytes)
        return failure(protocol::ProtocolFailure::CapacityExhausted,
                        "the file exceeds the configured read bound of " +
                        std::to_string(maximumBytes) + " bytes: " + path, false, false);

    std::FILE* file = std::fopen(path.c_str(), "rb");

    if (file == nullptr)
    {
        const int code = errno;

        return failure(code == ENOENT ? protocol::ProtocolFailure::NotFound
                                      : protocol::ProtocolFailure::Internal,
                        code == ENOENT ? "no such file: " + path
                                       : "the file could not be opened: " + path +
                                         " (" + posixError(code) + ")",
                        false, code == ENOENT ? false : true);
    }

    text.clear();

    std::vector<char> buffer(64u * 1024u);

    while (true)
    {
        const std::size_t read = std::fread(buffer.data(), 1, buffer.size(), file);
        text.append(buffer.data(), read);

        if (ferror(file) != 0)
        {
            std::fclose(file);
            return failure(protocol::ProtocolFailure::Internal,
                            "the file could not be read completely: " + path, true, true);
        }

        if (read < buffer.size())
            break;
    }

    std::fclose(file);

    return failure(protocol::ProtocolFailure::None, std::string(), false, false);
}
    // Close the anonymous namespace: the execution and capability definitions below
    // belong to the capability namespace itself.
}

// ---------------------------------------------------------------------------
// One source-editing execution
// ---------------------------------------------------------------------------

SourceEditWorker::SourceEditWorker(const StateMachineList& machines,
                                   SourceEditSettings settings,
                                   NativeSourceEditCapability* owner,
                                   SourceOperation operation,
                                   std::string path,
                                   protocol::Value arguments,
                                   std::string correlationId,
                                   protocol::InvocationEmitter* emitter,
                                   std::string sessionId)
    : machines_(machines),
      settings_(std::move(settings)),
      owner_(owner),
      operation_(operation),
      path_(std::move(path)),
      arguments_(std::move(arguments)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      sessionId_(std::move(sessionId))
{
    state = sourceEdit::VALIDATE;
}

SourceEditWorker::~SourceEditWorker() = default;

std::string SourceEditWorker::implementationName() const
{
    return "source-edit-execution";
}

std::string SourceEditWorker::describeState(StateValue value) const
{
    switch (value)
    {
        case sourceEdit::VALIDATE:
            return "source:VALIDATE";

        case sourceEdit::EXECUTE:
            return "source:EXECUTE";

        case sourceEdit::STALE_CHECK:
            return "source:STALE_CHECK";

        case sourceEdit::SETTLE:
            return "source:SETTLE";

        case moriarty::engine::system::SHUTDOWN:
            return "system:SHUTDOWN";

        case moriarty::engine::system::ERROR:
            return "system:ERROR";

        case moriarty::engine::system::FINISHED:
            return "system:FINISHED";

        default:
            return "source:unknown";
    }
}

SourceOperation SourceEditWorker::operation() const
{
    return operation_;
}

std::string SourceEditWorker::path() const
{
    return path_;
}

void SourceEditWorker::requestCancellation()
{
    // A request, not an assertion. The execution reports what actually happened.
    cancellationRequested_.store(true);
}

bool SourceEditWorker::cancellationRequested() const
{
    return cancellationRequested_.load();
}

bool SourceEditWorker::settled() const
{
    return settled_;
}

protocol::InvocationOutcome SourceEditWorker::outcome() const
{
    return outcome_;
}

bool SourceEditWorker::timedOut() const
{
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - enteredAt_);

    return elapsed >= settings_.operationTimeout;
}

void SourceEditWorker::validate()
{
    if (path_.empty())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "a source operation requires a path", false, true);
        return;
    }

    // A relative path resolves against the resolved project workspace or the
    // configured base directory. An absolute path is used exactly as supplied.
    if (!std::filesystem::path(path_).is_absolute() && !settings_.baseDirectory.empty())
        path_ = (std::filesystem::path(settings_.baseDirectory) / std::filesystem::path(path_))
                    .lexically_normal().string();
}

void SourceEditWorker::executeRead()
{
    std::string text;
    protocol::ProtocolError error = readWholeSourceFile(path_, settings_.maximumReadBytes, text);

    if (!error.isNone())
    {
        outcome_.succeeded = false;
        outcome_.error = std::move(error);
        return;
    }

    const SourceDocument document = splitSourceDocument(text);
    const std::size_t totalLines = document.lines.size();

    long long startLine = 1;
    long long endLine = static_cast<long long>(totalLines);

    const protocol::Value* startMember = arguments_.member("start_line");

    if (startMember != nullptr && !startMember->isNull())
    {
        std::int64_t integer = 0;

        if (!startMember->isInteger() || !startMember->asInteger(integer))
        {
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     "start_line must be an integer", false, true);
            return;
        }

        startLine = integer;
    }

    const protocol::Value* endMember = arguments_.member("end_line");

    if (endMember != nullptr && !endMember->isNull())
    {
        std::int64_t integer = 0;

        if (!endMember->isInteger() || !endMember->asInteger(integer))
        {
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     "end_line must be an integer", false, true);
            return;
        }

        endLine = integer;
    }

    if (startLine < 1 || endLine < startLine)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "start_line and end_line must name a valid inclusive range starting at 1",
                                 false, true);
        return;
    }

    const bool truncated = endLine > static_cast<long long>(totalLines);

    if (truncated)
        endLine = static_cast<long long>(totalLines);

    protocol::Value lines = protocol::Value::array(std::vector<protocol::Value>());

    for (long long line = startLine; line <= endLine; ++line)
    {
        protocol::Value entry = protocol::Value::object();
        entry.setMember("number", protocol::Value::integer(line));
        entry.setMember("text", protocol::Value::text(document.lines[static_cast<std::size_t>(line) - 1]));
        lines.push(std::move(entry));
    }

    protocol::Value result = protocol::Value::object();
    result.setMember("path", protocol::Value::text(path_));
    result.setMember("content_hash", protocol::Value::text(contentFingerprint(text)));
    result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(text.size())));
    result.setMember("total_lines", protocol::Value::integer(static_cast<std::int64_t>(totalLines)));
    result.setMember("start_line", protocol::Value::integer(startLine));
    result.setMember("end_line", protocol::Value::integer(endLine));
    result.setMember("truncated", protocol::Value::boolean(truncated));
    result.setMember("lines", std::move(lines));

    outcome_.succeeded = true;
    outcome_.resultType = "source_read";
    outcome_.result = std::move(result);
}

void SourceEditWorker::executeCreate()
{
    std::error_code existenceError;

    if (std::filesystem::exists(path_, existenceError))
    {
        // Creation of an existing file is refused with explicit replacement
        // semantics: deletion is never a prerequisite for replacing contents.
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "the file already exists: " + path_ +
                                 "; replacement is explicit: use source.replace with the fingerprint"
                                 " from source.read, or apply source.edit. Deletion is not required.",
                                 false, false);
        return;
    }

    const std::string content = stringArgument(arguments_, "content", std::string());

    if (content.size() > settings_.maximumWriteBytes)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                 "the content exceeds the configured write bound of " +
                                 std::to_string(settings_.maximumWriteBytes) + " bytes",
                                 false, false);
        return;
    }

    std::string message;

    if (!writeAtomically(path_, content, message))
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 "the file could not be created: " + message, false, true);
        return;
    }

    const SourceDocument document = splitSourceDocument(content);

    protocol::Value result = protocol::Value::object();
    result.setMember("path", protocol::Value::text(path_));
    result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(content.size())));
    result.setMember("content_hash", protocol::Value::text(contentFingerprint(content)));
    result.setMember("total_lines", protocol::Value::integer(static_cast<std::int64_t>(document.lines.size())));
    result.setMember("created", protocol::Value::boolean(true));

    outcome_.succeeded = true;
    outcome_.resultType = "source_create";
    outcome_.result = std::move(result);
}

// Mission 20: the shared stale-fingerprint resolution for the mutating
// operations. When the supplied fingerprint matches, the operation proceeds
// normally and no history query happens. When it is stale, one SQL EXISTS query
// against the committed WAS records establishes whether the fingerprint was
// previously issued by a successful native source operation for the same
// session, project and canonical file path. A match proceeds against the
// current file with the warning; no match retains the existing refusal.
void SourceEditWorker::resolveFingerprint(const std::string& expected, const std::string& text)
{
    std::string detail;
    const FingerprintVerdict verdict = resolveExpectedFingerprint(expected, text, detail);

    if (verdict == FingerprintVerdict::Match)
    {
        staleCheckPending_ = false;
        staleWarning_.clear();
        return;
    }

    if (verdict == FingerprintVerdict::Missing || verdict == FingerprintVerdict::Unusable)
    {
        outcome_.succeeded = false;
        outcome_.error = expectedHashRefusal(verdict, detail);
        return;
    }

    // Stale: the committed-history EXISTS recovery runs when a store and a
    // session identity are available; otherwise the existing refusal stands.
    std::shared_ptr<session::SessionStore> store;

    if (settings_.sessionStoreResolver != nullptr && !sessionId_.empty())
        store = settings_.sessionStoreResolver(sessionId_);

    if (store == nullptr)
    {
        outcome_.succeeded = false;
        outcome_.error = staleFingerprintRefusal(expected, text);
        return;
    }

    pendingText_ = text;
    staleStore_ = std::move(store);
    staleOwner_ = "source-stale-" + correlationId_;

    staleSubmission_ = staleStore_->fingerprintPreviouslyIssued(
        sessionId_, expected, path_, staleOwner_);

    if (!staleSubmission_.submitted())
    {
        outcome_.succeeded = false;
        outcome_.error = staleFingerprintRefusal(expected, text);
        return;
    }

    staleCheckPending_ = true;
}

// The append performed against the current text, with the warning carried when
// the fingerprint was stale but recovered through the committed records.
void SourceEditWorker::performAppend(const std::string& text, const std::string& warning)
{
    const std::string content = stringArgument(arguments_, "content", std::string());

    if (content.size() > settings_.maximumWriteBytes)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                 "the content exceeds the configured write bound of " +
                                 std::to_string(settings_.maximumWriteBytes) + " bytes",
                                 false, false);
        return;
    }

    // The appended content stays distinct from the existing lines: an existing
    // document without a terminal newline is terminated first, and appended
    // content is itself terminated so the next append starts on its own line.
    std::string appended = content;

    if (!text.empty())
    {
        const SourceDocument existing = splitSourceDocument(text);

        if (!existing.terminated)
            appended = documentEol(text) + appended;

        if (!appended.empty() && appended.back() != '\n' && appended.back() != '\r')
            appended += documentEol(text);
    }

    const std::string resultText = text + appended;

    if (resultText.size() > settings_.maximumWriteBytes)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                 "the appended content exceeds the configured write bound of " +
                                 std::to_string(settings_.maximumWriteBytes) + " bytes",
                                 false, false);
        return;
    }

    std::string message;

    if (!writeAtomically(path_, resultText, message))
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 "the append could not be committed: " + message, false, true);
        return;
    }

    const SourceDocument document = splitSourceDocument(resultText);

    protocol::Value result = protocol::Value::object();
    result.setMember("path", protocol::Value::text(path_));
    result.setMember("previous_hash", protocol::Value::text(contentFingerprint(text)));
    result.setMember("content_hash", protocol::Value::text(contentFingerprint(resultText)));
    result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(resultText.size())));
    result.setMember("total_lines", protocol::Value::integer(static_cast<std::int64_t>(document.lines.size())));
    result.setMember("appended", protocol::Value::boolean(true));
    result.setMember("atomic", protocol::Value::boolean(true));

    if (!warning.empty())
        result.setMember("warning", protocol::Value::text(warning));

    outcome_.succeeded = true;
    outcome_.resultType = "source_append";
    outcome_.result = std::move(result);
}

void SourceEditWorker::executeAppend()
{
    std::string text;
    protocol::ProtocolError error = readWholeSourceFile(path_, settings_.maximumReadBytes, text);

    if (!error.isNone())
    {
        if (error.failure == protocol::ProtocolFailure::NotFound)
            error.message = "no such file: " + path_ + "; use source.create to create it";

        outcome_.succeeded = false;
        outcome_.error = std::move(error);
        return;
    }

    // expected_hash is optional for append: an absent fingerprint appends
    // directly; a supplied one follows the same match/stale semantics.
    const std::string expected = stringArgument(arguments_, "expected_hash", std::string());

    if (expected.empty())
    {
        performAppend(text, std::string());
        return;
    }

    resolveFingerprint(expected, text);

    if (outcome_.error.isNone() && !staleCheckPending_)
        performAppend(text, std::string());
}

// The whole-content replacement performed against the current text, with the
// warning carried when the fingerprint was stale but recovered.
void SourceEditWorker::performReplace(const std::string& text, const std::string& warning)
{
    const std::string content = stringArgument(arguments_, "content", std::string());

    if (content.size() > settings_.maximumWriteBytes)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                 "the content exceeds the configured write bound of " +
                                 std::to_string(settings_.maximumWriteBytes) + " bytes",
                                 false, false);
        return;
    }

    std::string message;

    if (!writeAtomically(path_, content, message))
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 "the replacement could not be committed: " + message,
                                 false, true);
        return;
    }

    const SourceDocument document = splitSourceDocument(content);

    protocol::Value result = protocol::Value::object();
    result.setMember("path", protocol::Value::text(path_));
    result.setMember("previous_hash", protocol::Value::text(contentFingerprint(text)));
    result.setMember("content_hash", protocol::Value::text(contentFingerprint(content)));
    result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(content.size())));
    result.setMember("total_lines", protocol::Value::integer(static_cast<std::int64_t>(document.lines.size())));
    result.setMember("atomic", protocol::Value::boolean(true));

    if (!warning.empty())
        result.setMember("warning", protocol::Value::text(warning));

    outcome_.succeeded = true;
    outcome_.resultType = "source_replace";
    outcome_.result = std::move(result);
}

void SourceEditWorker::executeReplace()
{
    std::string text;
    protocol::ProtocolError error = readWholeSourceFile(path_, settings_.maximumReadBytes, text);

    if (!error.isNone())
    {
        if (error.failure == protocol::ProtocolFailure::NotFound)
            error.message = "no such file: " + path_ + "; use source.create to create it";

        outcome_.succeeded = false;
        outcome_.error = std::move(error);
        return;
    }

    resolveFingerprint(stringArgument(arguments_, "expected_hash", std::string()), text);

    // A matching fingerprint proceeds normally; no history query happens.
    if (outcome_.error.isNone() && !staleCheckPending_)
        performReplace(text, std::string());
}

// The coordinated edit performed against the current text, with the warning
// carried when the fingerprint was stale but recovered.
void SourceEditWorker::performEdit(const std::string& text, const std::string& warning)
{
    const protocol::Value* editsValue = arguments_.member("edits");

    if (editsValue == nullptr || editsValue->isNull())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "edits is mandatory: a nonempty array of operation objects"
                                 " against the snapshot expected_hash names.", false, true);
        return;
    }

    const SourceDocument document = splitSourceDocument(text);

    protocol::ProtocolError planError;
    const std::vector<SourceEditPatch> patches =
        planSourceEdits(document, *editsValue, settings_.maximumEdits, planError);

    if (!planError.isNone())
    {
        outcome_.succeeded = false;
        outcome_.error = std::move(planError);
        return;
    }

    const std::string patched = applySourcePatches(document.text, patches);

    if (patched == document.text)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                 "No mutation was performed because the edits would leave the file"
                                 " content unchanged. Current fingerprint: " + contentFingerprint(text),
                                 false, false);
        return;
    }

    if (patched.size() > settings_.maximumWriteBytes)
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::CapacityExhausted,
                                 "the edited content exceeds the configured write bound of " +
                                 std::to_string(settings_.maximumWriteBytes) + " bytes",
                                 false, false);
        return;
    }

    std::string message;

    if (!writeAtomically(path_, patched, message))
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                 "the edit could not be committed: " + message, false, true);
        return;
    }

    const SourceDocument resulting = splitSourceDocument(patched);

    // The changes actually applied, reported in the order the edits were
    // supplied, with their resolved coordinates in the original snapshot.
    std::vector<SourceEditPatch> ordered = patches;

    std::stable_sort(ordered.begin(), ordered.end(),
                     [](const SourceEditPatch& left, const SourceEditPatch& right)
                     {
                         return left.editIndex < right.editIndex;
                     });

    protocol::Value changes = protocol::Value::array(std::vector<protocol::Value>());

    for (const SourceEditPatch& patch : ordered)
    {
        protocol::Value change = protocol::Value::object();
        change.setMember("index", protocol::Value::integer(patch.editIndex));
        change.setMember("operation", protocol::Value::text(patch.operation));

        if (patch.operation == "replace" || patch.operation == "delete")
        {
            change.setMember("start_line", protocol::Value::integer(patch.startLine));
            change.setMember("end_line", protocol::Value::integer(patch.endLine));
        }
        else
            change.setMember("line", protocol::Value::integer(patch.line));

        changes.push(std::move(change));
    }

    protocol::Value result = protocol::Value::object();
    result.setMember("path", protocol::Value::text(path_));
    result.setMember("previous_hash", protocol::Value::text(contentFingerprint(text)));
    result.setMember("content_hash", protocol::Value::text(contentFingerprint(patched)));
    result.setMember("bytes", protocol::Value::integer(static_cast<std::int64_t>(patched.size())));
    result.setMember("total_lines", protocol::Value::integer(static_cast<std::int64_t>(resulting.lines.size())));
    result.setMember("eol", protocol::Value::text(documentEol(text)));
    result.setMember("edits_applied", protocol::Value::integer(static_cast<std::int64_t>(patches.size())));
    result.setMember("changes", std::move(changes));
    result.setMember("atomic", protocol::Value::boolean(true));

    if (!warning.empty())
        result.setMember("warning", protocol::Value::text(warning));

    outcome_.succeeded = true;
    outcome_.resultType = "source_edit";
    outcome_.result = std::move(result);
}

void SourceEditWorker::executeEdit()
{
    std::string text;
    protocol::ProtocolError error = readWholeSourceFile(path_, settings_.maximumReadBytes, text);

    if (!error.isNone())
    {
        if (error.failure == protocol::ProtocolFailure::NotFound)
            error.message = "no such file: " + path_ + "; use source.create to create it";

        outcome_.succeeded = false;
        outcome_.error = std::move(error);
        return;
    }

    resolveFingerprint(stringArgument(arguments_, "expected_hash", std::string()), text);

    // A matching fingerprint proceeds normally; no history query happens.
    if (outcome_.error.isNone() && !staleCheckPending_)
        performEdit(text, std::string());
}
void SourceEditWorker::executeOperation()
{
    switch (operation_)
    {
        case SourceOperation::Read:
            executeRead();
            break;

        case SourceOperation::Create:
            executeCreate();
            break;

        case SourceOperation::Append:
            executeAppend();
            break;

        case SourceOperation::Replace:
            executeReplace();
            break;

        case SourceOperation::Edit:
            executeEdit();
            break;

        default:
            outcome_.succeeded = false;
            outcome_.error = failure(protocol::ProtocolFailure::UnknownOperation,
                                    "the source capability does not provide this operation",
                                    false, false);
    }
}

void SourceEditWorker::settle(const protocol::InvocationOutcome& settledOutcome)
{
    if (settled_)
        return;

    settled_ = true;
    outcome_ = settledOutcome;

    if (emitter_ != nullptr && !correlationId_.empty())
        emitter_->settle(correlationId_, outcome_);

    if (owner_ != nullptr)
        owner_->recordExecutionSettled();
}

void SourceEditWorker::execute()
{
    switch (state)
    {
        case sourceEdit::VALIDATE:
        {
            validate();

            if (!outcome_.error.isNone())
                state = sourceEdit::SETTLE;
            else
            {
                enteredAt_ = std::chrono::steady_clock::now();
                state = sourceEdit::EXECUTE;
            }
        }

        break;

        case sourceEdit::EXECUTE:
        {
            if (cancellationRequested_.load())
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Cancelled,
                                        "the source-editing execution was cancelled",
                                        false, false);

                state = sourceEdit::SETTLE;

                break;
            }

            if (timedOut())
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                        "the source-editing execution exceeded its own timeout of " +
                                        std::to_string(settings_.operationTimeout.count()) + " ms",
                                        false, true);

                state = sourceEdit::SETTLE;

                break;
            }

            executeOperation();

            // A stale fingerprint whose committed-history EXISTS query is
            // outstanding moves to its own state; the execution returns
            // promptly while the query runs on the database boundary.
            if (outcome_.error.isNone() && staleCheckPending_)
                state = sourceEdit::STALE_CHECK;
            else
                state = sourceEdit::SETTLE;
        }

        break;

        case sourceEdit::STALE_CHECK:
        {
            if (cancellationRequested_.load())
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Cancelled,
                                        "the source-editing execution was cancelled"
                                        " while its stale fingerprint was verified",
                                        false, false);

                state = sourceEdit::SETTLE;

                break;
            }

            if (timedOut())
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                        "the source-editing execution exceeded its own timeout of " +
                                        std::to_string(settings_.operationTimeout.count()) + " ms"
                                        " while its stale fingerprint was verified",
                                        false, true);

                state = sourceEdit::SETTLE;

                break;
            }

            // Observe the EXISTS query completion. Return promptly while it
            // runs; the machine owns its own waiting.
            database::CompletedOperation record;

            if (!staleStore_->scope()->takeCompletedFor(staleOwner_, record))
                return;

            // The query could not be performed: the existing refusal stands
            // and is reported by its real reason.
            if (record.status != database::OperationStatus::Succeeded ||
                staleSubmission_.outcome == nullptr || !staleSubmission_.outcome->succeeded)
            {
                outcome_.succeeded = false;
                outcome_.error = staleFingerprintRefusal(
                    stringArgument(arguments_, "expected_hash", std::string()), pendingText_);

                state = sourceEdit::SETTLE;

                break;
            }

            const bool issued = staleSubmission_.outcome->issued;

            staleSubmission_ = session::Submitted<session::SourceFingerprintOutcome>{};
            staleCheckPending_ = false;

            if (!issued)
            {
                // No committed record establishes prior issuance: the existing
                // fingerprint refusal is retained.
                outcome_.succeeded = false;
                outcome_.error = staleFingerprintRefusal(
                    stringArgument(arguments_, "expected_hash", std::string()), pendingText_);

                state = sourceEdit::SETTLE;

                break;
            }

            // A match exists: the operation proceeds against the current file
            // contents, subject to normal edit validation, with the warning.
            switch (operation_)
            {
                case SourceOperation::Append:
                    performAppend(pendingText_, staleFingerprintWarning);
                    break;

                case SourceOperation::Replace:
                    performReplace(pendingText_, staleFingerprintWarning);
                    break;

                case SourceOperation::Edit:
                    performEdit(pendingText_, staleFingerprintWarning);
                    break;

                default:
                    outcome_.succeeded = false;
                    outcome_.error = failure(protocol::ProtocolFailure::UnknownOperation,
                                            "the source capability does not provide this operation",
                                            false, false);
                    break;
            }

            state = sourceEdit::SETTLE;
        }

        break;

        case sourceEdit::SETTLE:
        {
            settle(outcome_);

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            // Shutdown does not relieve an execution of settling its
            // responsibilities.
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                        "the source-editing execution was shut down before it settled",
                                        false, false);
            }

            state = sourceEdit::SETTLE;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                        "the source-editing execution entered error handling",
                                        false, false);
            }

            state = sourceEdit::SETTLE;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// The native source-editing capability
// ---------------------------------------------------------------------------

NativeSourceEditCapability::NativeSourceEditCapability(StateMachineList& machines,
                                                        SourceEditSettings settings)
    : machines_(machines), settings_(std::move(settings))
{
}

const protocol::CapabilityDeclaration& NativeSourceEditCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = sourceNamespace;
        declaration.description =
            "Native source editing performed by the C++ engine against the filesystem of the"
            " machine hosting the engine. Source files are read with line numbers and whole-"
            " document fingerprints; files are created, appended, replaced and edited with"
            " fingerprint-verified, atomically committed changes. Content accepts an ordinary"
            " multiline string whose newlines, indentation and blank lines are preserved exactly"
            " (the legacy array of complete lines stays accepted). expected_hash is the"
            " whole-document fingerprint from source.read; a stale fingerprint is recovered"
            " through the session's committed history when it was previously issued by a"
            " successful source operation for the same file, with an explicit warning, and is"
            " otherwise refused. Every successful operation returns the resulting fingerprint.";
        declaration.origin = nativeHostingOrigin;

        declaration.operations.push_back(operation(
            "read",
            "Read a source file with line numbers and its whole-document content fingerprint."
            " Relative paths resolve against the originating session's project workspace.",
            "source_read",
            {
                parameter("path", "string", "The file to read. Absolute, or relative to the"
                          " session's project workspace.", true),
                parameter("start_line", "integer", "The first line to return, from 1. Omit to start"
                          " at the top of the file.", false),
                parameter("end_line", "integer", "The last line to return, inclusive. Omit to read"
                          " to the end of the file.", false)
            },
            false));

        declaration.operations.push_back(operation(
            "create",
            "Create a new file with exact content. An existing file is refused: replace its"
            " contents with source.replace or edit it with source.edit; deletion is not required."
            " Example: {\"path\":\"src/app.py\",\"content\":\"def main():\\n    print(\\\"hi\\\")\\n\"}."
            " The result reports the whole-document content_hash of the created file.",
            "source_create",
            {
                parameter("path", "string", "The file to create. Absolute, or relative to the"
                          " session's project workspace.", true),
                parameter("content", "string", "The complete content to write as an ordinary"
                          " multiline string. Unicode, indentation, blank lines and trailing"
                          " newline semantics are preserved exactly.", true)
            },
            false));

        declaration.operations.push_back(operation(
            "append",
            "Append content to the end of an existing file, atomically. expected_hash is"
            " optional: omit it to append directly, or supply the whole-document fingerprint"
            " from source.read to verify the file is unchanged. Example:"
            " {\"path\":\"src/app.py\",\"content\":\"# notes\\n\"}. The result reports"
            " previous_hash and the resulting content_hash.",
            "source_append",
            {
                parameter("path", "string", "The file to append to. Absolute, or relative to the"
                          " session's project workspace.", true),
                parameter("expected_hash", "string", "The whole-document fingerprint from"
                          " source.read. Optional: append proceeds when it matches or when the"
                          " committed history establishes it was previously issued for this file.",
                          false),
                parameter("content", "string", "The content appended as an ordinary multiline"
                          " string, preserved exactly; the appended content is terminated so the"
                          " next append starts on its own line.", true)
            },
            false));

        declaration.operations.push_back(operation(
            "replace",
            "Replace a file's complete contents atomically. expected_hash is the whole-document"
            " fingerprint from source.read. Example: {\"path\":\"src/app.py\","
            "\"expected_hash\":\"sha256:...\",\"content\":\"new contents\\n\"}. A stale"
            " fingerprint is recovered through the committed history with a warning when it was"
            " previously issued for this file, and otherwise refused. The result reports"
            " previous_hash and the resulting content_hash.",
            "source_replace",
            {
                parameter("path", "string", "The file to replace.", true),
                parameter("expected_hash", "string", "The whole-document fingerprint from source.read.", true),
                parameter("content", "string", "The complete replacement content as an ordinary"
                          " multiline string, preserved exactly.", true)
            },
            false));

        declaration.operations.push_back(operation(
            "edit",
            "Apply coordinated line edits against the snapshot expected_hash names. Each edit"
            " object names its operation: replace (one line via \"line\", a range via"
            " \"start_line\" and \"end_line\"), delete (line or range), insert_before /"
            " insert_after (\"line\"), replace_text (\"line\" + \"old_text\", or"
            " \"match_scope\":\"unique\" for document-wide matching). content is an ordinary"
            " multiline string — newlines, indentation and blank lines are preserved exactly —"
            " or the legacy array of complete lines. Example:"
            " {\"path\":\"src/app.py\",\"expected_hash\":\"sha256:...\",\"edits\":["
            "{\"operation\":\"replace\",\"start_line\":2,\"end_line\":3,"
            "\"content\":\"new definition\\n\\tindented body\\n\"}]}. All edits are"
            " validated before the file is modified; overlapping, ambiguous or stale requests are"
            " refused without partial modification. The result reports every applied change and"
            " the resulting content_hash.",
            "source_edit",
            {
                parameter("path", "string", "The file to edit.", true),
                parameter("expected_hash", "string", "The whole-document fingerprint from source.read.", true),
                parameter("edits", "array", "The edit operations. Each names its own fields;"
                          " operation-dependent rules are validated by the operation, and the"
                          " validation names the accepted shape with an example.", true)
            },
            false));

        return declaration;
    }();

    return declared;
}

std::size_t NativeSourceEditCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeSourceEditCapability::spawnedExecutionCount() const
{
    return spawnedExecutionCount_;
}

std::size_t NativeSourceEditCapability::settledExecutionCount() const
{
    return settledExecutionCount_;
}

std::size_t NativeSourceEditCapability::refusedExecutionCount() const
{
    return refusedExecutionCount_;
}

std::size_t NativeSourceEditCapability::deferredRefusalCount() const
{
    return deferredRefusalCount_;
}

std::size_t NativeSourceEditCapability::maximumConcurrentExecutions() const
{
    return settings_.maximumConcurrentWorkers;
}

void NativeSourceEditCapability::recordExecutionSettled()
{
    if (inFlight_ > 0)
        --inFlight_;

    ++settledExecutionCount_;
}

protocol::InvocationOutcome NativeSourceEditCapability::invoke(const protocol::InvocationRequest& request,
                                                                protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    std::string message;

    if (!settings_.validate(message))
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal, message, false, false);
    }

    // The operation is dispatched on its own name within the namespace, so one
    // registration serves every operation and no separate protocol path exists.
    const std::string suffix = request.operation.size() > std::string(sourceNamespace).size() + 1
                                ? request.operation.substr(std::string(sourceNamespace).size() + 1)
                                : std::string();

    const SourceOperation operation = sourceOperationFromName(suffix);

    if (operation == SourceOperation::Unknown)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::UnknownOperation,
                        "the source capability does not provide " + request.operation,
                        false, false);
    }

    // The explicit concurrency boundary. An execution beyond it is refused
    // explicitly rather than accommodated.
    if (inFlight_ >= settings_.maximumConcurrentWorkers)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the concurrent source-editing execution bound of " +
                        std::to_string(settings_.maximumConcurrentWorkers) + " is exhausted",
                        false, true);
    }

    if (request.emitter == nullptr)
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal,
                        "this invocation provides no emitter to settle its outcome", false, false);
    }

    if (request.correlationId.empty())
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                        "this invocation carries no correlation identity to settle", false, false);
    }

    // The identity is claimed before any execution is admitted, so an execution
    // can never exist whose outcome has no correlated destination.
    auto workerReference = std::make_shared<std::weak_ptr<SourceEditWorker>>();

    if (!request.emitter->defer(request.correlationId, [workerReference] {
            const std::shared_ptr<SourceEditWorker> execution = workerReference->lock();

            if (execution != nullptr)
                execution->requestCancellation();
        }))
    {
        ++deferredRefusalCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the deferred settlement capacity is exhausted", false, true);
    }

    // Workspace-relative paths resolve against the originating session's
    // project workspace when the association resolves. An absolute path is used
    // exactly as supplied; the engine's process working directory is never
    // consulted.
    SourceEditSettings workerSettings = settings_;

    if (settings_.workspaceResolver != nullptr && !request.sessionId.empty())
    {
        const projects::WorkspaceResolution resolution =
            settings_.workspaceResolver->resolve(request.sessionId);

        if (resolution.resolved)
            workerSettings.baseDirectory = resolution.workspaceRoot;
    }

    // One independent execution per invocation. It owns its own progression,
    // timing, result and cleanup, and it settles this identity when it finishes.
    const std::shared_ptr<SourceEditWorker> worker = machines_.create<SourceEditWorker>(
        machines_, workerSettings, this, operation,
        stringArgument(request.arguments, "path", std::string()),
        request.arguments, request.correlationId, request.emitter, request.sessionId);

    *workerReference = worker;

    ++spawnedExecutionCount_;
    ++inFlight_;

    protocol::InvocationOutcome outcome;

    outcome.deferred = true;

    return outcome;
}


// Minimal read-only Git status.
namespace
{
// The bound on one Git capture: a Git process that does not answer within it
// is killed and the non-answer is reported truthfully; it is never waited on
// indefinitely. Read-only status probes answer in milliseconds on any real
// repository, so the bound is generous headroom, not a tight limit.
constexpr std::int64_t gitCaptureBoundMs = 10000;

// One read-only Git capture over fork/pipe/exec, bounded by gitCaptureBoundMs.
// timedOut reports whether the bound expired before the child was exhausted.
bool runGitCapture(const std::string& workspace, const std::vector<std::string>& arguments,
                   std::string& stdoutText, std::string& stderrText, int& exitCode, bool& timedOut)
{
    timedOut = false;
    int outputPipe[2]; int errorPipe[2];
    if (::pipe(outputPipe) != 0 || ::pipe(errorPipe) != 0) { exitCode = -1; return false; }
    const pid_t child = ::fork();
    if (child < 0)
    {
        exitCode = -1; ::close(outputPipe[0]); ::close(outputPipe[1]);
        ::close(errorPipe[0]); ::close(errorPipe[1]); return false;
    }
    if (child == 0)
    {
        ::dup2(outputPipe[1], STDOUT_FILENO); ::dup2(errorPipe[1], STDERR_FILENO);
        ::close(outputPipe[0]); ::close(outputPipe[1]); ::close(errorPipe[0]); ::close(errorPipe[1]);
        // The child inherits only its explicitly required descriptors: every
        // descriptor it inherited from the engine beyond the standard streams
        // is closed before exec, so no engine resource can be held by the
        // Git process or its descendants.
        execution::closeInheritedDescriptors();
        // The child never inherits the engine's standard input: a Git process
        // that waits on input would hang the capture indefinitely.
        ::close(STDIN_FILENO);
        if (::chdir(workspace.c_str()) != 0) _exit(127);
        std::vector<char*> argv; argv.push_back(const_cast<char*>("git"));
        for (const std::string& argument : arguments) argv.push_back(const_cast<char*>(argument.c_str()));
        argv.push_back(nullptr); ::execvp("git", argv.data()); _exit(127);
    }
    ::close(outputPipe[1]); ::close(errorPipe[1]);

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(gitCaptureBoundMs);
    char buffer[4096];
    bool outputExhausted = false;
    bool errorExhausted = false;

    while (!outputExhausted || !errorExhausted)
    {
        const auto remainingMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now()).count();

        if (remainingMs <= 0)
        {
            timedOut = true;
            break;
        }

        pollfd descriptors[2];
        descriptors[0] = { outputPipe[0], POLLIN, 0 };
        descriptors[1] = { errorPipe[0], POLLIN, 0 };

        const int ready = ::poll(descriptors, 2, static_cast<int>(remainingMs));

        if (ready <= 0)
        {
            // The bound expired, or the wait failed: the capture stays bounded
            // and the non-answer is reported, never accommodated.
            timedOut = true;
            break;
        }

        for (int index = 0; index < 2; ++index)
        {
            if ((descriptors[index].revents & (POLLIN | POLLHUP | POLLERR)) == 0)
                continue;

            std::string& sink = index == 0 ? stdoutText : stderrText;
            ssize_t bytes = 0;

            while ((bytes = ::read(descriptors[index].fd, buffer, sizeof(buffer))) > 0)
                sink.append(buffer, static_cast<std::size_t>(bytes));

            if (bytes == 0 || (descriptors[index].revents & (POLLHUP | POLLERR)) != 0)
            {
                if (index == 0) outputExhausted = true;
                else errorExhausted = true;
            }
        }
    }

    if (timedOut)
        ::kill(child, SIGKILL);

    // Drain whatever arrived, then retire the child.
    char drainBuffer[4096];
    ssize_t drained = 0;
    while ((drained = ::read(outputPipe[0], drainBuffer, sizeof(drainBuffer))) > 0)
        stdoutText.append(drainBuffer, static_cast<std::size_t>(drained));
    while ((drained = ::read(errorPipe[0], drainBuffer, sizeof(drainBuffer))) > 0)
        stderrText.append(drainBuffer, static_cast<std::size_t>(drained));
    ::close(outputPipe[0]); ::close(errorPipe[0]);

    int status = 0;
    ::waitpid(child, &status, 0);
    exitCode = WIFEXITED(status) ? WEXITSTATUS(status) : -1;

    return !timedOut && exitCode == 0;
}

std::string gitStatusIndicator(char x, char y)
{
    if (x == 'U' || y == 'U' || (x == 'D' && y == 'D')) return "conflicted";
    if (x == 'R' || y == 'R') return "renamed";
    if (x == 'A' || y == 'A') return "added";
    if (x == 'D' || y == 'D') return "deleted";
    if (x == '?' || y == '?') return "untracked";
    return "modified";
}
}

NativeGitStatusCapability::NativeGitStatusCapability(GitStatusSettings settings)
    : settings_(std::move(settings)) {}

const protocol::CapabilityDeclaration& NativeGitStatusCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;
        declaration.namespaceName = "git";
        declaration.description = "Read-only Git status for the originating session project workspace.";
        declaration.origin = nativeHostingOrigin;
        declaration.operations.push_back(operation("status",
            "Return branch, HEAD, repository and worktree roots, and staged and unstaged changed files.",
            "git_status",
            { parameter("sessionId", "string",
                "The originating session whose project workspace the status reads. The"
                "serving tool worker provides it for a model-facing invocation; a browser"
                "invocation carries the selected session's identity here.", false) },
            false));
        return declaration;
    }();
    return declared;
}

std::size_t NativeGitStatusCapability::invocationCount() const { return invocationCount_; }

protocol::InvocationOutcome NativeGitStatusCapability::invoke(const protocol::InvocationRequest& request,
                                                                protocol::ProtocolError& error)
{
    ++invocationCount_;
    protocol::InvocationOutcome outcome;

    // The originating session identity: the serving tool worker provides it for a
    // model-facing invocation; a browser invocation carries the selected session's
    // identity in its arguments. It is never inferred from anything else.
    std::string sessionId = request.sessionId;

    if (sessionId.empty())
        sessionId = stringArgument(request.arguments, "sessionId", std::string());

    if (settings_.workspaceResolver == nullptr || sessionId.empty())
    {
        outcome.succeeded = false;
        outcome.error = failure(protocol::ProtocolFailure::InvalidMessage, "git.status requires an originating session with a resolved project workspace", false, false);
        error = protocol::ProtocolError(protocol::ProtocolFailure::InvalidMessage, outcome.error.message, false);
        return outcome;
    }
    const projects::WorkspaceResolution resolution = settings_.workspaceResolver->resolve(sessionId);
    if (!resolution.resolved)
    {
        outcome.succeeded = false;
        outcome.error = failure(protocol::ProtocolFailure::NotFound, "the session has no authoritative project workspace", false, false);
        error = protocol::ProtocolError(protocol::ProtocolFailure::NotFound, outcome.error.message, false);
        return outcome;
    }

    std::string root, statusOutput, head, stderrText; int exitCode = 0; bool timedOut = false;
    if (!runGitCapture(resolution.workspaceRoot, {"rev-parse", "--show-toplevel"}, root, stderrText, exitCode, timedOut))
    {
        outcome.succeeded = false;
        outcome.error = failure(timedOut ? protocol::ProtocolFailure::Internal : protocol::ProtocolFailure::NotFound,
                                timedOut ? "Git did not answer the workspace probe within the bounded capture window"
                                         : "the project workspace is not a Git worktree: " + stderrText,
                                false, timedOut);
        error = protocol::ProtocolError(timedOut ? protocol::ProtocolFailure::Internal : protocol::ProtocolFailure::NotFound,
                                        outcome.error.message, timedOut);
        return outcome;
    }
    root.erase(root.find_last_not_of("\r\n") + 1);
    stderrText.clear();
    if (!runGitCapture(resolution.workspaceRoot, {"status", "--porcelain=v1", "-z", "--branch"}, statusOutput, stderrText, exitCode, timedOut))
    {
        outcome.succeeded = false;
        outcome.error = failure(protocol::ProtocolFailure::Internal,
                                timedOut ? "Git did not answer the status capture within the bounded capture window"
                                         : "Git status failed: " + stderrText,
                                true, timedOut);
        error = protocol::ProtocolError(protocol::ProtocolFailure::Internal, outcome.error.message, timedOut);
        return outcome;
    }
    stderrText.clear();
    runGitCapture(resolution.workspaceRoot, {"rev-parse", "--short=7", "HEAD"}, head, stderrText, exitCode, timedOut);
    head.erase(head.find_last_not_of("\r\n") + 1);

    std::string branch; bool detached = false;
    std::size_t headerEnd = statusOutput.find('\0');
    if (headerEnd == std::string::npos) headerEnd = statusOutput.size();
    std::string header = statusOutput.substr(0, headerEnd);
    if (header.rfind("## ", 0) == 0)
    {
        std::string value = header.substr(3);
        if (value.find("HEAD (no branch)") == 0 || value.find("(detached") == 0) detached = true;
        else
        {
            const std::size_t separator = value.find("...");
            branch = separator == std::string::npos ? value : value.substr(0, separator);
        }
    }

    protocol::Value staged = protocol::Value::array(std::vector<protocol::Value>());
    protocol::Value unstaged = protocol::Value::array(std::vector<protocol::Value>());
    protocol::Value changed = protocol::Value::array(std::vector<protocol::Value>());
    std::size_t position = headerEnd == statusOutput.size() ? statusOutput.size() : headerEnd + 1;
    while (position < statusOutput.size())
    {
        const std::size_t end = statusOutput.find('\0', position);
        std::string record = statusOutput.substr(position, end == std::string::npos ? std::string::npos : end - position);
        if (record.size() < 4) break;
        const char x = record[0]; const char y = record[1];
        const std::string path = record.substr(3);
        const std::string directory = path.find('/') == std::string::npos ? "" : path.substr(0, path.rfind('/'));
        const std::string filename = path.find('/') == std::string::npos ? path : path.substr(path.rfind('/') + 1);
        protocol::Value item = protocol::Value::object();
        item.setMember("path", protocol::Value::text(path));
        item.setMember("filename", protocol::Value::text(filename));
        item.setMember("directory", protocol::Value::text(directory));
        item.setMember("status", protocol::Value::text(gitStatusIndicator(x, y)));
        item.setMember("stagedStatus", protocol::Value::text(x == ' ' || x == '?' ? "" : std::string(1, x)));
        item.setMember("unstagedStatus", protocol::Value::text(y == ' ' || y == '?' ? "" : std::string(1, y)));
        changed.push(std::move(item));
        if (x != ' ' && x != '?')
        {
            protocol::Value stagedItem = protocol::Value::object();
            stagedItem.setMember("path", protocol::Value::text(path));
            stagedItem.setMember("filename", protocol::Value::text(filename));
            stagedItem.setMember("directory", protocol::Value::text(directory));
            stagedItem.setMember("status", protocol::Value::text(gitStatusIndicator(x, ' ')));
            staged.push(std::move(stagedItem));
        }
        if (y != ' ' && y != '?')
        {
            protocol::Value unstagedItem = protocol::Value::object();
            unstagedItem.setMember("path", protocol::Value::text(path));
            unstagedItem.setMember("filename", protocol::Value::text(filename));
            unstagedItem.setMember("directory", protocol::Value::text(directory));
            unstagedItem.setMember("status", protocol::Value::text(gitStatusIndicator(' ', y)));
            unstaged.push(std::move(unstagedItem));
        }
        if (end == std::string::npos) break;
        position = end + 1;
    }

    protocol::Value result = protocol::Value::object();
    result.setMember("projectName", protocol::Value::text(resolution.projectName));
    result.setMember("repositoryRoot", protocol::Value::text(root));
    result.setMember("worktreeRoot", protocol::Value::text(resolution.workspaceRoot));
    result.setMember("branch", protocol::Value::text(branch));
    result.setMember("detachedHead", protocol::Value::boolean(detached));
    result.setMember("head", protocol::Value::text(head));
    result.setMember("changedCount", protocol::Value::integer(static_cast<std::int64_t>(changed.size())));
    result.setMember("changed", std::move(changed));
    result.setMember("staged", std::move(staged));
    result.setMember("unstaged", std::move(unstaged));
    outcome.succeeded = true; outcome.resultType = "git_status"; outcome.result = std::move(result);
    return outcome;
}

std::string gitProjectSnapshot(const std::string& root)
{
    std::string snapshot;
    std::vector<std::filesystem::path> pending{ std::filesystem::path(root) };
    const std::filesystem::path gitDirectory = std::filesystem::path(root) / ".git";
    if (std::filesystem::is_directory(gitDirectory)) pending.push_back(gitDirectory);
    std::size_t visited = 0;
    for (std::size_t index = 0; index < pending.size() && visited < 5000; ++index)
    {
        const std::filesystem::path& directory = pending[index];
        std::error_code error;
        for (const std::filesystem::directory_entry& entry : std::filesystem::directory_iterator(directory, error))
        {
            if (error) break;
            const std::string name = entry.path().filename().string();
            if (name == ".moriarty") continue;
            const bool gitMetadata = name == ".git" || entry.path().string().find("/.git/") != std::string::npos;
            if (name == ".git" && entry.is_regular_file())
            {
                std::ifstream gitFile(entry.path());
                std::string gitDirLine; std::getline(gitFile, gitDirLine);
                if (gitDirLine.rfind("gitdir:", 0) == 0)
                {
                    std::string gitDir = gitDirLine.substr(8);
                    while (!gitDir.empty() && (gitDir.front() == ' ' || gitDir.front() == '\t')) gitDir.erase(gitDir.begin());
                    pending.push_back(std::filesystem::path(gitDir));
                }
            }
            if (name == ".git" || (entry.path().parent_path().filename() == ".git" && name != "HEAD" && name != "index"))
                continue;
            if (!gitMetadata && name == ".git") continue;
            std::error_code statError;
            const auto written = std::filesystem::last_write_time(entry.path(), statError);
            if (!statError)
            {
                snapshot += entry.path().lexically_relative(root).string();
                snapshot += ":" + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(written.time_since_epoch()).count()) + ":";
                if (entry.is_regular_file())
                    snapshot += std::to_string(std::filesystem::file_size(entry.path(), statError));
                snapshot += ";";
            }
            if (entry.is_directory() && !gitMetadata) pending.push_back(entry.path());
            if (++visited >= 5000) break;
        }
    }
    return snapshot;
}

GitChangeWatcher::GitChangeWatcher(projects::ProjectRegistry& registry, GitChangeSink sink,
                                   std::chrono::milliseconds cadence)
    : StateMachine(system::INITIALIZING), registry_(registry), sink_(std::move(sink)),
      cadence_(cadence), lastObserveAt_(std::chrono::steady_clock::time_point()) {}

std::string GitChangeWatcher::implementationName() const { return "git-change-watcher"; }

std::string GitChangeWatcher::describeState(StateValue value) const
{
    if (static_cast<StateValue>(value) == GitChangeWatcher::OBSERVE) return "git-change-watcher:OBSERVE";
    return StateMachine::describeState(value);
}

void GitChangeWatcher::execute()
{
    if (state == system::INITIALIZING) { state = GitChangeWatcher::OBSERVE; return; }
    if (state != GitChangeWatcher::OBSERVE) return;
    const auto now = std::chrono::steady_clock::now();
    if (lastObserveAt_.time_since_epoch().count() != 0 &&
        std::chrono::duration_cast<std::chrono::milliseconds>(now - lastObserveAt_) < cadence_) return;
    lastObserveAt_ = now;
    for (const projects::ProjectInfo& project : registry_.list())
    {
        const std::string snapshot = gitProjectSnapshot(project.workspaceRoot);
        const auto existing = snapshots_.find(project.id);
        if (existing == snapshots_.end()) { snapshots_[project.id] = snapshot; continue; }
        if (existing->second != snapshot)
        {
            existing->second = snapshot;
            if (sink_) sink_(project);
        }
    }
}

}