#ifndef MORIARTY_ENGINE_DATABASE_H
#define MORIARTY_ENGINE_DATABASE_H

//
// Native durable relational storage for the Moriarty engine.
//
// SQL is the authoritative durable representation of engine information. This
// module establishes the database foundation on which subsequent capabilities
// depend: named database scopes, configuration-driven storage roots, an
// explicit per-scope database execution boundary, transactional schema
// initialization and versioning, readiness publication, and lifecycle
// integration through an ordinary registered state machine.
//
// Design commitments:
//
//  - A database scope is a storage and ownership boundary, not a requirement
//    that every subsystem have its own database. Logical scope identity is kept
//    separate from physical storage location: a subsystem names a scope and
//    resolves it through this mechanism; it never constructs database paths
//    itself.
//  - Storage roots and SQLite settings come from the existing Assignment 3.1
//    configuration infrastructure (Configuration retrieval by path). No second
//    configuration loader, parser or settings mechanism is introduced, and the
//    configuration readiness and failure semantics are preserved unchanged.
//  - Database initialization observes configuration readiness locally: the
//    database state machine checks the configuration store in its own states
//    and returns promptly. There is no centralized dependency manager.
//  - Each scope owns exactly one connection used exclusively by that scope's
//    worker thread. Writes on one connection are serialized by construction;
//    unrelated scopes progress independently with no global execution lock.
//    Submissions are bounded; completions are observed, never called back into
//    the requester. There is no busy-waiting and no general-purpose job
//    scheduler or dependency graph.
//  - The experimental engine never opens, migrates, modifies or assumes
//    ownership of the production TypeScript extension databases.
//
// Governing requirements: Assignment 4 §§4–8, specification §13.1,
// the native coding conventions.
//

#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::database
{

//
// Configuration-driven database settings.
//
// Loaded through the existing configuration retrieval vocabulary from the
// engine configuration's "database" section. Absent paths yield defined
// defaults; a present value of the wrong kind is reported, never coerced.
//
struct DatabaseSettings
{
    // Default storage root when the configuration names none. It is relative
    // to the working directory; isolated development and testing must name an
    // isolated root explicitly.
    static constexpr const char* defaultStorageRoot = "moriarty-native-databases";

    std::string storageRoot = defaultStorageRoot;

    // Journal mode, synchronization level, busy timeout and foreign keys.
    sqlite::ConnectionSettings connection;

    // Load from a loaded engine configuration. Reports what is missing, wrong
    // or unintelligible (for example an unknown synchronization name).
    static bool loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                      DatabaseSettings& output, std::string& message);
};

//
// Named database scope resolution.
//
// A scope is named by a logical identity string. The reserved engine scope is
// engineScopeName; every other name is an independently named scope (project
// scopes are ordinary names such as a project identifier). Names are sanitized
// so a logical identity can never smuggle a path: separators, emptiness and
// the reserved directory names are refused. Physical layout under the storage
// root is an implementation detail, never the logical identity.
//
constexpr const char* engineScopeName = "engine";

// Resolve a named scope to its physical database path under the storage root.
bool resolveScopePath(const std::string& storageRoot, std::string_view scopeName,
                      std::string& path, std::string& message);

// ---------------------------------------------------------------------------
// The database execution boundary: one scope, one connection, one worker.
// ---------------------------------------------------------------------------

// The outcome of one database operation, reported back to its submitter.
struct OperationResult
{
    bool succeeded = true;
    int sqliteCode = 0;
    std::string message;

    std::string describe() const;
};

// One database operation: runs on the scope's worker thread with that scope's
// owned connection. Ordinary parameterized SQL is expressed directly through
// the sqlite boundary; there is no per-operation wrapper vocabulary.
using DatabaseOperation = std::function<void(sqlite::Connection&, OperationResult&)>;

enum class OperationStatus
{
    // The operation ran and reported success.
    Succeeded,

    // The operation ran and reported failure.
    Failed,

    // The operation was queued but explicitly failed at scope shutdown.
    Cancelled
};

// One completed operation record, observed by the submitter. This is
// observation, not a callback: nothing invokes the requester.
struct CompletedOperation
{
    std::uint64_t id = 0;
    OperationStatus status = OperationStatus::Failed;
    int sqliteCode = 0;
    std::string message;
};

// Why a submission was refused.
struct SubmissionFailure
{
    std::string message;

    std::string describe() const;
};

//
// One named database scope with its own execution boundary.
//
// Ownership: this scope owns its connection and its worker thread. The
// connection is touched only by the worker, so every write on this scope is
// serialized and no other scope's progress depends on it. The submission queue
// is bounded: when full, submission is refused with a report rather than
// accumulating without bound. Completed operation records are bounded too:
// the oldest is dropped and counted when full.
//
// Shutdown settles outstanding work explicitly: the running operation
// completes, queued operations are explicitly failed as cancelled, the
// connection is closed (checkpointing the WAL) on the worker thread, and the
// thread is joined. No busy-waiting occurs anywhere; waiting happens on the
// worker's condition variable and on state machine opportunities.
//
class DatabaseScope
{
public:
    static constexpr std::size_t defaultSubmissionCapacity = 64;
    static constexpr std::size_t completedRecordCapacity = 256;

    DatabaseScope(std::string scopeName, std::string databasePath,
                  sqlite::ConnectionSettings settings,
                  std::size_t submissionCapacity = defaultSubmissionCapacity);
    ~DatabaseScope();

    DatabaseScope(const DatabaseScope&) = delete;
    DatabaseScope& operator=(const DatabaseScope&) = delete;

    const std::string& scopeName() const;
    const std::string& databasePath() const;

    // Submit one operation. Returns false with a report when the queue is full
    // or the scope is stopped. Submission never blocks and never waits.
    bool submit(DatabaseOperation operation, std::uint64_t& handleId,
                SubmissionFailure& failure);

    // Observe one completed operation, non-blocking. Returns false when no
    // completion is retained. The submitter observes completion through its
    // own states; nothing calls back into it.
    bool takeCompleted(CompletedOperation& record);

    std::size_t pendingCount() const;
    std::size_t completedCount() const;
    std::size_t droppedCompletedCount() const;

    // Request graceful shutdown: stop accepting submissions, explicitly fail
    // queued operations, join the worker and close the connection. Bounded by
    // the running operation's duration. Idempotent.
    void shutdown();

    bool isStopped() const;

    // True when an operation is currently executing on this scope's worker.
    // An in-flight operation is owned by the boundary even though it is
    // neither queued nor yet completed.
    bool isActive() const;

private:
    struct QueuedOperation
    {
        std::uint64_t id = 0;
        DatabaseOperation operation;
    };

    void runWorker();
    void retainCompleted(const CompletedOperation& record);

    std::string scopeName_;
    std::string databasePath_;
    sqlite::ConnectionSettings settings_;
    std::size_t capacity_;

    mutable std::mutex mutex_;
    std::condition_variable condition_;
    std::deque<QueuedOperation> queue_;
    std::deque<CompletedOperation> completed_;
    bool stopping_ = false;
    bool running_ = false;
    std::size_t droppedCompleted_ = 0;
    std::uint64_t nextId_ = 1;

    std::thread worker_;

    // Owned exclusively by the worker thread.
    sqlite::Connection connection_;
};

// ---------------------------------------------------------------------------
// Minimal reusable schema initialization and versioning.
// ---------------------------------------------------------------------------

// The demonstrated schema version. Production application schemas are
// deliberately not defined here.
constexpr std::int64_t demonstrationSchemaVersion = 1;

// The result of one schema initialization attempt.
struct SchemaOutcome
{
    // The version the database held when inspected.
    std::int64_t observedVersion = 0;

    std::string message;

    bool succeeded() const;
};

// Initialize and version the demonstration schema.
//
//  - Version 0: create the demonstration tables and stamp the supported
//    version, transactionally.
//  - Version equal to supported: repeatable no-op verification; the tables are
//    ensured without changing the version.
//  - Version newer than supported: refused as an unsupported newer schema.
//  - Version older than supported: recognized and refused; no migration
//    framework is designed before a demonstrated need exists.
//
// Existing committed information is never rewritten or deleted by a supported
// initialization.
bool initializeSchema(sqlite::Connection& connection, std::int64_t supportedVersion,
                       SchemaOutcome& outcome);

// ---------------------------------------------------------------------------
// Published database scope availability.
// ---------------------------------------------------------------------------

// Published readiness of one named scope.
enum class ScopeReadiness
{
    NotReady,
    Ready,
    Failed
};

//
// The readiness contract database-dependent subsystems use. A consumer
// acquires a scope and handles absence itself; there is no central startup
// dependency resolver and no callback into any consumer. Readiness lives in
// the store, so it remains observable after the subsystem that established it
// finishes and is retired.
//
class DatabaseReadinessStore
{
public:
    DatabaseReadinessStore() = default;

    DatabaseReadinessStore(const DatabaseReadinessStore&) = delete;
    DatabaseReadinessStore& operator=(const DatabaseReadinessStore&) = delete;

    // Publish one fully initialized scope. Publication happens under the
    // store's own mutex, never held across any other work.
    void publishReady(const std::string& scopeName, std::shared_ptr<DatabaseScope> scope);

    // Record that a scope did not initialize. The reason names what failed;
    // it never carries record contents.
    void publishFailed(const std::string& scopeName, const std::string& reason);

    // Remove a scope's publication (graceful shutdown settlement). Consumers
    // then observe absence.
    void removeScope(const std::string& scopeName);

    ScopeReadiness scopeReadiness(const std::string& scopeName) const;
    std::shared_ptr<DatabaseScope> tryAcquireScope(const std::string& scopeName) const;
    std::string failureReason(const std::string& scopeName) const;
    std::size_t publishedCount() const;

private:
    struct ScopeEntry
    {
        ScopeReadiness readiness = ScopeReadiness::NotReady;
        std::shared_ptr<DatabaseScope> scope;
        std::string failureReason;
    };

    mutable std::mutex mutex_;
    std::unordered_map<std::string, ScopeEntry> scopes_;
};

// ---------------------------------------------------------------------------
// The database subsystem state machine.
// ---------------------------------------------------------------------------

namespace db
{

// Implementation-specific states of the database subsystem.
enum State : StateValue
{
    // Observe configuration readiness locally. NotReady waits and returns
    // promptly; Failed reports; Ready proceeds. No dependency manager.
    AWAIT_CONFIGURATION = 0x0100,

    // Construct the scope execution boundaries and submit their
    // open/settings/schema-initialization operations. Returns after submitting.
    OPEN = 0x0101,

    // Observe initialization completions. Returns promptly while waiting.
    AWAIT_OPEN = 0x0102,

    // Operational readiness. Scopes are published in the readiness store.
    READY = 0x0103,

    // Report initialization failure and settle.
    FAILED = 0x0104,

    // Settle outstanding obligations, then finish.
    SHUTDOWN = 0x0105
};

}

//
// The database subsystem as an ordinary independently registered state machine.
//
// It observes configuration readiness locally in its own states, establishes
// each named scope's execution boundary, publishes readiness into the store,
// and settles gracefully on shutdown. It performs one bounded amount of work
// per opportunity and never blocks on storage. Blocking SQLite work happens on
// each scope's own worker thread, so unrelated state machines on the common
// processing context are never obstructed (invariants A3, A16, A18).
//
// It is observable through the existing diagnostic infrastructure like any
// other registered instance: implementationName() and describeState() resolve
// through the common per-implementation naming hooks, and no database-specific
// modification of the common state machine processor is required.
//
class DatabaseSubsystem final : public StateMachine
{
public:
    // storageRootOverride names an explicit storage root for isolated
    // development and testing. When empty, the configured database.storageRoot
    // is used. It overrides nothing in the configuration mechanism itself.
    DatabaseSubsystem(const configuration::ConfigurationStore& configurationStore,
                       DatabaseReadinessStore& readinessStore,
                       std::vector<std::string> scopeNames,
                       std::size_t submissionCapacity = DatabaseScope::defaultSubmissionCapacity,
                       std::string storageRootOverride = std::string());

    ~DatabaseSubsystem() override;

    DatabaseSubsystem(const DatabaseSubsystem&) = delete;
    DatabaseSubsystem& operator=(const DatabaseSubsystem&) = delete;

    std::string implementationName() const override;

    std::string describeState(StateValue value) const override;

    // Why initialization failed. Empty when it did not. Never carries record
    // contents or SQL parameter values.
    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    void settleScopes();
    bool takeCompletedRecord(CompletedOperation& record);

    const configuration::ConfigurationStore& configurationStore_;
    DatabaseReadinessStore& readinessStore_;
    std::vector<std::string> scopeNames_;
    std::size_t submissionCapacity_;

    DatabaseSettings settings_;
    std::string storageRootOverride_;
    std::unordered_map<std::string, std::string> scopePaths_;
    std::vector<std::shared_ptr<DatabaseScope>> scopes_;

    // Maps each scope's initialization operation handle to its scope name.
    std::unordered_map<std::uint64_t, std::string> initializationHandles_;

    std::string failureReason_;
};

}

#endif // MORIARTY_ENGINE_DATABASE_H