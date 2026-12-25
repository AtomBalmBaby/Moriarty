#ifndef MORIARTY_ENGINE_NATIVE_CAPABILITIES_H
#define MORIARTY_ENGINE_NATIVE_CAPABILITIES_H

//
// Native capability implementations (Assignment 8).
//
// The first useful engine-native capabilities: filesystem read, write, delete, list
// and stat. They are registered, discovered and invoked through exactly the same
// universal capability contract as any bridged TypeScript capability, any remote
// capability or any future native one. Nothing here knows which invocation language
// originated a request, and nothing here knows which transport carries it.
//
// These capabilities operate against the filesystem of the machine hosting the engine.
// Extension-hosted capabilities operate against the environment of their own host. That
// distinction is discoverable through the declaration's reporting information, which is
// explicitly not part of the functional contract.
//
// No VS Code file-operation restriction is reproduced here. The operating system and the
// engine's own configured boundaries apply. Every limit below is an explicit resource
// boundary that is reported rather than accommodated.
//
// Each execution owns its own progression, timing, result and cleanup: one independent
// state machine per invocation. A long or blocking operation therefore never obstructs
// unrelated state machines, because the work is progressed in bounded increments across
// ordinary scheduling opportunities rather than completed inside a blocking call.
//
// Deliberately absent: any second scheduler, any centralized transition manager, any
// invocation protocol of its own, any historical twinny_* naming, and any inference,
// context or agentic functionality.
//

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>
#include <memory>
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/execution_deadlines.h"
#include "moriarty/engine/process_execution.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine::capabilities
{

// The capability identity. Hierarchical, not a flat function name, and independent of
// the implementation language, the hosting process, the network transport and the
// serialization format.
constexpr const char* filesystemNamespace = "filesystem";

// Reporting information only. It states where a capability is implemented and which
// environment its operations act against, so the distinction is discoverable without
// becoming part of the functional contract.
constexpr const char* nativeHostingOrigin = "native-engine-c++";

// Which operations this capability provides.
enum class FilesystemOperation
{
    Unknown,
    Read,
    Write,
    Delete,
    List,
    Stat
};

// Resolve one declared operation name.
FilesystemOperation filesystemOperationFromName(std::string_view name);

// Explicit resource boundaries and the working directory of relative paths.
//
// `baseDirectory` is working-directory semantics for a relative path, not a restriction:
// an absolute path is used exactly as supplied. No editor file-operation policy is
// reproduced in the native engine.
struct NativeCapabilitySettings
{
    std::string baseDirectory;

    // The workspace resolver used to resolve workspace-relative paths through
    // the originating session's project association (Mission 11.7, §5). Null
    // leaves relative paths resolving against baseDirectory as before; an
    // absolute path is always used exactly as supplied.
    projects::WorkspaceResolver* workspaceResolver = nullptr;

    std::size_t maximumReadBytes = 4u * 1024u * 1024u;
    std::size_t maximumWriteBytes = 4u * 1024u * 1024u;
    std::size_t maximumListEntries = 4096u;

    // Bounded increment of blocking file work performed per execution opportunity.
    std::size_t transferChunkBytes = 64u * 1024u;

    // Bounded number of simultaneously running filesystem executions.
    std::size_t maximumConcurrentWorkers = 32;

    // The execution's own timeout. Each execution owns and checks it.
    std::chrono::milliseconds operationTimeout{ 30000 };

    bool validate(std::string& message) const;
};

// Named here so an execution can account for its own settlement when it finishes.
class NativeFilesystemCapability;

// One filesystem execution. It is an ordinary independently registered state machine.
namespace filesystem
{

// Implementation-specific states. Progression is decided by this implementation alone,
// through ordinary switch statements: no dispatch table and no transition map.
enum State : StateValue
{
    // Resolve the path and the operation's preconditions.
    VALIDATE = 0x0100,

    // Perform the operating-system operation. A small operation completes here.
    EXECUTE = 0x0101,

    // Continue one bounded increment of blocking file work, publishing increments.
    PROGRESS = 0x0102,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0103
};

}

//
// One filesystem execution.
//
// It owns its identity, state, timing, result and cleanup. Several instances coexist, so
// several filesystem operations remain in flight independently and each progresses on its
// own. A cancellation request reaches this execution directly; it does not establish that
// cancellation succeeded, and the execution reports what actually happened.
//
class FilesystemWorker final : public StateMachine
{
public:
    FilesystemWorker(const StateMachineList& machines,
                      NativeCapabilitySettings settings,
                      NativeFilesystemCapability* owner,
                      FilesystemOperation operation,
                      std::string path,
                      protocol::Value arguments,
                      std::string correlationId,
                      protocol::InvocationEmitter* emitter);

    ~FilesystemWorker() override;

    FilesystemWorker(const FilesystemWorker&) = delete;
    FilesystemWorker& operator=(const FilesystemWorker&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    FilesystemOperation operation() const;
    std::string path() const;

    // Cancellation reaches this execution. It requests cancellation; it does not assert it.
    void requestCancellation();
    bool cancellationRequested() const;

    // Accounting for verification only. Counts, never contents.
    std::size_t incrementsEmitted() const;
    std::size_t bytesTransferred() const;
    bool settled() const;

    // The settled outcome, readable after settlement. Before settlement it is not a
    // claimed result; it is whatever is actually known.
    protocol::InvocationOutcome outcome() const;

protected:
    void execute() override;

private:
    void validate();
    void executeOperation();
    void progress();
    void settle(const protocol::InvocationOutcome& settled);
    bool timedOut() const;

    const StateMachineList& machines_;
    NativeCapabilitySettings settings_;
    NativeFilesystemCapability* owner_;
    FilesystemOperation operation_;
    std::string path_;
    protocol::Value arguments_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    // Owned runtime resources of this execution, released when it settles.
    std::FILE* file_ = nullptr;
    std::string accumulated_;
    std::size_t transferred_ = 0;

    // The bound this execution works within, limited by the configured maximum.
    std::size_t bound_ = 0;

    std::size_t incrementsEmitted_ = 0;
    std::string streamId_;
    bool streamOpen_ = false;

    std::atomic<bool> cancellationRequested_{ false };
    bool settled_ = false;
    protocol::InvocationOutcome outcome_;
};

//
// The native filesystem capability.
//
// One registration describes every operation. An invocation claims its correlation
// identity for deferred settlement, admits one independent execution and returns: the
// terminal response arrives later from that execution, correlated to the identity that
// produced it. The capability performs no blocking work inside the invocation itself.
//
class NativeFilesystemCapability final : public protocol::CapabilityImplementation
{
public:
        NativeFilesystemCapability(StateMachineList& machines, NativeCapabilitySettings settings);

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                       protocol::ProtocolError& error) override;

    // Accounting for verification only. Counts, never contents.
    std::size_t invocationCount() const;
    std::size_t spawnedExecutionCount() const;
    std::size_t settledExecutionCount() const;
    std::size_t refusedExecutionCount() const;
    std::size_t cancelledExecutionCount() const;
    std::size_t deferredRefusalCount() const;

    std::size_t maximumConcurrentExecutions() const;

    // Called by one of its own executions when it settles, so the in-flight count reflects
    // executions that have actually settled rather than those merely spawned.
    void recordExecutionSettled();

private:
        StateMachineList& machines_;
    NativeCapabilitySettings settings_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedExecutionCount_ = 0;
    std::size_t settledExecutionCount_ = 0;
    std::size_t refusedExecutionCount_ = 0;
    std::size_t cancelledExecutionCount_ = 0;
    std::size_t deferredRefusalCount_ = 0;

    // Executions currently in flight, so the concurrency bound is observable.
    std::size_t inFlight_ = 0;
};


// ---------------------------------------------------------------------------
// The native bash capability (native Bash capability migration).
//
// The engine's own shell execution. It is declared and invoked through exactly the same
// universal capability contract as the filesystem capability and any bridged capability, so
// the model-facing catalog offers it and the agentic loop can dispatch it. Nothing here
// reproduces the extension host's bash policy; the operating system and this capability's
// own explicit resource boundaries apply. Every actual execution result is reported,
// including a genuine command failure.
//
// Each execution owns its own progression, timing, result and cleanup: one independent
// state machine per invocation, progressed in bounded non-blocking increments across
// ordinary scheduling opportunities. Blocking command work never obstructs unrelated state
// machines and never blocks the processing context.
//
// The capability identity. Hierarchical, not a flat function name.
constexpr const char* bashNamespace = "bash";

// Explicit resource boundaries of one bash execution.
struct NativeBashSettings
{
    // Bounded increment of command output read per execution opportunity.
    std::size_t transferChunkBytes = 64u * 1024u;

    // Bound on the command output accumulated and reported. Output beyond it is
    // drained so the command is never obstructed, but not accumulated, and the
    // settlement states that the reported output was bounded.
    std::size_t maximumOutputBytes = 1u * 1024u * 1024u;

    // Bounded number of simultaneously running bash executions.
    std::size_t maximumConcurrentWorkers = 32;

    // The one authoritative execution deadline policy. This capability takes
    // every execution's deadline for its own operation address from it, so the
    // execution subsystem and the independent deadline monitor never derive a
    // bound of their own. A zero deadline leaves an execution unbounded only
    // when the policy itself says so.
    ::moriarty::engine::execution::DeadlinePolicy deadlinePolicy;

    // After the command itself has ended, its surviving descendants are given
    // this bounded grace before their process group is terminated: they hold
    // the output pipe open, and waiting for output that never arrives is what
    // an output read must never do.
    std::chrono::milliseconds descendantGrace{ 5000 };

    // The workspace resolver used to establish a command's working directory
    // through the originating session's project association (Mission 11.7,
    // §5). Null leaves the command running in the engine's working directory
    // as before. The engine's process-wide working directory is never changed.
    projects::WorkspaceResolver* workspaceResolver = nullptr;
    bool validate(std::string& message) const;
};

// Implementation-specific states of one native bash execution.
namespace bashExecution
{

enum State : StateValue
{
    // Require a non-empty command.
    VALIDATE = 0x0100,

    // Start the command as an independent child with a non-blocking output pipe.
    START = 0x0101,

    // Continue bounded non-blocking output reads and reap the child without blocking.
    PROGRESS = 0x0102,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0103
};

}

class NativeBashCapability;

//
// One native bash execution.
//
// It owns its identity, state, timing, result and cleanup. Several instances coexist, so
// several commands remain in flight independently and each progresses on its own. A
// cancellation request reaches this execution directly; it requests cancellation, it does
// not assert it, and the execution reports what actually happened.
//
class BashExecutionWorker final : public StateMachine
{
public:
    BashExecutionWorker(const StateMachineList& machines,
                        NativeBashSettings settings,
                        NativeBashCapability* owner,
                        std::string command,
                        std::string workingDirectory,
                        std::string correlationId,
                        protocol::InvocationEmitter* emitter);

    ~BashExecutionWorker() override;

    BashExecutionWorker(const BashExecutionWorker&) = delete;
    BashExecutionWorker& operator=(const BashExecutionWorker&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Cancellation reaches this execution. It requests cancellation; it does not assert it.
    void requestCancellation();
    bool cancellationRequested() const;

    // Accounting for verification only. Counts and the settled outcome, never invented facts.
    std::size_t bytesRead() const;
    bool settled() const;
    protocol::InvocationOutcome outcome() const;

protected:
    void execute() override;

private:
    void validate();
    void start();
    void progress();
    void settle(const protocol::InvocationOutcome& settledOutcome);

    const StateMachineList& machines_;
    NativeBashSettings settings_;
    NativeBashCapability* owner_;
    std::string command_;
    std::string workingDirectory_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    // The one bounded, cancellable child execution. This worker keeps its own
    // lifecycle, validation and settlement; the process itself, its output,
    // its deadline, its cancellation and its reaping belong to the shared
    // execution every shell execution in the engine uses.
    ::moriarty::engine::execution::ProcessExecution process_;

    bool settled_ = false;
    protocol::InvocationOutcome outcome_;
};

//
// One registration describes the operation. An invocation claims its correlation identity
// for deferred settlement, admits one independent execution and returns: the terminal
// response arrives later from that execution, correlated to the identity that produced it.
// The capability performs no blocking work inside the invocation itself.
//
class NativeBashCapability final : public protocol::CapabilityImplementation
{
public:
    NativeBashCapability(StateMachineList& machines, NativeBashSettings settings);

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                       protocol::ProtocolError& error) override;

    // Accounting for verification only. Counts, never contents.
    std::size_t invocationCount() const;
    std::size_t spawnedExecutionCount() const;
    std::size_t settledExecutionCount() const;
    std::size_t refusedExecutionCount() const;

    std::size_t maximumConcurrentExecutions() const;

    // Called by one of its own executions when it settles, so the in-flight count reflects
    // executions that have actually settled rather than those merely spawned.
    void recordExecutionSettled();

private:
    StateMachineList& machines_;
    NativeBashSettings settings_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedExecutionCount_ = 0;
    std::size_t settledExecutionCount_ = 0;
    std::size_t refusedExecutionCount_ = 0;

    // Executions currently in flight, so the concurrency bound is observable.
    std::size_t inFlight_ = 0;
};

// ---------------------------------------------------------------------------
// Native source editing capability (Mission 11.9, Mission 20 ergonomics).
//
// Source editing over the filesystem of the machine hosting the engine: reading
// source files with line numbers and whole-document content fingerprints,
// creating files, appending content, replacing complete contents and applying coordinated line
// edits against one original document snapshot. It extends the existing native
// capability architecture: one registration through the same universal
// capability contract, one independent execution state machine per invocation,
// explicit resource boundaries and the established workspace resolution through
// the originating session's project association. No parallel filesystem or
// editing subsystem exists, no VS Code participant is required and the engine's
// process working directory is never consulted as a fallback beyond the
// configured base directory of an invocation without a resolved association.
//
// Edit integrity preserves the semantics established in the legacy
// implementation: fingerprint-based stale-document detection, validation of all
// edits before any modification, deterministic bottom-to-top application
// against the original snapshot, rejection of ambiguous or overlapping edits,
// atomic file replacement where supported, no partial modification when
// validation fails, and truthful reporting of the changes actually applied.
//
// Mission 20 ergonomics: ordinary multiline strings are accepted for content
// (an ordinary string is joined with the document's own line ending; the legacy
// array of complete lines stays accepted); content is appended through a
// dedicated operation; line and range argument names are standardized across
// operations; every successful operation returns the resulting whole-document
// fingerprint. A stale expected_hash is recovered through one SQL EXISTS query
// against the committed WAS records: when the fingerprint was previously issued
// by a successful native source operation for the same session and canonical
// path, the edit proceeds against the current file with an explicit warning;
// otherwise the existing fingerprint refusal stands. No history table, cache or
// state machine is introduced; when the fingerprints match, no history query
// happens at all.
//
// The capability identity. Hierarchical, not a flat function name.
constexpr const char* sourceNamespace = "source";

// Which operations this capability provides.
enum class SourceOperation
{
    Unknown,
    Read,
    Create,
    Append,
    Replace,
    Edit
};

// Resolve one declared operation name.
SourceOperation sourceOperationFromName(std::string_view name);

// The whole-document content fingerprint: "sha256:" followed by the lowercase
// hex SHA-256 digest of the document bytes, through the established libcrypto
// boundary. Deterministic across processes and restarts.
std::string contentFingerprint(const std::string& bytes);

// Whether a supplied fingerprint matches the document bytes. The problem — an
// unsupported algorithm or a malformed digest — is reported rather than
// accommodated.
bool verifyContentFingerprint(const std::string& bytes, const std::string& fingerprint,
                              std::string& message);

// Explicit resource boundaries of the native source-editing capability.
struct SourceEditSettings
{
    // Working-directory semantics for a relative path, not a restriction: an
    // absolute path is used exactly as supplied.
    std::string baseDirectory;

    // The workspace resolver used to resolve workspace-relative paths through
    // the originating session's project association. Null leaves relative paths
    // resolving against baseDirectory.
    projects::WorkspaceResolver* workspaceResolver = nullptr;

    // Mission 20: the session store resolver used for the stale-fingerprint
    // recovery query. It returns the session's published store for one session
    // identity, or null when none is published. The EXISTS query runs through
    // the existing SQL-backed memory on the existing database execution
    // boundary; no second history store exists. Null leaves a stale fingerprint
    // refused exactly as before.
    std::function<std::shared_ptr<moriarty::engine::session::SessionStore>(const std::string& sessionId)>
        sessionStoreResolver;

    std::size_t maximumReadBytes = 4u * 1024u * 1024u;
    std::size_t maximumWriteBytes = 4u * 1024u * 1024u;

    // Bound on the number of edits one invocation may apply.
    std::size_t maximumEdits = 256;

    // Bounded increment of blocking file work per execution opportunity.
    std::size_t transferChunkBytes = 64u * 1024u;

    // Bounded number of simultaneously running source-editing executions.
    std::size_t maximumConcurrentWorkers = 32;

    // The execution's own timeout. Each execution owns and checks it.
    std::chrono::milliseconds operationTimeout{ 30000 };

    bool validate(std::string& message) const;
};

// Implementation-specific states of one source-editing execution.
namespace sourceEdit
{

enum State : StateValue
{
    // Resolve the path and the operation's preconditions.
    VALIDATE = 0x0100,

    // Perform the source operation against the filesystem.
    EXECUTE = 0x0101,

    // Mission 20: a stale expected_hash is verified against the committed WAS
    // records through one SQL EXISTS query on the existing database execution
    // boundary. The execution returns promptly while the query runs.
    STALE_CHECK = 0x0103,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0102
};

}

class NativeSourceEditCapability;

//
// One source-editing execution. It owns its identity, state, timing, result
// and cleanup. Several instances coexist, so several source operations remain
// in flight independently. A cancellation request reaches this execution
// directly; it establishes nothing about the outcome, and the execution reports
// what actually happened.
//
class SourceEditWorker final : public StateMachine
{
public:
    SourceEditWorker(const StateMachineList& machines,
                      SourceEditSettings settings,
                      NativeSourceEditCapability* owner,
                      SourceOperation operation,
                      std::string path,
                      protocol::Value arguments,
                      std::string correlationId,
                      protocol::InvocationEmitter* emitter,
                      std::string sessionId);

    ~SourceEditWorker() override;

    SourceEditWorker(const SourceEditWorker&) = delete;
    SourceEditWorker& operator=(const SourceEditWorker&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    SourceOperation operation() const;
    std::string path() const;

    void requestCancellation();
    bool cancellationRequested() const;

    bool settled() const;
    protocol::InvocationOutcome outcome() const;

protected:
    void execute() override;

private:
    void validate();
    void executeOperation();
    void executeRead();
    void executeCreate();
    void executeAppend();
    void executeReplace();
    void executeEdit();
    void resolveFingerprint(const std::string& expected, const std::string& text);
    void performAppend(const std::string& text, const std::string& warning);
    void performReplace(const std::string& text, const std::string& warning);
    void performEdit(const std::string& text, const std::string& warning);
    void settle(const protocol::InvocationOutcome& settledOutcome);
    bool timedOut() const;

    const StateMachineList& machines_;
    SourceEditSettings settings_;
    NativeSourceEditCapability* owner_;
    SourceOperation operation_;
    std::string path_;
    protocol::Value arguments_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;
    std::string sessionId_;

    std::chrono::steady_clock::time_point enteredAt_{};
    std::atomic<bool> cancellationRequested_{ false };
    bool settled_ = false;
    protocol::InvocationOutcome outcome_;

    // Mission 20 stale-fingerprint recovery state. The current file text is
    // held while the committed-history EXISTS query runs; the warning text is
    // carried into the successful result when the query establishes issuance.
    std::string pendingText_;
    std::string staleWarning_;
    bool staleCheckPending_ = false;
    std::shared_ptr<moriarty::engine::session::SessionStore> staleStore_;
    session::Submitted<session::SourceFingerprintOutcome> staleSubmission_;
    std::string staleOwner_;
};

//
// One registration describes every operation. An invocation claims its
// correlation identity for deferred settlement, admits one independent
// execution and returns: the terminal response arrives later from that
// execution, correlated to the identity that produced it. The capability
// performs no blocking work inside the invocation itself beyond its own
// bounded file work.
//
class NativeSourceEditCapability final : public protocol::CapabilityImplementation
{
public:
    NativeSourceEditCapability(StateMachineList& machines, SourceEditSettings settings);

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                        protocol::ProtocolError& error) override;

    // Accounting for verification only. Counts, never contents.
    std::size_t invocationCount() const;
    std::size_t spawnedExecutionCount() const;
    std::size_t settledExecutionCount() const;
    std::size_t refusedExecutionCount() const;
    std::size_t deferredRefusalCount() const;

    std::size_t maximumConcurrentExecutions() const;

    // Called by one of its own executions when it settles, so the in-flight
    // count reflects executions that have actually settled.
    void recordExecutionSettled();

private:
    StateMachineList& machines_;
    SourceEditSettings settings_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedExecutionCount_ = 0;
    std::size_t settledExecutionCount_ = 0;
    std::size_t refusedExecutionCount_ = 0;
    std::size_t deferredRefusalCount_ = 0;

    std::size_t inFlight_ = 0;
};
// Read-only Git status capability for the selected session's authoritative project workspace.
// Only the `status` operation is declared: it returns machine-readable porcelain data
// and never depends on a connected VS Code participant.
struct GitStatusSettings
{
    projects::WorkspaceResolver* workspaceResolver = nullptr;
};

class NativeGitStatusCapability final : public protocol::CapabilityImplementation
{
public:
    explicit NativeGitStatusCapability(GitStatusSettings settings);

    const protocol::CapabilityDeclaration& declaration() const override;
    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                        protocol::ProtocolError& error) override;

    std::size_t invocationCount() const;

private:
    GitStatusSettings settings_;
    std::size_t invocationCount_ = 0;
};

// Engine-side worktree change detection: stat authoritative project directories and
// Git metadata, then publish one coalesced notification per changed project. This
// avoids creating Git processes or polling from the browser.
using GitChangeSink = std::function<void(const projects::ProjectInfo& project)>;

class GitChangeWatcher final : public StateMachine
{
public:
    enum State : StateValue
    {
        OBSERVE = 0x0100
    };

    GitChangeWatcher(projects::ProjectRegistry& registry, GitChangeSink sink,
                     std::chrono::milliseconds cadence = std::chrono::milliseconds(500));

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

protected:
    void execute() override;

private:
    projects::ProjectRegistry& registry_;
    GitChangeSink sink_;
    std::chrono::milliseconds cadence_;
    std::chrono::steady_clock::time_point lastObserveAt_;
    std::unordered_map<std::string, std::string> snapshots_;
};
}

#endif // MORIARTY_ENGINE_NATIVE_CAPABILITIES_H