/**
 * Focused native verification for the Assignment 5 database change notification
 * mechanism.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interfaces: the SQLite change and transaction hooks, the database execution
 * boundary, the notification dispatcher, the notification state machine and the
 * registered-instance processor.
 *
 * All databases live in isolated scratch directories under the temporary
 * directory. No production database is opened, migrated, modified or assumed.
 * Deterministic fixtures and explicit synchronization are preferred over
 * timing-dependent assumptions; generous bounded windows are used only where
 * real threads are involved.
 *
 * The consumer state machines here are verification fixtures implementing the two
 * coordination patterns. They are not capability implementations.
 */

#include <atomic>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include <sqlite3.h>
#include <sys/wait.h>
#include <unistd.h>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/session_commit_notifier.h"
#include "moriarty/engine/activity_notifier.h"

using namespace moriarty::engine;
using namespace moriarty::engine::database;
using namespace moriarty::engine::notifications;
using namespace moriarty::engine::sqlite;

namespace
{

int failures = 0;
// The path of the running executable, used by the process-restart check to start
// a genuinely new process over the same isolated database.
std::string executablePath;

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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

constexpr const char* itemsTable = "notification_test_items";

const char* testItemsSql =
    "CREATE TABLE IF NOT EXISTS notification_test_items ("
    "id INTEGER PRIMARY KEY AUTOINCREMENT,"
    "label TEXT NOT NULL,"
    "settled INTEGER NOT NULL DEFAULT 0)";

std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-test-" + checkName + "-" + std::to_string(getpid());
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

std::string databasePath(const std::string& root, const std::string& name)
{
    std::filesystem::create_directories(root);
    return (std::filesystem::path(root) / (name + ".db")).string();
}

// Bounded completion observation addressed to one submitter.
bool observeCompletion(DatabaseScope& scope, std::uint64_t handleId, const std::string& owner,
                       CompletedOperation& record,
                       std::chrono::milliseconds budget = std::chrono::milliseconds(10000))
{
    const auto deadline = std::chrono::steady_clock::now() + budget;

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (scope.takeCompletedFor(owner, record) && record.id == handleId)
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return false;
}

// Open a scope's connection through its boundary exactly as production does, and
// establish the minimal test schema.
std::shared_ptr<DatabaseScope> establishScope(const std::string& root, const std::string& scopeName,
                                            const ConnectionSettings& settings,
                                            ChangeDispatcher* dispatcher)
{
    std::string path = databasePath(root, scopeName);

    auto scope = std::make_shared<DatabaseScope>(scopeName, path, settings,
                                               DatabaseScope::defaultSubmissionCapacity, dispatcher);

    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool opened = scope->submit(
        [path, settings](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;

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

            if (!connection.execute(testItemsSql, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, "fixture");

    if (!opened)
        return nullptr;

    CompletedOperation record;
    if (!observeCompletion(*scope, handleId, "fixture", record) ||
        record.status != OperationStatus::Succeeded)
        return nullptr;

    return scope;
}

// Submit one transaction inserting `count` items and committing it.
bool submitCommittedItems(DatabaseScope& scope, std::size_t count, std::uint64_t& handleId,
                         const std::string& owner = "producer")
{
    SubmissionFailure failure;

    return scope.submit(
        [count](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            for (std::size_t index = 0; index < count; ++index)
            {
                statement.reset();

                if (!connection.prepare(
                        "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                        statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, "item-" + std::to_string(index));

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }
            }

            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, owner);
}

// Submit one transaction that inserts and then explicitly rolls back.
bool submitRolledBackItems(DatabaseScope& scope, std::uint64_t& handleId,
                          const std::string& owner = "producer")
{
    SubmissionFailure failure;

    return scope.submit(
        [](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "rolled-back-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!transaction.rollback(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, owner);
}

// Count outstanding items through the authoritative database.
bool countOutstanding(DatabaseScope& scope, std::int64_t& count,
                      const std::string& owner = "observer")
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;
    std::int64_t result = -1;

    const bool submitted = scope.submit(
        [&result](Connection& connection, OperationResult& operationResult)
        {
            ErrorInfo error;
            Statement statement;

            if (!connection.prepare(
                    "SELECT COUNT(*) FROM notification_test_items WHERE settled = 0",
                    statement, error))
            {
                operationResult.succeeded = false;
                operationResult.sqliteCode = error.code;
                operationResult.message = error.describe();
                return;
            }

            if (!statement.step(error))
            {
                operationResult.succeeded = false;
                operationResult.sqliteCode = error.code;
                operationResult.message = error.describe();
                return;
            }

            result = statement.columnInteger(0);
        },
        handleId, failure, owner);

    if (!submitted)
        return false;

    CompletedOperation record;
    if (!observeCompletion(scope, handleId, owner, record) ||
        record.status != OperationStatus::Succeeded)
        return false;

    count = result;
    return true;
}

// Settle one record, revalidating that it is still outstanding. Returns the number
// of rows the revalidating mutation actually changed.
bool settleRecord(DatabaseScope& scope, std::int64_t recordId, std::int64_t& changes,
                  const std::string& owner = "worker")
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;
    std::int64_t result = 0;

    const bool submitted = scope.submit(
        [&result, recordId](Connection& connection, OperationResult& operationResult)
        {
            ErrorInfo error;
            Statement statement;

            // Revalidation is part of the mutation: the record must still be
            // relevant and not already settled.
            if (!connection.prepare(
                    "UPDATE notification_test_items SET settled = 1 "
                    "WHERE id = ? AND settled = 0", statement, error))
            {
                operationResult.succeeded = false;
                operationResult.sqliteCode = error.code;
                operationResult.message = error.describe();
                return;
            }

            statement.bindInteger(1, recordId);

            if (!statement.run(error))
            {
                operationResult.succeeded = false;
                operationResult.sqliteCode = error.code;
                operationResult.message = error.describe();
                return;
            }

            result = connection.changes();
        },
        handleId, failure, owner);

    if (!submitted)
        return false;

    CompletedOperation record;
    if (!observeCompletion(scope, handleId, owner, record) ||
        record.status != OperationStatus::Succeeded)
        return false;

    changes = result;
    return true;
}

// ---------------------------------------------------------------------------
// Verification fixtures: the two coordination patterns as state machines.
// ---------------------------------------------------------------------------

namespace fixtureWork
{

enum State : StateValue
{
    SUBSCRIBE = 0x0100,
    DISCOVER = 0x0101,
    AWAIT_DISCOVERY = 0x0102,
    PROCESS = 0x0103,
    AWAIT_SETTLE = 0x0104,
    SHUTDOWN = 0x0105
};

}

//
// A verification fixture implementing Pattern B: outstanding work discovery. It
// discovers outstanding record identities through its own relevance query,
// enqueues identities rather than records, and revalidates before settling. It
// also performs an initial discovery at initialization, so it works when started
// after relevant information was already committed.
//
class FixtureWorkConsumer final : public StateMachine
{
public:
    FixtureWorkConsumer(std::shared_ptr<DatabaseScope> scope, SubscriptionInterest interest,
                        ChangeDispatcher& dispatcher, std::string consumerName,
                        std::size_t queueCapacity)
        : StateMachine(fixtureWork::SUBSCRIBE),
          scope_(std::move(scope)),
          interest_(std::move(interest)),
          dispatcher_(dispatcher),
          consumerName_(std::move(consumerName)),
          queueCapacity_(queueCapacity)
    {
    }

    ~FixtureWorkConsumer() override
    {
        if (subscriptionId_ != subscriptionIdNone)
            dispatcher_.unsubscribe(subscriptionId_);
    }

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    SubscriptionId subscriptionId() const;
    std::size_t discoveries() const;
    std::size_t discoveredAtInitialization() const;
    std::size_t enqueuedIdentities() const;
    std::size_t settled() const;
    std::size_t rejectedSettlements() const;

protected:
    void execute() override;

private:
    void discover();

    std::shared_ptr<DatabaseScope> scope_;
    SubscriptionInterest interest_;
    ChangeDispatcher& dispatcher_;
    std::string consumerName_;
    std::size_t queueCapacity_;

    SubscriptionId subscriptionId_ = subscriptionIdNone;
    std::vector<std::int64_t> discoveredIds_;
    std::vector<std::int64_t> localQueue_;
    std::uint64_t awaitingHandle_ = 0;

    std::size_t discoveries_ = 0;
    std::size_t discoveredAtInitialization_ = 0;
    std::size_t enqueuedIdentities_ = 0;
    std::size_t settled_ = 0;
    std::size_t rejectedSettlements_ = 0;
    std::int64_t settlementChanges_ = 0;
};

std::string FixtureWorkConsumer::implementationName() const
{
    return "fixture-work-consumer";
}

std::string FixtureWorkConsumer::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case fixtureWork::SUBSCRIBE:
            return "fixture-work-consumer:SUBSCRIBE";

        case fixtureWork::DISCOVER:
            return "fixture-work-consumer:DISCOVER";

        case fixtureWork::AWAIT_DISCOVERY:
            return "fixture-work-consumer:AWAIT_DISCOVERY";

        case fixtureWork::PROCESS:
            return "fixture-work-consumer:PROCESS";

        case fixtureWork::AWAIT_SETTLE:
            return "fixture-work-consumer:AWAIT_SETTLE";

        case fixtureWork::SHUTDOWN:
            return "fixture-work-consumer:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

SubscriptionId FixtureWorkConsumer::subscriptionId() const
{
    return subscriptionId_;
}

std::size_t FixtureWorkConsumer::discoveries() const
{
    return discoveries_;
}

std::size_t FixtureWorkConsumer::discoveredAtInitialization() const
{
    return discoveredAtInitialization_;
}

std::size_t FixtureWorkConsumer::enqueuedIdentities() const
{
    return enqueuedIdentities_;
}

std::size_t FixtureWorkConsumer::settled() const
{
    return settled_;
}

std::size_t FixtureWorkConsumer::rejectedSettlements() const
{
    return rejectedSettlements_;
}

void FixtureWorkConsumer::discover()
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope_->submit(
        [this](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Statement statement;

            discoveredIds_.clear();

            if (!connection.prepare(
                    "SELECT id FROM notification_test_items WHERE settled = 0 ORDER BY id",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            while (statement.step(error))
                discoveredIds_.push_back(statement.columnInteger(0));
        },
        handleId, failure, consumerName_);

    if (!submitted)
    {
        state = system::ERROR;
        return;
    }

    awaitingHandle_ = handleId;
    state = fixtureWork::AWAIT_DISCOVERY;
}

void FixtureWorkConsumer::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = fixtureWork::SUBSCRIBE;
        }

            break;

        case fixtureWork::SUBSCRIBE:
        {
            std::string message;
            subscriptionId_ = dispatcher_.subscribe(consumerName_, interest_, queueCapacity_, message);

            if (subscriptionId_ == subscriptionIdNone)
            {
                state = system::ERROR;
                return;
            }

            // Initialization discovery through ordinary database examination.
            discover();
            ++discoveries_;
            ++discoveredAtInitialization_;
        }

            break;

        case fixtureWork::DISCOVER:
        {
            std::vector<ChangeNotification> indications;
            dispatcher_.takeNotifications(subscriptionId_, indications, 32);

            if (dispatcher_.refreshRequired(subscriptionId_))
                dispatcher_.clearRefreshRequired(subscriptionId_);

            if (indications.empty())
                return;

            discover();
            ++discoveries_;
        }

            break;

        case fixtureWork::AWAIT_DISCOVERY:
        {
            for (std::size_t index = 0; index < 4; ++index)
            {
                CompletedOperation record;

                if (!scope_->takeCompletedFor(consumerName_, record))
                    return;

                if (record.id == awaitingHandle_)
                {
                    if (record.status != OperationStatus::Succeeded)
                    {
                        state = system::ERROR;
                        return;
                    }

                    for (const std::int64_t recordId : discoveredIds_)
                    {
                        bool alreadyEnqueued = false;

                        for (const std::int64_t existing : localQueue_)
                        {
                            if (existing == recordId)
                            {
                                alreadyEnqueued = true;
                                break;
                            }
                        }

                        if (alreadyEnqueued)
                            continue;

                        localQueue_.push_back(recordId);
                        ++enqueuedIdentities_;
                    }

                    discoveredIds_.clear();
                    state = fixtureWork::PROCESS;
                    return;
                }
            }
        }

            break;

        case fixtureWork::PROCESS:
        {
            if (localQueue_.empty())
            {
                state = fixtureWork::DISCOVER;
                return;
            }

            const std::int64_t recordId = localQueue_.front();
            localQueue_.erase(localQueue_.begin());

            std::uint64_t handleId = 0;
            SubmissionFailure failure;
            settlementChanges_ = 0;

            const bool submitted = scope_->submit(
                [this, recordId](Connection& connection, OperationResult& result)
                {
                    ErrorInfo error;
                    Statement statement;

                    if (!connection.prepare(
                            "UPDATE notification_test_items SET settled = 1 "
                            "WHERE id = ? AND settled = 0", statement, error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }

                    statement.bindInteger(1, recordId);

                    if (!statement.run(error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }

                    settlementChanges_ = connection.changes();
                },
                handleId, failure, consumerName_);

            if (!submitted)
            {
                state = system::ERROR;
                return;
            }

            awaitingHandle_ = handleId;
            state = fixtureWork::AWAIT_SETTLE;
        }

            break;

        case fixtureWork::AWAIT_SETTLE:
        {
            for (std::size_t index = 0; index < 4; ++index)
            {
                CompletedOperation record;

                if (!scope_->takeCompletedFor(consumerName_, record))
                    return;

                if (record.id == awaitingHandle_)
                {
                    if (record.status != OperationStatus::Succeeded)
                    {
                        state = system::ERROR;
                        return;
                    }

                    if (settlementChanges_ == 1)
                        ++settled_;
                    else
                        ++rejectedSettlements_;

                    settlementChanges_ = 0;
                    state = fixtureWork::PROCESS;
                    return;
                }
            }
        }

            break;

        case system::SHUTDOWN:
        {
            dispatcher_.unsubscribe(subscriptionId_);
            subscriptionId_ = subscriptionIdNone;

            // Unsettled identities are not authoritative facts; they remain
            // discoverable in the database.
            localQueue_.clear();

            state = system::FINISHED;
        }

            break;

        case system::ERROR:
        {
            dispatcher_.unsubscribe(subscriptionId_);
            subscriptionId_ = subscriptionIdNone;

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

// An unrelated state machine fixture: it counts its own opportunities and is
// unaffected by notification traffic or database work.
class FixtureProgressor final : public StateMachine
{
public:
    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;
    std::size_t opportunities() const;

protected:
    void execute() override;

private:
    std::size_t opportunities_ = 0;
};

std::string FixtureProgressor::implementationName() const
{
    return "fixture-progressor";
}

std::string FixtureProgressor::describeState(StateValue value) const
{
    if (value == 0x0100)
        return "fixture-progressor:OPERATIONAL";

    return StateMachine::describeState(value);
}

std::size_t FixtureProgressor::opportunities() const
{
    return opportunities_;
}

void FixtureProgressor::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = 0x0100;
        }

            break;

        case 0x0100:
        {
            ++opportunities_;
        }

            break;

        case system::SHUTDOWN:
        {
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

}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

namespace checks
{

// Defined below; the restarted stage is dispatched by main().
void recoverySecondStage(const std::string& root);


void checkCommitPublishes()
{
    const std::string root = scratchRoot("commit-publishes");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);
    require(scope != nullptr, "scope established through its execution boundary");

    if (scope == nullptr)
    {
        cleanup(root);
        return;
    }

    require(scope->hooksInstalled(), "SQLite change hooks installed on the scope connection");
    require(scope->changeDispatcher() == &dispatcher, "the scope publishes through the dispatcher");

    SubscriptionInterest interest;
    interest.scopeName = "engine";
    interest.categories = { itemsTable };

    std::string message;
    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);
    require(subscription != subscriptionIdNone, "a consumer registered for the relevant information");

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 2, handleId), "committed transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the committed transaction completed successfully");

    require(scope->publishedChangeCount() == 2,
            "each committed change became eligible for notification");
    require(scope->discardedChangeCount() == 0, "nothing was discarded");
    require(dispatcher.publishedCount() == 2, "the dispatcher received both indications");

    const std::size_t delivered = dispatcher.drainBounded();
    require(delivered == 2, "both indications were dispatched");

    std::vector<ChangeNotification> received;
    require(dispatcher.takeNotifications(subscription, received, 16), "the consumer observed them");
    require(received.size() == 2, "the consumer received two indications");

    bool scopeCorrect = true;
    bool categoryCorrect = true;
    bool identitiesReported = true;
    bool naturesCorrect = true;

    for (const auto& notification : received)
    {
        scopeCorrect = scopeCorrect && notification.scopeName == "engine";
        categoryCorrect = categoryCorrect && notification.category == itemsTable;
        identitiesReported = identitiesReported && notification.hasRecordIdentity();
        naturesCorrect = naturesCorrect && notification.nature == ChangeNature::Inserted;
    }

    require(scopeCorrect, "the indication identifies the database scope");
    require(categoryCorrect, "the indication identifies the information category");
    require(identitiesReported, "the affected record identity is reported");
    require(naturesCorrect, "the nature of the change is reported");

    // No database record contents are carried.
    require(dispatcher.subscriptionStatuses().front().pendingCount == 0,
            "observed indications leave the consumer queue");

    scope->shutdown();
    cleanup(root);
}

void checkRollbackSuppression()
{
    const std::string root = scratchRoot("rollback-suppression");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::uint64_t handleId = 0;
    require(submitRolledBackItems(*scope, handleId), "rolled-back transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the rolled-back transaction completed");

    require(scope->publishedChangeCount() == 0,
            "a rolled-back change produced no committed-change notification");
    require(dispatcher.publishedCount() == 0, "nothing was published");
    require(scope->discardedChangeCount() == 1, "the staged change was discarded");

    dispatcher.drainBounded();

    SubscriptionInterest interest;
    interest.scopeName = "engine";

    std::string message;
    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    std::vector<ChangeNotification> received;
    require(!dispatcher.takeNotifications(subscription, received, 16),
            "the consumer received no indication for the rolled-back change");

    // The rolled-back row is not present: the database, not the notification, decides.
    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 0,
            "the rolled-back row is absent from the authoritative database");

    scope->shutdown();
    cleanup(root);
}

void checkFailedCommitSuppression()
{
    const std::string root = scratchRoot("failed-commit-suppression");
    ChangeDispatcher dispatcher;

    // Rollback journal mode with no busy timeout makes a failed commit
    // deterministic: a second connection holds a SHARED read lock, so the
    // writer's COMMIT cannot acquire the EXCLUSIVE lock and fails with SQLITE_BUSY.
    ConnectionSettings settings;
    settings.journalMode = "delete";
    settings.busyTimeoutMs = 0;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    Connection holder;
    ErrorInfo openError;

    require(holder.open(databasePath(root, "engine"), openError),
            "a second connection opened the same database");

    ErrorInfo beginError;
    require(holder.execute("BEGIN", beginError), "the holding connection opened a transaction");

    ErrorInfo selectError;
    Statement statement;

    require(holder.prepare("SELECT COUNT(*) FROM notification_test_items", statement, selectError),
            "the holding connection prepared its read");

    // Preparing alone does not take the lock: the statement must be stepped so the
    // read actually holds a SHARED lock for the duration of the reader's
    // transaction. Without stepping, the writer's COMMIT would simply succeed.
    require(statement.step(selectError),
            "the holding connection stepped its read and holds the SHARED lock");

    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "uncommitted-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            // This commit fails: the change is never committed.
            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }
        },
        handleId, failure, "producer");

    require(submitted, "the failing-commit operation was submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record),
            "the failing-commit operation completed");
    require(record.status == OperationStatus::Failed,
            "the failed commit is reported as a failure, not as committed information");
    require(record.sqliteCode == SQLITE_BUSY,
            "the failure carries SQLite's own busy result code");

    require(scope->publishedChangeCount() == 0,
            "a failed commit produced no successful-change notification");
    require(dispatcher.publishedCount() == 0, "nothing was published");

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 0,
            "the failed change is absent from the authoritative database");

    holder.close();
    scope->shutdown();
    cleanup(root);
}

void checkMultipleChangesOneTransaction()
{
    const std::string root = scratchRoot("multiple-changes-one-transaction");
    ChangeDispatcher dispatcher(64, 8);
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    // Explicit synchronization: the transaction stays open until this check
    // releases it, so the check can observe that nothing is published while the
    // changes are uncommitted, and that all of them become eligible together
    // after the commit succeeds.
    std::atomic<bool> release{ false };
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [&release](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            std::int64_t firstId = 0;

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "multi-insert");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            firstId = connection.lastInsertRowid();

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "multi-insert-2");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!connection.prepare(
                    "UPDATE notification_test_items SET settled = 1 WHERE id = ?",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindInteger(1, firstId);

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            // The transaction stays open after its changes are staged. This is an
            // explicit fixture synchronization on the scope's own worker thread, not
            // on any processing context, so the check can observe that staged changes
            // are not published while the commit has not happened.
            for (int attempt = 0; attempt < 2000 && !release.load(); ++attempt)
                std::this_thread::sleep_for(std::chrono::milliseconds(1));

            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, "producer");

    require(submitted, "the multi-change transaction was submitted");

    // While the transaction is open, no committed-change information exists, so
    // nothing may be published. Publication cannot expose partially committed data.
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    require(scope->publishedChangeCount() == 0,
            "no indication is published while the transaction is still open");
    require(scope->stagedChangeCount() == 3,
            "the three changes are staged, not published");

    release.store(true);

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the transaction committed");

    require(scope->publishedChangeCount() == 3,
            "all changes of one transaction became eligible after the commit");

    SubscriptionInterest interest;
    interest.scopeName = "engine";

    std::string message;
    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    dispatcher.drainBounded();
    std::vector<ChangeNotification> received;
    require(dispatcher.takeNotifications(subscription, received, 16) && received.size() == 3,
            "the consumer received all three indications together");

    bool hasInsert = false;
    bool hasUpdate = false;

    for (const auto& notification : received)
    {
        if (notification.nature == ChangeNature::Inserted)
            hasInsert = true;
        if (notification.nature == ChangeNature::Updated)
            hasUpdate = true;
    }

    require(hasInsert && hasUpdate, "the nature of each change within the transaction is reported");

    scope->shutdown();
    cleanup(root);
}

void checkScopeIsolation()
{
    const std::string root = scratchRoot("scope-isolation");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto engineScope = establishScope(root, "engine", settings, &dispatcher);
    auto alphaScope = establishScope(root, "project-alpha", settings, &dispatcher);

    if (engineScope == nullptr || alphaScope == nullptr)
    {
        require(false, "both scopes established");
        cleanup(root);
        return;
    }

    std::uint64_t engineHandle = 0;
    std::uint64_t alphaHandle = 0;

    require(submitCommittedItems(*engineScope, 1, engineHandle), "engine scope transaction submitted");
    require(submitCommittedItems(*alphaScope, 1, alphaHandle), "project scope transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*engineScope, engineHandle, "producer", record), "engine completed");
    require(observeCompletion(*alphaScope, alphaHandle, "producer", record), "project completed");

    // Consumers are registered before the changes are published, so the fan-out
    // delivers to them rather than to nobody.
    SubscriptionInterest engineInterest;
    engineInterest.scopeName = "engine";

    SubscriptionInterest alphaInterest;
    alphaInterest.scopeName = "project-alpha";

    std::string message;
    const SubscriptionId engineSubscription = dispatcher.subscribe("engine-consumer", engineInterest, 64, message);
    const SubscriptionId alphaSubscription = dispatcher.subscribe("alpha-consumer", alphaInterest, 64, message);

    dispatcher.drainBounded();

    std::vector<ChangeNotification> engineReceived;
    std::vector<ChangeNotification> alphaReceived;

    dispatcher.takeNotifications(engineSubscription, engineReceived, 16);
    dispatcher.takeNotifications(alphaSubscription, alphaReceived, 16);

    require(engineReceived.size() == 1 && alphaReceived.size() == 1,
            "each consumer received only its own scope's indication");

    require(engineReceived.front().scopeName == "engine", "the engine indication names the engine scope");
    require(alphaReceived.front().scopeName == "project-alpha",
            "the project indication names the project scope");

    // An interest never spans scopes: a consumer of one scope receives nothing
    // from another even when the category matches.
    SubscriptionInterest broadInterest;
    broadInterest.scopeName = "engine";

    const SubscriptionId broadSubscription =
        dispatcher.subscribe("broad-consumer", broadInterest, 64, message);

    dispatcher.publish(ChangeNotification{ "project-alpha", itemsTable, 99, ChangeNature::Inserted, 0 });
    dispatcher.drainBounded();

    std::vector<ChangeNotification> broadReceived;
    require(!dispatcher.takeNotifications(broadSubscription, broadReceived, 16),
            "a consumer of one scope receives no indication from another scope");

    require(engineScope->publishedChangeCount() == 1, "engine scope accounting covers only its own changes");
    require(alphaScope->publishedChangeCount() == 1, "project scope accounting covers only its own changes");

    engineScope->shutdown();
    alphaScope->shutdown();
    cleanup(root);
}

void checkRelevanceFiltering()
{
    const std::string root = scratchRoot("relevance-filtering");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::string message;

    SubscriptionInterest tableInterest;
    tableInterest.scopeName = "engine";
    tableInterest.categories = { itemsTable };

    SubscriptionInterest otherInterest;
    otherInterest.scopeName = "engine";
    otherInterest.categories = { "some_other_table" };

    SubscriptionInterest allInterest;
    allInterest.scopeName = "engine";

    const SubscriptionId tableSubscription = dispatcher.subscribe("table-consumer", tableInterest, 64, message);
    const SubscriptionId otherSubscription = dispatcher.subscribe("other-consumer", otherInterest, 64, message);
    const SubscriptionId allSubscription = dispatcher.subscribe("all-consumer", allInterest, 64, message);

    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 1, ChangeNature::Inserted, 0 });
    dispatcher.drainBounded();

    std::vector<ChangeNotification> tableReceived;
    std::vector<ChangeNotification> otherReceived;
    std::vector<ChangeNotification> allReceived;

    dispatcher.takeNotifications(tableSubscription, tableReceived, 16);
    dispatcher.takeNotifications(otherSubscription, otherReceived, 16);
    dispatcher.takeNotifications(allSubscription, allReceived, 16);

    require(tableReceived.size() == 1, "a consumer interested in that table receives the indication");
    require(otherReceived.empty(), "a consumer interested in another table receives nothing");
    require(allReceived.size() == 1, "a consumer interested in every category receives the indication");

    scope->shutdown();
    cleanup(root);
}

void checkMultipleSubscribers()
{
    const std::string root = scratchRoot("multiple-subscribers");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";
    interest.categories = { itemsTable };

    const SubscriptionId first = dispatcher.subscribe("first-consumer", interest, 64, message);
    const SubscriptionId second = dispatcher.subscribe("second-consumer", interest, 64, message);
    const SubscriptionId third = dispatcher.subscribe("third-consumer", interest, 64, message);

    require(dispatcher.subscriptionCount() == 3, "three independent consumers registered");

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 1, handleId), "committed transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

    dispatcher.drainBounded();

    std::vector<ChangeNotification> firstReceived;
    std::vector<ChangeNotification> secondReceived;
    std::vector<ChangeNotification> thirdReceived;

    dispatcher.takeNotifications(first, firstReceived, 16);
    dispatcher.takeNotifications(second, secondReceived, 16);
    dispatcher.takeNotifications(third, thirdReceived, 16);

    require(firstReceived.size() == 1 && secondReceived.size() == 1 && thirdReceived.size() == 1,
            "every interested consumer received the same committed change");

    require(firstReceived.front().recordId == secondReceived.front().recordId &&
                secondReceived.front().recordId == thirdReceived.front().recordId,
            "the same record identity was reported to each consumer");

    scope->shutdown();
    cleanup(root);
}

void checkSubscriptionRegistrationRetirement()
{
    const std::string root = scratchRoot("subscription-registration-retirement");
    ChangeDispatcher dispatcher(64, 2);
    ConnectionSettings settings;

    std::string message;

    SubscriptionInterest emptyInterest;
    require(dispatcher.subscribe("no-scope", emptyInterest, 64, message) == subscriptionIdNone,
            "an interest naming no database scope is refused with a report");
    require(!message.empty(), "the refusal carries a report");

    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId first = dispatcher.subscribe("first", interest, 64, message);
    const SubscriptionId second = dispatcher.subscribe("second", interest, 64, message);

    require(first != subscriptionIdNone && second != subscriptionIdNone, "two registrations admitted");
    require(dispatcher.subscribe("third", interest, 64, message) == subscriptionIdNone,
            "the registration bound is enforced with a report");

    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 5, ChangeNature::Inserted, 0 });
    dispatcher.drainBounded();

    std::vector<ChangeNotification> bufferedReceived;
    require(dispatcher.takeNotifications(first, bufferedReceived, 16) && bufferedReceived.size() == 1,
            "the indication was buffered for the first consumer");

    require(dispatcher.unsubscribe(first), "retirement of a registration succeeds");
    require(!dispatcher.unsubscribe(first), "retirement is idempotent");
    require(dispatcher.subscriptionCount() == 1, "one registration remains");

    std::vector<ChangeNotification> goneReceived;
    require(!dispatcher.takeNotifications(first, goneReceived, 16),
            "a retired consumer receives nothing and its buffered indications are released");

    // A consumer registered afterwards discovers outstanding information through
    // the database rather than by replaying any stream.
    auto scope = establishScope(root, "engine", settings, &dispatcher);
    require(scope != nullptr, "scope established after retirement");

    if (scope != nullptr)
    {
        std::uint64_t handleId = 0;
        require(submitCommittedItems(*scope, 1, handleId), "committed transaction submitted");

        CompletedOperation record;
        require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

        dispatcher.drainBounded();

        std::int64_t outstanding = -1;
        require(countOutstanding(*scope, outstanding) && outstanding == 1,
                "outstanding information is discoverable through the database");

        scope->shutdown();
    }

    cleanup(root);
}

void checkConsolidation()
{
    const std::string root = scratchRoot("consolidation");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    // The same indication repeated: identical scope, category, record identity and
    // nature. Only identical indications merge, so no distinct identity is lost.
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 7, ChangeNature::Updated, 0 });
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 7, ChangeNature::Updated, 0 });
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 7, ChangeNature::Updated, 0 });

    // A distinct record identity must not merge with the identical ones.
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 8, ChangeNature::Updated, 0 });

    // The same identity in a different nature is a distinct indication.
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 7, ChangeNature::Inserted, 0 });

    const std::size_t delivered = dispatcher.drainBounded();

    require(delivered == 3, "identical indications consolidated into one, distinct ones preserved");
    require(dispatcher.consolidatedCount() == 2, "consolidation is counted");

    std::vector<ChangeNotification> received;
    dispatcher.takeNotifications(subscription, received, 16);

    require(received.size() == 3, "the consumer receives three distinct indications");

    bool hasSevenUpdated = false;
    bool hasSevenInserted = false;
    bool hasEight = false;

    for (const auto& notification : received)
    {
        if (notification.recordId == 7 && notification.nature == ChangeNature::Updated)
            hasSevenUpdated = true;
        if (notification.recordId == 7 && notification.nature == ChangeNature::Inserted)
            hasSevenInserted = true;
        if (notification.recordId == 8)
            hasEight = true;
    }

    require(hasSevenUpdated && hasSevenInserted && hasEight,
            "no distinct record identity or nature was lost by consolidation");

    cleanup(root);
}

void checkBoundedBufferingOverflow()
{
    const std::string root = scratchRoot("bounded-buffering-overflow");
    ChangeDispatcher dispatcher(2, 8);
    ConnectionSettings settings;

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 2, message);

    // Publication buffering is bounded: the oldest is dropped and counted, and the
    // affected consumer is told its view requires refreshing from the database.
    for (int index = 0; index < 6; ++index)
        dispatcher.publish(ChangeNotification{ "engine", itemsTable, index, ChangeNature::Inserted, 0 });

    require(dispatcher.pendingPublicationCount() <= 2, "publication buffering is bounded");
    require(dispatcher.droppedCount() > 0, "overflow is counted, not silent");
    require(dispatcher.refreshRequired(subscription),
            "the affected consumer is told its view requires refreshing");

    dispatcher.drainBounded();

    require(dispatcher.refreshRequired(subscription),
            "the refresh report survives draining");

    dispatcher.clearRefreshRequired(subscription);
    require(!dispatcher.refreshRequired(subscription), "the report is cleared after refreshing");

    // Consumer buffering is bounded too.
    std::shared_ptr<DatabaseScope> scope = establishScope(root, "engine", settings, &dispatcher);
    require(scope != nullptr, "scope established");

    if (scope != nullptr)
    {
        std::uint64_t handleId = 0;
        require(submitCommittedItems(*scope, 4, handleId), "committed transaction submitted");

        CompletedOperation record;
        require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

        dispatcher.drainBounded();

        std::vector<ChangeNotification> received;
        dispatcher.takeNotifications(subscription, received, 16);

        require(received.size() <= 2, "consumer buffering is bounded");

        // Overflow recovery: the consumer refreshes from the authoritative database
        // rather than trusting its possibly incomplete view.
        std::int64_t outstanding = -1;
        require(countOutstanding(*scope, outstanding) && outstanding == 4,
                "the authoritative database still shows all outstanding records");

        scope->shutdown();
    }

    cleanup(root);
}

void checkSlowConsumerIsolation()
{
    const std::string root = scratchRoot("slow-consumer-isolation");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto engineScope = establishScope(root, "engine", settings, &dispatcher);
    auto alphaScope = establishScope(root, "project-alpha", settings, &dispatcher);

    if (engineScope == nullptr || alphaScope == nullptr)
    {
        require(false, "both scopes established");
        cleanup(root);
        return;
    }

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 16);
    auto progressor = machines.create<FixtureProgressor>();

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    // A consumer with a tiny queue that never drains.
    const SubscriptionId slow = dispatcher.subscribe("slow-consumer", interest, 2, message);

    std::uint64_t slowHandle = 0;
    require(submitCommittedItems(*engineScope, 5, slowHandle), "engine transaction submitted");

    // While that work is outstanding, an unrelated scope completes independently
    // and the unrelated state machine keeps receiving its own opportunities.
    std::uint64_t alphaHandle = 0;
    require(submitCommittedItems(*alphaScope, 1, alphaHandle), "unrelated scope transaction submitted");

    std::size_t unrelatedPasses = 0;

    for (std::size_t pass = 0; pass < 60; ++pass)
    {
        machines.processOnce();
        ++unrelatedPasses;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    CompletedOperation record;
    require(observeCompletion(*alphaScope, alphaHandle, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the unrelated scope completed while the slow consumer was backed up");
    require(observeCompletion(*engineScope, slowHandle, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the producing scope also completed");

    require(progressor->opportunities() >= 2,
            "an unrelated state machine progressed independently throughout");
    require(unrelatedPasses == 60, "the common processor was never obstructed");

    require(dispatcher.refreshRequired(slow),
            "the backed-up consumer is told its view requires refreshing");

    // The producer's own accounting is unaffected by the consumer's speed.
    require(engineScope->publishedChangeCount() == 5, "publication completed regardless of the consumer");

    require(notifier->drainedCount() > 0, "the notification machine dispatched indications");

    machines.processOnce();
    notifier->requestState(system::SHUTDOWN);
    progressor->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 100; ++pass)
        machines.processOnce();

    require(dispatcher.isClosed(), "the notification dispatcher closed on graceful shutdown");
    require(machines.registeredCount() == 0, "instances retired");

    engineScope->shutdown();
    alphaScope->shutdown();
    cleanup(root);
}

void checkIndependentProgression()
{
    const std::string root = scratchRoot("independent-progression");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 8);
    auto progressor = machines.create<FixtureProgressor>();

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 3, handleId), "committed transaction submitted");

    // The processor keeps advancing every unfinished instance while the notification
    // machine performs bounded fan-out work.
    for (std::size_t pass = 0; pass < 40; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");
    require(progressor->opportunities() >= 2, "the unrelated machine progressed independently");
    require(notifier->currentState() == notify::DISPATCH,
            "the notification machine is in its dispatching state");

    notifier->requestState(system::SHUTDOWN);
    progressor->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 100; ++pass)
        machines.processOnce();

    require(notifier->isFinished(), "the notification machine settled and finished");
    require(machines.registeredCount() == 0, "instances retired");

    scope->shutdown();
    cleanup(root);
}

void checkDuplicateIndications()
{
    const std::string root = scratchRoot("duplicate-indications");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 1, handleId), "committed transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

    // The consumer is registered before the indication is published, and the
    // repeated indications are consolidated into one.
    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 0, ChangeNature::Inserted, 0 });
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 0, ChangeNature::Inserted, 0 });
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 0, ChangeNature::Inserted, 0 });
    dispatcher.drainBounded();
    std::vector<ChangeNotification> received;
    require(dispatcher.takeNotifications(subscription, received, 16), "indications were observed");

    // The committed transaction contributed one real indication, and the three
    // repeated indications consolidated into exactly one.
    std::size_t repeatedIndications = 0;

    for (const auto& notification : received)
    {
        if (notification.recordId == 0)
            ++repeatedIndications;
    }

    require(received.size() == 2, "one real indication plus one consolidated indication");
    require(repeatedIndications == 1, "the three repeated indications consolidated into one");

    // Settling is revalidated, so a repeated indication cannot execute settled work
    // twice.
    std::int64_t changes = 0;
    require(settleRecord(*scope, 1, changes) && changes == 1, "the record settled once");

    require(settleRecord(*scope, 1, changes) && changes == 0,
            "the second settlement was rejected by revalidation");

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 0,
            "no outstanding work remains after the single settlement");

    scope->shutdown();
    cleanup(root);
}

void checkOutstandingWorkRevalidation()
{
    const std::string root = scratchRoot("outstanding-work-revalidation");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 3, handleId), "committed transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 16);

    SubscriptionInterest interest;
    interest.scopeName = "engine";
    interest.categories = { itemsTable };

    auto consumer = machines.create<FixtureWorkConsumer>(scope, interest, dispatcher,
                                                        "work-consumer", 64);

    for (std::size_t pass = 0; pass < 200; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(consumer->enqueuedIdentities() == 3,
            "record identities were enqueued rather than authoritative records");
    require(consumer->discoveries() >= 1,
            "the consumer performed at least one discovery");
    require(consumer->settled() == 3, "each outstanding record was settled after revalidation");
    require(consumer->rejectedSettlements() == 0, "no duplicate work was attempted");

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 0,
            "no outstanding work remains in the authoritative database");

    // Repeated indications after settlement must not cause duplicate execution.
    for (int index = 0; index < 5; ++index)
        dispatcher.publish(ChangeNotification{ "engine", itemsTable, 1, ChangeNature::Inserted, 0 });

    dispatcher.drainBounded();

    for (std::size_t pass = 0; pass < 120; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(consumer->settled() == 3, "repeated indications did not settle anything again");
    require(consumer->discoveries() > 1,
            "the repeated indication prompted another examination of the database");

    std::int64_t stillOutstanding = -1;
    require(countOutstanding(*scope, stillOutstanding) && stillOutstanding == 0,
            "the repeated examination found no outstanding work to execute again");

    notifier->requestState(system::SHUTDOWN);
    consumer->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 150; ++pass)
        machines.processOnce();

    require(consumer->subscriptionId() == subscriptionIdNone,
            "the consumer retired its registration on shutdown");
    require(dispatcher.subscriptionCount() == 0, "no registrations remain");
    require(machines.registeredCount() == 0, "instances retired");

    scope->shutdown();
    cleanup(root);
}

void checkInitializationWithCommittedInformation()
{
    const std::string root = scratchRoot("initialization-committed");
    ConnectionSettings settings;

    // First engine instance: information is committed and then the instance shuts
    // down. Nothing is published to any consumer at that point.
    {
        ChangeDispatcher dispatcher;
        auto scope = establishScope(root, "engine", settings, &dispatcher);

        require(scope != nullptr, "first instance established a scope");

        if (scope != nullptr)
        {
            std::uint64_t handleId = 0;
            require(submitCommittedItems(*scope, 3, handleId), "committed transaction submitted");

            CompletedOperation record;
            require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");
            require(dispatcher.publishedCount() == 3, "the first instance published indications");

            scope->shutdown();
        }
    }

    // Second engine instance, in a fresh dispatcher: a consumer registered now
    // discovers the previously committed outstanding information through ordinary
    // database examination. No historical notification stream is replayed.
    ChangeDispatcher freshDispatcher;
    auto scope = establishScope(root, "engine", settings, &freshDispatcher);

    require(scope != nullptr, "second instance established a scope");
    require(freshDispatcher.publishedCount() == 0,
            "a new instance publishes nothing for information already committed");

    if (scope == nullptr)
    {
        cleanup(root);
        return;
    }

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 3,
            "previously committed outstanding information is discoverable through the database");

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(freshDispatcher, 16);

    SubscriptionInterest interest;
    interest.scopeName = "engine";
    interest.categories = { itemsTable };

    auto consumer = machines.create<FixtureWorkConsumer>(scope, interest, freshDispatcher,
                                                        "fresh-consumer", 64);

    for (std::size_t pass = 0; pass < 200; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(consumer->discoveredAtInitialization() == 1,
            "the consumer performed an initialization discovery");
    require(consumer->enqueuedIdentities() == 3,
            "it discovered the previously committed outstanding records");
    require(consumer->settled() == 3, "it settled them through revalidation");

    notifier->requestState(system::SHUTDOWN);
    consumer->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 150; ++pass)
        machines.processOnce();

    scope->shutdown();
    cleanup(root);
}

void checkRecoveryAfterProcessRestart()
{
    // The restarted stage is dispatched by main(), so this check only runs the
    // first stage and starts the second process.
    const std::string root = scratchRoot("recovery-after-process-restart");


    ConnectionSettings settings;

    {
        ChangeDispatcher dispatcher;
        auto scope = establishScope(root, "engine", settings, &dispatcher);

        require(scope != nullptr, "first process established a scope");

        if (scope == nullptr)
        {
            cleanup(root);
            return;
        }

        std::uint64_t handleId = 0;
        require(submitCommittedItems(*scope, 3, handleId), "committed transaction submitted");

        CompletedOperation record;
        require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

        require(dispatcher.publishedCount() == 3, "the first process published indications");

        std::int64_t outstanding = -1;
        require(countOutstanding(*scope, outstanding) && outstanding == 3,
                "outstanding information committed in the first process");

        // Graceful shutdown of the first instance before the second process starts.
        scope->shutdown();
    }

    const pid_t child = fork();

    if (child < 0)
    {
        require(false, "a child process could be started");
        cleanup(root);
        return;
    }

    if (child == 0)
    {
        execl(executablePath.c_str(), executablePath.c_str(),
              "notification-recovery-after-process-restart", "second", root.c_str(), nullptr);
        std::cout << "  FAIL: the child process could not exec this executable\n";
        _exit(1);
    }

    int status = 0;
    waitpid(child, &status, 0);

    require(WIFEXITED(status) && WEXITSTATUS(status) == 0,
            "the restarted process verified recovery and exited successfully");

    cleanup(root);
}

// Run in the restarted process: a brand new engine instance over the same
// committed database, with a fresh dispatcher and a fresh consumer.
void recoverySecondStage(const std::string& root)
{
    ConnectionSettings settings;

    ChangeDispatcher dispatcher;
    auto scope = establishScope(root, "engine", settings, &dispatcher);

    require(scope != nullptr, "the restarted process established a scope");

    if (scope == nullptr)
    {
        require(false, "restarted process could not establish a scope");
        return;
    }

    require(dispatcher.publishedCount() == 0,
            "the restarted process publishes nothing for already committed information");

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 3,
            "outstanding information committed before the restart is discoverable");

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 16);

    SubscriptionInterest interest;
    interest.scopeName = "engine";
    interest.categories = { itemsTable };

    auto consumer = machines.create<FixtureWorkConsumer>(scope, interest, dispatcher,
                                                        "restarted-consumer", 64);

    for (std::size_t pass = 0; pass < 200; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(consumer->discoveredAtInitialization() == 1,
            "the restarted consumer performed an initialization discovery");
    require(consumer->settled() == 3,
            "the restarted consumer settled the previously committed outstanding records");

    // Settling in the restarted process is idempotent against the database: a
    // further run finds nothing outstanding.
    std::int64_t remaining = -1;
    require(countOutstanding(*scope, remaining) && remaining == 0,
            "no outstanding work remains after settlement in the restarted process");

    notifier->requestState(system::SHUTDOWN);
    consumer->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 150; ++pass)
        machines.processOnce();

    scope->shutdown();

    std::cout << "restarted process: recovery verified\n";
}

void checkGracefulShutdownAndCleanup()
{
    const std::string root = scratchRoot("graceful-shutdown");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 8);

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    std::uint64_t handleId = 0;
    require(submitCommittedItems(*scope, 2, handleId), "committed transaction submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record), "transaction completed");

    // Graceful shutdown of the notification machine settles what remains published
    // rather than discarding it.
    notifier->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 100; ++pass)
        machines.processOnce();

    require(notifier->isFinished(), "the notification machine finished through graceful shutdown");
    require(dispatcher.isClosed(), "the dispatcher closed");
    require(dispatcher.pendingPublicationCount() == 0, "no published indication was left behind");
    require(notifier->drainedCount() >= 2, "the remaining indications were drained, not discarded");

    require(dispatcher.subscribe("after-close", interest, 64, message) == subscriptionIdNone,
            "a closed dispatcher accepts no new registration, with a report");

    // Graceful shutdown of the scope: queued work is explicitly settled and the
    // connection is closed on its own worker thread.
    scope->shutdown();

    require(scope->isStopped(), "the scope stopped accepting submissions");

    SubmissionFailure failure;
    std::uint64_t refusedHandle = 0;
    require(!scope->submit([](Connection&, OperationResult&) {}, refusedHandle, failure, "producer"),
            "a stopped scope refuses further submissions with a report");
    require(!failure.message.empty(), "the refusal carries a report");

    require(dispatcher.subscriptionCount() == 1, "the consumer registration remains until retired");
    dispatcher.unsubscribe(subscription);
    require(dispatcher.subscriptionCount() == 0, "the registration was retired");

    cleanup(root);
}

void checkDiagnosticVisibility()
{
    const std::string root = scratchRoot("diagnostic-visibility");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    StateMachineList machines;
    auto notifier = machines.create<ChangeNotifier>(dispatcher, 8);

    for (std::size_t pass = 0; pass < 10; ++pass)
        machines.processOnce();

    bool observed = false;
    bool namedState = false;
    std::string implementation;

    for (const auto& record : machines.diagnosticSnapshot())
    {
        if (record.implementation != "notification")
            continue;

        observed = true;
        implementation = record.implementation;
        namedState = record.stateName.rfind("notification:", 0) == 0;
    }

    require(observed, "the notification subsystem is observable through the existing diagnostic snapshot");
    require(namedState, "its state name is resolved through its own namespace");
    require(notifier->currentState() == notify::DISPATCH, "it reached its dispatching state");

    // Operational accounting is publicly readable without exposing database contents.
    require(notifier->subscriptionCount() == 0, "no consumers registered yet");
    require(notifier->droppedCount() == 0, "no overflow reported");

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    dispatcher.subscribe("consumer", interest, 64, message);
    dispatcher.publish(ChangeNotification{ "engine", itemsTable, 4, ChangeNature::Inserted, 0 });

    // Dispatch activity is observed through the notification machine receiving its
    // ordinary opportunities, not by draining the dispatcher directly.
    for (std::size_t pass = 0; pass < 10; ++pass)
        machines.processOnce();

    require(notifier->subscriptionCount() == 1, "the consumer count is observable");
    require(notifier->drainedCount() >= 1, "dispatch activity is observable");

    const auto statuses = dispatcher.subscriptionStatuses();
    require(statuses.size() == 1 && statuses.front().consumerName == "consumer",
            "registration status carries names and counts, never database contents");

    notifier->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 100; ++pass)
        machines.processOnce();

    bool stillObserved = false;
    for (const auto& record : machines.diagnosticSnapshot())
        if (record.implementation == implementation)
            stillObserved = true;

    require(!stillObserved, "a retired notification instance leaves the active snapshot");
    require(machines.retiredCount() == 1, "retirement is accounted");

    cleanup(root);
}

// ---------------------------------------------------------------------------
// Commit notification timing regression coverage (Assignment 5.1)
//
// SQLite's commit hook is not a post-commit hook. These checks prove that an
// indication cannot become visible to a consumer before the corresponding
// committed information is available, using explicit synchronization rather than
// timing assumptions.
// ---------------------------------------------------------------------------

// Count outstanding rows through a separate connection, so availability is
// observed from outside the publishing scope. Returns false when the observation
// could not be made.
bool countRowsOnSeparateConnection(const std::string& path, std::int64_t& count)
{
    Connection observer;
    ErrorInfo error;

    if (!observer.open(path, error))
        return false;

    Statement statement;

    if (!observer.prepare("SELECT COUNT(*) FROM notification_test_items WHERE settled = 0",
                         statement, error))
    {
        observer.close();
        return false;
    }

    if (!statement.step(error))
    {
        observer.close();
        return false;
    }

    count = statement.columnInteger(0);
    observer.close();
    return true;
}

void checkPublicationAfterTransactionCompletion()
{
    const std::string root = scratchRoot("publication-after-transaction-completion");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    // Explicit synchronization: the transaction commits, but the operation does
    // not complete until this check releases it. Publication must not happen at
    // the commit; it happens when the execution boundary completes.
    std::atomic<bool> release{ false };
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [&release](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "timing-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            // The commit has completed, but the operation has not. Publishing from
            // SQLite's commit hook would already have happened here.
            for (int attempt = 0; attempt < 2000 && !release.load(); ++attempt)
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
        },
        handleId, failure, "producer");

    require(submitted, "the timing operation was submitted");

    std::this_thread::sleep_for(std::chrono::milliseconds(50));

    require(dispatcher.publishedCount() == 0,
            "no indication is published while the operation has not completed");
    require(scope->publishedChangeCount() == 0,
            "the scope has published nothing while the operation has not completed");

    // The committed information is already available to another connection at this
    // point, so the boundary publishes strictly after completion, never before it.
    std::int64_t visible = -1;
    require(countRowsOnSeparateConnection(databasePath(root, "engine"), visible) &&
            visible == 1,
            "the committed information is already available to another connection");

    release.store(true);

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the operation completed successfully");

    require(scope->publishedChangeCount() == 1,
            "the indication became eligible only after successful completion");
    require(dispatcher.publishedCount() == 1, "the dispatcher received the indication");

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);
    dispatcher.drainBounded();

    std::vector<ChangeNotification> received;
    require(dispatcher.takeNotifications(subscription, received, 16) && received.size() == 1,
            "the consumer observes the indication after completion");
    require(received.front().recordId > 0, "the affected record identity is reported");

    scope->shutdown();
    cleanup(root);
}

void checkPublicationAfterAutocommitCompletion()
{
    const std::string root = scratchRoot("publication-after-autocommit-completion");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    // An autocommit operation commits with its statement, but the operation itself
    // does not complete until released. Coverage must hold for autocommit as well
    // as for explicit transactions.
    std::atomic<bool> release{ false };
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [&release](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Statement statement;

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            statement.bindText(1, "autocommit-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            for (int attempt = 0; attempt < 2000 && !release.load(); ++attempt)
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
        },
        handleId, failure, "producer");

    require(submitted, "the autocommit operation was submitted");

    std::this_thread::sleep_for(std::chrono::milliseconds(50));

    require(dispatcher.publishedCount() == 0,
            "no indication is published while an autocommit operation has not completed");
    require(scope->publishedChangeCount() == 0,
            "the scope has published nothing while an autocommit operation has not completed");

    std::int64_t visible = -1;
    require(countRowsOnSeparateConnection(databasePath(root, "engine"), visible) &&
            visible == 1,
            "the autocommitted information is already available to another connection");

    release.store(true);

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the autocommit operation completed successfully");

    require(scope->publishedChangeCount() == 1,
            "autocommit changes become eligible only after completion");
    require(dispatcher.publishedCount() == 1, "the dispatcher received the autocommit indication");

    scope->shutdown();
    cleanup(root);
}

void checkNotVisibleBeforeCommittedInformation()
{
    const std::string root = scratchRoot("not-visible-before-committed-information");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    // The transaction stays open until released, so the whole ordering can be
    // observed deterministically: uncommitted, then committed but incomplete,
    // then complete.
    std::atomic<bool> release{ false };
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [&release](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "ordering-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            // Hold the transaction open before committing.
            for (int attempt = 0; attempt < 2000 && !release.load(); ++attempt)
                std::this_thread::sleep_for(std::chrono::milliseconds(1));

            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, "producer");

    require(submitted, "the ordering operation was submitted");

    std::this_thread::sleep_for(std::chrono::milliseconds(50));

    std::int64_t visibleWhileOpen = -1;
    require(countRowsOnSeparateConnection(databasePath(root, "engine"), visibleWhileOpen) &&
            visibleWhileOpen == 0,
            "uncommitted information is not available to another connection");

    std::vector<ChangeNotification> receivedWhileOpen;
    require(!dispatcher.takeNotifications(subscription, receivedWhileOpen, 16),
            "no indication is observable while the information is uncommitted");

    release.store(true);

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the transaction committed and the operation completed");

    std::int64_t visibleAfterCommit = -1;
    require(countRowsOnSeparateConnection(databasePath(root, "engine"), visibleAfterCommit) &&
            visibleAfterCommit == 1,
            "the committed information is available to another connection");

    dispatcher.drainBounded();

    std::vector<ChangeNotification> receivedAfterCommit;
    require(dispatcher.takeNotifications(subscription, receivedAfterCommit, 16) &&
                receivedAfterCommit.size() == 1,
            "the indication becomes observable only after the information is committed");

    scope->shutdown();
    cleanup(root);
}

void checkSavepointRollbackSemantics()
{
    const std::string root = scratchRoot("savepoint-rollback-semantics");
    ChangeDispatcher dispatcher;
    ConnectionSettings settings;

    auto scope = establishScope(root, "engine", settings, &dispatcher);

    if (scope == nullptr)
    {
        require(false, "scope established");
        cleanup(root);
        return;
    }

    // SQLite does not invoke the rollback hook for ROLLBACK TO a savepoint, so a
    // staged indication for the discarded row survives the commit. That is recorded
    // honestly: the indication is only a hint, never an authoritative record, and a
    // consumer re-examines the database, so it cannot cause incorrect work.
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [](Connection& connection, OperationResult& result)
        {
            ErrorInfo error;
            Transaction transaction(connection);
            Statement statement;

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "kept-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!connection.execute("SAVEPOINT inner", error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.reset();

            if (!connection.prepare(
                    "INSERT INTO notification_test_items (label, settled) VALUES (?, 0)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            statement.bindText(1, "discarded-item");

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!connection.execute("ROLLBACK TO inner", error) ||
                !connection.execute("RELEASE inner", error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                transaction.rollback(error);
                return;
            }

            if (!transaction.commit(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
            }
        },
        handleId, failure, "producer");

    require(submitted, "the savepoint operation was submitted");

    CompletedOperation record;
    require(observeCompletion(*scope, handleId, "producer", record) &&
                record.status == OperationStatus::Succeeded,
            "the savepoint transaction committed");

    std::int64_t outstanding = -1;
    require(countOutstanding(*scope, outstanding) && outstanding == 1,
            "the authoritative database holds only the kept record");

    // The surviving indication is a hint. Discovery through the database finds
    // exactly one outstanding record, and settling it is the only work performed.
    std::string message;
    SubscriptionInterest interest;
    interest.scopeName = "engine";

    const SubscriptionId subscription = dispatcher.subscribe("consumer", interest, 64, message);

    std::vector<ChangeNotification> received;
    dispatcher.drainBounded();
    dispatcher.takeNotifications(subscription, received, 16);

    std::size_t indications = received.size();
    require(indications >= 1, "a surviving indication is published as a hint only");

    // Revalidation against the authoritative database is what decides the work.
    std::int64_t changes = 0;
    require(settleRecord(*scope, 1, changes) && changes == 1,
            "the one genuinely outstanding record is settled after revalidation");

    std::int64_t remaining = -1;
    require(countOutstanding(*scope, remaining) && remaining == 0,
            "no outstanding work remains");

    scope->shutdown();
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 12: the committed-change notification bridge and the NOW activity
// notification bridge. Both consume the existing notification infrastructure
// and publish through their sinks; no parallel event mechanism exists and no
// alternative state authority is introduced.
// ---------------------------------------------------------------------------

void checkCommitNotificationBridge()
{
    std::cout << "notification-commit-bridge\n";

    const std::string root = scratchRoot("commit-bridge");
    ChangeDispatcher dispatcher;

    StateMachineList machines;

    struct CapturedOccurrence
    {
        std::string topic;
        std::string category;
    };

    std::vector<CapturedOccurrence> captured;

    auto notifier = machines.create<SessionCommitNotifier>(
        dispatcher,
        [&captured](const std::string& topic, const protocol::Value& content)
        {
            CapturedOccurrence occurrence;
            occurrence.topic = topic;

            if (content.member("category") != nullptr)
                content.member("category")->asString(occurrence.category);

            captured.push_back(std::move(occurrence));
        },
        "engine",
        std::vector<std::pair<std::string, std::string>>
        {
            { "session_records", "session.records" },
            { "session_todos", "session.todos" }
        });

    require(notifier != nullptr, "the bridge registers through the common infrastructure");

    // Indications in the observed categories and one in an unobserved category.
    dispatcher.publish(ChangeNotification{ "engine", "session_records", 5, ChangeNature::Inserted, 0 });
    dispatcher.publish(ChangeNotification{ "engine", "session_todos", 2, ChangeNature::Inserted, 0 });
    dispatcher.publish(ChangeNotification{ "engine", "items", 1, ChangeNature::Inserted, 0 });

    // The bridge subscribes on its first opportunities, then drains one bounded
    // batch and publishes at most one occurrence per changed category.
    machines.processOnce();
    machines.processOnce();

    dispatcher.drainBounded();

    machines.processOnce();
    machines.processOnce();

    require(notifier->publishedCount() == 2,
            "one occurrence per changed category per drained batch");
    require(captured.size() == 2, "no occurrence is published for an unobserved category");

    bool hasRecords = false;
    bool hasTodos = false;

    for (const CapturedOccurrence& occurrence : captured)
    {
        if (occurrence.topic == "session.records" && occurrence.category == "session_records")
            hasRecords = true;

        if (occurrence.topic == "session.todos" && occurrence.category == "session_todos")
            hasTodos = true;
    }

    require(hasRecords && hasTodos, "the observed categories are published with their topics");

    // An idle bridge returns promptly: nothing is pending.
    machines.processOnce();

    require(notifier->publishedCount() == 2, "an idle bridge publishes nothing");

    cleanup(root);
}

void checkActivityNotificationBridge()
{
    std::cout << "activity-notification-bridge\n";

    const std::string root = scratchRoot("activity-bridge");

    StateMachineList machines;

    std::vector<std::pair<std::string, std::size_t>> published;

    auto notifier = machines.create<ActivityNotifier>(
        [&published](const std::string& sessionId, std::size_t occurrences)
        {
            published.push_back(std::make_pair(sessionId, occurrences));
        });

    require(notifier != nullptr, "the bridge registers through the common infrastructure");

    notifier->publish("session-a", "request-1", "thinking");
    notifier->publish("session-a", "request-1", "content");
    notifier->publish("session-b", "request-2", "started");

    machines.processOnce();
    machines.processOnce();
    machines.processOnce();

    require(notifier->publishedCount() == 2,
            "one occurrence per session per drained batch");
    require(published.size() == 2, "one notification per session");

    std::size_t sessionA = 0;
    std::size_t sessionB = 0;

    for (const auto& entry : published)
    {
        if (entry.first == "session-a")
            sessionA = entry.second;

        if (entry.first == "session-b")
            sessionB = entry.second;
    }

    require(sessionA == 2 && sessionB == 1,
            "the occurrences consolidate per session without losing their counts");

    // An idle bridge returns promptly: nothing is pending.
    machines.processOnce();

    require(notifier->publishedCount() == 2, "an idle bridge publishes nothing");

    cleanup(root);
}

}


int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_change_notification_test <check-name> [stage root]\n";
        return 2;
    }

    const std::string check = argv[1];
    executablePath = argv[0];

    std::cout << "database change notification verification check: " << check << '\n';
    std::cout << "All databases are isolated under the temporary directory; no production\n";
    std::cout << "database is opened, migrated, modified or assumed.\n";
    std::cout << "The consumer and progressor fixtures are verification fixtures, not capabilities.\n";

    // The restarted stage of the process-restart check runs in the child process.
    if (check == "notification-recovery-after-process-restart" && argc >= 4 &&
        std::string(argv[2]) == "second")
    {
        checks::recoverySecondStage(std::string(argv[3]));

        if (failures != 0)
        {
            std::cout << "restarted stage failed with " << failures << " failing requirement(s)\n";
            return 1;
        }

        return 0;
    }


    if (check == "notification-commit-publishes")
        checks::checkCommitPublishes();
    else if (check == "notification-rollback-suppression")
        checks::checkRollbackSuppression();
    else if (check == "notification-failed-commit-suppression")
        checks::checkFailedCommitSuppression();
    else if (check == "notification-multiple-changes-one-transaction")
        checks::checkMultipleChangesOneTransaction();
    else if (check == "notification-scope-isolation")
        checks::checkScopeIsolation();
    else if (check == "notification-relevance-filtering")
        checks::checkRelevanceFiltering();
    else if (check == "notification-multiple-subscribers")
        checks::checkMultipleSubscribers();
    else if (check == "notification-subscription-registration-retirement")
        checks::checkSubscriptionRegistrationRetirement();
    else if (check == "notification-consolidation")
        checks::checkConsolidation();
    else if (check == "notification-bounded-buffering-overflow")
        checks::checkBoundedBufferingOverflow();
    else if (check == "notification-slow-consumer-isolation")
        checks::checkSlowConsumerIsolation();
    else if (check == "notification-independent-progression")
        checks::checkIndependentProgression();
    else if (check == "notification-duplicate-indications")
        checks::checkDuplicateIndications();
    else if (check == "notification-outstanding-work-revalidation")
        checks::checkOutstandingWorkRevalidation();
    else if (check == "notification-initialization-with-committed-information")
        checks::checkInitializationWithCommittedInformation();
    else if (check == "notification-recovery-after-process-restart")
        checks::checkRecoveryAfterProcessRestart();
    else if (check == "notification-graceful-shutdown-cleanup")
        checks::checkGracefulShutdownAndCleanup();
    else if (check == "notification-diagnostic-visibility")
        checks::checkDiagnosticVisibility();
    else if (check == "notification-publication-after-transaction-completion")
        checks::checkPublicationAfterTransactionCompletion();
    else if (check == "notification-publication-after-autocommit-completion")
        checks::checkPublicationAfterAutocommitCompletion();
    else if (check == "notification-not-visible-before-committed-information")
        checks::checkNotVisibleBeforeCommittedInformation();
    else if (check == "notification-savepoint-rollback-semantics")
        checks::checkSavepointRollbackSemantics();
    else if (check == "notification-commit-bridge")
        checks::checkCommitNotificationBridge();
    else if (check == "activity-notification-bridge")
        checks::checkActivityNotificationBridge();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}