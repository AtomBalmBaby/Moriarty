#ifndef MORIARTY_ENGINE_CHANGE_NOTIFICATION_H
#define MORIARTY_ENGINE_CHANGE_NOTIFICATION_H

//
// Database change notification for the Moriarty native engine (Assignment 5).
//
// SQL remains the sole authoritative representation of durable information.
// This module exists only to inform interested subsystems that relevant
// information has changed. It does not direct their behaviour, determine their
// next state, or perform their work.
//
// Governing commitments:
//
//  - A notification identifies a database scope and the relevant changed
//    information sufficiently for an interested consumer to decide whether it
//    needs to examine the database. It never carries database record contents,
//    and it never duplicates database contents in any queue.
//  - A notification is a hint, not an authoritative record and not a replacement
//    for a database query. Correctness of the engine never depends on every
//    transient notification being delivered: a subsystem remains capable of
//    discovering relevant outstanding information through ordinary database
//    examination during initialization, reinitialization and recovery.
//  - Publication happens only after successful transaction completion has been
//    established. Rolled back and failed commits produce no committed-change
//    notification. SQLite's commit hook is not a post-commit hook, so it is not
//    used for publication; the database execution boundary establishes completion
//    instead. See engine/src/database.cpp and engine/include/moriarty/engine/
//    sqlite.h for the exact conditions and for SQLite's own hook timing.
//  - Notification production never waits for a receiving subsystem, and
//    notification handling never obstructs the common state machine processor,
//    unrelated database scopes, transaction completion or other consumers.
//    All buffering is bounded; overflow is reported, never silent.
//  - The mechanism contains no subsystem-specific execution logic and does not
//    change when a new state machine implementation is introduced. Consumers
//    register and retire independently, respecting the existing lifecycle.
//
// The two coordination patterns of the governing specification are demonstrated
// by consumers, not by this module:
//
//  Pattern A (refresh): the consumer receives an indication, then examines the
//  authoritative database and refreshes its own working representation. Several
//  indications consolidate into one refresh request.
//
//  Pattern B (outstanding work discovery): the consumer receives an indication
//  that relevant information may require processing, examines the database with
//  its own relevance criteria, enqueues record identities (never records), and
//  revalidates each identity before doing work so duplicate indications cannot
//  execute settled work twice.
//
// Deliberately absent: TCP transport, a general-purpose protocol, remote
// invocation, a message broker, an event-sourcing framework, a workflow engine,
// durable notification logging, and any subsystem-specific notification type.
#include <cstddef>
#include <cstdint>
#include <deque>
//

#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::notifications
{

// The nature of a changed row, when useful to a consumer. It is an indication
// only; it is never treated as authoritative record content.
enum class ChangeNature
{
    Inserted,
    Updated,
    Deleted
};

// One committed database change indication.
//
// Scope identity and information category are always present. The affected
// record identity is present when the change concerns one identifiable row and
// is zero otherwise: recordId 0 means "information in this category changed,
// with no single record identity reported". A consumer that needs identities
// discovers them through its own relevance query rather than from the
// notification. Nothing else about the record is carried.
struct ChangeNotification
{
    // The named database scope whose information changed.
    std::string scopeName;

    // Table name or logical information category within that scope.
    std::string category;

    // Affected record identity, or 0 when no single identity is reported.
    std::int64_t recordId = 0;

    ChangeNature nature = ChangeNature::Inserted;

    // Monotonic publication sequence assigned by the dispatcher. It orders
    // indications; it is not a durable identity and carries no meaning across a
    // restart.
    std::uint64_t sequence = 0;

    bool hasRecordIdentity() const;

    // Bounded diagnostic rendering. Contains no database contents.
    std::string describe() const;
};

// Which database information one consumer is interested in.
//
// An interest names exactly one database scope and optionally a set of tables or
// logical categories within it. An empty category set means every category of
// that scope. This is relevance declared by the consumer itself: the mechanism
// never decides what a subsystem needs, only where an indication goes.
struct SubscriptionInterest
{
    std::string scopeName;

    // Empty means every information category within the named scope.
    std::vector<std::string> categories;

    bool matches(const ChangeNotification& notification) const;
};

// Identity of one consumer registration. Zero is not a valid registration.
using SubscriptionId = std::uint64_t;

constexpr SubscriptionId subscriptionIdNone = 0;

// Observable accounting of one consumer registration. Diagnostic information
// only; it never carries database contents.
struct SubscriptionStatus
{
    SubscriptionId id = subscriptionIdNone;
    std::string consumerName;
    std::size_t pendingCount = 0;
    std::size_t receivedCount = 0;
    std::size_t consolidatedCount = 0;
    std::size_t droppedCount = 0;

    // True when buffered indications were lost and the consumer's view requires
    // refreshing from the authoritative database.
    bool refreshRequired = false;
};

//
// Bounded database change notification infrastructure.
//
// Structure: one bounded publication queue holds indications produced by
// database scopes; a bounded queue per registered consumer holds the indications
// relevant to that consumer. Publication is enqueue-only, so a producer never
// waits for a consumer, and a consumer's processing speed never paces a producer.
//
// One mutex guards the whole dispatcher. It is never held across any other work,
// across a database operation, across a state machine body or across a consumer,
// so unrelated scopes, transaction completion and other consumers are never
// obstructed. No lock ordering hazard exists because there is exactly one lock.
//
// Consolidation: within one drained batch, identical indications (same scope,
// category, record identity and nature) are merged into one and counted. Only
// identical indications merge, so no distinct record identity is lost; a
// consumer that needs identities still discovers all of them through its own
// relevance query.
//
// Overflow: when a bounded queue is full its oldest indication is dropped and
// counted, and the affected consumers are told their view requires refreshing
// from the authoritative database through `refreshRequired()`. Information is
// therefore never silently lost in a way that could leave a subsystem permanently
// unaware of relevant outstanding work: the authoritative database remains the
// discovery mechanism, and the flag makes staleness explicit.
//
// Registration and retirement are safe from any context, including during
// progression, and respect the existing state machine lifecycle: a consumer is
// an ordinary registered instance whose registration is admitted and retired by
// the registered-instance processor.
//
class ChangeDispatcher
{
public:
    static constexpr std::size_t defaultPublicationCapacity = 512;
    static constexpr std::size_t defaultSubscriptionCapacity = 128;
    static constexpr std::size_t defaultDrainBatchLimit = 64;

    explicit ChangeDispatcher(std::size_t publicationCapacity = defaultPublicationCapacity,
                             std::size_t subscriptionCapacity = defaultSubscriptionCapacity);

    ~ChangeDispatcher();

    ChangeDispatcher(const ChangeDispatcher&) = delete;
    ChangeDispatcher& operator=(const ChangeDispatcher&) = delete;

    // Register one consumer. Returns subscriptionIdNone with a report when the
    // interest is unusable, the dispatcher is closed or the registration bound
    // is reached. Non-blocking.
    SubscriptionId subscribe(const std::string& consumerName, const SubscriptionInterest& interest,
                            std::size_t queueCapacity, std::string& message);

    // Retire one consumer. Its buffered indications are released with it.
    // Idempotent; safe from any context.
    bool unsubscribe(SubscriptionId subscriptionId);

    // Publish one committed database change indication. Called on the producing
    // scope's own execution context, after a successful commit. Enqueue-only:
    // it never waits for any consumer and never performs work.
    void publish(const ChangeNotification& notification);

    // Drain a bounded batch of published indications, consolidate identical
    // indications within the batch and fan them out to the matching consumers.
    // Called by the notification state machine, which owns its own cadence.
    // Returns the number of indications placed in consumer queues.
    std::size_t drainBounded(std::size_t batchLimit = defaultDrainBatchLimit);

    // Observe up to `limit` indications relevant to one consumer, non-blocking.
    // The consumer removes them from its own queue. Never blocks and never calls
    // back into the consumer.
    bool takeNotifications(SubscriptionId subscriptionId, std::vector<ChangeNotification>& output,
                          std::size_t limit);

    // True when buffered indications for this consumer were lost, so its view
    // requires refreshing from the authoritative database.
    bool refreshRequired(SubscriptionId subscriptionId) const;

    // Clear that report after the consumer has refreshed from the database.
    void clearRefreshRequired(SubscriptionId subscriptionId);

    std::size_t subscriptionCount() const;
    std::size_t publishedCount() const;
    std::size_t pendingPublicationCount() const;
    std::size_t consolidatedCount() const;
    std::size_t droppedCount() const;

    // Diagnostic inspection of every registration. An explicit bounded copy for
    // diagnostics only; it never drives execution.
    std::vector<SubscriptionStatus> subscriptionStatuses() const;

    // Graceful shutdown: refuse new registrations and new publications. Already
    // queued indications remain retrievable, so outstanding obligations are not
    // silently discarded. Idempotent.
    void close();

    bool isClosed() const;

private:
    struct Consumer
    {
        std::string consumerName;
        SubscriptionInterest interest;
        std::deque<ChangeNotification> pending;
        std::size_t capacity = 0;
        std::size_t receivedCount = 0;
        std::size_t consolidatedCount = 0;
        std::size_t droppedCount = 0;
        bool refreshRequired = false;
    };

    // Fan one drained indication out to every matching consumer.
    void deliver(const ChangeNotification& notification);

    std::deque<ChangeNotification> published_;
    std::unordered_map<SubscriptionId, Consumer> consumers_;

    std::size_t publicationCapacity_;
    std::size_t subscriptionCapacity_;
    std::size_t publishedCount_ = 0;
    std::size_t consolidatedCount_ = 0;
    std::size_t droppedCount_ = 0;
    SubscriptionId nextId_ = 1;
    std::uint64_t nextSequence_ = 0;
    bool closed_ = false;

    mutable std::mutex mutex_;
};

// ---------------------------------------------------------------------------
// The notification subsystem state machine.
// ---------------------------------------------------------------------------

namespace notify
{

// Implementation-specific states of the notification subsystem.
//
// Only dispatching is implementation-specific. Shutdown uses the common system
// vocabulary (system::SHUTDOWN), because an external shutdown or reinitialization
// request is a legitimate operation on this machine like on any other, and an
// subsystem-specific shutdown value could not be reached by such a request.
enum State : StateValue
{
    // Drain a bounded batch of published committed-change indications and fan
    // them out to the consumers interested in them. Returns promptly when
    // nothing is pending; it owns its own cadence and never busy-waits.
    DISPATCH = 0x0100
};

}

//
// The notification subsystem as an ordinary independently registered state
// machine.
//
// It receives ordinary execution opportunities like any other instance, performs
// one bounded amount of work per opportunity and returns. It contains no
// subsystem-specific execution logic: it fans indications out to registered
// consumers and performs none of their work. It does not need to know which
// consumers exist beyond their registered interests, and introducing a new state
// machine implementation requires no modification here.
//
// With no registered consumer it still receives opportunities and returns
// promptly, so the engine operates correctly with no interested subsystem and no
// connected diagnostic consumer.
//
class ChangeNotifier final : public StateMachine
{
public:
    explicit ChangeNotifier(ChangeDispatcher& dispatcher,
                            std::size_t drainBatchLimit = ChangeDispatcher::defaultDrainBatchLimit);

    std::string implementationName() const override;

    std::string describeState(StateValue value) const override;

    // Operational accounting. Diagnostic information only; it never carries
    // database contents or notification payloads beyond counts.
    std::size_t drainedCount() const;
    std::size_t batchCount() const;
    std::size_t subscriptionCount() const;
    std::size_t droppedCount() const;

protected:
    void execute() override;

private:
    ChangeDispatcher& dispatcher_;
    std::size_t drainBatchLimit_;

    std::size_t drainedCount_ = 0;
    std::size_t batchCount_ = 0;
};

}

#endif // MORIARTY_ENGINE_CHANGE_NOTIFICATION_H