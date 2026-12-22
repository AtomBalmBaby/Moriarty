//
// The NOW activity notification implementation (Mission 12).
//

#include "moriarty/engine/activity_notifier.h"

#include <algorithm>
#include <unordered_map>
#include <vector>

namespace moriarty::engine
{

// One bounded drain batch per opportunity.
constexpr std::size_t activityDrainBatchLimit = 64;

ActivityNotifier::ActivityNotifier(ActivityNotificationSink sink, std::size_t publicationCapacity,
                                   std::chrono::milliseconds drainCadence)
    : StateMachine(system::INITIALIZING),
      sink_(std::move(sink)),
      capacity_(publicationCapacity == 0 ? 256 : publicationCapacity),
      drainCadence_(drainCadence)
{
}

std::string ActivityNotifier::implementationName() const
{
    return "activity-notifier";
}

std::string ActivityNotifier::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case ActivityNotifier::OBSERVE:
            return "activity-notifier:OBSERVE";

        default:
            return StateMachine::describeState(value);
    }
}

std::size_t ActivityNotifier::publishedCount() const
{
    return publishedCount_;
}

std::size_t ActivityNotifier::droppedCount() const
{
    return droppedCount_;
}

void ActivityNotifier::publish(const std::string& sessionId, const std::string& requestId,
                               const std::string& kind)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (pending_.size() >= capacity_)
    {
        // Bounded publication. When the bound is reached the oldest occurrence
        // is dropped and counted. Occurrences are hints, never authoritative
        // information, so nothing durable is silently lost: consumers read
        // authoritative snapshots independently.
        pending_.pop_front();
        ++droppedCount_;
    }

    pending_.push_back(Occurrence{ sessionId, requestId, kind });
}

void ActivityNotifier::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = ActivityNotifier::OBSERVE;
        }
        break;

        case ActivityNotifier::OBSERVE:
        {
            // State-owned cadence: occurrences published between drains are
            // consolidated, so a burst of activity observations never produces a
            // burst of notifications. This is batching of a hint channel, not a
            // presentation delay: authoritative information is never delayed.
            const auto now = std::chrono::steady_clock::now();

            if (lastDrainAt_.time_since_epoch().count() != 0 &&
                std::chrono::duration_cast<std::chrono::milliseconds>(now - lastDrainAt_) < drainCadence_)
                break;

            lastDrainAt_ = now;

            std::vector<Occurrence> batch;

            {
                std::lock_guard<std::mutex> lock(mutex_);

                const std::size_t count = std::min(activityDrainBatchLimit, pending_.size());

                for (std::size_t index = 0; index < count; ++index)
                {
                    batch.push_back(pending_.front());
                    pending_.pop_front();
                }
            }

            if (batch.empty())
                break;

            // Consolidate by session: at most one occurrence per session per
            // batch. The consumer retrieves the authoritative NOW snapshot
            // independently, so consolidation never loses information.
            std::unordered_map<std::string, std::size_t> occurrences;

            for (const Occurrence& occurrence : batch)
                ++occurrences[occurrence.sessionId];

            for (const auto& entry : occurrences)
            {
                if (sink_)
                    sink_(entry.first, entry.second);

                ++publishedCount_;
            }
        }
        break;

        case system::SHUTDOWN:
        {
            // Release the queued occurrences with the machine. Consumers read
            // authoritative snapshots independently, so no obligation is lost.
            std::lock_guard<std::mutex> lock(mutex_);
            pending_.clear();

            state = system::FINISHED;
        }
        break;

        case system::REINITIALIZING:
        {
            state = ActivityNotifier::OBSERVE;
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