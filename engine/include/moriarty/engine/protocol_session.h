#ifndef MORIARTY_ENGINE_PROTOCOL_SESSION_H
#define MORIARTY_ENGINE_PROTOCOL_SESSION_H

//
// Native protocol execution over the Assignment 6 TCP transport.
//
// The protocol layer consumes bytes, assembles frames, decodes logical messages
// and submits them for handling. It never performs arbitrary capability execution
// inside network-processing code: one opportunity decodes and dispatches a bounded
// batch, and each dispatched message is handled by its own kind. There is no
// centralized procedural execution controller and no second scheduler; a session is
// an ordinary independently registered state machine running on the connection it
// uses.
//
// Preserved properties:
//
//  - Bounded work per execution opportunity: bounded bytes read, bounded frames
//    decoded, bounded messages dispatched, bounded bytes flushed.
//  - Bounded queues and buffers on every side, including diagnostic buffering.
//  - Independent connection progression: one slow or failing session never
//    obstructs another.
//  - Independent logical operation progression: several requests remain outstanding
//    at once and responses need not arrive in request order.
//  - Explicit resource ownership and observable errors.
//  - Ordinary lifecycle settlement, so a session settles before finishing.
//
// The protocol does not require a connected extension or diagnostic consumer for the
// engine to operate correctly. With no client it still receives opportunities,
// returns promptly and remains ready.
//
// Diagnostic transport: an absent, slow or disconnected diagnostic consumer never
// obstructs state machine progression. The hub enqueues into each subscriber's own
// bounded outbound storage and drops the oldest entry when that storage is full, so
// delivery is bounded and production is never blocked.
//

#include <chrono>
#include <cstddef>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"

namespace moriarty::engine::protocol
{

// Forward declaration. The diagnostic hub and the routing table hold references to
// sessions without becoming a second owner of any of them, so a settling session can
// never publish against a context that has already been released.
class ProtocolSession;

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Resource boundaries.
// ---------------------------------------------------------------------------

// Every limit here is an explicit resource boundary. Exceeding one is reported
// rather than accommodated, so malformed, unauthorized or unsupported operations are
// rejected explicitly and storage never accumulates without bound.
struct ProtocolSessionSettings
{
    std::size_t maximumFrameBytes = defaultMaximumFrameBytes;

    std::size_t maximumInboundQueuedMessages = defaultMaximumInboundQueuedMessages;
    std::size_t maximumOutboundQueuedMessages = defaultMaximumOutboundQueuedMessages;
    std::size_t maximumOutstandingRequests = defaultMaximumOutstandingRequests;
    std::size_t maximumActiveStreams = defaultMaximumActiveStreams;
    std::size_t maximumDispatchBatch = defaultMaximumDispatchBatch;

    // Bounded bytes taken from the socket and handed to the kernel per opportunity.
    std::size_t receiveChunkBytes = 8192;
    std::size_t sendChunkBytes = 8192;

    // Bounded diagnostic subscription capacity.
    std::size_t diagnosticCapacity = 64;

    std::chrono::milliseconds shutdownTimeout{ 2000 };

    bool validate(std::string& message) const;
};

// Diagnostic observation of one session. Counts and identities only; it never carries
// invocation arguments or sensitive result contents.
struct ProtocolSessionStatus
{
    transport::ConnectionId connectionId = transport::connectionIdNone;

    std::string participant;
    std::string stateName;

    bool ready = false;
    bool closed = false;

    std::size_t framesDecoded = 0;
    std::size_t malformedMessageCount = 0;
    std::size_t rejectedMessageCount = 0;
    std::size_t outstandingRequestCount = 0;
    std::size_t streamCount = 0;
    std::size_t registeredRemoteCapabilities = 0;
    std::size_t inboundQueued = 0;
    std::size_t outboundQueued = 0;
    std::size_t droppedOutbound = 0;

    std::string lastError;
};

// One connected participant as observed for operator diagnostics (Mission 11.8).
// Participant identity, type, associated project and workspace, connection
// state and the capability namespaces and operations it registered. Identities
// and names only; it never carries invocation contents.

struct ParticipantObservation
{
    std::string participant;
    std::string type;
    std::string workspaceRoot;
    std::string projectId;
    std::string scopeState;
    std::string connectionState;
    transport::ConnectionId connectionId = transport::connectionIdNone;
    std::vector<std::string> namespaces;
    std::vector<std::string> operations;
};

// ---------------------------------------------------------------------------
// Bounded diagnostic publication over the protocol.
// ---------------------------------------------------------------------------
//
// This is a diagnostic publication mechanism only. It reuses the existing native
// diagnostic subsystem and the established diagnostic record contract, so no second
// diagnostic subsystem exists and the record contract is unchanged. It decodes the
// framed record exactly once at the codec boundary and publishes it as streamed
// information to each subscriber independently.
//
// It never invokes a consumer synchronously during progression and never depends on a
// consumer's responsiveness. When a subscriber's bounded storage is full the oldest
// entry is dropped and counted, so a slow or absent consumer obstructs nothing.
//
class ProtocolDiagnosticHub final : public DiagnosticSink
{
public:
    ProtocolDiagnosticHub() = default;

    // Publish one framed diagnostic record to every subscriber. This is the
    // DiagnosticSink contract, so the existing diagnostic subsystem publishes through
    // it without knowing which transport carries the records. Returns the number of
    // subscribers it reached.
    void publish(const std::string& framedRecord) override;

    ProtocolDiagnosticHub(const ProtocolDiagnosticHub&) = delete;
    ProtocolDiagnosticHub& operator=(const ProtocolDiagnosticHub&) = delete;

    // One subscription. Bounded: subscription beyond the capacity is refused and
    // counted rather than accommodated.
    bool subscribe(std::string_view streamId, std::string_view participant,
                   const std::shared_ptr<ProtocolSession>& session, ProtocolError& error);

    // Withdraw one subscription. Idempotent.
    void unsubscribe(std::string_view streamId);

    // Withdraw every subscription belonging to one participant, on disconnection.
    std::size_t unsubscribeParticipant(std::string_view participant);


    std::size_t subscriberCount() const;
    std::size_t publishedCount() const;
    std::size_t droppedCount() const;
    std::size_t refusedSubscriptionCount() const;
    std::size_t malformedCount() const;

    std::size_t capacity() const;
    void setCapacity(std::size_t capacity);

private:
    struct Subscriber
    {
        std::string streamId;
        std::string participant;
        std::weak_ptr<ProtocolSession> session;
    };

    mutable std::mutex mutex_;
    std::vector<Subscriber> subscribers_;
    std::size_t capacity_ = 64;
    std::size_t publishedCount_ = 0;
    std::size_t droppedCount_ = 0;
    std::size_t refusedSubscriptionCount_ = 0;
    std::size_t malformedCount_ = 0;
};

// ---------------------------------------------------------------------------
// Shared engine-side protocol state.
// ---------------------------------------------------------------------------
//
// One object owns the capability registry, the participant routing table and the
// diagnostic hub. Sessions hold shared ownership, so a settling session can never
// publish against a context that has already been released. It arbitrates no resource
// and schedules nothing.
//
class ProtocolContext
{
public:
    // Mission 11.8 seam: one registry shared by the engine's subsystems and the
    // protocol sessions. A null argument leaves the context owning its own
    // registry, exactly as before; no second registry mechanism exists.
    explicit ProtocolContext(ProtocolSessionSettings settings = ProtocolSessionSettings(),
                             CapabilityRegistry* sharedCapabilities = nullptr);

    CapabilityRegistry& capabilities();
    ProtocolDiagnosticHub& diagnostics();
    const ProtocolSessionSettings& settings() const;

    // Route a participant to its live session. Returns null when the participant is
    // unknown or its session is gone, so a stale reference cannot address another.
    std::shared_ptr<ProtocolSession> sessionForParticipant(std::string_view participant) const;

    void attachParticipant(std::string_view participant, const std::shared_ptr<ProtocolSession>& session);
    void detachParticipant(std::string_view participant);

    std::size_t participantCount() const;

    // Mission 12: publish one notification occurrence to every ready connected
    // session through the existing protocol Notify kind. It enqueues into each
    // session's bounded outbound storage and returns promptly; a session whose
    // capacity is full drops its oldest entry and counts it, so notification
    // production never waits for a consumer and never obstructs a connection.
    // Returns the number of sessions it reached.
    std::size_t broadcastNotify(std::string_view topic, const Value& content);
    // Mission 12 §6 diagnostic observability: invocation activity accounting.
    // It identifies the originating participant, the capability namespace and
    // operation, the invocation frequency, the operation lifecycle and the
    // outstanding protocol requests. Counts, identities and lifecycle names
    // only; it never carries invocation contents.
    void recordInvoked(std::string_view participant, std::string_view operation,
                       std::string_view correlationId);
    void recordSettled(std::string_view correlationId, bool succeeded);
    std::vector<InvocationActivityRecord> invocationActivity() const;

    // Mission 11.8 operator observability: every locally implemented participant
    // and every connected remote participant with its declared scope, associated
    // project and workspace, connection state and registered
    // capability namespaces and operations. Deterministic order; nothing is invented.
    std::vector<ParticipantObservation> participantObservations() const;
    // Observable protocol accounting for diagnostics. Counts only.
    std::size_t malformedMessageCount() const;
    std::size_t rejectedMessageCount() const;
    std::size_t disconnectCount() const;
    std::size_t retirementCount() const;

    void recordMalformedMessage();
    void recordRejectedMessage();
    void recordDisconnect();
    void recordRetirement();

private:
    ProtocolSessionSettings settings_;
    CapabilityRegistry ownCapabilities_;
    // The externally supplied registry when one was shared; null otherwise.
    CapabilityRegistry* capabilities_ = nullptr;
    ProtocolDiagnosticHub diagnostics_;

    mutable std::mutex mutex_;
    std::unordered_map<std::string, std::weak_ptr<ProtocolSession>> sessions_;

    // Mission 12 §6 invocation activity accounting. Keyed by participant and
    // operation; correlation identities settle the outstanding counts.
    struct InvocationActivityEntry
    {
        std::string participant;
        std::string operation;
        std::uint64_t invokedCount = 0;
        std::uint64_t outstandingCount = 0;
        std::string lastLifecycle;
    };

    std::unordered_map<std::string, InvocationActivityEntry> invocationActivity_;
    std::unordered_map<std::string, std::string> invocationCorrelations_;

    std::size_t malformedMessageCount_ = 0;
    std::size_t rejectedMessageCount_ = 0;
    std::size_t disconnectCount_ = 0;
    std::size_t retirementCount_ = 0;
};

// ---------------------------------------------------------------------------
// One protocol session over one established connection.
// ---------------------------------------------------------------------------

namespace session
{

// Implementation-specific states.
enum State : StateValue
{
    // Announce this participant and attach it for routing, then serve.
    HANDSHAKE = 0x0100,

    // Servicing: bounded inbound decode and dispatch, bounded outbound flush.
    SERVING = 0x0101,

    // Local shutdown requested. Queued messages are flushed within bounds.
    DRAINING = 0x0102,

    // Peer closure, framing loss or failure observed. Resources are settled and the
    // machine finishes.
    CLOSING = 0x0103
};

}

// One active stream and its terminal settlement.
struct StreamState
{
    std::string streamId;
    std::string topic;

    // The correlation identity of the operation this stream belongs to, when it belongs
    // to an invocation rather than a subscription.
    std::string originId;

    bool terminal = false;
    std::size_t chunks = 0;
};

// Mission 11.2: this session is extensible so the browser interface can serve the
// same logical protocol over WebSocket on the same listening endpoint. The message
// handling, bounded queues, correlation, streams, deferred settlement and lifecycle
// are inherited unchanged; only the byte-transport layer differs.
class ProtocolSession : public transport::TcpConnection,
                             public std::enable_shared_from_this<ProtocolSession>,
                             public InvocationEmitter
{
public:
    // Incremental publication for one invocation. It enqueues one stream message into
    // this session's bounded outbound storage and returns promptly, so a capability
    // emits through it without touching a transport, a codec or a socket.
    void emit(std::string_view streamId, std::string_view topic, StreamPhase phase,
              const Value& content) override;

    // Claim one correlation identity for deferred settlement. Bounded by the configured
    // outstanding-request capacity: a claim beyond it is refused explicitly rather than
    // accommodated. The supplied cancellation reaches the capability's own execution,
    // so cancellation is delivered through the common contract rather than any
    // transport-specific channel.
    bool defer(std::string_view correlationId, const InvocationCancellation& cancellation) override;

    // Settle one deferred invocation from any context. It enqueues the correlated
    // terminal response into this session's bounded outbound storage and returns
    // promptly. It never blocks and never calls a consumer synchronously.
    void settle(std::string_view correlationId, const InvocationOutcome& outcome) override;

    ProtocolSession(transport::ConnectionId id, transport::Socket socket,
                    transport::Endpoint local, transport::Endpoint remote,
                    const std::shared_ptr<transport::ConnectionDirectory>& directory,
                    const transport::TcpTransportSettings& transportSettings,
                    const std::shared_ptr<ProtocolContext>& context,
                    StateValue initialState = session::HANDSHAKE);

    ~ProtocolSession() override;

    ProtocolSession(const ProtocolSession&) = delete;
    ProtocolSession& operator=(const ProtocolSession&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The participant identity this session established, or empty before handshake.
    std::string participant() const;

    // The peer participant that announced itself, or empty when it has not.
    std::string peerParticipant() const;
    // The workspace root the peer participant declared at connection (Mission 11.8),
    // or empty when it declared none. Absence stays absence.
    std::string peerWorkspace() const;

    // True once this participant announced itself and frames are being served.
    bool isReady() const;

    ProtocolSessionStatus status() const;

    //
    // Enqueue one logical message for transmission.
    //
    // Callable from any context. It encodes and enqueues into this session's bounded
    // outbound storage and returns promptly. It never blocks and never calls a
    // consumer. When the bounded capacity cannot hold another message the oldest is
    // dropped and counted, so an absent consumer never obstructs production.
    //
    bool enqueue(const Message& message, ProtocolError& error);

    //
    // Originate one logical invocation over this connection.
    //
    // Multiple invocations remain outstanding independently and their responses need
    // not arrive in request order. Correlation identities are allocated by this
    // participant and prefixed with it, so two participants can originate requests
    // concurrently without collision and without coordination.
    //
    bool originate(const std::string& operation, std::string_view receiver, const Value& arguments,
                   std::string& correlationId, ProtocolError& error);
    bool routeRemote(const InvocationRequest& request, ProtocolError& error);
    // Whether one correlation identity is outstanding on this session.
    bool isOutstanding(std::string_view correlationId) const;

    // Request cancellation of an outstanding request. It does not establish that
    // cancellation succeeded; settlement is reported by the peer.
    bool requestCancellation(std::string_view correlationId, ProtocolError& error);

    // Terminal settlement of an outstanding request from a correlated response.
    bool settleOutstanding(std::string_view correlationId);

    // Begin and settle one stream, reporting an exhausted capacity explicitly.
    bool beginStream(const std::string& streamId, std::string_view topic, std::string_view originId,
                     ProtocolError& error);
    void endStream(const std::string& streamId, bool succeeded, const ProtocolError& error);

    std::size_t outstandingCount() const;
    std::size_t streamCount() const;

    // Accounting. Counts and causes only; never payload contents.
    std::size_t framesDecoded() const;
    std::size_t malformedMessageCount() const;
    std::size_t rejectedMessageCount() const;
    std::size_t invokedCount() const;
    std::size_t servedCount() const;
    std::size_t droppedOutboundCount() const;
    std::size_t unrecognizedResponseCount() const;
    std::size_t duplicateCorrelationCount() const;

    // Deferred settlement accounting. Counts only; never payload contents.
    std::size_t deferredInvocationCount() const;
    std::size_t deferredSettlementCount() const;
    std::size_t deferredCapacityRefusalCount() const;
    std::size_t cancelledDeferredCount() const;
    std::size_t unmatchedSettlementCount() const;

    // Inbound invocations handled, counted separately from successfully served ones so a
    // structured refusal is observable rather than invisible. Invocations this session
    // originated are counted by invokedCount(), not here.
    std::size_t handledInvocationCount() const;

    bool framingLost() const;

    // Bounded observation of settled responses and notifications. An owner drains them;
    // nothing is replayed and nothing about an unobserved outcome is invented.
    std::deque<Message> takeSettledResults(std::size_t limit);
    std::deque<Message> takeNotifications(std::size_t limit);

    // Forward one answered invocation to the participant that originated it. Used when a
    // session routed an invocation to another participant and that participant answered.
    void forwardRoutedResult(std::string_view requesterId, const Message& answered);

protected:
    void execute() override;

// Mission 11.2 seam: the transport-adjacent members and bounded-work helpers are
// protected so a WebSocket connection state machine can reuse the identical
// logical inbound path, outbound queue, dispatch batch and settlement. Nothing
// here changes the session's own behaviour.
protected:
    void announceSelf();
    void pumpInbound();

    // Decode the complete frames already buffered in the decoder and queue their
    // validated messages, so a WebSocket transport feeds decoded payload bytes
    // through exactly the same inbound path.
    void decodeInboundFrames();
    void dispatchBoundedBatch();
    void flushOutbound();
    void settleResources(const std::string& reason);
    // Mission 11.8 lifecycle: settle routed invocations outstanding on this
    // connection truthfully to the requesters that originated them. An in-flight
    // invocation is never silently redirected to another project.
    void settleRoutedRequests();

    void handleMessage(const Message& message);

    void handleHello(const Message& message);
    void handleRegister(const Message& message);
    void handleUnregister(const Message& message);
    void handleDiscover(const Message& message);
    void handleInvoke(const Message& message);
    void handleResult(const Message& message);
    void handleNotify(const Message& message);
    void handleStream(const Message& message);
    void handleCancel(const Message& message);

    void respondResult(std::string_view correlationId, const InvocationOutcome& outcome);
    void respondFailure(std::string_view correlationId, const ProtocolError& error);

    std::shared_ptr<ProtocolContext> context_;

    FrameDecoder decoder_;
    FrameEncoder encoder_;

    std::deque<Message> inbound_;
    std::deque<std::string> outbound_;

    // Outstanding requests this session originated, mapped to their operation.
    std::unordered_map<std::string, std::string> outstanding_;

    std::unordered_map<std::string, StreamState> streams_;

    // One invocation claimed for deferred settlement, with the cancellation request its
    // capability supplied. The terminal response is sent when the capability settles it,
    // from whatever execution context its own work runs in. Bounded by the configured
    // outstanding-request capacity.
    struct DeferredInvocation
    {
        InvocationCancellation cancellation;
        bool cancellationRequested = false;
    };

    std::unordered_map<std::string, DeferredInvocation> deferred_;

    // Bounded retention of settled responses and notifications for an owner.
    std::deque<Message> settled_;
    std::deque<Message> notified_;

    struct RoutedRequest
    {
        std::string requesterId;
        std::weak_ptr<ProtocolSession> requester;
        InvocationEmitter* emitter = nullptr;
    };

    std::unordered_map<std::string, RoutedRequest> routedToRequester_;

    // Participants that registered capabilities on this connection, recorded so their
    // registrations are retired when the connection ends.
    std::vector<std::string> registeredParticipants_;

    std::string participant_;
    std::string peerParticipant_;
    std::string peerWorkspace_;
    bool ready_ = false;
    std::string lastError_;

    std::size_t malformedMessageCount_ = 0;
    std::size_t rejectedMessageCount_ = 0;
    std::size_t invokedCount_ = 0;
    std::size_t servedCount_ = 0;
    std::size_t handledInvocations_ = 0;
    std::size_t droppedOutboundCount_ = 0;
    std::size_t unrecognizedResponseCount_ = 0;
    std::size_t duplicateCorrelationCount_ = 0;
    std::size_t deferredSettlementCount_ = 0;
    std::size_t deferredCapacityRefusalCount_ = 0;
    std::size_t cancelledDeferredCount_ = 0;
    std::size_t unmatchedSettlementCount_ = 0;
    std::uint64_t correlationSequence_ = 0;

    mutable std::mutex mutex_;
};

}

#endif // MORIARTY_ENGINE_PROTOCOL_SESSION_H