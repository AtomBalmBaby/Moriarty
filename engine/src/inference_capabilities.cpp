//
// Native inference capability and per-request inference execution.
//
// The provider registry is consumed, never depended upon architecturally: the
// execution resolves its driver per request through the registry and reports
// absence explicitly. The network work runs in the driver's own isolated
// context; this state machine performs bounded interpretation and publication
// per opportunity and never blocks. Tool calls are translated into canonical
// invocation objects and never dispatched here.
//

#include "moriarty/engine/inference_capabilities.h"

namespace moriarty::engine::capabilities
{

namespace
{

protocol::ParameterDeclaration parameter(const std::string& name, const std::string& type,
                                         const std::string& description, bool required,
                                         bool hasDefault = false, protocol::Value defaultValue = protocol::Value())
{
    protocol::ParameterDeclaration declaration;

    declaration.name = name;
    declaration.type = type;
    declaration.description = description;
    declaration.required = required;
    declaration.hasDefault = hasDefault;

    if (hasDefault)
        declaration.defaultValue = std::move(defaultValue);

    return declaration;
}

protocol::OperationDeclaration operation(const std::string& name, const std::string& description,
                                         const std::string& resultType,
                                         std::vector<protocol::ParameterDeclaration> parameters,
                                         bool streamed)
{
    protocol::OperationDeclaration declaration;

    declaration.name = name;
    declaration.description = description;
    declaration.resultType = resultType;
    declaration.parameters = std::move(parameters);
    declaration.streamed = streamed;
    declaration.receiverDependent = false;

    return declaration;
}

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

protocol::InvocationOutcome refusal(protocol::ProtocolError& error, protocol::ProtocolFailure kind,
                                    const std::string& message, bool executed, bool retryable)
{
    error = failure(kind, message, executed, retryable);

    protocol::InvocationOutcome outcome;

    outcome.succeeded = false;
    outcome.error = error;

    return outcome;
}

std::string stringArgument(const protocol::Value& arguments, const std::string& name, const std::string& fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    std::string text;

    if (value->isString() && value->asString(text))
        return text;

    return fallback;
}

std::optional<std::int64_t> integerArgument(const protocol::Value& arguments, const std::string& name)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return std::nullopt;

    std::int64_t integer = 0;

    if (value->isInteger() && value->asInteger(integer))
        return integer;

    if (value->isNumber())
    {
        double number = 0;

        if (value->asNumber(number))
            return static_cast<std::int64_t>(number);
    }

    return std::nullopt;
}

std::optional<double> numberArgument(const protocol::Value& arguments, const std::string& name)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return std::nullopt;

    double number = 0;

    if (value->isNumber() && value->asNumber(number))
        return number;

    if (value->isInteger())
    {
        std::int64_t integer = 0;

        if (value->asInteger(integer))
            return static_cast<double>(integer);
    }

    return std::nullopt;
}

bool booleanArgument(const protocol::Value& arguments, const std::string& name, bool fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    bool boolean = false;

    if (value->isBoolean() && value->asBoolean(boolean))
        return boolean;

    return fallback;
}

bool reportsProviderProgress(const std::string& providerIdentity)
{
    return providerIdentity == "llamacpp" || providerIdentity == "openai-compatible";
}

}

bool InferenceCapabilitySettings::validate(std::string& message) const
{
    message.clear();

    if (maximumConcurrentRequests == 0 || maximumConcurrentDiscoveries == 0)
    {
        message = "the concurrency bounds must be positive";
        return false;
    }

    if (idleTimeout.count() <= 0 || totalTimeout.count() <= 0)
    {
        message = "the timeout bounds must be positive";
        return false;
    }

    if (streamIncrementEvents == 0)
    {
        message = "the stream publication increment must be positive";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// One inference request execution.
// ---------------------------------------------------------------------------

InferenceRequestExecution::InferenceRequestExecution(const StateMachineList& machines,
                                                    InferenceCapabilitySettings settings,
                                                    NativeInferenceCapability* owner,
                                                    inference::InferenceProviderRegistry& providers,
                                                    protocol::CapabilityRegistry* capabilityRegistry,
                                                    configuration::ConfigurationStore* configurationStore,
                                                    std::string providerSelection,
                                                    std::string prompt,
                                                    std::string systemPrompt,
                                                    std::string modelOverride,
                                                    inference::SamplingParameters sampling,
                                                    bool includeTools,
                                                    std::optional<std::int64_t> contextLimitTokens,
                                                    std::string correlationId,
                                                    protocol::InvocationEmitter* emitter,
                                                     std::string sessionId,
                                                     std::shared_ptr<session::SessionStore> sessionStore,
                                                     session::NowTracker* nowTracker,
                                                     std::vector<inference::CanonicalMessage> contextMessages)
    : machines_(machines),
      settings_(std::move(settings)),
      owner_(owner),
      providers_(providers),
      capabilityRegistry_(capabilityRegistry),
      configurationStore_(configurationStore),
      providerSelection_(std::move(providerSelection)),
      prompt_(std::move(prompt)),
      systemPrompt_(std::move(systemPrompt)),
      modelOverride_(std::move(modelOverride)),
      sampling_(std::move(sampling)),
      includeTools_(includeTools),
      contextLimitTokens_(contextLimitTokens),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      startedAt_(std::chrono::steady_clock::now()),
      sessionId_(std::move(sessionId)),
      sessionStore_(sessionStore),
      nowTracker_(nowTracker),
      contextMessages_(std::move(contextMessages))
{
    lastProgressAt_ = startedAt_;

    state = execution::RESOLVE;
}

InferenceRequestExecution::~InferenceRequestExecution()
{
    // Owned runtime resources are released here as well, so an execution that
    // never reached settlement cannot leave a running transfer behind.
    if (session_)
    {
        session_->cancel();
        session_.reset();
    }
}

std::string InferenceRequestExecution::implementationName() const
{
    return "inference-execution";
}

std::string InferenceRequestExecution::describeState(StateValue value) const
{
    switch (value)
    {
        case execution::RESOLVE:
            return "inference:RESOLVE";

        case execution::SUBMIT:
            return "inference:SUBMIT";

        case execution::STREAM:
            return "inference:STREAM";

        case execution::SETTLE:
            return "inference:SETTLE";

        case execution::PERSIST:
            return "inference:PERSIST";

        case moriarty::engine::system::SHUTDOWN:
            return "system:SHUTDOWN";

        case moriarty::engine::system::ERROR:
            return "system:ERROR";

        case moriarty::engine::system::FINISHED:
            return "system:FINISHED";

        default:
            return "inference:unknown";
    }
}

void InferenceRequestExecution::requestCancellation()
{
    // A request, not an assertion. The execution reports what happened.
    cancellationRequested_.store(true);
}

bool InferenceRequestExecution::cancellationRequested() const
{
    return cancellationRequested_.load();
}

std::string InferenceRequestExecution::requestId() const
{
    return correlationId_;
}

inference::InferenceResult InferenceRequestExecution::result() const
{
    return accumulated_;
}

std::size_t InferenceRequestExecution::eventsPublished() const
{
    return eventsPublished_;
}

std::size_t InferenceRequestExecution::bytesReceived() const
{
    return session_ ? session_->bytesReceived() : 0;
}

bool InferenceRequestExecution::settled() const
{
    return settled_;
}

bool InferenceRequestExecution::persistenceConfirmed() const
{
    return persistenceConfirmed_;
}

const std::string& InferenceRequestExecution::persistenceMessage() const
{
    return persistenceMessage_;
}

std::size_t InferenceRequestExecution::committedComponentCount() const
{
    return committedComponentCount_;
}

std::size_t InferenceRequestExecution::duplicateComponentCount() const
{
    return duplicateComponentCount_;
}

protocol::InvocationOutcome InferenceRequestExecution::outcome() const
{
    return outcome_;
}

bool InferenceRequestExecution::timedOut() const
{
    const auto now = std::chrono::steady_clock::now();

    const auto idle = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastProgressAt_);
    const auto total = std::chrono::duration_cast<std::chrono::milliseconds>(now - startedAt_);

    return idle >= settings_.idleTimeout || total >= settings_.totalTimeout;
}

void InferenceRequestExecution::resolve()
{
    if (prompt_.empty())
    {
        accumulated_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     "an inference request requires a prompt", false, false);
        return;
    }

    const std::shared_ptr<const provider::ProviderConfiguration> configuration =
        configurationStore_ ? configurationStore_->tryAcquireProviders() : nullptr;

    if (configuration == nullptr)
    {
        // The absence is reported, never accommodated: the engine and every
        // other subsystem still operate with no provider configuration.
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the provider configuration is not available", false, true);
        return;
    }

    const provider::ProviderEntry* entry = providerSelection_.empty()
        ? configuration->findByRole(provider::Role::Intent)
        : configuration->findById(providerSelection_);

    if (entry == nullptr)
    {
        accumulated_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     providerSelection_.empty()
                                         ? "the provider configuration carries no entry for the intent role"
                                         : "no configured provider entry named " + providerSelection_,
                                     false, false);
        return;
    }

    provider_ = providers_.selectFor(*entry);

    if (provider_ == nullptr)
    {
        // An absent or unsupported provider is reported explicitly. Nothing
        // is invented about communication that cannot happen.
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     "no registered inference provider can communicate with entry " + entry->id
                                         + " (" + entry->provider + ", "
                                         + provider::describeProviderKind(entry->kind) + ")",
                                     false, true);
        return;
    }

    providerLabel_ = entry->label.empty() ? entry->id : entry->label;
    providerIdentity_ = entry->provider;

    sessionConfig_.protocol = entry->apiProtocol.value_or(std::string("http"));
    sessionConfig_.hostname = entry->apiHostname.value_or(std::string());
    sessionConfig_.port = entry->apiPort.value_or(0);
    sessionConfig_.path = entry->apiPath.value_or(std::string());

    sessionConfig_.model = modelOverride_.empty() ? entry->modelName : modelOverride_;

    if (sessionConfig_.model.empty())
    {
        accumulated_.error = failure(protocol::ProtocolFailure::InvalidArgument,
                                     "the provider entry carries no model identifier", false, false);
        return;
    }

    if (entry->reasoningEffort.has_value() && !entry->reasoningEffort->empty())
        sampling_.reasoningEffort = *entry->reasoningEffort;

    // Mission 13.1: the reasoning budget is honoured only for a provider entry
    // that actually takes a count. The request's own budget argument prevails
    // over the entry's configured one; an unsupported provider is reported by
    // the sampling's own support flag and its budget is never sent, and no
    // different budget silently substitutes for it.
    sampling_.reasoningBudgetSupported = provider::supportsReasoningTokenBudget(*entry);
    if (sampling_.reasoningBudgetSupported)
    {
        // The request's own budget argument prevails over the entry's
        // configured one, and the configured one is itself kept only when it
        // is on the ladder; a value off the ladder is reported as absence.
        if (sampling_.reasoningBudgetTokens.has_value())
        {
            sampling_.reasoningBudgetTokens =
                provider::normalizeReasoningBudgetTokens(*sampling_.reasoningBudgetTokens);
        }
        else if (entry->reasoningBudgetTokens.has_value())
            sampling_.reasoningBudgetTokens =
                provider::normalizeReasoningBudgetTokens(*entry->reasoningBudgetTokens);
    }
    else
    {
        // The provider is not asked for a count: no budget is sent to it,
        // regardless of what the session setting holds.
        sampling_.reasoningBudgetTokens.reset();
    }


    sessionConfig_.sampling = sampling_;
    sessionConfig_.contextLimitTokens = contextLimitTokens_;
    sessionConfig_.returnProgress = reportsProviderProgress(providerIdentity_);

    if (includeTools_ && capabilityRegistry_ != nullptr)
    {
        // Mission 11.8: the model-facing catalog is built from the originating
        // session's established project identity; unrelated projects' remote
        // capabilities are never exposed.
        const std::vector<protocol::CapabilityDeclaration> catalog =
            capabilityRegistry_->catalogFor(sessionId_);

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

        std::string message;

        adapter_.encodeCatalog(catalog, sessionConfig_.tools, message,
                              toolSettings.offeredParameters());

        if (!message.empty())
        {
            accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the capability catalog could not be encoded for the model: " + message,
                                         false, false);
            return;
        }
    }
}

void InferenceRequestExecution::submit()
{
    std::vector<inference::CanonicalMessage> messages = contextMessages_;
    if (messages.empty())
    {
        if (!systemPrompt_.empty())
            messages.push_back(inference::CanonicalMessage{ inference::MessageRole::System, systemPrompt_, "", "", "" });
        messages.push_back(inference::CanonicalMessage{ inference::MessageRole::User, prompt_, "", "", "" });
    }

    // The common tool parameters instruction leads the request when this
    // encoding offered the universal parameters. A disabled configuration states
    // nothing to the model.

    std::string message;

    session_ = provider_->startSession(sessionConfig_, messages, message);

    if (session_ == nullptr)
    {
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the streaming request could not be submitted: " + message, false, true);
        return;
    }

    // Stable request identity derived from the correlation identity that
    // produced this execution. Never recovered from presentation text.
    streamId_ = "inference-" + correlationId_;
    streamOpen_ = true;

    // NOW begins: the request is being assembled, and its evolving information
    // is observable while it runs. Live consumers do not govern production.

    if (nowTracker_ != nullptr && !sessionId_.empty())
        nowTracker_->beginRequest(sessionId_, requestId(), providerLabel_, sessionConfig_.model);
    if (emitter_ != nullptr)
    {
        protocol::Value begin = protocol::Value::object();

        begin.setMember("type", protocol::Value::text("inference"));
        begin.setMember("requestId", protocol::Value::text(requestId()));
        begin.setMember("provider", protocol::Value::text(providerLabel_));
        begin.setMember("providerIdentity", protocol::Value::text(providerIdentity_));
        begin.setMember("driver", protocol::Value::text(provider_->name()));
        begin.setMember("model", protocol::Value::text(sessionConfig_.model));
        begin.setMember("toolsEncoded",
                        protocol::Value::integer(static_cast<std::int64_t>(adapter_.encodedToolCount())));

        if (contextLimitTokens_.has_value())
            begin.setMember("contextLimitTokens", protocol::Value::integer(*contextLimitTokens_));

        emitter_->emit(streamId_, "inference", protocol::StreamPhase::Begin, begin);
    }

    inference::InferenceEvent submitted;

    submitted.kind = inference::InferenceEventKind::Submitted;

    pendingEvents_.push_back(std::move(submitted));
}

void InferenceRequestExecution::stream()
{
    if (cancellationRequested_.load())
    {
        const std::size_t received = session_ ? session_->bytesReceived() : 0;

        if (session_)
            session_->cancel();

        accumulated_.error = failure(protocol::ProtocolFailure::Cancelled,
                                     "the inference request was cancelled", received > 0, false);

        state = execution::SETTLE;
        return;
    }

    if (timedOut())
    {
        // The execution owns its own timeout. It reports the elapsed fact
        // rather than inventing an outcome.
        const std::size_t received = session_ ? session_->bytesReceived() : 0;

        if (session_)
            session_->cancel();

        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     "the inference request exceeded its own timeout bound", received > 0, true);

        state = execution::SETTLE;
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
                break;

            default:
                break;
        }

        emitEvent(event);

        // NOW: the evolving information is published for interested consumers
        // as it is produced. Coherent completion belongs to WAS, committed
        // exactly once by this producer when the outcome resolves.
        if (nowTracker_ != nullptr && !sessionId_.empty())
        {
            switch (event.kind)
            {
                case inference::InferenceEventKind::Thinking:
                    nowTracker_->observeThinking(sessionId_, requestId(), event.text);
                    break;

                case inference::InferenceEventKind::Content:
                    nowTracker_->observeContent(sessionId_, requestId(), event.text);
                    break;

                case inference::InferenceEventKind::PrefillProgress:
                    nowTracker_->observePrefill(sessionId_, requestId(), event.progress);
                    break;

                case inference::InferenceEventKind::ToolCallStarted:
                    nowTracker_->toolStarted(sessionId_, requestId(), event.toolCall.index,
                                            event.toolCall.callId, event.toolCall.functionName);
                    break;

                case inference::InferenceEventKind::ToolCallArguments:
                    nowTracker_->toolArguments(sessionId_, requestId(), event.toolCall.index,
                                            event.text);
                    break;

                case inference::InferenceEventKind::ToolCallSettled:
                    nowTracker_->toolSettled(sessionId_, requestId(), event.toolCall);
                    break;

                default:
                    break;
            }
        }
    }
    if (session_ == nullptr)
        return;

    const inference::SessionStatus status = session_->status();

    if (status == inference::SessionStatus::Completed)
    {
        // Translate every streamed tool call into canonical capability form.
        // Incomplete or malformed calls are reported as such and never
        // dispatched from anywhere here.
        for (const inference::RawToolCall& raw : session_->rawToolCalls())
        {
            const inference::CanonicalToolCall call =
                adapter_.translateCall(raw.index, raw.callId, raw.functionName, raw.arguments);

            inference::InferenceEvent settled;

            settled.kind = inference::InferenceEventKind::ToolCallSettled;
            settled.toolCall = call;

            emitEvent(settled);
            accumulated_.toolCalls.push_back(call);
        }

        accumulated_.malformedChunkCount = session_->malformedChunkCount();

        // The provider-reported rejected tool invocations are preserved as
        // reported evidence of this request (Mission 21). Nothing here executes
        // or translates them; they are reported as rejections and carry the
        // recovery direction the provider's own report implies.
        accumulated_.rejectedCalls = session_->rejectedToolCalls();
        accumulated_.succeeded = true;

        state = execution::SETTLE;
        return;
    }

    if (status == inference::SessionStatus::Failed)
    {
        accumulated_.malformedChunkCount = session_->malformedChunkCount();
        accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                     session_->errorDescription(),
                                     session_->bytesReceived() > 0, true);

        state = execution::SETTLE;
        return;
    }

    if (status == inference::SessionStatus::Aborted)
    {
        accumulated_.malformedChunkCount = session_->malformedChunkCount();
        accumulated_.error = failure(protocol::ProtocolFailure::Cancelled,
                                     session_->errorDescription(),
                                     session_->bytesReceived() > 0, false);

        state = execution::SETTLE;
        return;
    }
}

void InferenceRequestExecution::emitEvent(const inference::InferenceEvent& event)
{
    if (emitter_ == nullptr || !streamOpen_)
        return;

    protocol::Value chunk = protocol::Value::object();

    chunk.setMember("type", protocol::Value::text("inference"));
    chunk.setMember("requestId", protocol::Value::text(requestId()));

    switch (event.kind)
    {
        case inference::InferenceEventKind::Submitted:
            chunk.setMember("kind", protocol::Value::text("submitted"));
            break;

        case inference::InferenceEventKind::PrefillProgress:
            chunk.setMember("kind", protocol::Value::text("prefill"));
            chunk.setMember("reported", protocol::Value::boolean(true));
            chunk.setMember("total", protocol::Value::integer(event.progress.total));
            chunk.setMember("cache", protocol::Value::integer(event.progress.cache));
            chunk.setMember("processed", protocol::Value::integer(event.progress.processed));
            chunk.setMember("timeMs", protocol::Value::integer(event.progress.timeMs));

            if (contextLimitTokens_.has_value())
                chunk.setMember("contextLimitTokens", protocol::Value::integer(*contextLimitTokens_));
            break;

        case inference::InferenceEventKind::Thinking:
            chunk.setMember("kind", protocol::Value::text("thinking"));
            chunk.setMember("text", protocol::Value::text(event.text));
            break;

        case inference::InferenceEventKind::Content:
            chunk.setMember("kind", protocol::Value::text("content"));
            chunk.setMember("text", protocol::Value::text(event.text));
            break;

        case inference::InferenceEventKind::ToolCallStarted:
            chunk.setMember("kind", protocol::Value::text("tool-start"));
            chunk.setMember("callIndex", protocol::Value::integer(event.toolCall.index));
            chunk.setMember("callId", protocol::Value::text(event.toolCall.callId));
            chunk.setMember("functionName", protocol::Value::text(event.toolCall.functionName));
            break;

        case inference::InferenceEventKind::ToolCallArguments:
            chunk.setMember("kind", protocol::Value::text("tool-arguments"));
            chunk.setMember("callIndex", protocol::Value::integer(event.toolCall.index));
            break;

        case inference::InferenceEventKind::ToolCallSettled:
        {
            chunk.setMember("kind", protocol::Value::text("tool-complete"));

            protocol::Value call = protocol::Value::object();

            call.setMember("index", protocol::Value::integer(event.toolCall.index));
            call.setMember("callId", protocol::Value::text(event.toolCall.callId));
            call.setMember("functionName", protocol::Value::text(event.toolCall.functionName));
            call.setMember("operation", protocol::Value::text(event.toolCall.operation));
            call.setMember("operationResolved", protocol::Value::boolean(event.toolCall.operationResolved));
            call.setMember("receiver", protocol::Value::text(event.toolCall.receiver));
            call.setMember("arguments", event.toolCall.arguments);
            call.setMember("argumentsParsed", protocol::Value::boolean(event.toolCall.argumentsParsed));
            call.setMember("complete", protocol::Value::boolean(event.toolCall.complete));

            if (!event.toolCall.problem.empty())
                call.setMember("problem", protocol::Value::text(event.toolCall.problem));

            chunk.setMember("call", std::move(call));
            break;
        }

        case inference::InferenceEventKind::Usage:
            chunk.setMember("kind", protocol::Value::text("usage"));
            chunk.setMember("reported", protocol::Value::boolean(true));
            chunk.setMember("promptTokens", protocol::Value::integer(event.usage.promptTokens));
            chunk.setMember("completionTokens", protocol::Value::integer(event.usage.completionTokens));
            chunk.setMember("totalTokens", protocol::Value::integer(event.usage.totalTokens));
            break;

        case inference::InferenceEventKind::FinishReason:
            chunk.setMember("kind", protocol::Value::text("finish"));
            chunk.setMember("reason", protocol::Value::text(event.text));
            break;

        // A provider-rejected tool invocation (Mission 21): reported evidence
        // and its recovery direction, never an execution.
        case inference::InferenceEventKind::ToolCallRejected:
            chunk.setMember("kind", protocol::Value::text("tool-rejected"));
            chunk.setMember("callIndex", protocol::Value::integer(event.rejectedCall.index));
            chunk.setMember("callId", protocol::Value::text(event.rejectedCall.callId));
            chunk.setMember("functionName", protocol::Value::text(event.rejectedCall.functionName));
            chunk.setMember("eventId", protocol::Value::text(event.rejectedCall.eventId));

            if (!event.rejectedCall.reason.empty())
                chunk.setMember("reason", protocol::Value::text(event.rejectedCall.reason));

            if (!event.rejectedCall.arguments.empty())
                chunk.setMember("arguments", protocol::Value::text(event.rejectedCall.arguments));

            break;
    }

    emitter_->emit(streamId_, "inference", protocol::StreamPhase::Chunk, chunk);
    ++eventsPublished_;
}

protocol::Value InferenceRequestExecution::buildResultValue() const
{
    protocol::Value result = protocol::Value::object();

    result.setMember("requestId", protocol::Value::text(requestId()));
    result.setMember("succeeded", protocol::Value::boolean(true));
    result.setMember("provider", protocol::Value::text(providerLabel_));
    result.setMember("providerIdentity", protocol::Value::text(providerIdentity_));
    result.setMember("model", protocol::Value::text(sessionConfig_.model));
    result.setMember("text", protocol::Value::text(accumulated_.text));
    result.setMember("thinking", protocol::Value::text(accumulated_.thinking));
    result.setMember("finishReason", protocol::Value::text(accumulated_.finishReason));

    protocol::Value usage = protocol::Value::object();

    usage.setMember("reported", protocol::Value::boolean(accumulated_.usage.reported));
    usage.setMember("promptTokens", protocol::Value::integer(accumulated_.usage.promptTokens));
    usage.setMember("completionTokens", protocol::Value::integer(accumulated_.usage.completionTokens));
    usage.setMember("totalTokens", protocol::Value::integer(accumulated_.usage.totalTokens));

    result.setMember("usage", std::move(usage));

    protocol::Value progress = protocol::Value::object();

    progress.setMember("reported", protocol::Value::boolean(accumulated_.lastProgress.reported));
    progress.setMember("total", protocol::Value::integer(accumulated_.lastProgress.total));
    progress.setMember("cache", protocol::Value::integer(accumulated_.lastProgress.cache));
    progress.setMember("processed", protocol::Value::integer(accumulated_.lastProgress.processed));
    progress.setMember("timeMs", protocol::Value::integer(accumulated_.lastProgress.timeMs));

    result.setMember("progress", std::move(progress));

    protocol::Value toolCalls = protocol::Value::array(std::vector<protocol::Value>());
    std::size_t completeCount = 0;

    for (const inference::CanonicalToolCall& call : accumulated_.toolCalls)
    {
        if (call.complete)
            ++completeCount;

        protocol::Value entry = protocol::Value::object();

        entry.setMember("index", protocol::Value::integer(call.index));
        entry.setMember("callId", protocol::Value::text(call.callId));
        entry.setMember("functionName", protocol::Value::text(call.functionName));
        entry.setMember("operation", protocol::Value::text(call.operation));
        entry.setMember("operationResolved", protocol::Value::boolean(call.operationResolved));
        entry.setMember("receiver", protocol::Value::text(call.receiver));
        entry.setMember("arguments", call.arguments);
        entry.setMember("argumentsParsed", protocol::Value::boolean(call.argumentsParsed));
        entry.setMember("complete", protocol::Value::boolean(call.complete));

        if (!call.problem.empty())
            entry.setMember("problem", protocol::Value::text(call.problem));

        toolCalls.push(std::move(entry));
    }

    result.setMember("toolCalls", std::move(toolCalls));
    result.setMember("toolCallCount", protocol::Value::integer(static_cast<std::int64_t>(accumulated_.toolCalls.size())));
    result.setMember("completeToolCallCount", protocol::Value::integer(static_cast<std::int64_t>(completeCount)));
    result.setMember("malformedChunkCount",
                     protocol::Value::integer(static_cast<std::int64_t>(accumulated_.malformedChunkCount)));

    // Every tool invocation the provider rejected and reported through its
    // response metadata (Mission 21): reported evidence carrying the provider's
    // own reported facts and the recovery direction it implies. Never an
    // execution and never dispatchable from anywhere.
    protocol::Value rejectedCalls = protocol::Value::array(std::vector<protocol::Value>());

    for (const inference::RejectedToolCall& rejection : accumulated_.rejectedCalls)
    {
        protocol::Value entry = protocol::Value::object();

        entry.setMember("index", protocol::Value::integer(rejection.index));
        entry.setMember("callId", protocol::Value::text(rejection.callId));
        entry.setMember("functionName", protocol::Value::text(rejection.functionName));
        entry.setMember("eventId", protocol::Value::text(rejection.eventId));

        if (!rejection.reason.empty())
            entry.setMember("reason", protocol::Value::text(rejection.reason));

        if (!rejection.arguments.empty())
            entry.setMember("arguments", protocol::Value::text(rejection.arguments));

        rejectedCalls.push(std::move(entry));
    }

    result.setMember("rejectedToolCalls", std::move(rejectedCalls));
    result.setMember("rejectedToolCallCount",
                     protocol::Value::integer(static_cast<std::int64_t>(accumulated_.rejectedCalls.size())));

    // Information estimated locally is distinguished from information the
    // provider actually reported: elapsed time is local, and a throughput
    // estimate is derived only from reported counters.
    const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - startedAt_).count();

    protocol::Value estimated = protocol::Value::object();

    estimated.setMember("elapsedMs", protocol::Value::integer(elapsedMs));

    if (accumulated_.usage.reported && accumulated_.usage.completionTokens > 0 && elapsedMs > 0)
        estimated.setMember("tokensPerSecond",
                            protocol::Value::number(static_cast<double>(accumulated_.usage.completionTokens)
                                                   * 1000.0 / static_cast<double>(elapsedMs)));

    result.setMember("locallyEstimated", std::move(estimated));

    return result;
}

void InferenceRequestExecution::emitTerminal()
{
    if (emitter_ == nullptr || !streamOpen_)
        return;

    protocol::Value terminal = protocol::Value::object();

    terminal.setMember("type", protocol::Value::text("inference"));
    terminal.setMember("requestId", protocol::Value::text(requestId()));
    terminal.setMember("kind", protocol::Value::text("outcome"));
    terminal.setMember("settled", protocol::Value::boolean(true));

    if (accumulated_.error.isNone())
        terminal.setMember("result", buildResultValue());
    else
    {
        protocol::Value error = protocol::Value::object();

        error.setMember("code", protocol::Value::text(accumulated_.error.code()));
        error.setMember("message", protocol::Value::text(accumulated_.error.message));
        error.setMember("executed", protocol::Value::boolean(accumulated_.error.executed));
        error.setMember("retryable", protocol::Value::boolean(accumulated_.error.retryable));

        terminal.setMember("error", std::move(error));
    }

    emitter_->emit(streamId_, "inference",
                   accumulated_.error.isNone() ? protocol::StreamPhase::End : protocol::StreamPhase::Fail,
                   terminal);
}

void InferenceRequestExecution::settle(const protocol::ProtocolError& error)
{
    if (settled_)
        return;

    settled_ = true;

    // Owned runtime resources are released before the outcome is reported:
    // the session cancels its transfer and its worker settles.
    if (session_)
    {
        session_->cancel();
        session_.reset();
    }

    if (error.isNone())
    {
        outcome_.succeeded = true;
        outcome_.resultType = "inference_chat";
        outcome_.result = buildResultValue();
    }
    else
    {
        outcome_.succeeded = false;
        outcome_.error = error;
    }

    if (streamOpen_ && emitter_ != nullptr)
    {
        emitTerminal();
        streamOpen_ = false;
    }

    if (emitter_ != nullptr && !correlationId_.empty())
        emitter_->settle(correlationId_, outcome_);

    if (owner_ != nullptr)
        owner_->recordExecutionSettled(sessionId_);

    // The resolved outcome becomes WAS exactly once when this execution
    // carries a session identity. The commitment is submitted through the
    // existing scope boundary and observed in the execution's own PERSIST
    // state; the terminal settlement does not wait for it.
    if (!sessionId_.empty() && sessionStore_ != nullptr && !persistenceSubmitted_)
    {
        persistenceSubmitted_ = true;
        persistenceOwner_ = "inference-was-" + requestId();
        persistStartedAt_ = std::chrono::steady_clock::now();

        session::InferenceCompletion completion;

        completion.requestId = requestId();
        completion.prompt = prompt_;
        completion.provider = providerLabel_;
        completion.model = sessionConfig_.model;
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
            commit.complete = call.complete;
            commit.problem = call.problem;

            completion.toolCalls.push_back(std::move(commit));
        }

        if (nowTracker_ != nullptr)
        {
            const std::optional<session::SessionNow> now = nowTracker_->snapshot(sessionId_);
            if (now.has_value())
                for (const session::NowRequest& request : now->requests)
                    if (request.requestId == requestId())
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

        const auto submitted = sessionStore_->commitInferenceCompletion(sessionId_, completion,
                                                                       persistenceOwner_);

        if (!submitted.submitted())
            persistenceMessage_ = submitted.failureMessage;
        else
            persistenceOutcome_ = submitted.outcome;
    }
}

void InferenceRequestExecution::execute()
{
    switch (state)
    {
        case execution::RESOLVE:
        {
            resolve();

            if (!accumulated_.error.isNone())
                state = execution::SETTLE;
            else
                state = execution::SUBMIT;
        }

        break;

        case execution::SUBMIT:
        {
            submit();

            if (!accumulated_.error.isNone())
                state = execution::SETTLE;
            else
                state = execution::STREAM;
        }

        break;

        case execution::STREAM:
        {
            stream();

            // stream() moves this execution to SETTLE on any terminal,
            // cancelled or timed-out condition; while running it returns.
        }

        break;

        case execution::SETTLE:
        {
            settle(accumulated_.error);

            // The WAS commitment of a session-carrying execution is observed
            // in its own state; settlement does not wait for it.
            if (persistenceSubmitted_ && !persistenceConfirmed_ && persistenceMessage_.empty())
                state = execution::PERSIST;
            else
                state = moriarty::engine::system::FINISHED;
        }

        break;

        case execution::PERSIST:
        {
            // Observe the WAS commitment: own waiting, own bound. The outcome
            // already settled independently of the live stream and this
            // commitment; the absence of a commitment is reported, never
            // fabricated.
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - persistStartedAt_);

            if (elapsed >= settings_.idleTimeout)
            {
                persistenceMessage_ = "the WAS commitment did not complete within this "
                                     "execution's own bound; the settled outcome stands";
                state = moriarty::engine::system::FINISHED;
                return;
            }

            database::CompletedOperation record;

            if (!sessionStore_->scope()->takeCompletedFor(persistenceOwner_, record))
                return;

            if (record.status == database::OperationStatus::Succeeded &&
                persistenceOutcome_ != nullptr && persistenceOutcome_->succeeded)
            {
                persistenceConfirmed_ = true;
                committedComponentCount_ = persistenceOutcome_->committedCount;
                duplicateComponentCount_ = persistenceOutcome_->duplicateCount;
                if (nowTracker_ != nullptr && !sessionId_.empty())
                    nowTracker_->retireRequest(sessionId_, requestId());
            }
            else
                persistenceMessage_ = record.message;

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            // Shutdown does not relieve an execution of settling its
            // responsibilities. The absence of an outcome is reported.
            if (!settled_)
            {
                accumulated_.error = failure(protocol::ProtocolFailure::Cancelled,
                                             "the inference execution was shut down before it settled",
                                             bytesReceived() > 0, false);

                if (session_)
                    session_->cancel();
            }

            state = execution::SETTLE;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (!settled_)
            {
                accumulated_.error = failure(protocol::ProtocolFailure::Internal,
                                             "the inference execution entered error handling",
                                             bytesReceived() > 0, false);

                if (session_)
                    session_->cancel();
            }

            state = execution::SETTLE;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// One model discovery execution.
// ---------------------------------------------------------------------------

ModelDiscoveryExecution::ModelDiscoveryExecution(NativeInferenceCapability* owner,
                                                inference::InferenceProviderRegistry& providers,
                                                configuration::ConfigurationStore* configurationStore,
                                                std::string providerSelection,
                                                std::string correlationId,
                                                protocol::InvocationEmitter* emitter)
    : owner_(owner),
      providers_(providers),
      configurationStore_(configurationStore),
      providerSelection_(std::move(providerSelection)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter)
{
    state = execution::DISCOVER;
}

ModelDiscoveryExecution::~ModelDiscoveryExecution() = default;

std::string ModelDiscoveryExecution::implementationName() const
{
    return "inference-discovery";
}

std::string ModelDiscoveryExecution::describeState(StateValue value) const
{
    switch (value)
    {
        case execution::DISCOVER:
            return "inference:DISCOVER";

        case execution::AWAIT:
            return "inference:AWAIT";

        case moriarty::engine::system::SHUTDOWN:
            return "system:SHUTDOWN";

        case moriarty::engine::system::ERROR:
            return "system:ERROR";

        case moriarty::engine::system::FINISHED:
            return "system:FINISHED";

        default:
            return "inference:unknown";
    }
}

bool ModelDiscoveryExecution::settled() const
{
    return settled_;
}

protocol::InvocationOutcome ModelDiscoveryExecution::outcome() const
{
    return outcome_;
}

void ModelDiscoveryExecution::submit()
{
    // Resolve the entry and the driver on the processing context, then submit
    // only the blocking network operation. The isolated task captures the
    // resolved values by copy, so it never touches this execution and no
    // capture names an object that could be gone by settlement.
    const std::shared_ptr<const provider::ProviderConfiguration> configuration =
        configurationStore_ ? configurationStore_->tryAcquireProviders() : nullptr;

    if (configuration == nullptr)
    {
        resolveFailed_ = true;
        resolveMessage_ = "the provider configuration is not available";
        return;
    }

    const provider::ProviderEntry* entry = providerSelection_.empty()
        ? configuration->findByRole(provider::Role::Intent)
        : configuration->findById(providerSelection_);

    if (entry == nullptr)
    {
        resolveFailed_ = true;
        resolveMessage_ = providerSelection_.empty()
                              ? "the provider configuration carries no entry for the intent role"
                              : "no configured provider entry named " + providerSelection_;
        return;
    }

    provider_ = providers_.selectFor(*entry);

    if (provider_ == nullptr)
    {
        resolveFailed_ = true;
        resolveMessage_ = "no registered inference provider can communicate with entry " + entry->id;
        return;
    }

    entry_ = *entry;

    discovery_ = std::make_shared<std::future<std::pair<std::vector<inference::DiscoveredModel>, std::string>>>(
        std::async(std::launch::async, [provider = provider_, entry = entry_] {
            std::string message;

            const std::vector<inference::DiscoveredModel> models = provider->discoverModels(entry, message);

            return std::make_pair(models, message);
        }));

    submitted_ = true;
}

bool ModelDiscoveryExecution::discoveryComplete() const
{
    if (discovery_ == nullptr)
        return false;

    return discovery_->wait_for(std::chrono::seconds(0)) == std::future_status::ready;
}

void ModelDiscoveryExecution::settle()
{
    if (settled_)
        return;

    settled_ = true;

    std::vector<inference::DiscoveredModel> models;
    std::string message = resolveMessage_;

    if (!resolveFailed_ && discovery_ != nullptr)
    {
        const std::pair<std::vector<inference::DiscoveredModel>, std::string> discovered = discovery_->get();

        models = discovered.first;
        message = discovered.second;
    }

    // The discovered models' reported context capacities are published through
    // the existing context accounting when a context manager is established.
    if (owner_ != nullptr)
        owner_->publishDiscoveredCapacities(models);

    if (models.empty() && !message.empty())
    {
        outcome_.succeeded = false;
        outcome_.error = failure(protocol::ProtocolFailure::Internal, message, false, true);
    }
    else
    {
        protocol::Value result = protocol::Value::object();

        protocol::Value list = protocol::Value::array(std::vector<protocol::Value>());

        for (const inference::DiscoveredModel& model : models)
        {
            protocol::Value entry = protocol::Value::object();

            entry.setMember("id", protocol::Value::text(model.id));

            if (model.contextTokens.has_value())
                entry.setMember("contextTokens", protocol::Value::integer(*model.contextTokens));

            if (!model.ownedBy.empty())
                entry.setMember("ownedBy", protocol::Value::text(model.ownedBy));

            list.push(std::move(entry));
        }

        result.setMember("models", std::move(list));
        result.setMember("count", protocol::Value::integer(static_cast<std::int64_t>(models.size())));

        outcome_.succeeded = true;
        outcome_.resultType = "inference_models";
        outcome_.result = std::move(result);
    }

    if (emitter_ != nullptr && !correlationId_.empty())
        emitter_->settle(correlationId_, outcome_);

    if (owner_ != nullptr)
        owner_->recordDiscoverySettled();
}

void ModelDiscoveryExecution::execute()
{
    switch (state)
    {
        case execution::DISCOVER:
        {
            submit();

            // A resolution failure settles directly; the blocking discovery
            // is submitted only when resolution succeeded.
            if (resolveFailed_)
            {
                settle();

                state = moriarty::engine::system::FINISHED;
            }
            else
                state = execution::AWAIT;
        }

        break;

        case execution::AWAIT:
        {
            // Check completion and return promptly while waiting. The
            // execution owns its own waiting.
            if (!discoveryComplete())
                return;

            settle();

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Cancelled,
                                         "the discovery was shut down before it settled", false, false);

                if (emitter_ != nullptr && !correlationId_.empty())
                    emitter_->settle(correlationId_, outcome_);
            }

            state = moriarty::engine::system::FINISHED;
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (!settled_)
            {
                outcome_.succeeded = false;
                outcome_.error = failure(protocol::ProtocolFailure::Internal,
                                         "the discovery entered error handling", false, false);

                if (emitter_ != nullptr && !correlationId_.empty())
                    emitter_->settle(correlationId_, outcome_);
            }

            state = moriarty::engine::system::FINISHED;
        }

        break;

        default:
        {
            state = moriarty::engine::system::ERROR;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// The native inference capability.
// ---------------------------------------------------------------------------

NativeInferenceCapability::NativeInferenceCapability(StateMachineList& machines,
                                                     InferenceCapabilitySettings settings,
                                                     inference::InferenceProviderRegistry& providers,
                                                     protocol::CapabilityRegistry* capabilityRegistry,
                                                     configuration::ConfigurationStore* configurationStore,
                                                      session::SessionReadinessStore& sessionStoreReadiness,
                                                      std::string sessionScopeName,
                                                      session::NowTracker* nowTracker)
    : machines_(machines),
      settings_(std::move(settings)),
      providers_(providers),
      capabilityRegistry_(capabilityRegistry),
      configurationStore_(configurationStore),
      sessionStoreReadiness_(sessionStoreReadiness),
      sessionScopeName_(std::move(sessionScopeName)),
      nowTracker_(nowTracker)
{
}

NativeInferenceCapability::~NativeInferenceCapability() = default;

const protocol::CapabilityDeclaration& NativeInferenceCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = inferenceNamespace;
        declaration.description =
            "Native streaming inference through the engine's registered inference provider drivers. "
            "The provider entry is resolved from the existing provider configuration; nothing is invented. "
            "Responses stream incremental information and settle into a coherent result.";
        declaration.origin = inferenceHostingOrigin;

        declaration.operations.push_back(operation(
            "chat",
            "Submit one streaming inference request. Incremental thinking, response content, tool-call "
            "information and provider progress are published as stream information; the coherent result "
            "settles independently of the live stream. Tool calls are reported as canonical capability "
            "invocations and are never executed here.",
            "inference_chat",
            {
                parameter("prompt", "string", "The user instruction to infer against.", true),
                parameter("system", "string", "An optional system instruction.", false, false),
                parameter("provider", "string", "A configured provider entry id. Empty resolves the intent role.", false, false),
                parameter("model", "string", "A model override. Empty uses the entry's configured model.", false, false),
                parameter("temperature", "number", "The sampling temperature.", false, false),
                parameter("reasoningBudgetTokens", "integer", "The reasoning token budget to ask for, when the resolved entry takes a count.", false, false),
                parameter("maxTokens", "integer", "The output token budget.", false, false),
                parameter("includeTools", "boolean", "Include the registered capability catalog as model tools.",
                          false, true, protocol::Value::boolean(true)),
                parameter("contextTokens", "integer", "The known context limit, for reported utilization.",
                          false, false),
                parameter("sessionId", "string", "The session whose durable records this request"
                          "contributes to. Empty means no session commitment.", false, false),
                parameter("context", "array", "The model-facing context projection assembled by the"
                          "context manager: role, content and tool-call identity entries. Empty means"
                          "the request proceeds with the prompt and system projection.", false, false)
            },
            true));

        declaration.operations.push_back(operation(
            "models",
            "Discover the models the configured endpoint serves, with any context metadata the listing "
            "reports. The discovery runs in its own isolated execution context.",
            "inference_models",
            {
                parameter("provider", "string", "A configured provider entry id. Empty resolves the intent role.",
                          false, false)
            },
            false));
        declaration.operations.push_back(operation(
            "providers",
            "Enumerate the provider entries the loaded provider configuration defines, with human-readable "
            "labels, roles, endpoint fields and whether the native engine can communicate with each entry. "
            "Absence of a loaded configuration is reported explicitly; nothing is invented.",
            "inference_providers",
            {}, false));


        return declaration;
    }();

    return declared;
}

std::size_t NativeInferenceCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeInferenceCapability::spawnedExecutionCount() const
{
    return spawnedExecutionCount_;
}

std::size_t NativeInferenceCapability::settledExecutionCount() const
{
    return settledExecutionCount_;
}

std::size_t NativeInferenceCapability::refusedExecutionCount() const
{
    return refusedExecutionCount_;
}

std::size_t NativeInferenceCapability::cancelledExecutionCount() const
{
    return cancelledExecutionCount_;
}

std::size_t NativeInferenceCapability::deferredRefusalCount() const
{
    return deferredRefusalCount_;
}

std::size_t NativeInferenceCapability::discoveryCount() const
{
    return discoveryCount_;
}

std::size_t NativeInferenceCapability::maximumConcurrentRequests() const
{
    return settings_.maximumConcurrentRequests;
}

void NativeInferenceCapability::recordExecutionSettled(const std::string& sessionId)
{
    if (inFlight_ > 0)
        --inFlight_;

    const auto found = inFlightBySession_.find(sessionId);

    if (found != inFlightBySession_.end() && found->second > 0)
    {
        --found->second;

        if (found->second == 0)
            inFlightBySession_.erase(found);
    }

    ++settledExecutionCount_;
}

void NativeInferenceCapability::recordDiscoverySettled()
{
    if (inFlightDiscoveries_ > 0)
        --inFlightDiscoveries_;
}

void NativeInferenceCapability::setContextManager(context::ContextManager* manager)
{
    contextManager_ = manager;
}

void NativeInferenceCapability::publishDiscoveredCapacities(
    const std::vector<inference::DiscoveredModel>& models)
{
    if (contextManager_ == nullptr)
        return;

    for (const inference::DiscoveredModel& model : models)
        if (model.contextTokens.has_value())
            contextManager_->establishModelCapacity(model.id, *model.contextTokens);
}

bool NativeInferenceCapability::requestBoundarySafe(const std::string& sessionId) const
{
    const auto found = inFlightBySession_.find(sessionId);

    return found == inFlightBySession_.end() || found->second == 0;
}

void NativeInferenceCapability::cancelAllExecutions()
{
    for (const std::weak_ptr<InferenceRequestExecution>& reference : spawnedExecutions_)
    {
        const std::shared_ptr<InferenceRequestExecution> execution = reference.lock();

        if (execution != nullptr)
            execution->requestCancellation();
    }

    // Retired executions are dropped so the accounting stays bounded.
    std::vector<std::weak_ptr<InferenceRequestExecution>> retained;

    for (const std::weak_ptr<InferenceRequestExecution>& reference : spawnedExecutions_)
        if (!reference.expired())
            retained.push_back(reference);

    spawnedExecutions_.swap(retained);
}


protocol::InvocationOutcome NativeInferenceCapability::invoke(const protocol::InvocationRequest& request,
                                                              protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    std::string message;

    if (!settings_.validate(message))
    {
        ++refusedExecutionCount_;

        return refusal(error, protocol::ProtocolFailure::Internal, message, false, false);
    }

    const std::string suffix = request.operation.size() > std::string(inferenceNamespace).size() + 1
                                ? request.operation.substr(std::string(inferenceNamespace).size() + 1)
                                : std::string();

    if (suffix == "chat")
    {
        const std::string prompt = stringArgument(request.arguments, "prompt", std::string());

        if (prompt.empty())
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::InvalidArgument,
                           "an inference request requires a prompt", false, false);
        }

        const std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());

        if (inFlight_ >= settings_.maximumConcurrentRequests)
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                           "the concurrent inference execution bound of " +
                           std::to_string(settings_.maximumConcurrentRequests) + " is exhausted",
                           false, true);
        }

        if (request.emitter == nullptr)
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::Internal,
                           "this invocation provides no emitter to settle its outcome", false, false);
        }

        if (request.correlationId.empty())
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                           "this invocation carries no correlation identity to settle", false, false);
        }

        inference::SamplingParameters sampling;

        sampling.temperature = numberArgument(request.arguments, "temperature");
        sampling.reasoningBudgetTokens = integerArgument(request.arguments, "reasoningBudgetTokens");
        sampling.maxTokens = integerArgument(request.arguments, "maxTokens");

        auto workerReference = std::make_shared<std::weak_ptr<InferenceRequestExecution>>();

        // The session store is resolved from the published readiness; absence
        // means no WAS commitment for this request, reported by its absence.
        const std::shared_ptr<session::SessionStore> sessionStore =
            sessionStoreReadiness_.tryAcquire(sessionScopeName_);

        if (!request.emitter->defer(request.correlationId, [workerReference] {
                const std::shared_ptr<InferenceRequestExecution> execution = workerReference->lock();

                if (execution != nullptr)
                    execution->requestCancellation();
            }))
        {
            ++deferredRefusalCount_;

            return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                           "the deferred settlement capacity is exhausted", false, true);
        }

        std::vector<inference::CanonicalMessage> contextMessages;
        const protocol::Value* contextMember = request.arguments.member("context");
        if (contextMember != nullptr && contextMember->isArray())
        {
            for (const protocol::Value& entry : contextMember->elements())
            {
                if (!entry.isObject())
                    continue;
                std::string role;
                std::string content;
                const protocol::Value* roleMember = entry.member("role");
                const protocol::Value* contentMember = entry.member("content");
                if (roleMember == nullptr || contentMember == nullptr)
                    continue;
                roleMember->asString(role);
                contentMember->asString(content);
                inference::CanonicalMessage message;
                message.role = inference::MessageRole::User;
                if (role == "system")
                    message.role = inference::MessageRole::System;
                else if (role == "assistant")
                    message.role = inference::MessageRole::Assistant;
                else if (role == "tool")
                    message.role = inference::MessageRole::Tool;
                message.content = content;
                const protocol::Value* toolCallId = entry.member("toolCallId");
                const protocol::Value* toolName = entry.member("toolName");
                const protocol::Value* toolArguments = entry.member("toolArguments");
                if (toolCallId != nullptr) toolCallId->asString(message.toolCallId);
                if (toolName != nullptr) toolName->asString(message.toolName);
                if (toolArguments != nullptr) toolArguments->asString(message.toolArguments);
                contextMessages.push_back(std::move(message));
            }
        }
        
        const std::shared_ptr<InferenceRequestExecution> execution = machines_.create<InferenceRequestExecution>(
            machines_, settings_, this, providers_, capabilityRegistry_, configurationStore_,
            stringArgument(request.arguments, "provider", std::string()),
            prompt,
            stringArgument(request.arguments, "system", std::string()),
            stringArgument(request.arguments, "model", std::string()),
            std::move(sampling),
            booleanArgument(request.arguments, "includeTools", true),
            integerArgument(request.arguments, "contextTokens"),
            request.correlationId,
            request.emitter,
            sessionId,
            sessionStore,
            nowTracker_,
            std::move(contextMessages));

        if (!sessionId.empty())
            ++inFlightBySession_[sessionId];

        *workerReference = execution;
        spawnedExecutions_.push_back(*workerReference);

        ++spawnedExecutionCount_;
        ++inFlight_;

        protocol::InvocationOutcome outcome;

        outcome.deferred = true;

        return outcome;
    }

    if (suffix == "models")
    {
        if (inFlightDiscoveries_ >= settings_.maximumConcurrentDiscoveries)
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                           "the concurrent discovery bound of " +
                           std::to_string(settings_.maximumConcurrentDiscoveries) + " is exhausted",
                           false, true);
        }

        if (request.emitter == nullptr)
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::Internal,
                           "this invocation provides no emitter to settle its outcome", false, false);
        }

        if (request.correlationId.empty())
        {
            ++refusedExecutionCount_;

            return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                           "this invocation carries no correlation identity to settle", false, false);
        }

        // Discovery cannot be interrupted mid-transfer; the cancellation
        // request is therefore inert and the settlement reports what actually
        // happened. That is stated rather than papered over.
        if (!request.emitter->defer(request.correlationId, [] { /* inert by design */ }))
        {
            ++deferredRefusalCount_;

            return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                           "the deferred settlement capacity is exhausted", false, true);
        }

        machines_.create<ModelDiscoveryExecution>(
            this, providers_, configurationStore_,
            stringArgument(request.arguments, "provider", std::string()),
            request.correlationId,
            request.emitter);

        ++discoveryCount_;
        ++inFlightDiscoveries_;

        protocol::InvocationOutcome outcome;

        outcome.deferred = true;

        return outcome;
    }

    if (suffix == "providers")
    {
        // Enumeration of the published provider configuration. This is bounded
        // local interpretation: it contacts no endpoint, resolves no credential and
        // invents nothing. Absence of a loaded configuration is reported explicitly.
        protocol::Value result = protocol::Value::object();

        const std::shared_ptr<const provider::ProviderConfiguration> configuration =
            configurationStore_ ? configurationStore_->tryAcquireProviders() : nullptr;

        result.setMember("configurationPublished", protocol::Value::boolean(configuration != nullptr));

        std::vector<protocol::Value> entries;

        if (configuration != nullptr)
        {
            for (std::size_t index = 0; index < configuration->size(); ++index)
            {
                const provider::ProviderEntry& entry = configuration->at(index);

                protocol::Value entryValue = protocol::Value::object();

                entryValue.setMember("id", protocol::Value::text(entry.id));
                entryValue.setMember("label", protocol::Value::text(entry.label));
                entryValue.setMember("provider", protocol::Value::text(entry.provider));
                entryValue.setMember("role", protocol::Value::text(provider::describeRole(entry.role)));
                entryValue.setMember("roleText", protocol::Value::text(entry.roleText));
                entryValue.setMember("kind", protocol::Value::text(provider::describeProviderKind(entry.kind)));
                entryValue.setMember("modelName", protocol::Value::text(entry.modelName));
                entryValue.setMember("nativeCommunicationSupported",
                                    protocol::Value::boolean(entry.nativeCommunicationSupported));
                entryValue.setMember("hasCredentialReference",
                                    protocol::Value::boolean(entry.hasCredentialReference));

                if (entry.apiHostname.has_value())
                    entryValue.setMember("apiHostname", protocol::Value::text(*entry.apiHostname));

                if (entry.apiPort.has_value())
                    entryValue.setMember("apiPort", protocol::Value::integer(*entry.apiPort));

                if (entry.apiProtocol.has_value())
                    entryValue.setMember("apiProtocol", protocol::Value::text(*entry.apiProtocol));

                if (entry.apiPath.has_value())
                    entryValue.setMember("apiPath", protocol::Value::text(*entry.apiPath));

                std::vector<protocol::Value> features;

                for (const std::string& feature : entry.features)
                    features.push_back(protocol::Value::text(feature));

                entryValue.setMember("features", protocol::Value::array(features));

                entries.push_back(std::move(entryValue));
            }
        }

        result.setMember("providers", protocol::Value::array(entries));

        if (configuration == nullptr)
            result.setMember("message", protocol::Value::text(
                "no provider configuration is loaded; no provider is available"));

        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.result = std::move(result);
        outcome.resultType = "inference_providers";

        return outcome;
    }

    ++refusedExecutionCount_;

    return refusal(error, protocol::ProtocolFailure::UnknownOperation,
                   "the inference capability does not provide " + request.operation, false, false);
}

}