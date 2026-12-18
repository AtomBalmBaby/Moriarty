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

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <utility>
#include <vector>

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
            result.setMember("text", protocol::Value::text(accumulated_));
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

    // One independent execution per invocation. It owns its own progression, timing,
    // result and cleanup, and it settles this identity when it finishes.
    const std::shared_ptr<FilesystemWorker> worker = machines_.create<FilesystemWorker>(
        machines_, settings_, this, operation, path, request.arguments, request.correlationId,
        request.emitter);

    *workerReference = worker;

    ++spawnedExecutionCount_;
    ++inFlight_;

    protocol::InvocationOutcome outcome;

    outcome.deferred = true;

    return outcome;
}

}