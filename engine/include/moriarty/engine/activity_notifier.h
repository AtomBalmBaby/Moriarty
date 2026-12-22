#ifndef MORIARTY_ENGINE_ACTIVITY_NOTIFIER_H
#define MORIARTY_ENGINE_ACTIVITY_NOTIFIER_H

//
// Mission 12: NOW activity notifications to connected participants over the
// existing protocol.
//
// Producers publish activity occurrences — activity started, updated or settled
// — through publish(); this machine drains one bounded batch per opportunity on
// its own cadence and publishes at most one notification occurrence per session
// per batch to its sink. The production wiring fans each occurrence out to every
// connected protocol session through ProtocolContext::broadcastNotify using the
// protocol's own Notify kind. No second event mechanism exists: the universal
// protocol and the state machine infrastructure are the reused infrastructure.
//
// Publication is enqueue-only and bounded: overflow drops the oldest occurrence
// and counts it, so a producer never waits for a consumer and one slow consumer
// never obstructs production. An occurrence is a hint, never authoritative
// information: consumers read authoritative NOW snapshots independently, and
// correctness never depends on every occurrence being delivered.
//

#include <chrono>
#include <cstddef>
#include <deque>
#include <functional>
#include <mutex>
#include <string>

#include "moriarty/engine/state_machine.h"

namespace moriarty::engine
{

// One published activity occurrence per session per batch: the session identity
// and the count of occurrences that produced it. Activity contents are never
// carried by a notification.
using ActivityNotificationSink = std::function<void(const std::string& sessionId,
                                                   std::size_t occurrences)>;

class ActivityNotifier final : public StateMachine
{
public:
    enum State : StateValue
    {
        // Draining one bounded batch per opportunity on its own cadence and
        // publishing one occurrence per session per batch. Returns promptly when
        // nothing is pending; it never busy-waits.
        OBSERVE = 0x0100
    };

    explicit ActivityNotifier(ActivityNotificationSink sink,
                              std::size_t publicationCapacity = 256,
                              std::chrono::milliseconds drainCadence = std::chrono::milliseconds(100));

    std::string implementationName() const override;

    std::string describeState(StateValue value) const override;

    // Publish one activity occurrence. Enqueue-only and bounded: overflow drops
    // the oldest occurrence and counts it. Callable from any context; it never
    // waits for a consumer and never obstructs production.
    void publish(const std::string& sessionId, const std::string& requestId, const std::string& kind);

    // Operational accounting. Counts only; never activity contents.
    std::size_t publishedCount() const;
    std::size_t droppedCount() const;

protected:
    void execute() override;

private:
    struct Occurrence
    {
        std::string sessionId;
        std::string requestId;
        std::string kind;
    };

    ActivityNotificationSink sink_;
    std::size_t capacity_;
    std::chrono::milliseconds drainCadence_;
    std::chrono::steady_clock::time_point lastDrainAt_{};
    std::size_t publishedCount_ = 0;
    std::size_t droppedCount_ = 0;

    std::mutex mutex_;
    std::deque<Occurrence> pending_;
};

}

#endif // MORIARTY_ENGINE_ACTIVITY_NOTIFIER_H