//
// The provider connection implementation (Mission 11.1, §7).
//
// The connection consumes outgoing inference requests and produces incoming
// inference information. It knows nothing of the agentic loop: the loop
// arranges requests into the queue, and this connection settles resolved
// information through the existing persistence infrastructure. Provider
// resolution uses the existing provider registry and configuration
// interpretation; network work runs in the driver's own isolated context.
//

#include "moriarty/engine/provider_connection.h"

#include <chrono>

namespace moriarty::engine::connection
{

namespace
{

protocol::ProtocolError failure(protocol::ProtocolFailure kind, const std::string& message,
                                bool executed, bool retryable)
{
    protocol::ProtocolError error;

    error.failure = kind;
    error.message = message;
    error.executed = executed;
    error.retryable = retryable;

    return error;
}

bool reportsProviderProgress(const std::string& providerIdentity)
{
    return providerIdentity == "llamacpp" || providerIdentity == "openai-compatible";
}

}

bool ProviderConnectionSettings::validate(std::string& message) const
{
    if (pollInterval.count() <= 0)
    {
        message = "the provider connection poll interval must be positive";
        return false;
    }

    if (idleTimeout.count() < 0)
    {
        message = "the no-progress bound must not be negative; zero removes it";
        return false;
    }

    if (totalTimeout.count() < 0)
    {
        message = "the absolute duration bound must not be negative; zero removes it";
        return false;
    }

    return true;
}

bool ProviderConnectionSettings::loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                                       ProviderConnectionSettings& output, std::string& message)
{
    // An absent inference section is not an error: every value keeps its
    // documented default. A present section of the wrong kind is reported.
    if (!engineConfiguration.has("inference"))
    {
        message.clear();
        return output.validate(message);
    }

    configuration::Configuration section;
    std::string sectionMessage;

    if (!engineConfiguration.section("inference", section, sectionMessage))
    {
        message = sectionMessage;
        return false;
    }

    std::string valueMessage;

    std::int64_t idleMs = output.idleTimeout.count();

    if (!section.optionalInteger("idleTimeoutMs", idleMs, idleMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    std::int64_t totalMs = output.totalTimeout.count();

    if (!section.optionalInteger("totalTimeoutMs", totalMs, totalMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    output.idleTimeout = std::chrono::milliseconds(idleMs);
    output.totalTimeout = std::chrono::milliseconds(totalMs);

    return output.validate(message);
}


ProviderConnection::ProviderConnection(ProviderConnectionSettings settings,
                                       std::string sessionId,
                                       queue::OutgoingInferenceQueue* outgoing,
                                       inference::InferenceProviderRegistry& providers,
                                       configuration::ConfigurationStore* configurationStore,
                                       protocol::CapabilityRegistry* capabilityRegistry,
                                       std::shared_ptr<session::SessionStore> sessionStore,
                                       session::NowTracker* nowTracker,
                                       commander::MissionCommanderRegistry* commanders)
    : settings_(std::move(settings)),
      sessionId_(std::move(sessionId)),
      outgoing_(outgoing),
      providers_(providers),
      configurationStore_(configurationStore),
      capabilityRegistry_(capabilityRegistry),
      sessionStore_(std::move(sessionStore)),
      nowTracker_(nowTracker),
      commanders_(commanders)
{
    state = conn::WAIT;
}

ProviderConnection::~ProviderConnection() = default;

std::string ProviderConnection::implementationName() const
{
    return "native-provider-connection";
}

std::string ProviderConnection::describeState(StateValue value) const
{
    switch (value)
    {
        case system::INITIALIZING:
            return "initializing";
        case conn::WAIT:
            return "wait: monitoring the outgoing inference queue";
        case conn::RESOLVE:
            return "resolve: resolving the configured provider and beginning the request";
        case conn::STREAM:
            return "stream: receiving and publishing the provider stream into NOW";
        case conn::SETTLE:
            return "settle: accounting for the known outcome and releasing resources";
        case conn::PERSIST:
            return "persist: committing the resolved outcome exactly once";
        case conn::SHUTDOWN:
            return "shutdown: settling";
        case system::SHUTDOWN:
            return "shutdown";
        case system::ERROR:
            return "error";
        case system::FINISHED:
            return "finished";
        default:
            return "unknown";
    }
}

void ProviderConnection::requestCancellation()
{
    cancellationRequested_ = true;
}

std::size_t ProviderConnection::requestsServed() const
{
    return requestsServed_;
}

std::size_t ProviderConnection::eventsPublished() const
{
    return eventsPublished_;
}

bool ProviderConnection::persistenceConfirmed() const
{
    return persistenceConfirmed_;
}

const std::string& ProviderConnection::persistenceMessage() const
{
    return persistenceMessage_;
}

std::chrono::milliseconds ProviderConnection::executionWait() const
{
    // The WAIT state performs its own bounded blocking queue acquisition; the
    // between-opportunity interval stays short.
    return std::chrono::milliseconds(5);
}

void ProviderConnection::resolve()
{
    const std::shared_ptr<const provider::ProviderConfiguration> configuration =
        configurationStore_ ? configurationStore_->tryAcquireProviders() : nullptr;

    if (configuration == nullptr)
    {
        // The absence is reported, never accommodated: the connection returns
        // to waiting and the failure is stated truthfully.
        persistenceMessage_ = "the provider configuration is not available";
        state = conn::SETTLE;
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the provider configuration is not available", false, true);
        return;
    }

    const std::string& requestedProvider = !activeRequest_.provider.empty()
        ? activeRequest_.provider
        : settings_.providerSelection;

    const provider::ProviderEntry* entry = requestedProvider.empty()
        ? configuration->findByRole(provider::Role::Intent)
        : configuration->findById(requestedProvider);

    if (entry == nullptr)
    {
        persistenceMessage_ = requestedProvider.empty()
            ? "the provider configuration carries no entry for the intent role"
            : "no configured provider entry named " + requestedProvider;
        accumulated_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     persistenceMessage_, false, false);
        state = conn::SETTLE;
        return;
    }

    provider_ = providers_.selectFor(*entry);

    if (provider_ == nullptr)
    {
        // An absent or unsupported provider is reported explicitly. Nothing is
        // invented about communication that cannot happen.
        persistenceMessage_ = "no registered inference provider can communicate with entry "
            + entry->id + " (" + entry->provider + ", "
            + provider::describeProviderKind(entry->kind) + ")";
        accumulated_.error = failure(protocol::ProtocolFailure::Internal, persistenceMessage_,
                                     false, true);
        state = conn::SETTLE;
        return;
    }

    providerLabel_ = entry->label.empty() ? entry->id : entry->label;
    providerIdentity_ = entry->provider;

    sessionConfig_ = inference::ProviderSessionConfig();
    sessionConfig_.protocol = entry->apiProtocol.value_or(std::string("http"));
    sessionConfig_.hostname = entry->apiHostname.value_or(std::string());
    sessionConfig_.port = entry->apiPort.value_or(0);
    sessionConfig_.path = entry->apiPath.value_or(std::string());
    if (!activeRequest_.model.empty())
        sessionConfig_.model = activeRequest_.model;
    else if (!settings_.modelOverride.empty())
        sessionConfig_.model = settings_.modelOverride;
    else
        sessionConfig_.model = entry->modelName;

    if (sessionConfig_.model.empty())
    {
        persistenceMessage_ = "the provider entry carries no model identifier";
        accumulated_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     persistenceMessage_, false, false);
        state = conn::SETTLE;
        return;
    }

    sessionConfig_.sampling = activeRequest_.sampling;

    if (entry->reasoningEffort.has_value() && !entry->reasoningEffort->empty())
        sessionConfig_.sampling.reasoningEffort = *entry->reasoningEffort;

    // Mission 13.3: the session's reasoning budget setting is honoured only
    // for an entry that actually takes a count. A provider that does not is
    // never sent a budget, regardless of the session setting, and no different
    // budget substitutes for it. An off-ladder value is reported as absence.
    sessionConfig_.sampling.reasoningBudgetSupported =
        provider::supportsReasoningTokenBudget(*entry);
    if (sessionConfig_.sampling.reasoningBudgetSupported)
    {
        if (sessionConfig_.sampling.reasoningBudgetTokens.has_value())
            sessionConfig_.sampling.reasoningBudgetTokens =
                provider::normalizeReasoningBudgetTokens(*sessionConfig_.sampling.reasoningBudgetTokens);
        else if (entry->reasoningBudgetTokens.has_value())
            sessionConfig_.sampling.reasoningBudgetTokens =
                provider::normalizeReasoningBudgetTokens(*entry->reasoningBudgetTokens);
    }
    else
        sessionConfig_.sampling.reasoningBudgetTokens.reset();

    sessionConfig_.returnProgress = reportsProviderProgress(providerIdentity_);

    if (activeRequest_.includeTools && settings_.includeTools && capabilityRegistry_ != nullptr)
    {
        std::string message;

        // The universal common parameters this configuration offers. Absence is
        // not an error: the setting takes its documented default, and a value of
        // another kind is reported rather than coerced.
        inference::ModelToolSettings toolSettings;
        std::string settingsMessage;

        const auto engineConfiguration = configurationStore_ != nullptr
            ? configurationStore_->tryAcquireEngine()
            : nullptr;

        if (engineConfiguration != nullptr)
            inference::ModelToolSettings::loadFromConfiguration(*engineConfiguration,
                                              toolSettings, settingsMessage);

        // Mission 11.8: the model-facing catalog is built from the originating
        // session's established project identity, so inference, translation and
        // accounting agree on one catalog.
        adapter_.encodeCatalog(capabilityRegistry_->catalogFor(sessionId_), sessionConfig_.tools, message,
                              toolSettings.offeredParameters());

        if (!message.empty())
        {
            persistenceMessage_ = "the capability catalog could not be encoded for the model: " + message;
            accumulated_.error = failure(protocol::ProtocolFailure::Internal, persistenceMessage_,
                                         false, false);
            state = conn::SETTLE;
            return;
        }
    }

    submit();
}

void ProviderConnection::submit()
{
    std::string message;

    // The connection serves the request's own messages. The common tool
    // parameters instruction leads them when this encoding offered the
    // universal parameters; a disabled configuration states nothing.
    std::vector<inference::CanonicalMessage> messages = activeRequest_.messages;

    adapter_.applyCommonParameterInstruction(messages);

    session_ = provider_->startSession(sessionConfig_, messages, message);

    if (session_ == nullptr)
    {
        persistenceMessage_ = "the streaming request could not be submitted: " + message;
        accumulated_.error = failure(protocol::ProtocolFailure::Internal, persistenceMessage_,
                                     false, true);
        state = conn::SETTLE;
        return;
    }

    // NOW begins: the request is being assembled, and its evolving information
    // is observable while it runs.
    if (nowTracker_ != nullptr && !sessionId_.empty())
        nowTracker_->beginRequest(sessionId_, activeRequest_.requestId, providerLabel_,
                                  sessionConfig_.model);

    startedAt_ = std::chrono::steady_clock::now();
    lastProgressAt_ = startedAt_;

    inference::InferenceEvent submitted;
    submitted.kind = inference::InferenceEventKind::Submitted;
    pendingEvents_.push_back(std::move(submitted));

    state = conn::STREAM;
}

void ProviderConnection::stream()
{
    if (cancellationRequested_)
    {
        const std::size_t received = session_ ? session_->bytesReceived() : 0;

        if (session_)
            session_->cancel();

        accumulated_.error = failure(protocol::ProtocolFailure::Cancelled,
                                     "the inference request was cancelled", received > 0, false);
        state = conn::SETTLE;
        return;
    }

    // The connection owns its own bounds. It reports which one actually fired
    // rather than inventing an outcome; a zero bound never fires.
    const TimeoutBound bound = elapsedBound();

    if (bound != TimeoutBound::NONE)
    {
        const std::size_t received = session_ ? session_->bytesReceived() : 0;

        if (session_)
            session_->cancel();

        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                    bound == TimeoutBound::NO_PROGRESS
                                        ? "no provider progress for " +
                                          std::to_string(settings_.idleTimeout.count()) +
                                          " ms; the request's no-progress bound fired"
                                        : "the request exceeded its absolute duration bound of " +
                                          std::to_string(settings_.totalTimeout.count()) + " ms",
                                    received > 0, true);

        state = conn::SETTLE;
        return;

    }

    const std::size_t before = session_ ? session_->bytesReceived() : 0;

    if (session_)
        session_->poll(pendingEvents_);

    if (session_ && session_->bytesReceived() != before)
        lastProgressAt_ = std::chrono::steady_clock::now();

    // Bounded publication per opportunity. Received information is never
    // discarded: the remainder waits in the pending queue.
    std::size_t published = 0;

    while (published < settings_.streamIncrementEvents && !pendingEvents_.empty())
    {
        const inference::InferenceEvent event = pendingEvents_.front();
        pendingEvents_.erase(pendingEvents_.begin());
        ++published;

        switch (event.kind)
        {
            case inference::InferenceEventKind::Content:
                accumulated_.text += event.text;
                break;
            case inference::InferenceEventKind::Thinking:
                accumulated_.thinking += event.text;
                break;
            case inference::InferenceEventKind::FinishReason:
                accumulated_.finishReason = event.text;
                break;
            case inference::InferenceEventKind::Usage:
                accumulated_.usage = event.usage;
                break;
            case inference::InferenceEventKind::PrefillProgress:
                accumulated_.lastProgress = event.progress;

                // Real provider progress is progress: it resets the
                // no-progress bound, so a progressing prefill is never cut
                // short by the bound.
                lastProgressAt_ = std::chrono::steady_clock::now();
                break;
            default:
                break;
        }

        publishEvent(event);
    }

    if (session_ == nullptr)
        return;

    const inference::SessionStatus status = session_->status();

    if (status == inference::SessionStatus::Completed)
    {
        // Translate every streamed tool call into canonical capability form.
        // Incomplete or malformed calls are reported as such and are never
        // dispatched from anywhere here.
        for (const inference::RawToolCall& raw : session_->rawToolCalls())
        {
            accumulated_.toolCalls.push_back(
                adapter_.translateCall(raw.index, raw.callId, raw.functionName, raw.arguments));
        }

        // The provider-reported rejected tool invocations are preserved as
        // reported evidence of this request (Mission 21). Nothing here executes
        // or translates them; they reach WAS exactly once with the outcome and
        // are notified to the session's Mission Commander after that commitment.
        accumulated_.rejectedCalls = session_->rejectedToolCalls();

        accumulated_.malformedChunkCount = session_->malformedChunkCount();
        accumulated_.succeeded = true;

        state = conn::SETTLE;
        return;
    }

    if (status == inference::SessionStatus::Failed)
    {
        accumulated_.malformedChunkCount = session_->malformedChunkCount();
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                    session_->errorDescription(),
                                    session_->bytesReceived() > 0, true);

        // Tool calls streamed before the failure are incomplete information:
        // preserved with their available arguments, identity and the failure
        // reason that settled the request, never dispatchable.
        preserveStreamedCallsIncomplete(accumulated_.error.message);

        state = conn::SETTLE;
        return;
    }

    if (status == inference::SessionStatus::Aborted)
    {
        accumulated_.malformedChunkCount = session_->malformedChunkCount();
        accumulated_.error = failure(protocol::ProtocolFailure::Cancelled,
                                    session_->errorDescription(),
                                    session_->bytesReceived() > 0, false);

        preserveStreamedCallsIncomplete(accumulated_.error.message);

        state = conn::SETTLE;
    }
}

void ProviderConnection::preserveStreamedCallsIncomplete(const std::string& failureReason)
{
    // The request did not complete, so every tool call streamed so far is an
    // incomplete invocation: it is carried with its available argument text,
    // its identity and the failure that settled the request. Nothing here
    // dispatches it; the loop never executes an incomplete invocation.
    if (session_ == nullptr)
        return;

    for (const inference::RawToolCall& raw : session_->rawToolCalls())
    {
        inference::CanonicalToolCall call =
            adapter_.translateCall(raw.index, raw.callId, raw.functionName, raw.arguments);

        // The invocation never completed as a settled inference. Its
        // incompleteness is reported with the failure that settled the request.
        call.complete = false;
        call.problem = call.problem.empty()
            ? failureReason
            : call.problem + "; " + failureReason;

        accumulated_.toolCalls.push_back(std::move(call));
    }
}


// Mission 21: the rejection occurrence notified to the session's Mission
// Commander. The occurrence carries the rejection event identity so the
// commander coalesces duplicate notifications and never injects the same
// corrective instruction twice. Absence stays absence: with no registry or no
// commander for this session nothing is published, and the committed evidence
// stands on its own. Nothing here executes or translates the rejected call.
void ProviderConnection::notifyRejectedToolCall(const inference::RejectedToolCall& rejection)
{
    if (commanders_ == nullptr)
        return;

    std::shared_ptr<commander::MissionCommander> commander = commanders_->tryAcquire(sessionId_);

    if (commander == nullptr)
        return;

    protocol::Value occurrence = protocol::Value::object();

    occurrence.setMember("sessionId", protocol::Value::text(sessionId_));
    occurrence.setMember("requestId", protocol::Value::text(notifiedRequestId_));
    occurrence.setMember("eventId", protocol::Value::text(rejection.eventId));
    occurrence.setMember("callId", protocol::Value::text(rejection.callId));
    occurrence.setMember("functionName", protocol::Value::text(rejection.functionName));

    if (!rejection.reason.empty())
        occurrence.setMember("reason", protocol::Value::text(rejection.reason));

    if (!rejection.arguments.empty())
        occurrence.setMember("arguments", protocol::Value::text(rejection.arguments));

    occurrence.setMember("index", protocol::Value::integer(rejection.index));

    if (rejection.reportedAtMs > 0)
        occurrence.setMember("reportedAtMs", protocol::Value::integer(rejection.reportedAtMs));

    occurrence.setMember("occurredAtMs", protocol::Value::integer(
        static_cast<std::int64_t>(
            std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::system_clock::now().time_since_epoch()).count())));

    commander->observeRejectedToolCall(occurrence);
}

void ProviderConnection::publishEvent(const inference::InferenceEvent& event)
{
    ++eventsPublished_;

    if (nowTracker_ == nullptr || sessionId_.empty())
        return;

    switch (event.kind)
    {
        case inference::InferenceEventKind::Thinking:
            nowTracker_->observeThinking(sessionId_, activeRequest_.requestId, event.text);
            break;
        case inference::InferenceEventKind::Content:
            nowTracker_->observeContent(sessionId_, activeRequest_.requestId, event.text);
            break;
        case inference::InferenceEventKind::PrefillProgress:
            nowTracker_->observePrefill(sessionId_, activeRequest_.requestId, event.progress);
            break;
        case inference::InferenceEventKind::ToolCallStarted:
            nowTracker_->toolStarted(sessionId_, activeRequest_.requestId, event.toolCall.index,
                                     event.toolCall.callId, event.toolCall.functionName);
            break;
        case inference::InferenceEventKind::ToolCallArguments:
            nowTracker_->toolArguments(sessionId_, activeRequest_.requestId,
                                     event.toolCall.index, event.text);
            break;
        case inference::InferenceEventKind::ToolCallSettled:
            nowTracker_->toolSettled(sessionId_, activeRequest_.requestId, event.toolCall);
            break;
        default:
            break;
    }
}

TimeoutBound ProviderConnection::elapsedBound() const
{
    const auto now = std::chrono::steady_clock::now();

    const auto idle = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastProgressAt_);
    const auto total = std::chrono::duration_cast<std::chrono::milliseconds>(now - startedAt_);

    // A zero bound is no bound: it never fires.
    if (settings_.idleTimeout.count() > 0 && idle >= settings_.idleTimeout)
        return TimeoutBound::NO_PROGRESS;

    if (settings_.totalTimeout.count() > 0 && total >= settings_.totalTimeout)
        return TimeoutBound::ABSOLUTE_DURATION;

    return TimeoutBound::NONE;
}

void ProviderConnection::settle()
{
    // Owned runtime resources are released before the outcome is accounted.
    if (session_)
    {
        session_->cancel();
        session_.reset();
    }

    if (nowTracker_ != nullptr && !sessionId_.empty())
    {
        if (accumulated_.error.isNone())
            nowTracker_->settleRequest(sessionId_, activeRequest_.requestId, true, "succeeded");
        else
            nowTracker_->settleRequest(sessionId_, activeRequest_.requestId, false,
                                       accumulated_.error.describe(), accumulated_.error.code(),
                                       accumulated_.error.message, accumulated_.error.executed);
    }

    ++requestsServed_;
    cancellationRequested_ = false;
    persistenceSubmitted_ = false;
    persistenceConfirmed_ = false;
    persistenceMessage_.clear();
    persistenceOutcome_.reset();

    if (!sessionId_.empty() && sessionStore_ != nullptr)
    {
        // The resolved outcome becomes WAS exactly once through the existing
        // persistence boundary. Failures are committed truthfully as failed
        // outcomes, never invented as successes.
        session::InferenceCompletion completion;

        completion.requestId = activeRequest_.requestId;
        completion.prompt = activeRequest_.prompt;
        completion.provider = providerLabel_;
        completion.model = sessionConfig_.model;
        completion.deliveredToolResultIds = activeRequest_.deliveredToolResultIds;
        completion.succeeded = accumulated_.error.isNone();
        completion.text = accumulated_.text;
        completion.thinking = accumulated_.thinking;
        completion.finishReason = accumulated_.finishReason;
        completion.usage.reported = accumulated_.usage.reported;
        completion.usage.promptTokens = accumulated_.usage.promptTokens;
        completion.usage.completionTokens = accumulated_.usage.completionTokens;
        completion.usage.totalTokens = accumulated_.usage.totalTokens;

        if (!accumulated_.error.isNone())
        {
            completion.errorCode = accumulated_.error.code();
            completion.errorMessage = accumulated_.error.message;
            completion.errorExecuted = accumulated_.error.executed;
        }

        for (const inference::CanonicalToolCall& call : accumulated_.toolCalls)
        {
            session::ToolCallCommit commit;

            commit.index = call.index;
            commit.callId = call.callId;
            commit.functionName = call.functionName;
            commit.operation = call.operation;
            commit.operationResolved = call.operationResolved;
            commit.receiver = call.receiver;
            commit.purpose = call.purpose;
            commit.arguments = call.arguments.serialize();
            commit.argumentsParsed = call.argumentsParsed;
        commit.availableArguments = call.rawArguments;
            commit.complete = call.complete;
            commit.problem = call.problem;

            completion.toolCalls.push_back(std::move(commit));
        }

        // Mission 21: every provider-reported rejected tool invocation reaches
        // WAS exactly once with the outcome, carrying the provider's own
        // reported facts. Nothing here executes or translates the call.
        for (const inference::RejectedToolCall& rejection : accumulated_.rejectedCalls)
        {
            session::RejectedCallCommit commit;

            commit.index = rejection.index;
            commit.callId = rejection.callId;
            commit.functionName = rejection.functionName;
            commit.reason = rejection.reason;
            commit.arguments = rejection.arguments;
            commit.eventId = rejection.eventId;
            commit.reportedAtMs = rejection.reportedAtMs;

            completion.rejectedCalls.push_back(std::move(commit));
        }

        if (nowTracker_ != nullptr)
        {
            const std::optional<session::SessionNow> now = nowTracker_->snapshot(sessionId_);
            if (now.has_value())
                for (const session::NowRequest& request : now->requests)
                    if (request.requestId == activeRequest_.requestId)
                        for (const session::NowTimelineEntry& entry : request.timeline)
                        {
                            session::TimelineCommit timeline;
                            timeline.id = entry.id;
                            timeline.kind = entry.kind;
                            timeline.role = entry.role;
                            timeline.content = entry.content;
                            timeline.payload = entry.payload;
                            timeline.parentId = entry.parentId;
                            timeline.origin = entry.origin;
                            completion.timeline.push_back(std::move(timeline));
                        }
        }

        persistOwner_ = "provider-connection-" + sessionId_ + "-" + activeRequest_.requestId;
        persistedRequestId_ = activeRequest_.requestId;
        persistenceSubmitted_ = true;

        const auto submitted = sessionStore_->commitInferenceCompletion(sessionId_, completion,
                                                                       persistOwner_);

        if (!submitted.submitted())
            persistenceMessage_ = submitted.failureMessage;
        else
            persistenceOutcome_ = submitted.outcome;
    }

    // Mission 21: the rejection occurrences of this request are carried for
    // notification after their WAS commitment is confirmed, together with the
    // request identity they belong to: the active request is retired here, so
    // the identity is captured before retirement rather than read from a
    // cleared request afterwards.
    notifiedRejections_ = accumulated_.rejectedCalls;
    notifiedRequestId_ = activeRequest_.requestId;

    activeRequest_ = queue::OutgoingInferenceRequest();
    accumulated_ = inference::InferenceResult();
    pendingEvents_.clear();

    state = persistenceSubmitted_ ? conn::PERSIST : conn::WAIT;
}

void ProviderConnection::persist()
{
    database::CompletedOperation record;

    if (!sessionStore_->scope()->takeCompletedFor(persistOwner_, record))
        return;

    if (record.status != database::OperationStatus::Succeeded ||
        persistenceOutcome_ == nullptr || !persistenceOutcome_->succeeded)
    {
        // The commitment failure is reported truthfully; the connection never
        // invents a commitment that did not happen.
        persistenceMessage_ = persistenceOutcome_ != nullptr && !persistenceOutcome_->message.empty()
            ? persistenceOutcome_->message : record.message;
        persistenceConfirmed_ = false;
    }
    else
    {
        persistenceConfirmed_ = true;
        if (nowTracker_ != nullptr && !sessionId_.empty() && !persistedRequestId_.empty())
            nowTracker_->retireRequest(sessionId_, persistedRequestId_);

        // Mission 21: the committed rejection evidence is now authoritative,
        // so the session's Mission Commander is notified of each rejection
        // occurrence. Its own coalescing keeps duplicate notifications from
        // generating duplicate corrective instructions.
        for (const inference::RejectedToolCall& rejection : notifiedRejections_)
            notifyRejectedToolCall(rejection);
    }

    persistenceOutcome_.reset();
    notifiedRejections_.clear();
    state = conn::WAIT;
}

void ProviderConnection::execute()
{
    switch (state)
    {
        case conn::WAIT:
        {
            if (outgoing_ == nullptr)
            {
                // No queue is configured; the connection stays waiting and its
                // absence is reported by its own idle state.
                break;
            }

            const auto request = outgoing_->acquire(settings_.pollInterval);

            if (request.has_value())
            {
                activeRequest_ = std::move(*request);
                state = conn::RESOLVE;
            }
        }

        break;

        case conn::RESOLVE:
        {
            resolve();
        }

        break;

        case conn::STREAM:
        {
            stream();
        }

        break;

        case conn::SETTLE:
        {
            settle();
        }

        break;

        case conn::PERSIST:
        {
            persist();
        }

        break;

        case conn::SHUTDOWN:
        {
            // Outstanding obligations settle through this state: the active
            // transfer is cancelled and reported truthfully.
            if (session_)
                session_->cancel();

            state = system::FINISHED;
        }

        break;

        case system::SHUTDOWN:
        {
            if (session_)
                session_->cancel();

            state = system::FINISHED;
        }

        break;

        case system::ERROR:
        {
            if (session_)
                session_->cancel();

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