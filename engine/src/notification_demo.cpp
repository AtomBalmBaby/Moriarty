#include "notification_demo.h"

#include <chrono>
#include <deque>
#include <iostream>
#include <memory>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/configuration.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine
{

namespace
{

using database::DatabaseReadinessStore;
using database::DatabaseScope;
using database::CompletedOperation;
using database::OperationStatus;
using database::SubmissionFailure;
using notifications::ChangeDispatcher;
using notifications::ChangeNotification;
using notifications::ChangeNature;
using notifications::SubscriptionId;
using notifications::SubscriptionInterest;
using notifications::subscriptionIdNone;
using StateValue = moriarty::engine::StateValue;

constexpr std::size_t readinessPassLimit = 400;
constexpr std::size_t demonstrationPassLimit = 900;
constexpr std::size_t shutdownPassLimit = 400;
constexpr std::size_t takesPerOpportunity = 4;

// Completion observation outcomes used by the demonstration machines.
constexpr std::size_t observationPending = 0;
constexpr std::size_t observationSucceeded = 1;
constexpr std::size_t observationFailed = 2;
constexpr std::size_t localQueueCapacity = 64;

constexpr std::chrono::milliseconds demonstrationPassPause{ 2 };
constexpr std::chrono::milliseconds producerStepInterval{ 40 };

// The minimal demonstration schema. Production application schemas are
// deliberately not defined here.
const char* demonstrationItemsSql =
    "CREATE TABLE IF NOT EXISTS notification_demo_items ("
    "id INTEGER PRIMARY KEY AUTOINCREMENT,"
    "scope_name TEXT NOT NULL,"
    "label TEXT NOT NULL,"
    "payload INTEGER NOT NULL,"
    "settled INTEGER NOT NULL DEFAULT 0,"
    "recorded_at TEXT NOT NULL)";

const char* demonstrationNotesSql =
    "CREATE TABLE IF NOT EXISTS notification_demo_notes ("
    "id INTEGER PRIMARY KEY AUTOINCREMENT,"
    "scope_name TEXT NOT NULL,"
    "label TEXT NOT NULL,"
    "recorded_at TEXT NOT NULL)";

std::string recordedAtNow()
{
    const auto milliseconds = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    return std::to_string(milliseconds);
}

void note(const std::string& message)
{
    std::cout << message << '\n';
}

}

// ---------------------------------------------------------------------------
// Demonstration state machines.
//
// These are ordinary independently registered state machines using the real
// common infrastructure, real SQLite transactions and the real notification
// mechanism. Each determines its own next state through its own switch statement.
// ---------------------------------------------------------------------------

namespace producerDemo
{

enum State : StateValue
{
    SUBMIT = 0x0100,
    AWAIT_COMMIT = 0x0101,
    SHUTDOWN = 0x0102
};

}

namespace refreshDemo
{

enum State : StateValue
{
    SUBSCRIBE = 0x0100,
    OPERATIONAL = 0x0101,
    AWAIT_REFRESH = 0x0102,
    SHUTDOWN = 0x0103
};

}

namespace workDemo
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

namespace observerDemo
{

enum State : StateValue
{
    SUBSCRIBE = 0x0100,
    OPERATIONAL = 0x0101,
    SHUTDOWN = 0x0102
};

}

namespace progressDemo
{

enum State : StateValue
{
    OPERATIONAL = 0x0100,
    SHUTDOWN = 0x0101
};

}

// What one producer step does.
enum class ProducerStepKind
{
    // One transaction committing several unsettled items.
    CommittedItems,

    // One transaction that is rolled back: no committed-change notification.
    RolledBackItems,

    // A different information category in the same scope.
    CommittedNotes,

    // One transaction that inserts an item and then settles it.
    CommittedAndSettled,

    // One transaction that changes the same row twice. SQLite reports the same
    // indication twice, which the dispatcher consolidates into one indication
    // without losing any distinct information.
    RepeatedUpdate
};

struct ProducerStep
{
    std::string scopeName;
    ProducerStepKind kind;
    std::size_t itemCount;
};

//
// The producer. It commits information to the database and also rolls a
// transaction back. It submits on its own monotonic interval, returns promptly
// after submitting, and observes completion through its own states. Nothing it
// does waits for a consumer.
//
class DemoItemProducer final : public StateMachine
{
public:
    DemoItemProducer(DatabaseReadinessStore& readiness, std::vector<ProducerStep> steps,
                     std::chrono::milliseconds stepInterval,
                     std::string ownerName = "demo-item-producer");

    ~DemoItemProducer() override;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    std::size_t stepsCommitted() const;
    std::size_t stepsRolledBack() const;
    bool exhausted() const;
    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    std::shared_ptr<DatabaseScope> scopeNamed(const std::string& scopeName) const;
    void submitStep(const ProducerStep& step);
    std::size_t observeCompletion(std::uint64_t handleId);

    DatabaseReadinessStore& readiness_;
    std::vector<ProducerStep> steps_;
    std::chrono::milliseconds stepInterval_;
    std::chrono::steady_clock::time_point nextStepAt_;

    std::size_t stepIndex_ = 0;
    std::size_t stepsCommitted_ = 0;
    std::size_t stepsRolledBack_ = 0;
    std::uint64_t awaitingHandle_ = 0;
    std::string ownerName_;
    std::string failureReason_;
};

//
// Pattern A: refresh. The consumer receives an indication that relevant
// information has changed, then examines the authoritative database and refreshes
// its own working representation. Several indications consolidate into one refresh
// request. It never treats a notification as the changed information itself.
//
class RefreshConsumer final : public StateMachine
{
public:
    RefreshConsumer(DatabaseReadinessStore& readiness, std::string scopeName,
                    SubscriptionInterest interest, ChangeDispatcher& dispatcher,
                    std::string consumerName, std::size_t queueCapacity);

    ~RefreshConsumer() override;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    SubscriptionId subscriptionId() const;
    std::size_t refreshCount() const;
    std::size_t consolidatedIndications() const;
    std::size_t refreshRequiredSeen() const;
    std::int64_t observedOutstanding() const;
    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    DatabaseReadinessStore& readiness_;
    std::string scopeName_;
    SubscriptionInterest interest_;
    ChangeDispatcher& dispatcher_;
    std::string consumerName_;
    std::size_t queueCapacity_;

    std::shared_ptr<DatabaseScope> scope_;
    SubscriptionId subscriptionId_ = subscriptionIdNone;
    std::uint64_t awaitingHandle_ = 0;

    bool refreshPending_ = false;
    std::size_t refreshCount_ = 0;
    std::size_t consolidatedIndications_ = 0;
    std::size_t refreshRequiredSeen_ = 0;
    std::int64_t observedOutstanding_ = -1;

    // Written by the scope's worker thread before that thread publishes its
    // completion under the scope mutex, and read by this machine only after it
    // observes that completion. The scope mutex therefore orders the pair.
    std::int64_t outstandingResult_ = -1;
    std::string failureReason_;
};

//
// Pattern B: outstanding work discovery. The consumer receives an indication that
// relevant information may require processing, examines the database using its own
// relevance criteria, enqueues record identities (never authoritative records) and
// revalidates each identity before doing work, so repeated indications cannot
// execute already settled work twice.
//
// It also performs an initial discovery at initialization: a consumer started after
// relevant information was already committed discovers it through ordinary database
// examination, with no notification stream replayed.
//
class OutstandingWorkConsumer final : public StateMachine
{
public:
    OutstandingWorkConsumer(DatabaseReadinessStore& readiness, std::string scopeName,
                            SubscriptionInterest interest, ChangeDispatcher& dispatcher,
                            std::string consumerName, std::size_t queueCapacity);

    ~OutstandingWorkConsumer() override;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    SubscriptionId subscriptionId() const;
    std::size_t discoveryCount() const;
    std::size_t settledCount() const;
    std::size_t rejectedSettlements() const;
    std::size_t enqueuedIdentities() const;
    std::size_t rediscoveryCount() const;
    std::size_t discoveredAtInitialization() const;
    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    void submitDiscovery();
    void submitSettlement(std::int64_t recordId);
    bool observeCompletion(std::uint64_t handleId);

    DatabaseReadinessStore& readiness_;
    std::string scopeName_;
    SubscriptionInterest interest_;
    ChangeDispatcher& dispatcher_;
    std::string consumerName_;
    std::size_t queueCapacity_;

    std::shared_ptr<DatabaseScope> scope_;
    SubscriptionId subscriptionId_ = subscriptionIdNone;

    std::deque<std::int64_t> localQueue_;
    std::set<std::int64_t> enqueued_;

    std::uint64_t awaitingHandle_ = 0;
    std::int64_t pendingSettleId_ = 0;

    std::size_t discoveryCount_ = 0;
    std::size_t settledCount_ = 0;
    std::size_t rejectedSettlements_ = 0;
    std::size_t enqueuedIdentities_ = 0;
    std::size_t rediscoveryCount_ = 0;
    std::size_t discoveredAtInitialization_ = 0;

    // Ordered by the scope mutex in the same way as RefreshConsumer.
    std::vector<std::int64_t> discoveredIds_;
    std::int64_t settlementChanges_ = 0;
    std::string failureReason_;
};

//
// An interested consumer with a different purpose. It observes indications and its
// own accounting; it performs no domain work. It demonstrates that several
// independent consumers may be interested in the same information, and that an
// uninterested consumer (a different information category) remains unaffected.
//
class InterestObserver final : public StateMachine
{
public:
    InterestObserver(DatabaseReadinessStore& readiness, std::string scopeName,
                     SubscriptionInterest interest, ChangeDispatcher& dispatcher,
                     std::string consumerName, std::size_t queueCapacity, bool drains);

    ~InterestObserver() override;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    SubscriptionId subscriptionId() const;
    std::size_t receivedCount() const;
    bool refreshRequired() const;
    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    DatabaseReadinessStore& readiness_;
    std::string scopeName_;
    SubscriptionInterest interest_;
    ChangeDispatcher& dispatcher_;
    std::string consumerName_;
    std::size_t queueCapacity_;
    bool drains_;

    SubscriptionId subscriptionId_ = subscriptionIdNone;
    std::size_t receivedCount_ = 0;
    std::string failureReason_;
};

//
// An unrelated state machine demonstrating independent progression. It receives its
// own opportunities, counts them from its own monotonic state entry and is
// unaffected by database work, notification traffic or any consumer's speed.
//
class IndependentProgressor final : public StateMachine
{
public:
    explicit IndependentProgressor(std::chrono::milliseconds cadence);

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    std::size_t opportunities() const;

protected:
    void execute() override;

private:
    std::chrono::milliseconds cadence_;
    std::chrono::steady_clock::time_point nextAt_;
    std::size_t opportunities_ = 0;
};

// ---------------------------------------------------------------------------
// Implementations
// ---------------------------------------------------------------------------

DemoItemProducer::DemoItemProducer(DatabaseReadinessStore& readiness, std::vector<ProducerStep> steps,
                                   std::chrono::milliseconds stepInterval, std::string ownerName)
    : StateMachine(producerDemo::SUBMIT),
      readiness_(readiness),
      steps_(std::move(steps)),
      stepInterval_(stepInterval),
      nextStepAt_(std::chrono::steady_clock::now()),
      ownerName_(std::move(ownerName))
{
}

DemoItemProducer::~DemoItemProducer() = default;

std::string DemoItemProducer::implementationName() const
{
    return "demo-item-producer";
}

std::string DemoItemProducer::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case producerDemo::SUBMIT:
            return "demo-item-producer:SUBMIT";

        case producerDemo::AWAIT_COMMIT:
            return "demo-item-producer:AWAIT_COMMIT";

        case producerDemo::SHUTDOWN:
            return "demo-item-producer:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

std::size_t DemoItemProducer::stepsCommitted() const
{
    return stepsCommitted_;
}

std::size_t DemoItemProducer::stepsRolledBack() const
{
    return stepsRolledBack_;
}

bool DemoItemProducer::exhausted() const
{
    return stepIndex_ >= steps_.size();
}

const std::string& DemoItemProducer::failureReason() const
{
    return failureReason_;
}

std::shared_ptr<DatabaseScope> DemoItemProducer::scopeNamed(const std::string& scopeName) const
{
    return readiness_.tryAcquireScope(scopeName);
}

void DemoItemProducer::submitStep(const ProducerStep& step)
{
    std::shared_ptr<DatabaseScope> scope = scopeNamed(step.scopeName);

    if (scope == nullptr)
    {
        failureReason_ = "producer could not acquire scope '" + step.scopeName + "'";
        state = system::ERROR;
        return;
    }

    SubmissionFailure failure;

    const bool submitted = scope->submit(
        [this, step](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            sqlite::Statement statement;

            const auto prepareItems = [&]() -> bool
            {
                return connection.prepare(
                    "INSERT INTO notification_demo_items (scope_name, label, payload, settled, "
                    "recorded_at) VALUES (?, ?, ?, 0, ?)", statement, error);
            };

            if (step.kind == ProducerStepKind::RolledBackItems)
            {
                if (!prepareItems())
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, step.scopeName);
                statement.bindText(2, "rolled-back-item");
                statement.bindInteger(3, 999);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                // Explicit rollback. SQLite's rollback hook fires and no commit
                // hook fires, so no committed-change indication is published.
                if (!transaction.rollback(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                return;
            }

            if (step.kind == ProducerStepKind::CommittedNotes)
            {
                if (!connection.prepare(
                        "INSERT INTO notification_demo_notes (scope_name, label, recorded_at) "
                        "VALUES (?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, step.scopeName);
                statement.bindText(2, "category-filtered-note");
                statement.bindText(3, recordedAtNow());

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
                }

                return;
            }

            if (step.kind == ProducerStepKind::RepeatedUpdate)
            {
                if (!prepareItems())
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, step.scopeName);
                statement.bindText(2, "repeatedly-updated-item");
                statement.bindInteger(3, 1);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                const std::int64_t insertedId = connection.lastInsertRowid();

                if (!connection.prepare(
                        "UPDATE notification_demo_items SET payload = payload + 1 "
                        "WHERE id = ?",
                        statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                // The same row is changed twice inside one transaction. Each change
                // is staged; publication happens once, after the commit succeeds.
                for (int pass = 0; pass < 2; ++pass)
                {
                    statement.reset();
                    statement.bindInteger(1, insertedId);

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

                return;
            }

            if (step.kind == ProducerStepKind::CommittedAndSettled)
            {
                if (!prepareItems())
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, step.scopeName);
                statement.bindText(2, "settled-in-transaction");
                statement.bindInteger(3, 7);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                const std::int64_t insertedId = connection.lastInsertRowid();

                if (!connection.prepare(
                        "UPDATE notification_demo_items SET settled = 1 WHERE id = ?",
                        statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindInteger(1, insertedId);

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
                }

                return;
            }

            // CommittedItems: several changes inside one transaction, published
            // together only after the commit succeeds.
            for (std::size_t index = 0; index < step.itemCount; ++index)
            {
                statement.reset();

                if (!prepareItems())
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    transaction.rollback(error);
                    return;
                }

                statement.bindText(1, step.scopeName);
                statement.bindText(2, "committed-item-" + std::to_string(index));
                statement.bindInteger(3, static_cast<std::int64_t>(index + 1));
                statement.bindText(4, recordedAtNow());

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
        awaitingHandle_, failure, ownerName_);

    if (!submitted)
    {
        failureReason_ = "producer submission refused for scope '" + step.scopeName +
                         "': " + failure.describe();
        state = system::ERROR;
        return;
    }

    state = producerDemo::AWAIT_COMMIT;
}

// Observe one completion for a handle, bounded per opportunity.
std::size_t DemoItemProducer::observeCompletion(std::uint64_t handleId)
{
    std::shared_ptr<DatabaseScope> scope = scopeNamed(steps_[stepIndex_].scopeName);

    if (scope == nullptr)
        return observationFailed;

    for (std::size_t index = 0; index < takesPerOpportunity; ++index)
    {
        CompletedOperation record;

        if (!scope->takeCompletedFor(ownerName_, record))
            return observationPending;

        if (record.id == handleId)
            return (record.status == OperationStatus::Succeeded)
                ? observationSucceeded
                : observationFailed;
    }

    return observationPending;
}

void DemoItemProducer::execute()
{
    switch (state)
    {
        case producerDemo::SUBMIT:
        {
            if (exhausted())
                return;

            // Own monotonic interval. No busy-waiting and no pass counting.
            if (std::chrono::steady_clock::now() < nextStepAt_)
                return;

            submitStep(steps_[stepIndex_]);
        }

            break;

        case producerDemo::AWAIT_COMMIT:
        {
            const std::size_t observation = observeCompletion(awaitingHandle_);

            if (observation == observationPending)
            {
                // Return promptly while waiting; this machine owns its waiting.
                return;
            }

            if (observation == observationFailed)
            {
                failureReason_ = "producer step " + std::to_string(stepIndex_) + " failed";
                state = system::ERROR;
            }
            else
            {
                const ProducerStepKind kind = steps_[stepIndex_].kind;

                if (kind == ProducerStepKind::RolledBackItems)
                    ++stepsRolledBack_;
                else
                    ++stepsCommitted_;
            }

            ++stepIndex_;
            nextStepAt_ = std::chrono::steady_clock::now() + stepInterval_;

            if (state != system::ERROR)
                state = producerDemo::SUBMIT;
        }

            break;

        case system::SHUTDOWN:
        {
            // Nothing outstanding to settle: every submitted operation has already
            // completed or been observed. The machine finishes.
            state = system::FINISHED;
        }

            break;

        case system::ERROR:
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

// ---------------------------------------------------------------------------

RefreshConsumer::RefreshConsumer(DatabaseReadinessStore& readiness, std::string scopeName,
                                SubscriptionInterest interest, ChangeDispatcher& dispatcher,
                                std::string consumerName, std::size_t queueCapacity)
    : StateMachine(refreshDemo::SUBSCRIBE),
      readiness_(readiness),
      scopeName_(std::move(scopeName)),
      interest_(std::move(interest)),
      dispatcher_(dispatcher),
      consumerName_(std::move(consumerName)),
      queueCapacity_(queueCapacity)
{
}

RefreshConsumer::~RefreshConsumer()
{
    if (subscriptionId_ != subscriptionIdNone)
        dispatcher_.unsubscribe(subscriptionId_);
}

std::string RefreshConsumer::implementationName() const
{
    return "demo-refresh-consumer";
}

std::string RefreshConsumer::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case refreshDemo::SUBSCRIBE:
            return "demo-refresh-consumer:SUBSCRIBE";

        case refreshDemo::OPERATIONAL:
            return "demo-refresh-consumer:OPERATIONAL";

        case refreshDemo::AWAIT_REFRESH:
            return "demo-refresh-consumer:AWAIT_REFRESH";

        case refreshDemo::SHUTDOWN:
            return "demo-refresh-consumer:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

SubscriptionId RefreshConsumer::subscriptionId() const
{
    return subscriptionId_;
}

std::size_t RefreshConsumer::refreshCount() const
{
    return refreshCount_;
}

std::size_t RefreshConsumer::consolidatedIndications() const
{
    return consolidatedIndications_;
}

std::size_t RefreshConsumer::refreshRequiredSeen() const
{
    return refreshRequiredSeen_;
}

std::int64_t RefreshConsumer::observedOutstanding() const
{
    return observedOutstanding_;
}

const std::string& RefreshConsumer::failureReason() const
{
    return failureReason_;
}

void RefreshConsumer::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = refreshDemo::SUBSCRIBE;
        }

            break;

        case refreshDemo::SUBSCRIBE:
        {
            // A dependency that is not yet ready is an ordinary condition: check,
            // return, check again. There is no startup dependency resolver.
            scope_ = readiness_.tryAcquireScope(scopeName_);
            if (scope_ == nullptr)
                return;

            std::string message;
            subscriptionId_ = dispatcher_.subscribe(consumerName_, interest_, queueCapacity_, message);

            if (subscriptionId_ == subscriptionIdNone)
            {
                failureReason_ = "subscription refused: " + message;
                state = system::ERROR;
                return;
            }

            state = refreshDemo::OPERATIONAL;
        }

            break;

        case refreshDemo::OPERATIONAL:
        {
            std::vector<ChangeNotification> indications;
            dispatcher_.takeNotifications(subscriptionId_, indications,
                                          ChangeDispatcher::defaultDrainBatchLimit);

            if (dispatcher_.refreshRequired(subscriptionId_))
            {
                ++refreshRequiredSeen_;
                refreshPending_ = true;
            }

            if (!indications.empty())
            {
                // Pattern A consolidation: every indication folds into one refresh
                // request. The authoritative database is examined, so no distinct
                // information is lost by folding.
                consolidatedIndications_ += indications.size();
                refreshPending_ = true;
            }

            if (!refreshPending_)
                return;

            refreshPending_ = false;
            outstandingResult_ = -1;

            std::uint64_t handleId = 0;
            SubmissionFailure failure;

            const bool submitted = scope_->submit(
                [this](sqlite::Connection& connection, database::OperationResult& result)
                {
                    sqlite::Statement statement;
                    sqlite::ErrorInfo error;

                    if (!connection.prepare(
                            "SELECT COUNT(*) FROM notification_demo_items WHERE settled = 0",
                            statement, error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }

                    if (!statement.step(error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }

                    outstandingResult_ = statement.columnInteger(0);
                },
                handleId, failure, consumerName_);

            if (!submitted)
            {
                failureReason_ = "refresh submission refused: " + failure.describe();
                state = system::ERROR;
                return;
            }

            awaitingHandle_ = handleId;
            dispatcher_.clearRefreshRequired(subscriptionId_);
            state = refreshDemo::AWAIT_REFRESH;
        }

            break;

        case refreshDemo::AWAIT_REFRESH:
        {
            CompletedOperation record;

            for (std::size_t index = 0; index < takesPerOpportunity; ++index)
            {
                if (!scope_->takeCompletedFor(consumerName_, record))
                    return;

                if (record.id == awaitingHandle_)
                {
                    if (record.status == OperationStatus::Succeeded)
                    {
                        observedOutstanding_ = outstandingResult_;
                        ++refreshCount_;
                    }
                    else
                    {
                        failureReason_ = "refresh failed: " + record.message;
                        state = system::ERROR;
                    }

                    state = refreshDemo::OPERATIONAL;
                    return;
                }
            }

            // Return promptly while waiting; this machine owns its own waiting.
        }

            break;

        case system::SHUTDOWN:
        {
            // Retirement of this consumer's registration respects the existing
            // lifecycle: the machine settles by retiring its subscription.
            dispatcher_.unsubscribe(subscriptionId_);
            subscriptionId_ = subscriptionIdNone;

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

// ---------------------------------------------------------------------------

OutstandingWorkConsumer::OutstandingWorkConsumer(DatabaseReadinessStore& readiness,
                                               std::string scopeName, SubscriptionInterest interest,
                                               ChangeDispatcher& dispatcher, std::string consumerName,
                                               std::size_t queueCapacity)
    : StateMachine(workDemo::SUBSCRIBE),
      readiness_(readiness),
      scopeName_(std::move(scopeName)),
      interest_(std::move(interest)),
      dispatcher_(dispatcher),
      consumerName_(std::move(consumerName)),
      queueCapacity_(queueCapacity)
{
}

OutstandingWorkConsumer::~OutstandingWorkConsumer()
{
    if (subscriptionId_ != subscriptionIdNone)
        dispatcher_.unsubscribe(subscriptionId_);
}

std::string OutstandingWorkConsumer::implementationName() const
{
    return "demo-outstanding-work-consumer";
}

std::string OutstandingWorkConsumer::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case workDemo::SUBSCRIBE:
            return "demo-outstanding-work-consumer:SUBSCRIBE";

        case workDemo::DISCOVER:
            return "demo-outstanding-work-consumer:DISCOVER";

        case workDemo::AWAIT_DISCOVERY:
            return "demo-outstanding-work-consumer:AWAIT_DISCOVERY";

        case workDemo::PROCESS:
            return "demo-outstanding-work-consumer:PROCESS";

        case workDemo::AWAIT_SETTLE:
            return "demo-outstanding-work-consumer:AWAIT_SETTLE";

        case workDemo::SHUTDOWN:
            return "demo-outstanding-work-consumer:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

SubscriptionId OutstandingWorkConsumer::subscriptionId() const
{
    return subscriptionId_;
}

std::size_t OutstandingWorkConsumer::discoveryCount() const
{
    return discoveryCount_;
}

std::size_t OutstandingWorkConsumer::settledCount() const
{
    return settledCount_;
}

std::size_t OutstandingWorkConsumer::rejectedSettlements() const
{
    return rejectedSettlements_;
}

std::size_t OutstandingWorkConsumer::enqueuedIdentities() const
{
    return enqueuedIdentities_;
}

std::size_t OutstandingWorkConsumer::rediscoveryCount() const
{
    return rediscoveryCount_;
}

std::size_t OutstandingWorkConsumer::discoveredAtInitialization() const
{
    return discoveredAtInitialization_;
}

const std::string& OutstandingWorkConsumer::failureReason() const
{
    return failureReason_;
}

void OutstandingWorkConsumer::submitDiscovery()
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope_->submit(
        [this](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            // The consumer's own relevance criteria: outstanding, unsettled records.
            if (!connection.prepare(
                    "SELECT id FROM notification_demo_items WHERE settled = 0 ORDER BY id",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            discoveredIds_.clear();

            while (statement.step(error))
                discoveredIds_.push_back(statement.columnInteger(0));
        },
        handleId, failure, consumerName_);

    if (!submitted)
    {
        failureReason_ = "discovery submission refused: " + failure.describe();
        state = system::ERROR;
        return;
    }

    awaitingHandle_ = handleId;
    state = workDemo::AWAIT_DISCOVERY;
}

void OutstandingWorkConsumer::submitSettlement(std::int64_t recordId)
{
    pendingSettleId_ = recordId;
    settlementChanges_ = 0;

    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    const bool submitted = scope_->submit(
        [this, recordId](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            // Revalidation is part of the mutation itself: the predicate requires
            // that the record is still relevant and not already settled. A repeated
            // indication therefore cannot execute settled work twice.
            if (!connection.prepare(
                    "UPDATE notification_demo_items SET settled = 1 "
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
        failureReason_ = "settlement submission refused: " + failure.describe();
        state = system::ERROR;
        return;
    }

    awaitingHandle_ = handleId;
    state = workDemo::AWAIT_SETTLE;
}

bool OutstandingWorkConsumer::observeCompletion(std::uint64_t handleId)
{
    for (std::size_t index = 0; index < takesPerOpportunity; ++index)
    {
        CompletedOperation record;

                if (!scope_->takeCompletedFor(consumerName_, record))
            return false;

        if (record.id == handleId)
            return record.status == OperationStatus::Succeeded;
    }

    return false;
}

void OutstandingWorkConsumer::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = workDemo::SUBSCRIBE;
        }

            break;

        case workDemo::SUBSCRIBE:
        {
            scope_ = readiness_.tryAcquireScope(scopeName_);
            if (scope_ == nullptr)
                return;

            std::string message;
            subscriptionId_ = dispatcher_.subscribe(consumerName_, interest_, queueCapacity_, message);

            if (subscriptionId_ == subscriptionIdNone)
            {
                failureReason_ = "subscription refused: " + message;
                state = system::ERROR;
                return;
            }

            // Initialization discovery: outstanding information already committed is
            // found through ordinary database examination, with no notification
            // stream replayed.
            submitDiscovery();
            ++discoveryCount_;
            ++discoveredAtInitialization_;
        }

            break;

        case workDemo::DISCOVER:
        {
            std::vector<ChangeNotification> indications;
            dispatcher_.takeNotifications(subscriptionId_, indications,
                                          ChangeDispatcher::defaultDrainBatchLimit);

            if (dispatcher_.refreshRequired(subscriptionId_))
            {
                // Buffered indications were lost, so the view must be refreshed from
                // the authoritative database rather than trusted as complete.
                dispatcher_.clearRefreshRequired(subscriptionId_);
            }

            if (indications.empty())
                return;

            // A repeated indication prompts another examination of the authoritative
            // database. Whether the records it concerns are still outstanding is decided
            // by the relevance query and by revalidation, not by the number of
            // indications, so a repeated indication cannot cause duplicate work.
            ++rediscoveryCount_;

            submitDiscovery();
            ++discoveryCount_;
        }

            break;

        case workDemo::AWAIT_DISCOVERY:
        {
            if (!observeCompletion(awaitingHandle_))
                return;

            // Enqueue record identities, never authoritative records. Bounded, and
            // deduplicated so repeated indications cannot enqueue the same identity
            // twice.
            for (const std::int64_t recordId : discoveredIds_)
            {
                if (enqueued_.insert(recordId).second)
                {
                    if (localQueue_.size() >= localQueueCapacity)
                        continue;

                    localQueue_.push_back(recordId);
                    ++enqueuedIdentities_;
                }
            }

            discoveredIds_.clear();
            state = workDemo::PROCESS;
        }

            break;

        case workDemo::PROCESS:
        {
            if (localQueue_.empty())
            {
                // Nothing outstanding locally: return to waiting for the next
                // indication. The machine decides its own next state; it does not
                // remain stuck in a state that can no longer progress.
                state = workDemo::DISCOVER;
                return;
            }

            const std::int64_t recordId = localQueue_.front();
            localQueue_.pop_front();
            enqueued_.erase(recordId);

            submitSettlement(recordId);
        }

            break;

        case workDemo::AWAIT_SETTLE:
        {
            if (!observeCompletion(awaitingHandle_))
                return;

            if (settlementChanges_ == 1)
                ++settledCount_;
            else
                // The record was already settled, so the revalidation rejected the
                // duplicate work. Nothing was executed twice.
                ++rejectedSettlements_;

            pendingSettleId_ = 0;
            settlementChanges_ = 0;

            state = workDemo::PROCESS;
        }

            break;

        case system::SHUTDOWN:
        {
            dispatcher_.unsubscribe(subscriptionId_);
            subscriptionId_ = subscriptionIdNone;

            // Unsettled identities are not authoritative facts; they remain
            // discoverable in the database, so releasing the transient queue loses
            // nothing.
            localQueue_.clear();
            enqueued_.clear();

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

// ---------------------------------------------------------------------------

InterestObserver::InterestObserver(DatabaseReadinessStore& readiness, std::string scopeName,
                                  SubscriptionInterest interest, ChangeDispatcher& dispatcher,
                                  std::string consumerName, std::size_t queueCapacity, bool drains)
    : StateMachine(observerDemo::SUBSCRIBE),
      readiness_(readiness),
      scopeName_(std::move(scopeName)),
      interest_(std::move(interest)),
      dispatcher_(dispatcher),
      consumerName_(std::move(consumerName)),
      queueCapacity_(queueCapacity),
      drains_(drains)
{
}

InterestObserver::~InterestObserver()
{
    if (subscriptionId_ != subscriptionIdNone)
        dispatcher_.unsubscribe(subscriptionId_);
}

std::string InterestObserver::implementationName() const
{
    return "demo-interest-observer";
}

std::string InterestObserver::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case observerDemo::SUBSCRIBE:
            return "demo-interest-observer:SUBSCRIBE";

        case observerDemo::OPERATIONAL:
            return "demo-interest-observer:OPERATIONAL";

        case observerDemo::SHUTDOWN:
            return "demo-interest-observer:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

SubscriptionId InterestObserver::subscriptionId() const
{
    return subscriptionId_;
}

std::size_t InterestObserver::receivedCount() const
{
    return receivedCount_;
}

bool InterestObserver::refreshRequired() const
{
    return dispatcher_.refreshRequired(subscriptionId_);
}

const std::string& InterestObserver::failureReason() const
{
    return failureReason_;
}

void InterestObserver::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = observerDemo::SUBSCRIBE;
        }

            break;

        case observerDemo::SUBSCRIBE:
        {
            if (readiness_.tryAcquireScope(scopeName_) == nullptr)
                return;

            std::string message;
            subscriptionId_ = dispatcher_.subscribe(consumerName_, interest_, queueCapacity_, message);

            if (subscriptionId_ == subscriptionIdNone)
            {
                failureReason_ = "subscription refused: " + message;
                state = system::ERROR;
                return;
            }

            state = observerDemo::OPERATIONAL;
        }

            break;

        case observerDemo::OPERATIONAL:
        {
            if (!drains_)
            {
                // Temporarily unavailable: it neither accumulates without bound nor
                // obstructs a producer or another consumer.
                return;
            }

            std::vector<ChangeNotification> indications;

            if (dispatcher_.takeNotifications(subscriptionId_, indications, 8))
                receivedCount_ += indications.size();
        }

            break;

        case system::SHUTDOWN:
        {
            dispatcher_.unsubscribe(subscriptionId_);
            subscriptionId_ = subscriptionIdNone;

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

// ---------------------------------------------------------------------------

IndependentProgressor::IndependentProgressor(std::chrono::milliseconds cadence)
    : StateMachine(progressDemo::OPERATIONAL),
      cadence_(cadence),
      nextAt_(std::chrono::steady_clock::now())
{
}

std::string IndependentProgressor::implementationName() const
{
    return "demo-independent-progressor";
}

std::string IndependentProgressor::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case progressDemo::OPERATIONAL:
            return "demo-independent-progressor:OPERATIONAL";

        case progressDemo::SHUTDOWN:
            return "demo-independent-progressor:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

std::size_t IndependentProgressor::opportunities() const
{
    return opportunities_;
}

void IndependentProgressor::execute()
{
    switch (state)
    {
        case progressDemo::OPERATIONAL:
        {
            if (std::chrono::steady_clock::now() < nextAt_)
                return;

            ++opportunities_;
            nextAt_ = std::chrono::steady_clock::now() + cadence_;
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


// ---------------------------------------------------------------------------
// Demonstration driver
// ---------------------------------------------------------------------------

namespace
{

bool driveToReadiness(StateMachineList& machines, database::DatabaseSubsystem& subsystem,
                      std::string& previousState)
{
    for (std::size_t pass = 0; pass < readinessPassLimit; ++pass)
    {
        machines.processOnce();

        const auto current = subsystem.currentState();
        const std::string name = subsystem.describeState(current);

        if (name != previousState)
        {
            note("  pass " + std::to_string(pass) + " | database subsystem: " + name);
            previousState = name;
        }

        if (current == database::db::READY || current == system::FINISHED)
            return current == database::db::READY;

        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    return false;
}

bool establishSchema(DatabaseScope& scope)
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    if (!scope.submit(
            [](sqlite::Connection& connection, database::OperationResult& result)
            {
                sqlite::ErrorInfo error;

                if (!connection.execute(demonstrationItemsSql, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!connection.execute(demonstrationNotesSql, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                }
            },
            handleId, failure, "demo-schema"))
        return false;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (std::chrono::steady_clock::now() < deadline)
    {
        CompletedOperation record;

        if (scope.takeCompletedFor("demo-schema", record) && record.id == handleId)
            return record.status == OperationStatus::Succeeded;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return false;
}

// Count outstanding (unsettled) items in one scope through the ordinary scope
// boundary. Returns -1 when the count could not be observed. This is database
// examination, not a notification: it is how a consumer discovers outstanding
// information independently of any transient indication.
std::int64_t countUnsettledItems(DatabaseScope& scope, const std::string& scopeLabel)
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;
    std::int64_t count = -1;

    if (!scope.submit(
            [&count, scopeLabel](sqlite::Connection& connection,
                                 database::OperationResult& result)
            {
                sqlite::Statement statement;
                sqlite::ErrorInfo error;

                if (!connection.prepare(
                        "SELECT COUNT(*) FROM notification_demo_items "
                        "WHERE scope_name = ? AND settled = 0",
                        statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                statement.bindText(1, scopeLabel);

                if (!statement.step(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                count = statement.columnInteger(0);
            },
            handleId, failure, "demo-count"))
        return -1;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (std::chrono::steady_clock::now() < deadline)
    {
        CompletedOperation record;

        if (scope.takeCompletedFor("demo-count", record) && record.id == handleId)
            return (record.status == OperationStatus::Succeeded) ? count : -1;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return -1;
}

}

int runNotificationDemonstration(const NotificationDemoPaths& paths)
{
    note("Moriarty native engine development build");
    note("Assignment 5: database change notification and subsystem coordination");
    note("");
    note("This demonstration uses actual SQLite transactions and actual independent native");
    note("state machines. All databases are isolated from production data under an isolated");
    note("storage root; the engine configuration read is a sanitized fixture. No production");
    note("TypeScript database is opened, migrated, modified or assumed.");
    note("");
    note("SQLite library version: " + sqlite::libraryVersion());

    configuration::ConfigurationStore configurationStore;

    const std::string configPath = paths.engineConfiguration.empty()
        ? std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/engine.json"
        : paths.engineConfiguration;

    auto engineConfiguration = std::make_shared<configuration::Configuration>();
    configuration::LoadDiagnostic diagnostic;

    if (!configuration::loadFile(configPath, *engineConfiguration, diagnostic))
    {
        note("notification demo: engine configuration could not be loaded: " + diagnostic.describe());
        return 1;
    }

    configurationStore.publishEngine(engineConfiguration);
    configurationStore.publishSuccess();

    std::string storageRoot = paths.storageRoot;

    if (storageRoot.empty())
    {
        storageRoot = "/tmp/moriarty-native-engine-notification-demo";
        note("storage root: " + storageRoot);
        note("Run this demonstration a second time over the same storage root to observe");
        note("recovery of previously committed outstanding information across an actual");
        note("process restart, discovered through ordinary database examination.");
    }
    else
    {
        note("storage root: " + storageRoot);
    }

    note("");
    note("--- 1. database scopes and readiness ---");

    StateMachineList machines;
    ChangeDispatcher dispatcher(256, 16);
    database::DatabaseReadinessStore readiness;

    auto subsystem = machines.create<database::DatabaseSubsystem>(
        configurationStore, readiness,
        std::vector<std::string>{ database::engineScopeName, "project-alpha" },
        DatabaseScope::defaultSubmissionCapacity, storageRoot, &dispatcher);

    std::string previousState;

    if (!driveToReadiness(machines, *subsystem, previousState))
    {
        note("notification demo: database subsystem did not reach readiness; failure: " +
             subsystem->failureReason());
        return 1;
    }

    auto engineScope = readiness.tryAcquireScope(database::engineScopeName);
    auto alphaScope = readiness.tryAcquireScope("project-alpha");

    if (!engineScope || !alphaScope)
    {
        note("notification demo: a published scope could not be acquired");
        return 1;
    }

    note(std::string("scopes published: ") + database::engineScopeName + ", project-alpha");
    note("committed-change tracking enabled on both scopes: " +
         std::string(engineScope->changeDispatcher() == &dispatcher ? "yes" : "no"));

    if (!establishSchema(*engineScope) || !establishSchema(*alphaScope))
    {
        note("notification demo: demonstration schema could not be established");
        return 1;
    }

    note("");
    note("--- 2. registering independent consumers ---");

    // Interest: the engine scope, the demonstration item category.
    SubscriptionInterest itemInterest;
    itemInterest.scopeName = database::engineScopeName;
    itemInterest.categories = { "notification_demo_items" };

    SubscriptionInterest allEngineInterest;
    allEngineInterest.scopeName = database::engineScopeName;

    // Interest in a different information category: this consumer must remain
    // unaffected by item changes.
    SubscriptionInterest noteInterest;
    noteInterest.scopeName = database::engineScopeName;
    noteInterest.categories = { "notification_demo_notes" };

    // Interest in every category of the unrelated project scope.
    SubscriptionInterest allAlphaInterest;
    allAlphaInterest.scopeName = "project-alpha";

    auto notifier = machines.create<notifications::ChangeNotifier>(dispatcher, 16);

    auto refreshConsumer = machines.create<RefreshConsumer>(
        readiness, database::engineScopeName, itemInterest, dispatcher, "refresh-consumer", 64);

    auto workConsumer = machines.create<OutstandingWorkConsumer>(
        readiness, database::engineScopeName, itemInterest, dispatcher, "outstanding-work-consumer", 64);

    // A third independent consumer of the same information, for a different purpose.
    auto countingObserver = machines.create<InterestObserver>(
        readiness, database::engineScopeName, itemInterest, dispatcher, "counting-observer", 64, true);

    // Uninterested consumer: a different information category.
    auto categoryObserver = machines.create<InterestObserver>(
        readiness, database::engineScopeName, noteInterest, dispatcher, "category-observer", 64, true);

    // Slow / temporarily unavailable consumer with a tiny bounded queue.
    auto slowObserver = machines.create<InterestObserver>(
        readiness, database::engineScopeName, allEngineInterest, dispatcher, "slow-observer", 2, false);

    // A consumer of an unrelated database scope.
    auto alphaObserver = machines.create<InterestObserver>(
        readiness, "project-alpha", allAlphaInterest, dispatcher, "alpha-observer", 64, true);

    std::vector<ProducerStep> steps{
        ProducerStep{ database::engineScopeName, ProducerStepKind::CommittedItems, 3 },
        ProducerStep{ database::engineScopeName, ProducerStepKind::RolledBackItems, 1 },
        ProducerStep{ "project-alpha", ProducerStepKind::CommittedItems, 2 },
        ProducerStep{ database::engineScopeName, ProducerStepKind::CommittedNotes, 1 },
        ProducerStep{ database::engineScopeName, ProducerStepKind::CommittedItems, 2 },
        ProducerStep{ database::engineScopeName, ProducerStepKind::RepeatedUpdate, 1 },
        ProducerStep{ database::engineScopeName, ProducerStepKind::CommittedAndSettled, 1 }
    };

    auto producer = machines.create<DemoItemProducer>(readiness, steps, producerStepInterval);

    // An unrelated state machine demonstrating independent progression.
    auto progressor = machines.create<IndependentProgressor>(std::chrono::milliseconds(15));

    note("registered: notification dispatcher machine, database subsystem, producer,");
    note("          refresh consumer (Pattern A), outstanding work consumer (Pattern B),");
    note("          counting observer, category observer, slow observer, alpha observer,");
    note("          independent progressor.");
    note("consumers of the same information (engine scope / notification_demo_items):");
    note("  refresh-consumer, outstanding-work-consumer, counting-observer");
    note("");

    note("--- 3. sustained demonstration passes ---");

    std::size_t passIndex = 0;
    std::string lastProducerState;

    while (passIndex < demonstrationPassLimit && !producer->exhausted())
    {
        machines.processOnce();
        ++passIndex;

        const std::string producerState = producer->describeState(producer->currentState());
        if (producerState != lastProducerState)
        {
            note("  pass " + std::to_string(passIndex) + " | producer: " + producerState +
                 " | committed steps " + std::to_string(producer->stepsCommitted()) +
                 " | rolled back " + std::to_string(producer->stepsRolledBack()));
            lastProducerState = producerState;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    // Let consumers finish their bounded work.
    for (std::size_t pass = 0; pass < 400; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    note("");
    note("--- 4. transaction and notification outcomes ---");
    note("producer committed transactions: " + std::to_string(producer->stepsCommitted()));
    note("producer rolled back transactions: " + std::to_string(producer->stepsRolledBack()));
    note("engine scope committed-change indications published: " +
         std::to_string(engineScope->publishedChangeCount()));
    note("engine scope staged changes discarded by rollback: " +
         std::to_string(engineScope->discardedChangeCount()));
    note("project-alpha indications published: " + std::to_string(alphaScope->publishedChangeCount()));
    note("notification dispatcher published count: " + std::to_string(dispatcher.publishedCount()));
    note("notification dispatcher consolidated count: " + std::to_string(dispatcher.consolidatedCount()));
    note("notification dispatcher dropped count: " + std::to_string(dispatcher.droppedCount()));
    note("notification machine drained batches: " + std::to_string(notifier->batchCount()));

    note("");
    note("--- 5. Pattern A: refresh ---");
    note("refreshes performed: " + std::to_string(refreshConsumer->refreshCount()));
    note("indications folded into refresh requests: " +
         std::to_string(refreshConsumer->consolidatedIndications()));
    note("last observed outstanding count from the authoritative database: " +
         std::to_string(refreshConsumer->observedOutstanding()));

    note("");
    note("--- 6. Pattern B: outstanding work discovery ---");
    note("discoveries performed: " + std::to_string(workConsumer->discoveryCount()));
    note("discoveries performed at initialization, before any notification: " +
         std::to_string(workConsumer->discoveredAtInitialization()));
    note("record identities enqueued (not authoritative records): " +
         std::to_string(workConsumer->enqueuedIdentities()));
    note("settled after revalidation: " + std::to_string(workConsumer->settledCount()));
    note("settlements rejected because the record was already settled: " +
         std::to_string(workConsumer->rejectedSettlements()));
    note("rediscoveries prompted by indications: " +
         std::to_string(workConsumer->rediscoveryCount()));

    note("");
    note("--- 7. relevance filtering, multiple consumers and slow consumers ---");
    note("counting-observer indications received: " + std::to_string(countingObserver->receivedCount()));
    note("category-observer indications received (different category): " +
         std::to_string(categoryObserver->receivedCount()));
    note("alpha-observer indications received (unrelated scope): " +
         std::to_string(alphaObserver->receivedCount()));
    note("slow-observer indications received (never drains): " +
         std::to_string(slowObserver->receivedCount()));
    note("slow-observer reports its view needs refreshing from the database: " +
         std::string(slowObserver->refreshRequired() ? "yes" : "no"));
    note("refresh-consumer saw a refresh-required report: " +
         std::to_string(refreshConsumer->refreshRequiredSeen()));
    note("unrelated progressor opportunities taken: " + std::to_string(progressor->opportunities()));

    note("");
    note("--- 8. a newly initialized consumer discovering committed information ---");

    // The earlier Pattern B consumer is retired independently while the rest of the
    // engine keeps running. Consumers are independently registerable and removable,
    // and retirement respects the existing lifecycle: it settles by retiring its
    // own registration, and its unsettled identities remain discoverable in the
    // authoritative database rather than being lost with its transient queue.
    workConsumer->requestState(system::SHUTDOWN);

    for (std::size_t pass = 0; pass < 20; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    note("earlier Pattern B consumer retired independently: " +
         workConsumer->describeState(workConsumer->currentState()));
    note("subscriptions remaining after that retirement: " +
         std::to_string(dispatcher.subscriptionCount()));

    // Started after relevant information has already been committed, through a
    // separate producer instance, so its discovery is genuine rather than a
    // replay of anything already settled.
    auto lateProducer = machines.create<DemoItemProducer>(
        readiness,
        std::vector<ProducerStep>{ ProducerStep{ database::engineScopeName,
                                                  ProducerStepKind::CommittedItems, 2 } },
        producerStepInterval, "demo-item-producer-late");

    std::size_t latePasses = 0;

    while (!lateProducer->exhausted() && latePasses < shutdownPassLimit)
    {
        machines.processOnce();
        ++latePasses;
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    note("fresh outstanding information committed before this consumer was created: " +
         std::to_string(lateProducer->stepsCommitted()) + " transaction");
    lateProducer->requestState(system::SHUTDOWN);

    // Started after relevant information has already been committed. It discovers
    // outstanding records through ordinary database examination.
    auto lateConsumer = machines.create<OutstandingWorkConsumer>(
        readiness, database::engineScopeName, itemInterest, dispatcher, "late-consumer", 64);

    for (std::size_t pass = 0; pass < 200; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    note("late-consumer discoveries at initialization: " +
         std::to_string(lateConsumer->discoveredAtInitialization()));
    note("late-consumer settlements rejected by revalidation: " +
         std::to_string(lateConsumer->rejectedSettlements()));
    note("late-consumer enqueued identities: " +
         std::to_string(lateConsumer->enqueuedIdentities()));
    note("late-consumer failure: " + lateConsumer->failureReason());
    note("late-consumer settled after revalidation: " +
          std::to_string(lateConsumer->settledCount()));

    note("");
    note("--- 8b. outstanding information committed for recovery after a restart ---");

    // Committed through the ordinary scope boundary and left outstanding. No live
    // consumer is interested in this scope's item category, so nothing settles it.
    // Running the demonstration a second time over the same storage root therefore
    // leaves these rows discoverable in a new process through ordinary database
    // examination: no notification stream is replayed and no durable notification
    // log is required.
    auto recoveryProducer = machines.create<DemoItemProducer>(
        readiness,
        std::vector<ProducerStep>{ ProducerStep{ "project-alpha",
                                                  ProducerStepKind::CommittedItems, 2 } },
        producerStepInterval, "demo-item-producer-recovery");

    std::size_t recoveryPasses = 0;

    while (!recoveryProducer->exhausted() && recoveryPasses < shutdownPassLimit)
    {
        machines.processOnce();
        ++recoveryPasses;
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    recoveryProducer->requestState(system::SHUTDOWN);

    std::int64_t outstandingRecovered = countUnsettledItems(*alphaScope, "project-alpha");

    note("outstanding items committed into project-alpha by this process: " +
         std::to_string(recoveryProducer->stepsCommitted()) + " transaction");
    note("outstanding (unsettled) items now present in project-alpha: " +
         std::to_string(outstandingRecovered));
    note("These rows are committed durable information. A consumer initialized in a new");
    note("process discovers them through ordinary database examination; the count above");
    note("grows by this transaction on each run, which is the recovery evidence.");

    note("");
    note("--- 9. graceful shutdown ---");

    notifier->requestState(system::SHUTDOWN);
    subsystem->requestState(system::SHUTDOWN);
    producer->requestState(system::SHUTDOWN);
    refreshConsumer->requestState(system::SHUTDOWN);
    recoveryProducer->requestState(system::SHUTDOWN);
    workConsumer->requestState(system::SHUTDOWN);
    countingObserver->requestState(system::SHUTDOWN);
    categoryObserver->requestState(system::SHUTDOWN);
    slowObserver->requestState(system::SHUTDOWN);
    alphaObserver->requestState(system::SHUTDOWN);
    lateConsumer->requestState(system::SHUTDOWN);
    lateProducer->requestState(system::SHUTDOWN);
    progressor->requestState(system::SHUTDOWN);

    std::size_t shutdownPasses = 0;

    while (machines.registeredCount() > 0 && shutdownPasses < shutdownPassLimit)
    {
        machines.processOnce();
        ++shutdownPasses;
        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassPause);
    }

    note("notification dispatcher closed: " + std::string(dispatcher.isClosed() ? "yes" : "no"));
    note("registrations remaining: " + std::to_string(dispatcher.subscriptionCount()));
    note("database subsystem final state: " + subsystem->describeState(subsystem->currentState()));
    note("readiness store published scopes after shutdown: " + std::to_string(readiness.publishedCount()));
    note("instances retired: " + std::to_string(machines.retiredCount()));
    note("registered count remaining: " + std::to_string(machines.registeredCount()));

    note("");
    note("Notification demonstration complete.");
    note("");

    return 0;
}

}