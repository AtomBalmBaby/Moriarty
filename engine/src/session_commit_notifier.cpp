//
// The committed-change notification bridge implementation (Mission 12).
//

#include "moriarty/engine/session_commit_notifier.h"

#include <unordered_map>

namespace moriarty::engine
{

SessionCommitNotifier::SessionCommitNotifier(notifications::ChangeDispatcher& dispatcher,
                                             CommitNotificationSink sink,
                                             std::string scopeName,
                                             std::vector<std::pair<std::string, std::string>> categoryTopics,
                                             std::size_t drainBatchLimit)
    : StateMachine(system::INITIALIZING),
      dispatcher_(dispatcher),
      sink_(std::move(sink)),
      scopeName_(std::move(scopeName)),
      categoryTopics_(std::move(categoryTopics)),
      drainBatchLimit_(drainBatchLimit == 0 ? notifications::ChangeDispatcher::defaultDrainBatchLimit
                                            : drainBatchLimit)
{
}

std::string SessionCommitNotifier::implementationName() const
{
    return "session-commit-notifier";
}

std::string SessionCommitNotifier::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case SessionCommitNotifier::OBSERVE:
            return "session-commit-notifier:OBSERVE";

        default:
            return StateMachine::describeState(value);
    }
}

std::size_t SessionCommitNotifier::publishedCount() const
{
    return publishedCount_;
}

std::size_t SessionCommitNotifier::batchCount() const
{
    return batchCount_;
}

std::size_t SessionCommitNotifier::drainCount() const
{
    return drainCount_;
}

std::string SessionCommitNotifier::failureReason() const
{
    return failureReason_;
}

void SessionCommitNotifier::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            notifications::SubscriptionInterest interest;
            interest.scopeName = scopeName_;

            for (const auto& entry : categoryTopics_)
                interest.categories.push_back(entry.first);

            std::string message;

            subscriptionId_ = dispatcher_.subscribe("session-commit-notifier", interest, 256, message);

            if (subscriptionId_ == notifications::subscriptionIdNone)
            {
                // A consumer that cannot register does not obstruct the engine:
                // consumers discover relevant information through ordinary
                // authoritative examination. The reason is reported, never
                // invented or silently accommodated.
                failureReason_ = message;
                state = system::FINISHED;
                break;
            }

            state = SessionCommitNotifier::OBSERVE;
        }
        break;

        case SessionCommitNotifier::OBSERVE:
        {
            // One bounded drain per opportunity. Nothing is pending on an idle
            // engine: takeNotifications returns immediately and this state
            // returns promptly. There is no busy-waiting and no spinning.
            std::vector<notifications::ChangeNotification> batch;

            dispatcher_.takeNotifications(subscriptionId_, batch, drainBatchLimit_);

            if (!batch.empty())
                ++drainCount_;

            // The drained indications consolidate by category: at most one
            // occurrence per changed category per batch. A notification is a
            // hint; the consumer retrieves the records through its own
            // authoritative query, so consolidation never loses information.
            std::unordered_map<std::string, std::size_t> indications;

            for (const notifications::ChangeNotification& notification : batch)
                ++indications[notification.category];

            const bool refreshRequired = dispatcher_.refreshRequired(subscriptionId_);

            if (refreshRequired)
                dispatcher_.clearRefreshRequired(subscriptionId_);

            bool published = false;

            for (const auto& entry : categoryTopics_)
            {
                const auto found = indications.find(entry.first);
                const std::size_t count = found != indications.end() ? found->second : 0;

                if (count == 0 && !refreshRequired)
                    continue;

                if (!sink_)
                    continue;

                protocol::Value content = protocol::Value::object();
                content.setMember("scope", protocol::Value::text(scopeName_));
                content.setMember("category", protocol::Value::text(entry.first));
                content.setMember("indications",
                               protocol::Value::integer(static_cast<std::int64_t>(count)));
                content.setMember("refreshRequired", protocol::Value::boolean(refreshRequired));

                sink_(entry.second, content);
                ++publishedCount_;
                published = true;
            }

            if (published)
                ++batchCount_;
        }
        break;

        case system::SHUTDOWN:
        {
            // Settle the registration. Buffered indications are released with
            // it; consumers reconcile through their own authoritative retrieval
            // on reconnection, so no outstanding obligation is silently lost.
            if (subscriptionId_ != notifications::subscriptionIdNone)
                dispatcher_.unsubscribe(subscriptionId_);

            state = system::FINISHED;
        }
        break;

        case system::REINITIALIZING:
        {
            // Reinitialization discards nothing authoritative: the dispatcher
            // keeps its registrations, and this machine simply resumes
            // observing. A registration that was never established is retried.
            if (subscriptionId_ == notifications::subscriptionIdNone)
            {
                notifications::SubscriptionInterest interest;
                interest.scopeName = scopeName_;

                for (const auto& entry : categoryTopics_)
                    interest.categories.push_back(entry.first);

                std::string message;

                subscriptionId_ = dispatcher_.subscribe("session-commit-notifier", interest, 256, message);

                if (subscriptionId_ == notifications::subscriptionIdNone)
                {
                    failureReason_ = message;
                    state = system::FINISHED;
                    break;
                }
            }

            state = SessionCommitNotifier::OBSERVE;
        }
        break;

        case system::ERROR:
        {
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