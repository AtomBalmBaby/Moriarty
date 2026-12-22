#ifndef MORIARTY_ENGINE_SESSION_COMMIT_NOTIFIER_H
#define MORIARTY_ENGINE_SESSION_COMMIT_NOTIFIER_H

//
// Mission 12: committed-change indications of the session's durable information
// published to connected participants over the existing notification
// infrastructure.
//
// This bridge consumes the existing notification subsystem's committed-change
// indications and publishes one notification occurrence per drained batch to
// its sink. The production wiring fans each occurrence out to every connected
// protocol session through ProtocolContext::broadcastNotify using the protocol's
// own Notify kind. No second event mechanism exists and no parallel subscription
// infrastructure is introduced: the database change dispatcher and the universal
// protocol are the reused infrastructure, and this bridge adds neither.
//
// An indication is a hint, never authoritative information: correctness never
// depends on every indication being delivered. A consumer remains capable of
// discovering relevant records through its own retrieval against the
// authoritative store, and reconnection reconciliation does the same.
//
// Publication is bounded and enqueue-only: it never waits for a consumer, and
// one slow or absent consumer never obstructs production. Identical indications
// within one drained batch are consolidated by the dispatcher itself.
//

#include <cstddef>
#include <functional>
#include <string>
#include <utility>
#include <vector>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine
{

// One published notification occurrence. The sink carries the topic and the
// occurrence's own information: the database scope, the changed category and
// the count of indications that produced it. Database record contents are never
// carried by a notification.
using CommitNotificationSink = std::function<void(const std::string& topic,
                                                  const protocol::Value& content)>;

//
// The committed-change notification bridge as an ordinary independently
// registered state machine. It receives ordinary execution opportunities,
// drains one bounded batch of relevant indications and publishes at most one
// occurrence per drained category. It returns promptly when nothing is pending;
// it owns its own cadence and never busy-waits.
//
class SessionCommitNotifier final : public StateMachine
{
public:
    enum State : StateValue
    {
        // Observing committed changes of the named categories and publishing
        // one occurrence per drained batch.
        OBSERVE = 0x0100
    };

    SessionCommitNotifier(notifications::ChangeDispatcher& dispatcher,
                          CommitNotificationSink sink,
                          std::string scopeName,
                          std::vector<std::pair<std::string, std::string>> categoryTopics,
                          std::size_t drainBatchLimit = notifications::ChangeDispatcher::defaultDrainBatchLimit);

    std::string implementationName() const override;

    std::string describeState(StateValue value) const override;

    // Operational accounting. Counts and causes only; never record contents.
    std::size_t publishedCount() const;
    std::size_t batchCount() const;
    std::size_t drainCount() const;
    std::string failureReason() const;

protected:
    void execute() override;

private:
    notifications::ChangeDispatcher& dispatcher_;
    CommitNotificationSink sink_;
    std::string scopeName_;
    std::vector<std::pair<std::string, std::string>> categoryTopics_;
    std::size_t drainBatchLimit_;

    notifications::SubscriptionId subscriptionId_ = notifications::subscriptionIdNone;
    std::string failureReason_;
    std::size_t publishedCount_ = 0;
    std::size_t batchCount_ = 0;
    std::size_t drainCount_ = 0;
};

}

#endif // MORIARTY_ENGINE_SESSION_COMMIT_NOTIFIER_H