//
// Native protocol execution implementation.
//
// One session is one ordinary independently registered state machine running on one
// established TCP connection. Each opportunity performs bounded inbound decoding,
// dispatches a bounded batch of messages and flushes a bounded amount outbound. No
// capability is executed inside a network-processing path beyond that bounded batch,
// and no centralized execution controller or second scheduler is involved.
//

#include <algorithm>

#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/project_registry.h"

namespace moriarty::engine::protocol
{

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

bool ProtocolSessionSettings::validate(std::string& message) const
{
    message.clear();

    if (maximumFrameBytes < minimumMaximumFrameBytes || maximumFrameBytes > maximumMaximumFrameBytes)
    {
        message = "the protocol frame maximum is outside its allowed range";
        return false;
    }

    if (maximumDispatchBatch == 0 || maximumDispatchBatch > 4096)
    {
        message = "the dispatch batch bound is outside its allowed range";
        return false;
    }

    if (receiveChunkBytes == 0 || sendChunkBytes == 0)
    {
        message = "the transfer chunk bounds must be positive";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// Diagnostic hub
// ---------------------------------------------------------------------------

void ProtocolDiagnosticHub::setCapacity(std::size_t capacity)
{
    std::lock_guard<std::mutex> lock(mutex_);
    capacity_ = capacity;
}

std::size_t ProtocolDiagnosticHub::capacity() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return capacity_;
}

bool ProtocolDiagnosticHub::subscribe(std::string_view streamId, std::string_view participant,
                                     const std::shared_ptr<ProtocolSession>& session, ProtocolError& error)
{
    error = ProtocolError();

    std::lock_guard<std::mutex> lock(mutex_);

    if (streamId.empty() || participant.empty() || !session)
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "a diagnostic subscription requires a stream identity, a participant and a session";
        return false;
    }

    // The explicit bound. Subscription beyond the capacity is refused and counted.
    if (subscribers_.size() >= capacity_)
    {
        ++refusedSubscriptionCount_;

        error.failure = ProtocolFailure::CapacityExhausted;
        error.message = "the diagnostic subscription capacity of " + std::to_string(capacity_) + " is exhausted";
        error.retryable = false;
        return false;
    }

    Subscriber subscriber;
    subscriber.streamId = streamId;
    subscriber.participant = participant;
    subscriber.session = session;

    subscribers_.push_back(subscriber);

    return true;
}

void ProtocolDiagnosticHub::unsubscribe(std::string_view streamId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    subscribers_.erase(std::remove_if(subscribers_.begin(), subscribers_.end(),
                                      [&streamId](const Subscriber& entry) { return entry.streamId == streamId; }),
                       subscribers_.end());
}

std::size_t ProtocolDiagnosticHub::unsubscribeParticipant(std::string_view participant)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t before = subscribers_.size();

    subscribers_.erase(std::remove_if(subscribers_.begin(), subscribers_.end(),
                                      [&participant](const Subscriber& entry) { return entry.participant == participant; }),
                       subscribers_.end());

    return before - subscribers_.size();
}

void ProtocolDiagnosticHub::publish(const std::string& framedRecord)
{
    // Strip the interim framing prefix if present, then decode the record exactly
    // once at the codec boundary. The established record contract is reused, so no
    // second diagnostic representation exists.

    std::string payload = framedRecord;

    const std::string prefix = moriarty::engine::diagnosticRecordPrefix;

    if (payload.compare(0, prefix.size(), prefix) == 0)
        payload.erase(0, prefix.size());

    // A trailing newline from the interim framing is not part of the record.
    while (!payload.empty() && (payload.back() == '\n' || payload.back() == '\r'))
        payload.pop_back();

    json::Document document;
    std::string failure;

    if (!json::Document::parse(payload, document, failure))
    {
        std::lock_guard<std::mutex> lock(mutex_);
        ++malformedCount_;
        return;
    }

    const Value record = valueFromJson(document.root());

    // A record whose root is not an object is not a diagnostic record under this
    // contract, so it is counted as malformed rather than published as though it were.
    if (!record.isObject())
    {
        std::lock_guard<std::mutex> lock(mutex_);
        ++malformedCount_;
        return;
    }

    // Copy the subscriber references under the lock, then enqueue outside it. The
    // producer never invokes a consumer synchronously and never depends on its
    // responsiveness.
    //
    // Each subscriber is addressed by its own stream identity, so several consumers receive
    // information independently and each association is unambiguous.
    struct Target
    {
        std::shared_ptr<ProtocolSession> session;
        std::string streamId;
    };

    std::vector<Target> targets;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        for (const Subscriber& subscriber : subscribers_)
        {
            const std::shared_ptr<ProtocolSession> session = subscriber.session.lock();
            if (!session)
                continue;

            Target target;
            target.session = session;
            target.streamId = subscriber.streamId;

            targets.push_back(target);
        }
    }

    std::size_t reached = 0;

    for (const Target& target : targets)
    {
        Message message;
        message.kind = MessageKind::Stream;
        message.streamId = target.streamId;
        message.hasStreamId = true;
        message.topic = "diagnostics";
        message.hasTopic = true;
        message.phase = StreamPhase::Chunk;
        message.content = record;

        ProtocolError error;
        if (target.session->enqueue(message, error))
            ++reached;
    }

    // The DiagnosticSink contract reports delivery by publication only. It never
    // claims a consumer received or processed anything, so no outcome is invented.
    if (reached != 0)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        ++publishedCount_;
    }
}

std::size_t ProtocolDiagnosticHub::subscriberCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return subscribers_.size();
}

std::size_t ProtocolDiagnosticHub::publishedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return publishedCount_;
}

std::size_t ProtocolDiagnosticHub::droppedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedCount_;
}

std::size_t ProtocolDiagnosticHub::refusedSubscriptionCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return refusedSubscriptionCount_;
}

std::size_t ProtocolDiagnosticHub::malformedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return malformedCount_;
}

std::string ProtocolSession::peerParticipant() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return peerParticipant_;
}

std::string ProtocolSession::peerWorkspace() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return peerWorkspace_;
}

bool ProtocolSession::isReady() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return ready_;
}

// ---------------------------------------------------------------------------
// Protocol context
// ---------------------------------------------------------------------------

ProtocolContext::ProtocolContext(ProtocolSessionSettings settings, CapabilityRegistry* sharedCapabilities)
    : settings_(settings),
      ownCapabilities_(defaultMaximumRegisteredCapabilities),
      capabilities_(sharedCapabilities)
{
}

CapabilityRegistry& ProtocolContext::capabilities()
{
    // The externally shared registry when one was supplied; otherwise the
    // context's own registry, exactly as before.
    return capabilities_ != nullptr ? *capabilities_ : ownCapabilities_;
}

ProtocolDiagnosticHub& ProtocolContext::diagnostics()
{
    return diagnostics_;
}

const ProtocolSessionSettings& ProtocolContext::settings() const
{
    return settings_;
}

std::shared_ptr<ProtocolSession> ProtocolContext::sessionForParticipant(std::string_view participant) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = sessions_.find(std::string(participant));
    if (found == sessions_.end())
        return std::shared_ptr<ProtocolSession>();

    return found->second.lock();
}

void ProtocolContext::attachParticipant(std::string_view participant,
                                        const std::shared_ptr<ProtocolSession>& session)
{
    std::lock_guard<std::mutex> lock(mutex_);
    sessions_[std::string(participant)] = session;
}

void ProtocolContext::detachParticipant(std::string_view participant)
{
    std::lock_guard<std::mutex> lock(mutex_);
    sessions_.erase(std::string(participant));
}

std::size_t ProtocolContext::participantCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return sessions_.size();
}

std::size_t ProtocolContext::broadcastNotify(std::string_view topic, const Value& content)
{
    // Copy the live sessions under the routing lock, then enqueue outside it: a
    // notification never enqueues against a context that is still mutating its
    // routing table, and one slow session never obstructs another.
    std::vector<std::shared_ptr<ProtocolSession>> targets;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        for (const auto& entry : sessions_)
        {
            const std::shared_ptr<ProtocolSession> session = entry.second.lock();

            if (session != nullptr)
                targets.push_back(session);
        }
    }

    std::size_t reached = 0;

    for (const std::shared_ptr<ProtocolSession>& session : targets)
    {
        // A session that has not announced itself cannot receive notifications.
        // Announcement is the participant identity: a session that has not
        // announced itself has none.
        if (session->participant().empty())
            continue;

        Message message;
        message.kind = MessageKind::Notify;
        message.topic = std::string(topic);
        message.hasTopic = true;
        message.content = content;

        ProtocolError error;

        if (session->enqueue(message, error))
            ++reached;
    }

    return reached;
}

void ProtocolContext::recordInvoked(std::string_view participant, std::string_view operation,
                                    std::string_view correlationId)
{
    const std::string participantName(participant);
    const std::string operationName(operation);
    const std::string key = participantName + "|" + operationName;

    std::lock_guard<std::mutex> lock(mutex_);

    InvocationActivityEntry& entry = invocationActivity_[key];

    entry.participant = participantName;
    entry.operation = operationName;
    ++entry.invokedCount;
    ++entry.outstandingCount;
    entry.lastLifecycle = "outstanding";

    if (!correlationId.empty())
        invocationCorrelations_[std::string(correlationId)] = key;
}

void ProtocolContext::recordSettled(std::string_view correlationId, bool succeeded)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto correlation = invocationCorrelations_.find(std::string(correlationId));

    if (correlation == invocationCorrelations_.end())
        return;

    const auto activity = invocationActivity_.find(correlation->second);

    if (activity != invocationActivity_.end())
    {
        if (activity->second.outstandingCount > 0)
            --activity->second.outstandingCount;

        activity->second.lastLifecycle = succeeded ? "settled" : "failed";
    }

    invocationCorrelations_.erase(correlation);
}

std::vector<InvocationActivityRecord> ProtocolContext::invocationActivity() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::vector<InvocationActivityRecord> observations;
    observations.reserve(invocationActivity_.size());

    for (const auto& entry : invocationActivity_)
    {
        InvocationActivityRecord observation;

        observation.participant = entry.second.participant;
        observation.operation = entry.second.operation;
        observation.invokedCount = entry.second.invokedCount;
        observation.outstandingCount = entry.second.outstandingCount;
        observation.lastLifecycle = entry.second.lastLifecycle;

        observations.push_back(std::move(observation));
    }

    return observations;
}

std::vector<ParticipantObservation> ProtocolContext::participantObservations() const
{
    std::vector<ParticipantObservation> result;

    // The one registry the context serves, observed const-ly.
    const CapabilityRegistry& registry = capabilities_ != nullptr ? *capabilities_ : ownCapabilities_;

    // Locally implemented participants: the engine's own native capabilities,
    // engine-wide in scope.
    for (const protocol::LocalRegistrationObservation& local : registry.localRegistrations())
    {
        ParticipantObservation observation;
        observation.participant = local.participant;
        observation.scopeState = protocol::engineWideScope;
        observation.connectionState = "engine";

        for (const CapabilityDeclaration& declaration : local.declarations)
        {
            if (observation.type.empty())
                observation.type = declaration.origin;

            observation.namespaces.push_back(declaration.namespaceName);

            for (const OperationDeclaration& operation : declaration.operations)
                observation.operations.push_back(declaration.namespaceName + "." + operation.name);
        }

        result.push_back(observation);
    }

    // Connected remote participants with their declared scope. The declared
    // workspace is resolved against the single established project registry;
    // an unregistered identity is reported as such and never implicitly
    // associated with another project.
    for (const protocol::RemoteRegistration& registration : registry.remoteRegistrations())
    {
        ParticipantObservation observation;
        observation.participant = registration.participant;
        observation.workspaceRoot = registration.workspaceRoot;

        for (const CapabilityDeclaration& declaration : registration.declarations)
        {
            if (observation.type.empty())
                observation.type = declaration.origin;

            observation.namespaces.push_back(declaration.namespaceName);

            for (const OperationDeclaration& operation : declaration.operations)
                observation.operations.push_back(declaration.namespaceName + "." + operation.name);
        }

        if (!registration.workspaceRoot.empty())
        {
            const projects::ProjectRegistry* projectRegistry = registry.projectAuthority();

            if (projectRegistry != nullptr)
            {
                const auto project = projectRegistry->findByWorkspace(registration.workspaceRoot);

                if (project.has_value())
                    observation.projectId = project->id;
            }

            observation.scopeState = observation.projectId.empty()
                ? protocol::unregisteredWorkspaceScope
                : protocol::projectBoundScope;
        }
        else
            observation.scopeState = protocol::engineWideScope;

        const std::shared_ptr<ProtocolSession> session = sessionForParticipant(registration.participant);

        if (session != nullptr)
        {
            observation.connectionState = "connected";
            observation.connectionId = session->connectionId();
        }
        else
            observation.connectionState = "disconnected";

        result.push_back(observation);
    }

    return result;
}

std::size_t ProtocolContext::malformedMessageCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return malformedMessageCount_;
}

std::size_t ProtocolContext::rejectedMessageCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return rejectedMessageCount_;
}

std::size_t ProtocolContext::disconnectCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return disconnectCount_;
}

std::size_t ProtocolContext::retirementCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return retirementCount_;
}

void ProtocolContext::recordMalformedMessage()
{
    std::lock_guard<std::mutex> lock(mutex_);
    ++malformedMessageCount_;
}

void ProtocolContext::recordRejectedMessage()
{
    std::lock_guard<std::mutex> lock(mutex_);
    ++rejectedMessageCount_;
}

void ProtocolContext::recordDisconnect()
{
    std::lock_guard<std::mutex> lock(mutex_);
    ++disconnectCount_;
}

void ProtocolContext::recordRetirement()
{
    std::lock_guard<std::mutex> lock(mutex_);
    ++retirementCount_;
}

// ---------------------------------------------------------------------------
// One protocol session
// ---------------------------------------------------------------------------

ProtocolSession::ProtocolSession(transport::ConnectionId id, transport::Socket socket,
                                 transport::Endpoint local, transport::Endpoint remote,
                                 const std::shared_ptr<transport::ConnectionDirectory>& directory,
                                 const transport::TcpTransportSettings& transportSettings,
                                 const std::shared_ptr<ProtocolContext>& context,
                                 StateValue initialState)
    : transport::TcpConnection(id, transport::ConnectionKind::Accepted, std::move(socket), local, remote,
                               directory, transportSettings, initialState),
      context_(context),
      decoder_(context ? context->settings().maximumFrameBytes : defaultMaximumFrameBytes),
      encoder_(context ? context->settings().maximumFrameBytes : defaultMaximumFrameBytes)
{
}

ProtocolSession::~ProtocolSession()
{
    // Retirement of a participant's remote registrations and diagnostic subscriptions
    // is ordinary destruction here. It does not depend on when a consumer releases
    // its last reference.
    if (context_ && !participant_.empty())
    {
        context_->diagnostics().unsubscribeParticipant(participant_);
        context_->capabilities().retireRemote(participant_);
        context_->detachParticipant(participant_);
        context_->recordRetirement();
    }
}

std::string ProtocolSession::implementationName() const
{
    return "protocol-session";
}

std::string ProtocolSession::describeState(StateValue value) const
{
    if (value == moriarty::engine::system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == moriarty::engine::system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == moriarty::engine::system::ERROR)
        return "system:ERROR";

    if (value == moriarty::engine::system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == moriarty::engine::system::FINISHED)
        return "system:FINISHED";

    if (value == session::HANDSHAKE)
        return "session:HANDSHAKE";

    if (value == session::SERVING)
        return "session:SERVING";

    if (value == session::DRAINING)
        return "session:DRAINING";

    if (value == session::CLOSING)
        return "session:CLOSING";

    return moriarty::engine::StateMachine::describeState(value);
}

std::string ProtocolSession::participant() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return participant_;
}


bool ProtocolSession::framingLost() const
{
    return decoder_.framingLost();
}

ProtocolSessionStatus ProtocolSession::status() const
{
    ProtocolSessionStatus status;

    status.connectionId = connectionId();
    status.participant = participant();
    status.stateName = describeState(currentState());
    status.ready = isReady();
    status.closed = isClosed();

    std::lock_guard<std::mutex> lock(mutex_);

    status.framesDecoded = decoder_.decodedCount();
    status.malformedMessageCount = malformedMessageCount_;
    status.rejectedMessageCount = rejectedMessageCount_;
    status.outstandingRequestCount = outstanding_.size();
    status.streamCount = streams_.size();
    status.inboundQueued = inbound_.size();
    status.outboundQueued = outbound_.size();
    status.droppedOutbound = droppedOutboundCount_;
    status.lastError = lastError_;

    if (context_)
        status.registeredRemoteCapabilities = context_->capabilities().remoteCapabilityCount();

    return status;
}

std::size_t ProtocolSession::framesDecoded() const
{
    return decoder_.decodedCount();
}

std::size_t ProtocolSession::malformedMessageCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return malformedMessageCount_;
}

std::size_t ProtocolSession::rejectedMessageCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return rejectedMessageCount_;
}

std::size_t ProtocolSession::invokedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return invokedCount_;
}

std::size_t ProtocolSession::servedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return servedCount_;
}


std::size_t ProtocolSession::handledInvocationCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return handledInvocations_;
}

std::size_t ProtocolSession::droppedOutboundCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedOutboundCount_;
}

std::size_t ProtocolSession::unrecognizedResponseCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return unrecognizedResponseCount_;
}

std::size_t ProtocolSession::duplicateCorrelationCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return duplicateCorrelationCount_;
}

// Deferred settlement accounting. Counts only; never payload contents.
std::size_t ProtocolSession::deferredInvocationCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return deferred_.size();
}

std::size_t ProtocolSession::deferredSettlementCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return deferredSettlementCount_;
}

std::size_t ProtocolSession::deferredCapacityRefusalCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return deferredCapacityRefusalCount_;
}

std::size_t ProtocolSession::cancelledDeferredCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return cancelledDeferredCount_;
}

std::size_t ProtocolSession::unmatchedSettlementCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return unmatchedSettlementCount_;
}

std::size_t ProtocolSession::outstandingCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return outstanding_.size();
}

std::size_t ProtocolSession::streamCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return streams_.size();
}

bool ProtocolSession::isOutstanding(std::string_view correlationId) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return outstanding_.find(std::string(correlationId)) != outstanding_.end();
}

// ---------------------------------------------------------------------------
// Transmission
// ---------------------------------------------------------------------------

bool ProtocolSession::enqueue(const Message& message, ProtocolError& error)
{
    error = ProtocolError();

    std::string payload = encodeMessage(message, error);
    if (!error.isNone())
        return false;

    std::string frame;
    if (!encoder_.encode(payload, frame, error))
        return false;

    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t capacity = context_ ? context_->settings().maximumOutboundQueuedMessages
                                          : defaultMaximumOutboundQueuedMessages;

    // Bounded outgoing storage. When capacity cannot hold another message the oldest
    // is dropped and counted, so an absent or slow consumer never obstructs
    // production and storage never accumulates without bound.
    if (outbound_.size() >= capacity)
    {
        outbound_.pop_front();
        ++droppedOutboundCount_;

        if (context_)
            context_->diagnostics().setCapacity(context_->settings().diagnosticCapacity);
    }

    outbound_.push_back(frame);

    return true;
}

bool ProtocolSession::originate(const std::string& operation, std::string_view receiver,
                                const Value& arguments, std::string& correlationId, ProtocolError& error)
{
    error = ProtocolError();

    std::lock_guard<std::mutex> lock(mutex_);

    // Correlation scope: this participant allocates its own identities and prefixes
    // them with its participant identity, so two participants can originate requests
    // concurrently without collision and without coordination.
    if (outstanding_.size() >= (context_ ? context_->settings().maximumOutstandingRequests
                                         : defaultMaximumOutstandingRequests))
    {
        error.failure = ProtocolFailure::OutstandingLimit;
        error.message = "the outstanding request capacity of " +
                        std::to_string(context_ ? context_->settings().maximumOutstandingRequests
                                               : defaultMaximumOutstandingRequests) + " is exhausted";
        error.retryable = false;
        return false;
    }

    correlationId = participant_ + ":" + std::to_string(++correlationSequence_);

    Message message;
    message.kind = MessageKind::Invoke;
    message.id = correlationId;
    message.hasId = true;
    message.hasParticipant = true;
    message.participant = participant_;
    message.operation = operation;
    message.hasOperation = true;

    if (!receiver.empty())
    {
        message.receiver = std::string(receiver);
        message.hasReceiver = true;
    }

    message.content = arguments;

    // Released before enqueueing so the encoding work is not performed while this
    // session's own lock is held across it.
    std::string payload = encodeMessage(message, error);
    if (!error.isNone())
    {
        outstanding_.erase(correlationId);
        return false;
    }

    std::string frame;
    if (!encoder_.encode(payload, frame, error))
    {
        outstanding_.erase(correlationId);
        return false;
    }

    const std::size_t capacity = context_ ? context_->settings().maximumOutboundQueuedMessages
                                          : defaultMaximumOutboundQueuedMessages;

    if (outbound_.size() >= capacity)
    {
        outbound_.pop_front();
        ++droppedOutboundCount_;
    }

    outbound_.push_back(frame);

    outstanding_[correlationId] = operation;
    ++invokedCount_;

    return true;
}

bool ProtocolSession::routeRemote(const InvocationRequest& request, ProtocolError& error)
{
    if (request.emitter == nullptr || request.correlationId.empty())
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "remote routing requires an emitter and correlation identity";
        error.executed = false;
        return false;
    }
    std::string correlationId;
    if (!originate(request.operation, request.receiver, request.arguments, correlationId, error))
        return false;
    std::weak_ptr<ProtocolSession> owner = shared_from_this();
    if (!request.emitter->defer(request.correlationId, [owner, correlationId] {
            const std::shared_ptr<ProtocolSession> session = owner.lock();
            if (session != nullptr)
            {
                ProtocolError cancellationError;
                session->requestCancellation(correlationId, cancellationError);
            }
        }))
    {
        error.failure = ProtocolFailure::OutstandingLimit;
        error.message = "the routed invocation could not claim deferred settlement";
        error.executed = false;
        return false;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    RoutedRequest routed;
    routed.requesterId = request.correlationId;
    routed.emitter = request.emitter;
    routedToRequester_[correlationId] = routed;
    return true;
}
bool ProtocolSession::requestCancellation(std::string_view correlationId, ProtocolError& error)
{
    error = ProtocolError();

    const std::string id(correlationId);

    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = outstanding_.find(id);
    if (found == outstanding_.end())
    {
        // An unrecognized identity is reported, not treated as a cancellation.
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "no outstanding request named " + id;
        error.retryable = false;
        return false;
    }

    Message message;
    message.kind = MessageKind::Cancel;
    message.id = id;
    message.hasId = true;
    message.hasParticipant = true;
    message.participant = participant_;

    std::string payload = encodeMessage(message, error);
    if (!error.isNone())
        return false;

    std::string frame;
    if (!encoder_.encode(payload, frame, error))
        return false;

    const std::size_t capacity = context_ ? context_->settings().maximumOutboundQueuedMessages
                                          : defaultMaximumOutboundQueuedMessages;

    if (outbound_.size() >= capacity)
    {
        outbound_.pop_front();
        ++droppedOutboundCount_;
    }

    outbound_.push_back(frame);

    // A cancellation request is recorded as a request only. It establishes nothing
    // about the outcome; settlement is reported by the peer.
    return true;
}

bool ProtocolSession::settleOutstanding(std::string_view correlationId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = outstanding_.find(std::string(correlationId));
    if (found == outstanding_.end())
        return false;

    // Terminal response semantics: the correlation identity is retired, so a repeat
    // of the same identity is unrecognized rather than mistaken for another execution.
    outstanding_.erase(found);

    return true;
}

void ProtocolSession::announceSelf()
{
    Message message;
    message.kind = MessageKind::Hello;
    message.hasParticipant = true;
    message.participant = participant_;

    ProtocolError error;
    enqueue(message, error);
}

void ProtocolSession::handleHello(const Message& message)
{
    // The peer participant is recorded so routing and responses can reference it, and it
    // is attached for routing so an invocation targeting a capability it provides can be
    // sent back over this same connection. TCP establishment roles do not determine
    // application invocation roles, so either participant may originate requests.
    if (message.hasParticipant && !message.participant.empty() && context_)
    {
        peerParticipant_ = message.participant;
        context_->attachParticipant(message.participant, shared_from_this());
    }

    // Mission 11.8: the peer's declared workspace root, when it announces one.
    // Absence stays absence; identity is never inferred from connection order,
    // the listening port, the process working directory or the display name.
    if (message.hasWorkspace && !message.workspace.empty())
        peerWorkspace_ = message.workspace;
}

void ProtocolSession::pumpInbound()
{
    const std::size_t chunkBytes = context_ ? context_->settings().receiveChunkBytes : 8192;

    // One bounded transport opportunity on the underlying connection: flush buffered
    // sends, then read up to the chunk bound while receive capacity allows. This is the
    // transport's own bounded work, not a second scheduler, and it is what actually moves
    // bytes between the operating system and this session. Without it the receive buffer
    // is never filled, so no inbound message would ever be decoded.
    const transport::TransferReport report = pump();

    if (report.failed)
    {
        lastError_ = report.message;
        state = session::CLOSING;
        return;
    }

    if (report.peerClosed)
    {
        // The peer shut down its send side in an orderly way, so the ordered stream is
        // gone and this connection settles.
        state = session::CLOSING;
        return;
    }

    // Empty, with reserved capacity. A sized vector would hold zero-filled bytes that
    // takeReceived appends after, so the decoder would be fed filler ahead of every real
    // frame and would read a nonsense length from it.
    std::vector<char> buffer;
    buffer.reserve(chunkBytes);

    // Bytes are then taken from the connection's own receive buffer. They are preserved
    // exactly, in order, with no framing and no interpretation at this layer.
    const std::size_t taken = takeReceived(buffer, chunkBytes);

    if (taken > 0)
        decoder_.feed(buffer.data(), taken);

    if (decoder_.framingLost())
    {
        // Framing integrity is lost, so the ordered stream can no longer be honoured.
        // Arbitrary bytes are not silently discarded and framing is not resumed: the
        // connection settles instead.
        lastError_ = "framing integrity lost";
        state = session::CLOSING;
        return;
    }

    decodeInboundFrames();
}

void ProtocolSession::decodeInboundFrames()
{
    Frame frame;
    ProtocolError error;

    const std::size_t capacity = context_ ? context_->settings().maximumInboundQueuedMessages
                                          : defaultMaximumInboundQueuedMessages;

    while (!decoder_.framingLost())
    {
        const FrameDecodeStatus status = decoder_.takeFrame(frame, error);

        if (status == FrameDecodeStatus::NeedMore)
            return;

        if (status == FrameDecodeStatus::Rejected)
        {
            lastError_ = error.describe();
            ++rejectedMessageCount_;

            if (context_)
                context_->recordRejectedMessage();

            state = session::CLOSING;
            return;
        }

        Message message;
        if (!decodeMessage(frame.payload, message, error))
        {
            lastError_ = error.describe();
            ++malformedMessageCount_;

            if (context_)
                context_->recordMalformedMessage();

            continue;
        }

        if (!validateMessage(message, error))
        {
            lastError_ = error.describe();
            ++rejectedMessageCount_;

            if (context_)
                context_->recordRejectedMessage();

            continue;
        }

        if (inbound_.size() >= capacity)
        {
            // Bounded inbound storage. The newest message is refused explicitly and
            // counted rather than silently accepted beyond the bound.
            lastError_ = "the inbound queue is at capacity";
            ++rejectedMessageCount_;

            if (context_)
                context_->recordRejectedMessage();

            continue;
        }

        inbound_.push_back(std::move(message));
    }
}

void ProtocolSession::flushOutbound()
{
    const std::size_t chunkBytes = context_ ? context_->settings().sendChunkBytes : 8192;

    std::size_t flushed = 0;

    while (!outbound_.empty() && flushed < chunkBytes)
    {
        ProtocolError error;
        const transport::SubmitOutcome outcome = submit(outbound_.front());

        if (!outcome.fullyAccepted())
        {
            // Submission is all-or-nothing and the stream is preserved: nothing is
            // discarded while the connection continues as a valid ordered stream.
            if (outcome.status == transport::SubmitStatus::Failed ||
                outcome.status == transport::SubmitStatus::ConnectionClosed)
            {
                lastError_ = outcome.describe();
                state = session::CLOSING;
                return;
            }

            // Temporarily unavailable: the message stays queued and is retried at a
            // later opportunity. Backpressure is therefore visible, not silent.
            return;
        }

        flushed += outcome.acceptedBytes;
        outbound_.pop_front();
    }
}

void ProtocolSession::dispatchBoundedBatch()
{
    const std::size_t batch = context_ ? context_->settings().maximumDispatchBatch
                                       : defaultMaximumDispatchBatch;

    std::size_t dispatched = 0;

    while (dispatched < batch && !inbound_.empty())
    {
        Message message = std::move(inbound_.front());
        inbound_.pop_front();

        handleMessage(message);
        ++dispatched;
    }
}

void ProtocolSession::execute()
{
    switch (state)
    {
        case session::HANDSHAKE:
        {
            if (participant_.empty())
            {
                // This participant announces itself. It is generated here because a
                // participant identity must be unique across connections and stable
                // for the life of the connection.
                participant_ = "engine-" + std::to_string(connectionId());
                announceSelf();
            }

            ready_ = true;

            if (context_)
                context_->attachParticipant(participant_, shared_from_this());

            state = session::SERVING;
        }

        break;

        case session::SERVING:
        {
            pumpInbound();

            if (state != session::SERVING)
                return;

            dispatchBoundedBatch();
            flushOutbound();

            // Peer closure ends the ordered stream, and lost framing integrity means the
            // stream can no longer be honoured. Either way this connection settles rather
            // than continuing to treat arbitrary bytes as an ordered stream.
            if (isClosed() || peerClosed() || framingLost())
            {
                lastError_ = lastError_.empty() ? "the connection closed" : lastError_;
                state = session::CLOSING;
            }
        }

        break;

        case session::DRAINING:
        {
            // Flush what is queued within bounds, then settle. A peer that never reads
            // cannot stall shutdown, because the drain window bounds it.
            dispatchBoundedBatch();
            flushOutbound();

            state = session::CLOSING;
        }

        break;

        case session::CLOSING:
        {
            settleResources(lastError_);

            // Mission 11.8 lifecycle: the routed invocations outstanding on this
            // connection are settled truthfully to the requesters that originated
            // them before the identity is retired.
            settleRoutedRequests();

            // The identity is retired at settlement rather than at destruction, so the
            // directory reports absence promptly and does not depend on when the last
            // owning reference is released. Identities are never reused, so a stale
            // reference still cannot address a subsequently created connection.
            retireIdentity();

            if (context_)
                context_->recordDisconnect();

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            state = session::DRAINING;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            state = session::CLOSING;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

void ProtocolSession::emit(std::string_view streamId, std::string_view topic, StreamPhase phase,
              const Value& content)
{
    Message message;
    message.kind = MessageKind::Stream;
    message.streamId = std::string(streamId);
    message.hasStreamId = true;
    message.topic = std::string(topic);
    message.hasTopic = true;
    message.phase = phase;
    message.content = content;

    ProtocolError error;
    enqueue(message, error);

    if (!error.isNone())
        lastError_ = error.describe();
}

bool ProtocolSession::defer(std::string_view correlationId, const InvocationCancellation& cancellation)
{
    const std::string id(correlationId);

    if (id.empty())
        return false;

    std::lock_guard<std::mutex> lock(mutex_);

    // An identity already claimed is not claimed again, so one request is never settled
    // twice by two execution contexts.
    if (deferred_.find(id) != deferred_.end())
        return false;

    // The explicit resource boundary. A claim beyond the configured capacity is refused
    // explicitly rather than accommodated.
    const std::size_t capacity = context_ ? context_->settings().maximumOutstandingRequests
                                          : defaultMaximumOutstandingRequests;

    if (deferred_.size() >= capacity)
    {
        ++deferredCapacityRefusalCount_;
        return false;
    }

    DeferredInvocation entry;
    entry.cancellation = cancellation;

    deferred_[id] = entry;

    return true;
}

void ProtocolSession::settle(std::string_view correlationId, const InvocationOutcome& outcome)
{
    const std::string id(correlationId);

    // The claim is taken under the mutex and the response is enqueued outside it, so
    // the non-recursive mutex is never held across encoding work or across capability
    // code from another context.
    bool cancellationRequested = false;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        const auto found = deferred_.find(id);

        if (found == deferred_.end())
        {
            // A settlement for an identity this session never claimed is counted and
            // dropped. It is never mistaken for the response to another execution.
            ++unmatchedSettlementCount_;
            return;
        }

        cancellationRequested = found->second.cancellationRequested;

        // Terminal settlement: the identity is retired, so a repeat is unmatched.
        deferred_.erase(found);
        ++deferredSettlementCount_;
    }

    InvocationOutcome reported = outcome;

    // A cancellation request establishes nothing about the outcome. What is reported is
    // what actually happened to the execution it interrupted.
    if (cancellationRequested && !reported.succeeded && reported.error.isNone())
    {
        reported.error.failure = ProtocolFailure::Cancelled;
        reported.error.message = "the invocation was cancelled before it settled";
        reported.error.executed = false;
        reported.error.retryable = false;
    }

    respondResult(id, reported);
}

void ProtocolSession::settleResources(const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (!reason.empty())
        lastError_ = reason;

    if (!participant_.empty())
    {
        // Withdraw this participant's diagnostic subscriptions and detach it from routing.
        if (context_)
        {
            context_->diagnostics().unsubscribeParticipant(participant_);
            context_->detachParticipant(participant_);
        }
    }

    // Every participant that registered on this connection has its capabilities retired,
    // because those capabilities belonged to it and no longer exist. Retiring only the
    // engine-side participant would leave a disconnected participant's registrations live,
    // and a reconnecting participant would then be answerable against obsolete
    // capabilities. A participant identity comes from its registration message, not
    // necessarily from a hello.
    if (context_)
    {
        for (const std::string& participant : registeredParticipants_)
        {
            context_->capabilities().retireRemote(participant);
            context_->diagnostics().unsubscribeParticipant(participant);

            // The participant is also detached from routing, so a stale reference cannot
            // address this connection afterwards.
            context_->detachParticipant(participant);
        }

        if (!peerParticipant_.empty())
        {
            context_->capabilities().retireRemote(peerParticipant_);
            context_->diagnostics().unsubscribeParticipant(peerParticipant_);
            context_->detachParticipant(peerParticipant_);
        }
    }

    registeredParticipants_.clear();

    // Outstanding requests are settled with the facts that are actually known: the
    // responses were never received. Nothing is invented about their outcome, no
    // potentially mutating invocation is replayed, and successful cancellation is not
    // inferred from the loss of communication.
    for (const auto& entry : outstanding_)
        lastError_ = lastError_.empty() ? "outstanding request " + entry.first + " was never answered" : lastError_;

    outstanding_.clear();
    // Deferred invocations that never settled are reported as unsettled facts. Nothing
    // is invented about their outcome, and no potentially mutating invocation is replayed.
    if (!deferred_.empty())
    {
        lastError_ = lastError_.empty()
                         ? "deferred invocations never settled: " + std::to_string(deferred_.size())
                         : lastError_;

        deferred_.clear();
    }

    streams_.clear();

    inbound_.clear();
    outbound_.clear();
}

void ProtocolSession::settleRoutedRequests()
{
    // Mission 11.8 lifecycle: the routed invocations outstanding on this
    // connection are settled truthfully to the requesters that originated
    // them. The settlement reports that the participant is gone and no outcome
    // is known. An in-flight invocation is never silently redirected to
    // another project, and nothing is invented about its result. The entries
    // are taken under the mutex and settled outside it, so the non-recursive
    // mutex is never held across another session's settlement.
    std::unordered_map<std::string, RoutedRequest> outstanding;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        outstanding = routedToRequester_;
        routedToRequester_.clear();
    }

    for (const auto& entry : outstanding)
    {
        if (entry.second.emitter == nullptr)
            continue;

        InvocationOutcome outcome;
        outcome.succeeded = false;
        outcome.error.failure = ProtocolFailure::ParticipantGone;
        outcome.error.message = "the participant providing the operation is no longer connected; no outcome is known";
        outcome.error.executed = false;
        outcome.error.retryable = false;

        entry.second.emitter->settle(entry.second.requesterId, outcome);
    }
}
void ProtocolSession::forwardRoutedResult(std::string_view requesterId, const Message& answered)
{
    Message response;
    response.kind = MessageKind::Result;
    response.id = std::string(requesterId);
    response.hasId = true;
    response.hasSettlement = true;
    response.succeeded = answered.succeeded;
    response.resultType = answered.resultType;
    response.content = answered.content;

    if (!answered.succeeded && answered.hasError)
    {
        response.hasError = true;
        response.error = answered.error;
    }

    ProtocolError error;
    enqueue(response, error);

    if (!error.isNone())
        lastError_ = error.describe();
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

void ProtocolSession::handleMessage(const Message& message)
{
    switch (message.kind)
    {
        case MessageKind::Hello:
        {
            handleHello(message);
        }

        break;

        case MessageKind::Register:
        {
            handleRegister(message);
        }

        break;

        case MessageKind::Unregister:
        {
            handleUnregister(message);
        }

        break;

        case MessageKind::Discover:
        {
            handleDiscover(message);
        }

        break;

        case MessageKind::Catalog:
        {
            // A catalog is a correlated response to a discovery this session
            // originated. It is settled through the response path.
            handleResult(message);
        }

        break;

        case MessageKind::Invoke:
        {
            handleInvoke(message);
        }

        break;

        case MessageKind::Result:
        {
            handleResult(message);
        }

        break;

        case MessageKind::Notify:
        {
            handleNotify(message);
        }

        break;

        case MessageKind::Stream:
        {
            handleStream(message);
        }

        break;

        case MessageKind::Cancel:
        {
            handleCancel(message);
        }

        break;

        default:
        {
            ++rejectedMessageCount_;

            if (context_)
                context_->recordRejectedMessage();
        }

        break;
    }
}

void ProtocolSession::handleRegister(const Message& message)
{
    if (!context_)
        return;

    ProtocolError error;

    // Mission 11.8: the registration's declared workspace root. The register
    // message carries it when present; otherwise the hello declaration stands.
    const std::string declaredWorkspace = message.hasWorkspace && !message.workspace.empty()
        ? message.workspace : peerWorkspace_;

    if (!context_->capabilities().registerRemote(message.participant, message.declarations, declaredWorkspace, error))
    {
        lastError_ = error.describe();
        ++rejectedMessageCount_;

        if (context_)
            context_->recordRejectedMessage();

        respondFailure(message.id.empty() ? std::string() : message.id, error);
        return;
    }

    // The participant that registered is recorded so its capabilities can be retired when
    // this connection ends, and it is attached for routing so an invocation targeting one
    // of its capabilities can be sent back over this connection. A participant identity
    // comes from its registration message, not necessarily from a hello.
    if (!message.participant.empty())
        context_->attachParticipant(message.participant, shared_from_this());

    std::lock_guard<std::mutex> lock(mutex_);

    for (const std::string& existing : registeredParticipants_)
        if (existing == message.participant)
            return;

    if (!message.participant.empty())
        registeredParticipants_.push_back(message.participant);
}

void ProtocolSession::handleUnregister(const Message& message)
{
    if (!context_)
        return;

    context_->capabilities().retireRemote(message.participant);
}

void ProtocolSession::handleDiscover(const Message& message)
{
    if (!context_)
    {
        respondFailure(message.id, ProtocolError());
        return;
    }

    Message response;
    response.kind = MessageKind::Catalog;
    response.id = message.id;
    response.hasId = true;
    response.hasSettlement = true;
    response.succeeded = true;
    response.declarations = context_->capabilities().catalog();
    response.resultType = "moriarty_catalog";

    ProtocolError error;
    enqueue(response, error);

    if (!error.isNone())
        lastError_ = error.describe();
}

void ProtocolSession::respondResult(std::string_view correlationId, const InvocationOutcome& outcome)
{
    // Mission 12 §6 diagnostic observability: the operation lifecycle is settled
    // against the invocation it answers.
    if (context_ != nullptr)
        context_->recordSettled(correlationId, outcome.succeeded);
    Message response;
    response.kind = MessageKind::Result;
    response.id = std::string(correlationId);
    response.hasId = true;
    response.hasSettlement = true;
    response.succeeded = outcome.succeeded;
    response.resultType = outcome.resultType;
    response.content = outcome.result;

    if (!outcome.succeeded)
    {
        response.hasError = true;
        response.error = outcome.error;
    }

    ProtocolError error;

    if (enqueue(response, error))
        return;

    // A response that could not be delivered is not delivered. Leaving the correlation
    // unsettled would leave the requester waiting indefinitely for a response that
    // will never arrive, so the loss is reported instead. The report carries the
    // failure that actually occurred, and being small it frames into one frame.
    lastError_ = error.describe();

    Message report;
    report.kind = MessageKind::Result;
    report.id = std::string(correlationId);
    report.hasId = true;
    report.hasSettlement = true;
    report.succeeded = false;
    report.hasError = true;
    report.error = error;

    if (report.error.failure == ProtocolFailure::None)
    {
        report.error.failure = ProtocolFailure::Internal;
        report.error.message = "the response could not be delivered";
        report.error.retryable = false;
    }

    ProtocolError reportError;

    if (!enqueue(report, reportError))
    {
        // Even the report could not be delivered on this connection. Nothing further
        // can be stated, so the loss is recorded rather than invented.
        lastError_ = reportError.describe();
    }
}

void ProtocolSession::respondFailure(std::string_view correlationId, const ProtocolError& error)
{
    InvocationOutcome outcome;
    outcome.succeeded = false;
    outcome.error = error;

    respondResult(correlationId, outcome);
}

void ProtocolSession::handleInvoke(const Message& message)
{
    if (!context_)
    {
        respondFailure(message.id, ProtocolError());
        return;
    }

    ++invokedCount_;
    ++handledInvocations_;
    // Mission 12 §6 diagnostic observability: the originating participant, the
    // capability namespace and operation, and this invocation are accounted.
    const std::string origin = message.hasParticipant ? message.participant : participant_;

    context_->recordInvoked(origin, message.operation, message.id);

    // The protocol-provided diagnostic subscription. It is part of the protocol's own
    // service surface rather than a production capability, and it is invoked through
    // the same logical invocation infrastructure as everything else.
    if (message.operation == "diagnostics.subscribe")
    {
        const std::string streamId = "diagnostics-" + std::to_string(connectionId());

        ProtocolError error;
        if (!context_->diagnostics().subscribe(streamId, participant_, shared_from_this(), error))
        {
            respondFailure(message.id, error);
            return;
        }

        Message response;
        response.kind = MessageKind::Result;
        response.id = message.id;
        response.hasId = true;
        response.hasSettlement = true;
        response.succeeded = true;
        response.resultType = "diagnostic_subscription";

        Value content = Value::object();
        content.setMember("streamId", Value::text(streamId));
        content.setMember("topic", Value::text("diagnostics"));
        response.content = content;

        enqueue(response, error);

        // The subscription begins as a stream immediately, so a consumer observes it
        // through the ordinary stream contract rather than a special channel.
        Message begin;
        begin.kind = MessageKind::Stream;
        begin.streamId = streamId;
        begin.hasStreamId = true;
        begin.topic = "diagnostics";
        begin.phase = StreamPhase::Begin;

        enqueue(begin, error);

        ++servedCount_;
        return;
    }

    InvocationRequest request;
    request.operation = message.operation;
    request.receiver = message.receiver;
    request.arguments = message.content;

    // The correlation identity of this invocation is provided here, so a capability
    // that settles later answers the request that produced it. Identity is never
    // recovered from presentation text.
    request.correlationId = message.id;

    // The serving session is the emitter for this invocation, so a capability that
    // produces incremental information publishes it through the common stream contract
    // rather than through any transport-specific channel.
    request.emitter = this;

    InvocationOutcome outcome;
    ProtocolError error;

    // A locally implemented capability is served directly: no transmission and no
    // serialization is involved.
    if (context_->capabilities().invoke(request, outcome, error))
    {
        // An invocation claimed for deferred settlement is not answered here. Its
        // terminal response arrives later through the emitter, correlated to this
        // identity, from whatever execution context the capability's own work runs in.
        if (outcome.deferred)
        {
            ++servedCount_;
            return;
        }

        respondResult(message.id, outcome);
        ++servedCount_;
        return;
    }

    // A remotely registered capability is routed to the participant that registered
    // it. This session originates an ordinary logical invocation, so both participants
    // can originate requests over one established connection.
    const std::string owner = context_->capabilities().participantForOperation(message.operation);

    if (!owner.empty() && owner != participant_)
    {
        const std::shared_ptr<ProtocolSession> ownerSession = context_->sessionForParticipant(owner);

        if (ownerSession)
        {
            std::string correlationId;

            if (ownerSession->originate(message.operation, message.receiver, message.content, correlationId, error))
            {
                // The routed invocation is outstanding on the owning session. The answer
                // is correlated back to the requester that originated it, so a native
                // participant can invoke a capability implemented by a peer, and the peer's
                // implementation never learns which invocation language started the request.
                std::lock_guard<std::mutex> routingLock(mutex_);

                RoutedRequest routed;
                routed.requesterId = message.id;
                routed.requester = shared_from_this();

                routedToRequester_[correlationId] = routed;

                ++servedCount_;
                return;
            }

            respondFailure(message.id, error);
            return;
        }

        error.failure = ProtocolFailure::ParticipantGone;
        error.message = "the participant providing " + message.operation + " is no longer connected";
        error.executed = false;
        error.retryable = false;

        respondFailure(message.id, error);
        return;
    }

    if (error.isNone())
    {
        error.failure = ProtocolFailure::UnknownOperation;
        error.message = "no capability provides " + message.operation;
        error.executed = false;
        error.retryable = false;
    }

    respondFailure(message.id, error);
}

void ProtocolSession::handleResult(const Message& message)
{
    // The routing observation is taken under the mutex and the forwarding happens
    // outside it. The mutex is not recursive, and the requester of a routed invocation may
    // be this same session, so forwarding while holding it would deadlock the processing
    // context rather than merely delay it.
    std::string requesterId;
    std::shared_ptr<ProtocolSession> requester;
    InvocationEmitter* routedEmitter = nullptr;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto found = outstanding_.find(message.id);
        if (found == outstanding_.end())
        {
            ++unrecognizedResponseCount_;
            return;
        }
        outstanding_.erase(found);
        settled_.push_back(message);
        const std::size_t capacity = context_ ? context_->settings().maximumOutstandingRequests
                                              : defaultMaximumOutstandingRequests;
        while (settled_.size() > capacity)
            settled_.pop_front();
        const auto routed = routedToRequester_.find(message.id);
        if (routed != routedToRequester_.end())
        {
            requesterId = routed->second.requesterId;
            requester = routed->second.requester.lock();
            routedEmitter = routed->second.emitter;
            routedToRequester_.erase(routed);
        }
    }

    if (routedEmitter != nullptr)
    {
        InvocationOutcome outcome;
        outcome.succeeded = message.succeeded;
        outcome.result = message.content;
        outcome.resultType = message.resultType;
        if (message.hasError)
            outcome.error = message.error;
        routedEmitter->settle(requesterId, outcome);
        return;
    }
    if (requester == nullptr)
        return;
    requester->forwardRoutedResult(requesterId, message);
}

void ProtocolSession::handleNotify(const Message& message)
{
    // A notification is an occurrence, not an invocation. It creates no reply
    // obligation, so nothing is correlated and nothing is answered.
    notified_.push_back(message);

    const std::size_t capacity = context_ ? context_->settings().maximumOutstandingRequests
                                          : defaultMaximumOutstandingRequests;

    while (notified_.size() > capacity)
        notified_.pop_front();
}

void ProtocolSession::handleStream(const Message& message)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t capacity = context_ ? context_->settings().maximumActiveStreams
                                          : defaultMaximumActiveStreams;

    auto found = streams_.find(message.streamId);

    if (found == streams_.end())
    {
        if (message.phase == StreamPhase::Begin)
        {
            if (streams_.size() >= capacity)
            {
                ++rejectedMessageCount_;

                if (context_)
                    context_->recordRejectedMessage();

                return;
            }

            StreamState stream;
            stream.streamId = message.streamId;
            stream.topic = message.topic;
            stream.originId = message.id;

            streams_[message.streamId] = stream;
            return;
        }

        // A chunk or terminal phase for an unknown stream is counted, not invented.
        ++unrecognizedResponseCount_;
        return;
    }

    StreamState& stream = found->second;

    if (stream.terminal)
    {
        // A terminal phase settles the stream. Anything after it is unrecognized.
        ++unrecognizedResponseCount_;
        return;
    }

    if (message.phase == StreamPhase::Chunk)
        ++stream.chunks;

    if (isTerminalPhase(message.phase))
    {
        stream.terminal = true;

        if (message.hasError)
            lastError_ = message.error.describe();
    }
}

void ProtocolSession::handleCancel(const Message& message)
{
    // A cancellation request for a deferred invocation reaches the capability's own
    // execution. The handler is taken under the mutex and invoked outside it, so the
    // non-recursive mutex is never held across capability code.
    InvocationCancellation cancellation;
    bool claimedDeferred = false;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        const auto deferred = deferred_.find(message.id);

        if (deferred != deferred_.end())
        {
            claimedDeferred = true;
            cancellation = deferred->second.cancellation;
            deferred->second.cancellationRequested = true;
            ++cancelledDeferredCount_;
        }
    }

    if (claimedDeferred)
    {
        // A cancellation request establishes nothing about the outcome. The capability's
        // own execution reports what actually happened when it settles.
        if (cancellation)
            cancellation();

        return;
    }

    std::lock_guard<std::mutex> lock(mutex_);

    // Cancellation of an outstanding request settles it with an explicit structured
    // cause. It is a settlement, not a claim about the peer's execution.
    const auto found = outstanding_.find(message.id);

    if (found != outstanding_.end())
    {
        outstanding_.erase(found);

        ProtocolError error;
        error.failure = ProtocolFailure::Cancelled;
        error.message = "the request " + message.id + " was cancelled";
        error.executed = false;
        error.retryable = false;

        settled_.push_back(Message());
        settled_.back().kind = MessageKind::Result;
        settled_.back().id = message.id;
        settled_.back().hasId = true;
        settled_.back().hasSettlement = true;
        settled_.back().succeeded = false;
        settled_.back().hasError = true;
        settled_.back().error = error;

        const std::size_t capacity = context_ ? context_->settings().maximumOutstandingRequests
                                              : defaultMaximumOutstandingRequests;

        while (settled_.size() > capacity)
            settled_.pop_front();

        return;
    }

    auto streamFound = streams_.find(message.streamId);

    if (streamFound != streams_.end() && !streamFound->second.terminal)
    {
        streamFound->second.terminal = true;
        return;
    }

    ++unrecognizedResponseCount_;
}

// Bounded observation of settled responses and notifications, for an owner to drain.
std::deque<Message> ProtocolSession::takeSettledResults(std::size_t limit)
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::deque<Message> result;

    std::size_t taken = 0;
    while (taken < limit && !settled_.empty())
    {
        result.push_back(std::move(settled_.front()));
        settled_.pop_front();
        ++taken;
    }

    return result;
}

std::deque<Message> ProtocolSession::takeNotifications(std::size_t limit)
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::deque<Message> result;

    std::size_t taken = 0;
    while (taken < limit && !notified_.empty())
    {
        result.push_back(std::move(notified_.front()));
        notified_.pop_front();
        ++taken;
    }

    return result;
}

bool ProtocolSession::beginStream(const std::string& streamId, std::string_view topic,
                                 std::string_view originId, ProtocolError& error)
{
    error = ProtocolError();

    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t capacity = context_ ? context_->settings().maximumActiveStreams
                                          : defaultMaximumActiveStreams;

    if (streams_.size() >= capacity)
    {
        error.failure = ProtocolFailure::CapacityExhausted;
        error.message = "the active stream capacity of " + std::to_string(capacity) + " is exhausted";
        error.retryable = false;
        return false;
    }

    StreamState stream;
    stream.streamId = streamId;
    stream.topic = std::string(topic);
    stream.originId = std::string(originId);

    streams_[streamId] = stream;

    Message begin;
    begin.kind = MessageKind::Stream;
    begin.streamId = streamId;
    begin.hasStreamId = true;
    begin.topic = stream.topic;
    begin.phase = StreamPhase::Begin;

    std::string payload = encodeMessage(begin, error);
    if (!error.isNone())
    {
        streams_.erase(streamId);
        return false;
    }

    std::string frame;
    if (!encoder_.encode(payload, frame, error))
    {
        streams_.erase(streamId);
        return false;
    }

    const std::size_t outboundCapacity = context_ ? context_->settings().maximumOutboundQueuedMessages
                                                 : defaultMaximumOutboundQueuedMessages;

    if (outbound_.size() >= outboundCapacity)
    {
        outbound_.pop_front();
        ++droppedOutboundCount_;
    }

    outbound_.push_back(frame);

    return true;
}

void ProtocolSession::endStream(const std::string& streamId, bool succeeded, const ProtocolError& error)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = streams_.find(streamId);
    if (found == streams_.end() || found->second.terminal)
        return;

    found->second.terminal = true;

    Message terminal;
    terminal.kind = MessageKind::Stream;
    terminal.streamId = streamId;
    terminal.hasStreamId = true;
    terminal.topic = found->second.topic;
    terminal.phase = succeeded ? StreamPhase::End : StreamPhase::Fail;

    if (!succeeded)
    {
        terminal.hasError = true;
        terminal.error = error;
    }

    ProtocolError encodeError;
    std::string payload = encodeMessage(terminal, encodeError);
    if (!encodeError.isNone())
        return;

    std::string frame;
    if (!encoder_.encode(payload, frame, encodeError))
        return;

    const std::size_t outboundCapacity = context_ ? context_->settings().maximumOutboundQueuedMessages
                                                 : defaultMaximumOutboundQueuedMessages;

    if (outbound_.size() >= outboundCapacity)
    {
        outbound_.pop_front();
        ++droppedOutboundCount_;
    }

    outbound_.push_back(frame);
}

}