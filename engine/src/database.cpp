#include "moriarty/engine/database.h"

#include <filesystem>
#include <utility>

namespace moriarty::engine::database
{

namespace
{

// Sanitize a logical scope identity so it can never smuggle a path.
// Allowed characters: letters, digits, '.', '-', '_'. Reserved directory
// names and separators are refused.
bool sanitizeScopeName(std::string_view scopeName, std::string& message)
{
    if (scopeName.empty())
    {
        message = "database scope name is empty";
        return false;
    }

    if (scopeName == "." || scopeName == "..")
    {
        message = "database scope name '" + std::string(scopeName) + "' is reserved";
        return false;
    }

    for (const char character : scopeName)
    {
        const bool allowed = (character >= 'a' && character <= 'z') ||
                            (character >= 'A' && character <= 'Z') ||
                            (character >= '0' && character <= '9') ||
                            character == '.' || character == '-' || character == '_';

        if (!allowed)
        {
            message = "database scope name '" + std::string(scopeName) +
                      "' contains a character that cannot form a storage identity";
            return false;
        }
    }

    return true;
}

}

std::string OperationResult::describe() const
{
    if (succeeded)
        return "operation succeeded";

    std::string description = "operation failed";
    if (sqliteCode != 0)
        description += " (SQLite error " + std::to_string(sqliteCode) + ")";
    if (!message.empty())
        description += ": " + message;
    return description;
}

std::string SubmissionFailure::describe() const
{
    return "submission refused: " + message;
}

bool SchemaOutcome::succeeded() const
{
    return message.empty();
}

// ---------------------------------------------------------------------------
// DatabaseSettings
// ---------------------------------------------------------------------------

bool DatabaseSettings::loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                             DatabaseSettings& output, std::string& message)
{
    sqlite::ConnectionSettings connection;

    std::string storageRoot;
    if (!engineConfiguration.optionalString("database.storageRoot",
                                            std::string(defaultStorageRoot), storageRoot, message))
    {
        message = "database.storageRoot: " + message;
        return false;
    }
    output.storageRoot = storageRoot;

    std::string journalMode;
    if (!engineConfiguration.optionalString("database.journalMode", connection.journalMode,
                                            journalMode, message))
    {
        message = "database.journalMode: " + message;
        return false;
    }
    connection.journalMode = journalMode;

    std::string synchronous;
    if (!engineConfiguration.optionalString("database.synchronous", "full", synchronous, message))
    {
        message = "database.synchronous: " + message;
        return false;
    }
    if (synchronous == "off")
        connection.synchronous = sqlite::SynchronousLevel::Off;
    else if (synchronous == "normal")
        connection.synchronous = sqlite::SynchronousLevel::Normal;
    else if (synchronous == "full")
        connection.synchronous = sqlite::SynchronousLevel::Full;
    else if (synchronous == "extra")
        connection.synchronous = sqlite::SynchronousLevel::Extra;
    else
    {
        message = "database.synchronous is '" + synchronous +
                  "' where off, normal, full or extra is required";
        return false;
    }

    std::int64_t busyTimeoutMs = 0;
    if (!engineConfiguration.optionalInteger("database.busyTimeoutMs",
                                             connection.busyTimeoutMs, busyTimeoutMs, message))
    {
        message = "database.busyTimeoutMs: " + message;
        return false;
    }
    if (busyTimeoutMs < 0)
    {
        message = "database.busyTimeoutMs must not be negative";
        return false;
    }
    connection.busyTimeoutMs = static_cast<int>(busyTimeoutMs);

    bool foreignKeys = connection.foreignKeys;
    if (!engineConfiguration.optionalBoolean("database.foreignKeys", foreignKeys,
                                             foreignKeys, message))
    {
        message = "database.foreignKeys: " + message;
        return false;
    }
    connection.foreignKeys = foreignKeys;

    output.connection = connection;
    return true;
}

// ---------------------------------------------------------------------------
// Scope resolution
// ---------------------------------------------------------------------------

bool resolveScopePath(const std::string& storageRoot, std::string_view scopeName,
                      std::string& path, std::string& message)
{
    if (!sanitizeScopeName(scopeName, message))
        return false;

    if (storageRoot.empty())
    {
        message = "database storage root is empty";
        return false;
    }

    // Physical layout is an implementation detail. The engine scope occupies a
    // top-level file; every other named scope occupies its own file beside it.
    // Logical identity is the name, never the path.
    const std::filesystem::path root(storageRoot);
    const std::filesystem::path file(root / (std::string(scopeName) + ".db"));
    path = file.string();
    return true;
}

// ---------------------------------------------------------------------------
// DatabaseScope
// ---------------------------------------------------------------------------

DatabaseScope::DatabaseScope(std::string scopeName, std::string databasePath,
                             sqlite::ConnectionSettings settings,
                             std::size_t submissionCapacity,
                             notifications::ChangeDispatcher* changeNotifications)
    : scopeName_(std::move(scopeName)),
      databasePath_(std::move(databasePath)),
      settings_(settings),
      capacity_(submissionCapacity == 0 ? defaultSubmissionCapacity : submissionCapacity),
      changeNotifications_(changeNotifications)
{
    worker_ = std::thread([this] { runWorker(); });
}

DatabaseScope::~DatabaseScope()
{
    shutdown();
}

const std::string& DatabaseScope::scopeName() const
{
    return scopeName_;
}

const std::string& DatabaseScope::databasePath() const
{
    return databasePath_;
}

bool DatabaseScope::submit(DatabaseOperation operation, std::uint64_t& handleId,
                            SubmissionFailure& failure, const std::string& owner)
{
    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (stopping_)
        {
            failure.message = "scope '" + scopeName_ + "' is stopped and accepts no submissions";
            return false;
        }

        if (queue_.size() >= capacity_)
        {
            failure.message = "scope '" + scopeName_ + "' submission queue is at its bound (" +
                              std::to_string(capacity_) + ")";
            return false;
        }

        handleId = nextId_++;
        queue_.push_back(QueuedOperation{ handleId, std::move(operation), owner });
    }

    condition_.notify_one();
    return true;
}

bool DatabaseScope::takeCompleted(CompletedOperation& record)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (completed_.empty())
        return false;

    record = completed_.front();
    completed_.pop_front();
    return true;
}
// Observe the completion addressed to one submitter. A record belonging to
// another submitter is left retained for that submitter, so one consumer's
// observation cannot consume another consumer's completion. The retained-record
// bound keeps the scan bounded and nothing blocks.
bool DatabaseScope::takeCompletedFor(const std::string& owner, CompletedOperation& record)
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (auto position = completed_.begin(); position != completed_.end(); ++position)
    {
        if (position->owner != owner)
            continue;

        record = *position;
        completed_.erase(position);
        return true;
    }

    return false;
}

std::size_t DatabaseScope::pendingCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return queue_.size();
}

std::size_t DatabaseScope::completedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return completed_.size();
}

std::size_t DatabaseScope::droppedCompletedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedCompleted_;
}

bool DatabaseScope::isStopped() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return stopping_;
}

bool DatabaseScope::isActive() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return running_;
}

notifications::ChangeDispatcher* DatabaseScope::changeDispatcher() const
{
    return changeNotifications_;
}

const std::string& DatabaseScope::hookFailure() const
{
    return hookFailure_;
}

bool DatabaseScope::hooksInstalled() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return hooksInstalled_;
}

std::size_t DatabaseScope::publishedChangeCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return publishedChangeCount_;
}

std::size_t DatabaseScope::discardedChangeCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return discardedChangeCount_;
}

std::size_t DatabaseScope::stagedChangeCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return stagedChanges_.size();
}

std::size_t DatabaseScope::stagedOverflowCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return stagedOverflowCount_;
}

void DatabaseScope::shutdown()
{
    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopping_ = true;
    }

    condition_.notify_all();

    if (worker_.joinable())
        worker_.join();
}

namespace
{

// SQLite's reported row-change kind, read as the notification contract's nature.
notifications::ChangeNature natureOf(sqlite::RowChange::Operation operation)
{
    if (operation == sqlite::RowChange::Operation::Update)
        return notifications::ChangeNature::Updated;

    if (operation == sqlite::RowChange::Operation::Delete)
        return notifications::ChangeNature::Deleted;

    return notifications::ChangeNature::Inserted;
}

}

// Committed-change tracking. SQLite's own hooks are used; no transaction
// bookkeeping is reproduced and no second connection manager is introduced.
void DatabaseScope::installChangeHooks()
{
    sqlite::ChangeHooks& hooks = connection_.changeHooks();

    hooks.setRowChangeHandler([this](const sqlite::RowChange& change)
    {
        // Staging only. A row change does not establish that its transaction
        // committed, so nothing is published here.
        std::lock_guard<std::mutex> lock(mutex_);
        stageChange(change);
    });

    hooks.setCommitHandler([this]
    {
        // This is an indication that a commit was ATTEMPTED, not proof that it
        // succeeded. SQLite documents that a commit hook callback returning a
        // non-zero value converts the commit into a rollback, and that after it
        // returns zero the COMMIT operation is still allowed to continue.
        // Empirically, the committed row is not yet visible to another connection
        // when this hook runs. So nothing is published here: publication happens
        // only after this execution boundary has established successful
        // transaction completion. The indication is used as one of the conditions
        // for that publication, which also rules out an automatic rollback.
        std::lock_guard<std::mutex> lock(mutex_);
        commitAttempted_ = true;
    });

    hooks.setRollbackHandler([this]
    {
        // A rolled back or abandoned transaction produces no committed-change
        // notification.
        std::lock_guard<std::mutex> lock(mutex_);
        discardStagedChanges();
    });

    sqlite::ErrorInfo error;

    if (!hooks.install(connection_, error))
    {
        // Reported through this scope's own observation rather than silently
        // accepted. Publication then simply does not happen, which cannot make
        // the engine incorrect: consumers discover relevant information through
        // ordinary database examination.
        hookFailure_ = "change hooks could not be installed: " + error.describe();
        return;
    }

    std::lock_guard<std::mutex> lock(mutex_);
    hooksInstalled_ = true;
}

void DatabaseScope::stageChange(const sqlite::RowChange& change)
{
    // Called with the scope mutex held, on the scope's worker thread.
    if (stagedChanges_.size() >= stagedChangeCapacity_)
    {
        // Bounded staging. When the bound is reached the remaining changes of
        // this transaction cannot be enumerated individually, so the commit
        // publishes one indication per affected category with no record identity:
        // information changed, and the consumer discovers the records through its
        // own relevance query. Nothing is silently dropped.
        overflowCategories_.insert(change.table);
        ++stagedOverflowCount_;
        return;
    }

    StagedChange staged;
    staged.category = change.table;
    staged.recordId = change.rowId;
    staged.nature = natureOf(change.operation);

    stagedChanges_.push_back(staged);
}

void DatabaseScope::publishStagedChanges()
{
    // Called with the scope mutex held, once this execution boundary has
    // established that the transaction completed successfully.
    if (changeNotifications_ == nullptr)
        return;

    for (const auto& staged : stagedChanges_)
    {
        notifications::ChangeNotification notification;
        notification.scopeName = scopeName_;
        notification.category = staged.category;
        notification.recordId = staged.recordId;
        notification.nature = staged.nature;

        changeNotifications_->publish(notification);
        ++publishedChangeCount_;
    }

    for (const auto& category : overflowCategories_)
    {
        notifications::ChangeNotification notification;
        notification.scopeName = scopeName_;
        notification.category = category;
        notification.recordId = 0;
        notification.nature = notifications::ChangeNature::Inserted;

        changeNotifications_->publish(notification);
        ++publishedChangeCount_;
    }

    stagedChanges_.clear();
    overflowCategories_.clear();
}

void DatabaseScope::discardStagedChanges()
{
    // Called with the scope mutex held, from SQLite's rollback hook only.
    //
    // A ROLLBACK, and a rollback that results from an abandoned transaction,
    // discard the staged indications. Note that SQLite does not invoke the
    // rollback hook for a ROLLBACK TO a savepoint, so a savepoint rollback is
    // not distinguishable here. Any indication that survives such a rollback is
    // only a hint and is never authoritative: consumers re-examine the database,
    // so a stale hint cannot cause incorrect work.
    discardedChangeCount_ += stagedChanges_.size();
    stagedChanges_.clear();
    overflowCategories_.clear();
}

void DatabaseScope::runWorker()
{
    for (;;)
    {
        QueuedOperation task;

        {
            std::unique_lock<std::mutex> lock(mutex_);
            condition_.wait(lock, [this] { return !queue_.empty() || stopping_; });

            if (stopping_)
                break;

            task = queue_.front();
            queue_.pop_front();
            running_ = true;

            // A commit indication belongs to one operation, so it is cleared
            // whenever a new operation begins.
            commitAttempted_ = false;
        }

        OperationResult result;
        try
        {
            task.operation(connection_, result);
        }
        catch (const std::exception& exception)
        {
            result.succeeded = false;
            result.message = std::string("operation raised: ") + exception.what();
        }

        if (changeNotifications_ != nullptr && !hooksInstalled_ && connection_.isOpen())
            installChangeHooks();

        // Publication happens here, after this execution boundary has established
        // successful transaction completion — never from SQLite's commit hook.
        //
        // The conditions are exactly what the boundary can establish:
        //  - the operation reported success;
        //  - a commit was attempted during this operation, which rules out an
        //    abandoned transaction and an automatic rollback after a statement
        //    error, neither of which produces a commit indication;
        //  - the connection is no longer inside a transaction, which SQLite
        //    reports through its own autocommit state and which becomes true only
        //    when a COMMIT or a ROLLBACK has actually completed.
        //
        // Publication is retained before the completion record, so observing a
        // completion implies the indications are already available. This ordering
        // is what the regression verification relies on.
        if (changeNotifications_ != nullptr && result.succeeded && commitAttempted_ &&
            connection_.isAutoCommit())
        {
            std::lock_guard<std::mutex> lock(mutex_);
            publishStagedChanges();
        }

        retainCompleted(CompletedOperation
        {
            task.id,
            result.succeeded ? OperationStatus::Succeeded : OperationStatus::Failed,
            result.sqliteCode,
            result.message,
            task.owner
        });
    }

    // Shutdown settles outstanding work explicitly: queued operations are
    // never silently dropped; each is explicitly failed as cancelled. The
    // queue is collected under the mutex and retained outside it, so the
    // mutex is never held across retainCompleted.
    std::deque<QueuedOperation> cancelled;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cancelled.swap(queue_);
    }

    for (const auto& task : cancelled)
    {
        retainCompleted(CompletedOperation
        {
            task.id,
            OperationStatus::Cancelled,
            0,
            "cancelled during scope shutdown",
            task.owner
        });
    }

    // The connection is closed on the worker thread, so closing checkpoints
    // the WAL and resources are released deterministically.
    connection_.close();
}

void DatabaseScope::retainCompleted(const CompletedOperation& record)
{
    std::lock_guard<std::mutex> lock(mutex_);

    running_ = false;
    completed_.push_back(record);

    if (completed_.size() > completedRecordCapacity)
    {
        completed_.pop_front();
        ++droppedCompleted_;
    }
}

// ---------------------------------------------------------------------------
// Schema initialization and versioning
// ---------------------------------------------------------------------------

namespace
{

// The minimal demonstration schema. Production application schemas for
// conversations, tool operations, inference, context management, agent
// ownership and other later assignments are deliberately not defined here.
const char* demonstrationSchemaSql =
    "CREATE TABLE IF NOT EXISTS demo_records ("
    "id INTEGER PRIMARY KEY AUTOINCREMENT,"
    "scope_name TEXT NOT NULL,"
    "label TEXT NOT NULL,"
    "value INTEGER NOT NULL,"
    "recorded_at TEXT NOT NULL)";

}

bool initializeSchema(sqlite::Connection& connection, std::int64_t supportedVersion,
                       SchemaOutcome& outcome)
{
    sqlite::ErrorInfo error;

    // Read the version the database holds.
    sqlite::Statement statement;
    if (!connection.prepare("PRAGMA user_version", statement, error))
    {
        outcome.message = error.describe();
        return false;
    }

    if (!statement.step(error))
    {
        outcome.message = "user_version could not be read: " + error.describe();
        return false;
    }

    outcome.observedVersion = statement.columnInteger(0);

    if (outcome.observedVersion > supportedVersion)
    {
        outcome.message = "database schema version " + std::to_string(outcome.observedVersion) +
                          " is newer than the supported version " +
                          std::to_string(supportedVersion) +
                          "; an unsupported newer schema is recognized and refused";
        return false;
    }

    if (outcome.observedVersion > 0 && outcome.observedVersion < supportedVersion)
    {
        outcome.message = "database schema version " + std::to_string(outcome.observedVersion) +
                          " is older than the supported version " +
                          std::to_string(supportedVersion) +
                          "; migrations are not implemented before a demonstrated need exists";
        return false;
    }

    statement.reset();

    if (outcome.observedVersion == 0)
    {
        // Fresh database: create the tables and stamp the version transactionally.
        sqlite::Transaction transaction(connection);

        if (!transaction.begin(error))
        {
            outcome.message = "schema initialization transaction could not begin: " +
                              error.describe();
            return false;
        }

        if (!connection.execute(demonstrationSchemaSql, error))
        {
            outcome.message = "schema creation failed: " + error.describe();
            return false;
        }

        if (!connection.execute("PRAGMA user_version = " + std::to_string(supportedVersion), error))
        {
            outcome.message = "schema version stamping failed: " + error.describe();
            return false;
        }

        if (!transaction.commit(error))
        {
            outcome.message = "schema initialization commit failed: " + error.describe();
            return false;
        }

        return true;
    }

    // Version already supported: repeatable verification. Ensure the tables
    // exist without changing the version or touching committed information.
    if (!connection.execute(demonstrationSchemaSql, error))
    {
        outcome.message = "schema verification failed: " + error.describe();
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// DatabaseReadinessStore
// ---------------------------------------------------------------------------

void DatabaseReadinessStore::publishReady(const std::string& scopeName,
                                          std::shared_ptr<DatabaseScope> scope)
{
    std::lock_guard<std::mutex> lock(mutex_);
    ScopeEntry& entry = scopes_[scopeName];
    entry.readiness = ScopeReadiness::Ready;
    entry.scope = std::move(scope);
    entry.failureReason.clear();
}

void DatabaseReadinessStore::publishFailed(const std::string& scopeName, const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);
    ScopeEntry& entry = scopes_[scopeName];
    entry.readiness = ScopeReadiness::Failed;
    entry.scope.reset();
    entry.failureReason = reason;
}

void DatabaseReadinessStore::removeScope(const std::string& scopeName)
{
    std::lock_guard<std::mutex> lock(mutex_);
    scopes_.erase(scopeName);
}

ScopeReadiness DatabaseReadinessStore::scopeReadiness(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = scopes_.find(scopeName);
    return (found != scopes_.end()) ? found->second.readiness : ScopeReadiness::NotReady;
}

std::shared_ptr<DatabaseScope> DatabaseReadinessStore::tryAcquireScope(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = scopes_.find(scopeName);
    if (found == scopes_.end() || found->second.readiness != ScopeReadiness::Ready)
        return std::shared_ptr<DatabaseScope>();
    return found->second.scope;
}

std::string DatabaseReadinessStore::failureReason(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = scopes_.find(scopeName);
    return (found != scopes_.end()) ? found->second.failureReason : std::string();
}

std::size_t DatabaseReadinessStore::publishedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return scopes_.size();
}

// ---------------------------------------------------------------------------
// DatabaseSubsystem
// ---------------------------------------------------------------------------

DatabaseSubsystem::DatabaseSubsystem(const configuration::ConfigurationStore& configurationStore,
                                      DatabaseReadinessStore& readinessStore,
                                      std::vector<std::string> scopeNames,
                                      std::size_t submissionCapacity,
                                       std::string storageRootOverride,
                                       notifications::ChangeDispatcher* changeNotifications)
    : StateMachine(db::AWAIT_CONFIGURATION),
      configurationStore_(configurationStore),
      readinessStore_(readinessStore),
      scopeNames_(std::move(scopeNames)),
      submissionCapacity_(submissionCapacity),
      storageRootOverride_(std::move(storageRootOverride)),
      changeNotifications_(changeNotifications)
{
}

DatabaseSubsystem::~DatabaseSubsystem()
{
    settleScopes();
}

std::string DatabaseSubsystem::implementationName() const
{
    return "database";
}

std::string DatabaseSubsystem::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case db::AWAIT_CONFIGURATION:
            return "database:AWAIT_CONFIGURATION";

        case db::OPEN:
            return "database:OPEN";

        case db::AWAIT_OPEN:
            return "database:AWAIT_OPEN";

        case db::READY:
            return "database:READY";

        case db::FAILED:
            return "database:FAILED";

        case db::SHUTDOWN:
            return "database:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

const std::string& DatabaseSubsystem::failureReason() const
{
    return failureReason_;
}

void DatabaseSubsystem::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = db::AWAIT_CONFIGURATION;
        }

            break;

        case db::AWAIT_CONFIGURATION:
        {
            // Observe configuration readiness locally. This is an ordinary
            // condition: check, return, check again. There is no dependency
            // manager and no sequenced startup await.
            const auto readiness = configurationStore_.readiness();

            if (readiness == configuration::Readiness::Failed)
            {
                failureReason_ = "configuration initialization failed: " +
                                configurationStore_.failureReason();
                state = db::FAILED;
            }
            else if (readiness == configuration::Readiness::Ready)
            {
                const auto configuration = configurationStore_.tryAcquireEngine();

                if (configuration == nullptr)
                {
                    failureReason_ = "engine configuration is not published";
                    state = db::FAILED;
                }
                else
                {
                    DatabaseSettings settings;
                    std::string message;

                    if (!DatabaseSettings::loadFromConfiguration(*configuration, settings, message))
                    {
                        failureReason_ = "database settings could not be loaded: " + message;
                        state = db::FAILED;
                    }
                    else
                    {
                        settings_ = settings;

                        // An explicitly named storage root governs isolated
                        // development and testing; the configured root is the
                        // default when none is named.
                        if (!storageRootOverride_.empty())
                            settings_.storageRoot = storageRootOverride_;

                        scopePaths_.clear();

                        for (const auto& scopeName : scopeNames_)
                        {
                            std::string path;
                            if (!resolveScopePath(settings_.storageRoot, scopeName, path, message))
                            {
                                failureReason_ = "database scope resolution failed: " + message;
                                state = db::FAILED;
                                return;
                            }
                            scopePaths_[scopeName] = path;
                        }

                        state = db::OPEN;
                    }
                }
            }
            // NotReady: remain and return promptly. The machine owns its own
            // waiting; nothing busy-waits.
        }

            break;

        case db::OPEN:
        {
            // Construct each scope's execution boundary and submit its
            // initialization operation. Submission never blocks.
            scopes_.clear();
            initializationHandles_.clear();

            for (const auto& scopeName : scopeNames_)
            {
                auto scope = std::make_shared<DatabaseScope>(
                    scopeName, scopePaths_[scopeName], settings_.connection,
                    submissionCapacity_, changeNotifications_);

                std::string path = scopePaths_[scopeName];
                const auto settings = settings_.connection;

                std::uint64_t handleId = 0;
                SubmissionFailure failure;

                const bool submitted = scope->submit(
                    [path, settings](sqlite::Connection& connection, OperationResult& result)
                    {
                        std::filesystem::create_directories(std::filesystem::path(path).parent_path());

                        sqlite::ErrorInfo error;

                        if (!connection.open(path, error))
                        {
                            result.succeeded = false;
                            result.sqliteCode = error.code;
                            result.message = error.describe();
                            return;
                        }

                        if (!connection.applySettings(settings, error))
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
                    },
                    handleId, failure);

                if (!submitted)
                {
                    failureReason_ = "initialization submission refused for scope '" +
                                    scopeName + "': " + failure.describe();
                    state = db::FAILED;
                    return;
                }

                initializationHandles_[handleId] = scopeName;
                scopes_.push_back(std::move(scope));
            }

            state = db::AWAIT_OPEN;
        }

            break;

        case db::AWAIT_OPEN:
        {
            // Observe initialization completions. Return promptly while waiting.
            CompletedOperation record;

            while (takeCompletedRecord(record))
            {
                const auto found = initializationHandles_.find(record.id);
                if (found == initializationHandles_.end())
                    continue; // a completion of an operation outside initialization

                if (record.status != OperationStatus::Succeeded)
                {
                    failureReason_ = "initialization of scope '" + found->second +
                                    "' failed: " + record.message;
                    state = db::FAILED;
                    return;
                }

                initializationHandles_.erase(found);
            }

            if (initializationHandles_.empty())
            {
                for (const auto& scope : scopes_)
                    readinessStore_.publishReady(scope->scopeName(), scope);

                state = db::READY;
            }
        }

            break;

        case db::READY:
        {
            // Operational. External requests (shutdown, reinitialization) are
            // applied at this opportunity boundary by the common base.
        }

            break;

        case db::FAILED:
        {
            // Report the failure and settle.
            for (const auto& scopeName : scopeNames_)
            {
                if (readinessStore_.scopeReadiness(scopeName) == ScopeReadiness::NotReady)
                    readinessStore_.publishFailed(scopeName, failureReason_);
            }

            settleScopes();
            state = system::FINISHED;
        }

            break;

        case system::REINITIALIZING:
        {
            // Bring the machine up again: settle the old boundaries, remove
            // their stale publications and wait for configuration readiness
            // anew.
            settleScopes();

            for (const auto& scopeName : scopeNames_)
                readinessStore_.removeScope(scopeName);

            initializationHandles_.clear();
            failureReason_.clear();
            state = db::AWAIT_CONFIGURATION;
        }

            break;

        case system::ERROR:
        {
            settleScopes();
            state = db::SHUTDOWN;
        }

            break;

        case system::SHUTDOWN:
        {
            // Graceful shutdown: settle outstanding operations, release
            // resources before finishing.
            settleScopes();

            for (const auto& scopeName : scopeNames_)
                readinessStore_.removeScope(scopeName);

            state = system::FINISHED;
        }

            break;

        default:
        {
            state = system::ERROR;
        }

            break;
    }
}

bool DatabaseSubsystem::takeCompletedRecord(CompletedOperation& record)
{
    // Poll each scope's retained completions, non-blocking. During
    // initialization every completion is an initialization completion;
    // after readiness consumers drain their own scopes directly.
    for (const auto& scope : scopes_)
    {
        if (scope->takeCompleted(record))
            return true;
    }

    return false;
}

void DatabaseSubsystem::settleScopes()
{
    for (const auto& scope : scopes_)
        scope->shutdown();

    scopes_.clear();
}

}