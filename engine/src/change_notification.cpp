#include "moriarty/engine/change_notification.h"

#include <algorithm>
#include <set>
#include <utility>

namespace moriarty::engine::notifications
{

bool ChangeNotification::hasRecordIdentity() const
{
    return recordId != 0;
}

std::string ChangeNotification::describe() const
{
    std::string description = "committed change in scope '" + scopeName + "' category '" + category + "'";

    if (hasRecordIdentity())
        description += ", record " + std::to_string(recordId);
    else
        description += ", no record identity reported";

    switch (nature)
    {
        case ChangeNature::Inserted:
        {
            description += ", inserted";
        }

            break;

        case ChangeNature::Updated:
        {
            description += ", updated";
        }

            break;

        case ChangeNature::Deleted:
        {
            description += ", deleted";
        }

            break;

        default:
        {
            description += ", unrecognized nature";
        }

            break;
    }

    return description;
}

bool SubscriptionInterest::matches(const ChangeNotification& notification) const
{
    // Scope identity is always required: an interest never spans scopes.
    if (scopeName != notification.scopeName)
        return false;

    // An empty category set means every information category of that scope.
    if (categories.empty())
        return true;

    return std::find(categories.begin(), categories.end(), notification.category)
        != categories.end();
}

ChangeDispatcher::ChangeDispatcher(std::size_t publicationCapacity, std::size_t subscriptionCapacity)
    : publicationCapacity_(publicationCapacity == 0 ? defaultPublicationCapacity : publicationCapacity),
      subscriptionCapacity_(subscriptionCapacity == 0 ? defaultSubscriptionCapacity : subscriptionCapacity)
{
}

ChangeDispatcher::~ChangeDispatcher() = default;

SubscriptionId ChangeDispatcher::subscribe(const std::string& consumerName,
                                           const SubscriptionInterest& interest,
                                           std::size_t queueCapacity, std::string& message)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (interest.scopeName.empty())
    {
        message = "subscription interest names no database scope";
        return subscriptionIdNone;
    }

    if (closed_)
    {
        message = "the notification dispatcher is closed and accepts no registrations";
        return subscriptionIdNone;
    }

    if (consumers_.size() >= subscriptionCapacity_)
    {
        message = "the subscription bound (" + std::to_string(subscriptionCapacity_) +
                  ") is reached";
        return subscriptionIdNone;
    }

    Consumer consumer;
    consumer.consumerName = consumerName;
    consumer.interest = interest;
    consumer.capacity = queueCapacity == 0 ? defaultSubscriptionCapacity : queueCapacity;

    const SubscriptionId id = nextId_++;
    consumers_.emplace(id, std::move(consumer));

    return id;
}

bool ChangeDispatcher::unsubscribe(SubscriptionId subscriptionId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    // Retiring a consumer releases the indications buffered for it. Nothing is
    // silently lost on the producer side: the authoritative database remains the
    // discovery mechanism, and a re-registering consumer discovers outstanding
    // information through ordinary database examination.
    return consumers_.erase(subscriptionId) > 0;
}

void ChangeDispatcher::publish(const ChangeNotification& notification)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (closed_)
    {
        // Refused and counted rather than silently accepted. Closing is a
        // lifecycle decision taken after subsystems have settled their
        // obligations, so no producer is still publishing at that point.
        ++droppedCount_;
        return;
    }

    ChangeNotification indication = notification;
    indication.sequence = ++nextSequence_;

    published_.push_back(indication);
    ++publishedCount_;

    if (published_.size() > publicationCapacity_)
    {
        // The oldest published indication is dropped and counted. The consumers
        // whose information it concerned are told their view requires
        // refreshing from the authoritative database, so overflow is never
        // silent and cannot leave a subsystem permanently unaware of relevant
        // outstanding work.
        const ChangeNotification dropped = published_.front();
        published_.pop_front();
        ++droppedCount_;

        for (auto& entry : consumers_)
        {
            if (entry.second.interest.matches(dropped))
                entry.second.refreshRequired = true;
        }
    }
}

std::size_t ChangeDispatcher::drainBounded(std::size_t batchLimit)
{
    const std::size_t limit = batchLimit == 0 ? defaultDrainBatchLimit : batchLimit;

    // Take a bounded batch out under the dispatcher's own lock. The lock is the
    // only lock in this mechanism, so no lock ordering hazard exists and no
    // other work is held across it.
    std::deque<ChangeNotification> batch;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        const std::size_t count = std::min(limit, published_.size());

        for (std::size_t index = 0; index < count; ++index)
        {
            batch.push_back(published_.front());
            published_.pop_front();
        }
    }

    // Consolidation: within one batch, identical indications merge into one and
    // are counted. Only identical indications merge, so no distinct record
    // identity is lost; a consumer that needs identities still discovers all of
    // them through its own relevance query against the authoritative database.
    // Identity of one indication for consolidation purposes: scope, category,
    // record identity and nature. Every part participates, so an indication in
    // another scope or another category is never merged with this one.
    struct IndicationKey
    {
        std::string scopeName;
        std::string category;
        std::int64_t recordId = 0;
        int nature = 0;

        bool operator<(const IndicationKey& other) const
        {
            if (scopeName != other.scopeName)
                return scopeName < other.scopeName;

            if (category != other.category)
                return category < other.category;

            if (recordId != other.recordId)
                return recordId < other.recordId;

            return nature < other.nature;
        }
    };

    std::set<IndicationKey> seen;
    std::size_t delivered = 0;

    for (const auto& indication : batch)
    {
        IndicationKey key;
        key.scopeName = indication.scopeName;
        key.category = indication.category;
        key.recordId = indication.recordId;
        key.nature = static_cast<int>(indication.nature);

        if (!seen.insert(key).second)
        {
            ++consolidatedCount_;
            continue;
        }

        deliver(indication);
        ++delivered;
    }

    return delivered;
}

bool ChangeDispatcher::takeNotifications(SubscriptionId subscriptionId,
                                        std::vector<ChangeNotification>& output,
                                        std::size_t limit)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = consumers_.find(subscriptionId);
    if (found == consumers_.end())
        return false;

    Consumer& consumer = found->second;
    const std::size_t count = std::min(limit, consumer.pending.size());

    for (std::size_t index = 0; index < count; ++index)
    {
        output.push_back(consumer.pending.front());
        consumer.pending.pop_front();
    }

    return count > 0;
}

bool ChangeDispatcher::refreshRequired(SubscriptionId subscriptionId) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = consumers_.find(subscriptionId);
    if (found == consumers_.end())
        return false;

    return found->second.refreshRequired;
}

void ChangeDispatcher::clearRefreshRequired(SubscriptionId subscriptionId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = consumers_.find(subscriptionId);
    if (found == consumers_.end())
        return;

    found->second.refreshRequired = false;
}

std::size_t ChangeDispatcher::subscriptionCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return consumers_.size();
}

std::size_t ChangeDispatcher::publishedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return publishedCount_;
}

std::size_t ChangeDispatcher::pendingPublicationCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return published_.size();
}

std::size_t ChangeDispatcher::consolidatedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return consolidatedCount_;
}

std::size_t ChangeDispatcher::droppedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedCount_;
}

std::vector<SubscriptionStatus> ChangeDispatcher::subscriptionStatuses() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    // An explicit bounded copy taken for diagnostics only. It carries counts and
    // names, never database contents and never notification payloads.
    std::vector<SubscriptionStatus> statuses;
    statuses.reserve(consumers_.size());

    for (const auto& entry : consumers_)
    {
        SubscriptionStatus status;
        status.id = entry.first;
        status.consumerName = entry.second.consumerName;
        status.pendingCount = entry.second.pending.size();
        status.receivedCount = entry.second.receivedCount;
        status.consolidatedCount = entry.second.consolidatedCount;
        status.droppedCount = entry.second.droppedCount;
        status.refreshRequired = entry.second.refreshRequired;

        statuses.push_back(status);
    }

    return statuses;
}

void ChangeDispatcher::close()
{
    std::lock_guard<std::mutex> lock(mutex_);
    closed_ = true;
}

bool ChangeDispatcher::isClosed() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return closed_;
}

void ChangeDispatcher::deliver(const ChangeNotification& notification)
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (auto& entry : consumers_)
    {
        Consumer& consumer = entry.second;

        if (!consumer.interest.matches(notification))
            continue;

        ++consumer.receivedCount;

        if (consumer.pending.size() >= consumer.capacity)
        {
            // Bounded consumer buffering: the oldest indication is dropped and
            // counted, and the consumer is told its view requires refreshing from
            // the authoritative database. A slow or temporarily unavailable
            // consumer therefore neither accumulates without bound nor obstructs
            // a producer or another consumer.
            consumer.pending.pop_front();
            ++consumer.droppedCount;
            ++droppedCount_;
            consumer.refreshRequired = true;
        }

        consumer.pending.push_back(notification);
    }
}

ChangeNotifier::ChangeNotifier(ChangeDispatcher& dispatcher, std::size_t drainBatchLimit)
    : StateMachine(system::INITIALIZING),
      dispatcher_(dispatcher),
      drainBatchLimit_(drainBatchLimit == 0 ? ChangeDispatcher::defaultDrainBatchLimit
                                           : drainBatchLimit)
{
}

std::string ChangeNotifier::implementationName() const
{
    return "notification";
}

std::string ChangeNotifier::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case notify::DISPATCH:
            return "notification:DISPATCH";

        default:
            return StateMachine::describeState(value);
    }
}

std::size_t ChangeNotifier::drainedCount() const
{
    return drainedCount_;
}

std::size_t ChangeNotifier::batchCount() const
{
    return batchCount_;
}

std::size_t ChangeNotifier::subscriptionCount() const
{
    return dispatcher_.subscriptionCount();
}

std::size_t ChangeNotifier::droppedCount() const
{
    return dispatcher_.droppedCount();
}

void ChangeNotifier::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = notify::DISPATCH;
        }

            break;

        case notify::DISPATCH:
        {
            // One bounded fan-out per opportunity. Nothing is pending on an idle
            // engine: drainBounded returns immediately and this state returns
            // promptly. There is no busy-waiting and no spinning.
            const std::size_t delivered = dispatcher_.drainBounded(drainBatchLimit_);

            if (delivered > 0)
            {
                drainedCount_ += delivered;
                ++batchCount_;
            }
        }

            break;

        case system::SHUTDOWN:
        {
            // Settle outstanding obligations: drain what remains published so a
            // queued indication is not silently discarded, then finish. The bound
            // keeps settlement bounded rather than unbounded.
            drainedCount_ += dispatcher_.drainBounded(drainBatchLimit_);
            ++batchCount_;

            dispatcher_.close();

            state = system::FINISHED;
        }
            break;

        case system::REINITIALIZING:
        {
            // Reinitialization discards nothing authoritative: the dispatcher
            // keeps its registrations and buffered indications, and this machine
            // simply resumes dispatching.
            state = notify::DISPATCH;
        }

            break;

        case system::ERROR:
        {
            // Error handling still settles: drain what remains, then shut down.
            dispatcher_.drainBounded(drainBatchLimit_);
            state = system::SHUTDOWN;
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