//
// The OpenAI-compatible streaming inference provider.
//
// The HTTP transfer runs in its own isolated worker context (http_stream), the
// byte stream is segmented by the incremental SSE boundary (sse_parser), and
// each data payload is interpreted here into canonical events. The request body
// is composed with the codec-independent protocol value tree, so no provider
// format leaks above this driver and no second serialization exists. The
// provider-reported rejection metadata (`strata_rejected_tool_calls` and the
// equivalent reports of other servers) is interpreted here at this adapter
// boundary into canonical rejected-call form, and the outgoing serialization
// is sanitized so every request carries valid UTF-8 without altering any
// committed evidence (Mission 21).
//

#include "moriarty/engine/openai_compatible_provider.h"
#include "moriarty/engine/text_sanitize.h"

#include <curl/curl.h>

#include <mutex>

namespace moriarty::engine::inference
{

namespace
{

// Provider identities whose chat completions interface is the conventional
// OpenAI-compatible one. The classification mirrors the existing extension's
// provider vocabulary; it is reporting knowledge, not a new vocabulary.
bool isOpenAiCompatibleIdentity(const std::string& identity)
{
    return identity == "llamacpp"
        || identity == "openai-compatible"
        || identity == "ollama"
        || identity == "lmstudio"
        || identity == "openai";
}

std::string composedUrl(const ProviderSessionConfig& config, std::string_view suffix)
{
    const std::string protocol = config.protocol.empty() ? "http" : config.protocol;
    const std::string hostname = config.hostname.empty() ? "localhost" : config.hostname;

    std::string url = protocol + "://" + hostname;

    if (config.port > 0)
        url += ":" + std::to_string(config.port);

    url += config.path;
    url += suffix;

    return url;
}

long integerMember(const protocol::Value& object, const std::string& name, std::int64_t& output)
{
    const protocol::Value* member = object.member(name);

    if (member == nullptr || member->isNull())
        return 0;

    if (member->isInteger() && member->asInteger(output))
        return 1;

    if (member->isNumber())
    {
        double value = 0;

        if (member->asNumber(value))
        {
            output = static_cast<std::int64_t>(value);
            return 1;
        }
    }

    return 0;
}

std::string stringMember(const protocol::Value& object, const std::string& name)
{
    const protocol::Value* member = object.member(name);

    if (member == nullptr || !member->isString())
        return std::string();

    std::string text;
    member->asString(text);

    return text;
}

// The provider-facing serialization boundary (Mission 21): the serialized
// request body is sanitized so every outgoing request carries valid UTF-8.
// Committed evidence stays byte-exact; only this serialization is repaired,
// so a session whose committed history carries invalid sequences becomes
// usable again without its history being modified or deleted. The count of
// repaired sequences is a truthful reported fact; zero when nothing was
// invalid.
std::string sanitizedBody(const std::string& serialized, std::size_t& repairedSequences)
{
// The repair is linear and reports its own count: the sanitizer's fact about
// the sequences it actually replaced. Scanning the result instead would also
// count replacement characters the request already carried validly.
    return text::sanitizeUtf8(serialized, repairedSequences);
}

// Interpret the provider's reported rejected-tool-invocation metadata into
// canonical form (Mission 21). The Strata contract reports it as the
// `strata_rejected_tool_calls` response member; the interpretation is
// provider-independent above this boundary: the driver names the provider's
// own report here and produces canonical facts only. Nothing is executed or
// translated; the rejection is evidence carrying the provider's own reported
// reason. Each element of the reported array yields one canonical rejection:
// its call identity, function name, reported reason, available argument text
// and index are carried exactly as reported, absence stays absence. The event
// identity is the provider's call identity when supplied, otherwise the
// function name with its reported index, so duplicate notifications of the
// same rejection coalesce on one stable identity.
void interpretRejectedCalls(const protocol::Value& root, std::vector<RejectedToolCall>& output)
{
    const protocol::Value* reported = root.member("strata_rejected_tool_calls");

    if (reported == nullptr || !reported->isArray())
        return;

    std::int64_t position = 0;

    for (const protocol::Value& element : reported->elements())
    {
        if (!element.isObject())
            continue;

        RejectedToolCall rejection;

        rejection.index = position;
        rejection.callId = stringMember(element, "id");
        rejection.functionName = stringMember(element, "name");
        rejection.reason = stringMember(element, "reason");

        const protocol::Value* arguments = element.member("arguments");

        if (arguments != nullptr && arguments->isString())
            arguments->asString(rejection.arguments);
        else if (arguments != nullptr && !arguments->isNull())
            rejection.arguments = arguments->serialize();

        std::int64_t reportedAt = 0;

        if (integerMember(element, "rejected_at_ms", reportedAt))
            rejection.reportedAtMs = reportedAt;

        rejection.eventId = rejection.callId.empty()
            ? rejection.functionName + "|" + std::to_string(rejection.index)
            : rejection.callId;

        output.push_back(std::move(rejection));

        ++position;
    }
}

// The synchronous discovery fetch used by discoverModels. The caller isolates
// it in its own execution context; it never runs inside a scheduling
// opportunity.
std::size_t accumulatingWrite(char* data, std::size_t size, std::size_t count, void* context)
{
    auto* accumulator = static_cast<std::string*>(context);

    if (accumulator == nullptr)
        return 0;

    accumulator->append(data, size * count);

    return size * count;
}

}

bool OpenAiCompatibleSettings::validate(std::string& message) const
{
    message.clear();

    if (maximumBufferedStreamBytes == 0 || interpretationChunkBytes == 0)
    {
        message = "the stream buffering and interpretation bounds must be positive";
        return false;
    }

    if (totalTimeout.count() < 0)
    {
        message = "the total timeout must not be negative";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// The registry.
// ---------------------------------------------------------------------------

bool InferenceProviderRegistry::addProvider(std::shared_ptr<InferenceProvider> provider, std::string& message)
{
    message.clear();

    if (provider == nullptr)
    {
        message = "no provider implementation was supplied";
        ++refusedRegistrationCount_;

        return false;
    }

    if (providers_.size() >= maximumProviders)
    {
        message = "the provider registration bound of " + std::to_string(maximumProviders) + " is exhausted";
        ++refusedRegistrationCount_;

        return false;
    }

    providers_.push_back(std::move(provider));

    return true;
}

std::shared_ptr<InferenceProvider> InferenceProviderRegistry::selectFor(const provider::ProviderEntry& entry) const
{
    for (const std::shared_ptr<InferenceProvider>& provider : providers_)
    {
        if (provider && provider->supports(entry))
            return provider;
    }

    return nullptr;
}

std::size_t InferenceProviderRegistry::size() const
{
    return providers_.size();
}

std::vector<std::string> InferenceProviderRegistry::names() const
{
    std::vector<std::string> names;

    for (const std::shared_ptr<InferenceProvider>& provider : providers_)
        if (provider)
            names.push_back(provider->name());

    return names;
}

std::size_t InferenceProviderRegistry::refusedRegistrationCount() const
{
    return refusedRegistrationCount_;
}

// ---------------------------------------------------------------------------
// One OpenAI-compatible session.
// ---------------------------------------------------------------------------

OpenAiSession::OpenAiSession(const ProviderSessionConfig& config,
                             const std::vector<CanonicalMessage>& messages,
                             OpenAiCompatibleSettings settings)
    : config_(config),
      settings_(std::move(settings)),
      parser_(sse::SseParser(settings_.maximumBufferedStreamBytes))
{
    // The request body, composed with the codec-independent value tree.
    protocol::Value body = protocol::Value::object();

    body.setMember("model", protocol::Value::text(config_.model));

    protocol::Value messageList = protocol::Value::array(std::vector<protocol::Value>());

    for (const CanonicalMessage& message : messages)
    {
        protocol::Value entry = protocol::Value::object();

        const char* role = "user";

        switch (message.role)
        {
            case MessageRole::System:    role = "system";    break;
            case MessageRole::User:      role = "user";      break;
            case MessageRole::Assistant: role = "assistant"; break;
            case MessageRole::Tool:      role = "tool";      break;
        }

        entry.setMember("role", protocol::Value::text(role));
        entry.setMember("content", protocol::Value::text(message.content));
        if (message.role == MessageRole::Assistant && !message.toolCallId.empty())
        {
            protocol::Value toolCalls = protocol::Value::array(std::vector<protocol::Value>());
            protocol::Value toolCall = protocol::Value::object();
            toolCall.setMember("id", protocol::Value::text(message.toolCallId));
            toolCall.setMember("type", protocol::Value::text("function"));
            protocol::Value function = protocol::Value::object();
            function.setMember("name", protocol::Value::text(message.toolName));
            function.setMember("arguments", protocol::Value::text(message.toolArguments));
            toolCall.setMember("function", std::move(function));
            toolCalls.push(std::move(toolCall));
            entry.setMember("tool_calls", std::move(toolCalls));
        }
        if (message.role == MessageRole::Tool && !message.toolCallId.empty())
            entry.setMember("tool_call_id", protocol::Value::text(message.toolCallId));

        messageList.push(std::move(entry));
    }

    body.setMember("messages", std::move(messageList));
    body.setMember("stream", protocol::Value::boolean(true));

    // Usage is counted by OpenAI-compatible servers only when asked for.
    protocol::Value streamOptions = protocol::Value::object();
    streamOptions.setMember("include_usage", protocol::Value::boolean(true));
    body.setMember("stream_options", std::move(streamOptions));

    // Provider progress reporting is part of the Strata/llama.cpp-compatible
    // contract and is requested only when the configuration says so.
    if (config_.returnProgress)
        body.setMember("return_progress", protocol::Value::boolean(true));

    if (!config_.tools.empty())
    {
        protocol::Value toolList = protocol::Value::array(std::vector<protocol::Value>());

        for (const protocol::Value& tool : config_.tools)
            toolList.push(tool);

        body.setMember("tools", std::move(toolList));
    }

    if (config_.sampling.temperature.has_value())
        body.setMember("temperature", protocol::Value::number(*config_.sampling.temperature));

    if (config_.sampling.topP.has_value())
        body.setMember("top_p", protocol::Value::number(*config_.sampling.topP));

    if (config_.sampling.maxTokens.has_value())
        body.setMember("max_tokens", protocol::Value::integer(*config_.sampling.maxTokens));

    if (config_.sampling.reasoningEffort.has_value() && !config_.sampling.reasoningEffort->empty()
        && *config_.sampling.reasoningEffort != "auto")
        body.setMember("reasoning_effort", protocol::Value::text(*config_.sampling.reasoningEffort));

    // The reasoning token budget travels independently of the answer's own
    // allowance (Mission 13.1, mirroring the established fluency adapter
    // semantics): a provider asked for a count thinks under its own budget and
    // answers under its own allowance. It is sent only when the request's
    // resolved entry actually supports budget control; a provider that does
    // not is never sent a budget, and no different figure substitutes for it.
    if (config_.sampling.reasoningBudgetSupported && config_.sampling.reasoningBudgetTokens.has_value())
        body.setMember("reasoning_budget_tokens", protocol::Value::integer(*config_.sampling.reasoningBudgetTokens));

    http::HttpRequest request;

    request.url = composedUrl(config_, "/chat/completions");
    // The provider-facing serialization boundary (Mission 21): committed text
    // may carry byte sequences that are not valid UTF-8 — the observed failure
    // was a session made unusable by the provider rejecting its request with
    // an invalid UTF-8 decoding error. The outgoing serialization is sanitized
    // so every request carries valid UTF-8; the committed evidence itself is
    // never altered, so a previously affected session recovers without its
    // history being modified or deleted.
    request.body = sanitizedBody(body.serialize(), sanitizedSequences_);
    request.headers.push_back({"Content-Type", "application/json"});

    if (!config_.apiKey.empty())
        request.headers.push_back({"Authorization", "Bearer " + config_.apiKey});

    if (settings_.totalTimeout.count() > 0)
        request.totalTimeout = settings_.totalTimeout;

    transfer_ = std::make_unique<http::HttpStreamTransfer>(settings_.maximumBufferedStreamBytes);

    std::string message;

    if (!transfer_->start(request, message))
    {
        status_ = SessionStatus::Failed;
        errorDescription_ = message;
    }
    else
    {
        status_ = SessionStatus::Running;
    }
}

OpenAiSession::~OpenAiSession()
{
    // The transfer requests cancellation before its own join, so a session that
    // never settled cannot leave a running transfer behind.
    if (transfer_)
    {
        transfer_->cancel();
        transfer_.reset();
    }
}

void OpenAiSession::cancel()
{
    if (transfer_)
        transfer_->cancel();
}

void OpenAiSession::poll(std::vector<InferenceEvent>& events)
{
    if (finalized_)
        return;

    if (transfer_ == nullptr)
        return;

    std::string bytes;
    std::vector<std::string> payloads;

    // Every buffered byte is consumed before the transfer's completion is
    // interpreted as the end of the inference, so no received information is
    // abandoned at that boundary.
    while (transfer_->drain(bytes, settings_.interpretationChunkBytes) > 0)
    {
        const sse::FeedStatus feed = parser_.feed(bytes.data(), bytes.size(), payloads);

        bytes.clear();

        if (feed == sse::FeedStatus::Rejected)
        {
            status_ = SessionStatus::Failed;
            errorDescription_ = "the received stream exceeded the parser's pending bound";

            finalize();
            return;
        }

        for (const std::string& payload : payloads)
            interpretPayload(payload, events);

        payloads.clear();
    }

    const http::TransferStatus transferStatus = transfer_ ? transfer_->status() : http::TransferStatus::Idle;

    if (transferStatus == http::TransferStatus::Failed)
    {
        status_ = SessionStatus::Failed;
        errorDescription_ = transfer_ ? transfer_->errorDescription() : std::string("the transfer failed");

        finalize();
        return;
    }

    if (transferStatus == http::TransferStatus::Aborted)
    {
        status_ = SessionStatus::Aborted;
        errorDescription_ = transfer_ ? transfer_->errorDescription() : std::string("the transfer was cancelled");

        finalize();
        return;
    }

    if (transferStatus == http::TransferStatus::Completed)
    {
        const long httpStatus = transfer_ ? transfer_->httpStatus() : 0;

        if (httpStatus != 0 && httpStatus != 200)
        {
            status_ = SessionStatus::Failed;
            errorDescription_ = "the provider responded with HTTP status " + std::to_string(httpStatus);

            finalize();
            return;
        }

        // The stream has ended, so a record still pending is terminated by the
        // end of the stream: its final finish reason or terminal marker is
        // produced rather than abandoned.
        std::vector<std::string> finalPayloads;
        parser_.endOfStream(finalPayloads);

        for (const std::string& payload : finalPayloads)
            interpretPayload(payload, events);

        // The stream ended. A terminal marker or an observed finish reason
        // settles it; otherwise the absence is reported rather than assumed.
        if (!parser_.done() && finishReason_.empty())
        {
            status_ = SessionStatus::Failed;
            errorDescription_ = "the stream ended without a terminal event or a finish reason";

            finalize();
            return;
        }

        status_ = SessionStatus::Completed;

        finalize();
        return;
    }
}

void OpenAiSession::finalize()
{
    if (finalized_)
        return;

    finalized_ = true;
}

std::vector<RawToolCall> OpenAiSession::rawToolCalls() const
{
    std::vector<RawToolCall> calls;

    for (const std::int64_t index : toolCallOrder_)
    {
        const ToolCallAssembly& assembly = toolCalls_.at(index);

        RawToolCall call;
        call.index = index;
        call.callId = assembly.callId;
        call.functionName = assembly.functionName;
        call.arguments = assembly.arguments;
        call.started = assembly.started;

        calls.push_back(std::move(call));
    }

    return calls;
}

std::size_t OpenAiSession::malformedChunkCount() const
{
    return malformedChunkCount_;
}

std::vector<RejectedToolCall> OpenAiSession::rejectedToolCalls() const
{
    return rejectedToolCalls_;
}

std::size_t OpenAiSession::sanitizedSequenceCount() const
{
    return sanitizedSequences_;
}

void OpenAiSession::interpretPayload(const std::string& payload, std::vector<InferenceEvent>& events)
{
    if (payload == "[DONE]")
        return;

    json::Document document;
    std::string message;

    if (!json::Document::parse(payload, document, message) || !document.valid())
    {
        ++malformedChunkCount_;
        return;
    }

    protocol::Value root = protocol::valueFromJson(document.root());

    if (!root.isObject())
    {
        ++malformedChunkCount_;
        return;
    }

    // Provider-reported usage counters.
    const protocol::Value* usage = root.member("usage");

    if (usage != nullptr && usage->isObject())
    {
        InferenceEvent event;

        event.kind = InferenceEventKind::Usage;
        event.usage.reported = true;

        std::int64_t value = 0;

        if (integerMember(*usage, "prompt_tokens", value))
            event.usage.promptTokens = value;

        if (integerMember(*usage, "completion_tokens", value))
            event.usage.completionTokens = value;

        if (integerMember(*usage, "total_tokens", value))
            event.usage.totalTokens = value;

        usage_ = event.usage;
        events.push_back(event);
    }

    // Provider-reported prefill progress (Strata/llama.cpp-compatible).
    const protocol::Value* progress = root.member("prompt_progress");

    if (progress != nullptr && progress->isObject())
    {
        std::int64_t total = 0;
        std::int64_t cache = 0;
        std::int64_t processed = 0;
        std::int64_t timeMs = 0;

        const bool valid = integerMember(*progress, "total", total) != 0
                        && integerMember(*progress, "cache", cache) != 0
                        && integerMember(*progress, "processed", processed) != 0
                        && integerMember(*progress, "time_ms", timeMs) != 0
                        && total > 0 && cache >= 0 && processed >= 0 && timeMs >= 0;

        if (valid)
        {
            InferenceEvent event;

            event.kind = InferenceEventKind::PrefillProgress;
            event.progress.reported = true;
            event.progress.total = total;
            event.progress.cache = cache;
            event.progress.processed = processed;
            event.progress.timeMs = timeMs;

            progress_ = event.progress;
            events.push_back(event);
        }
    }

    // The provider-reported rejected tool invocations (Mission 21). The
    // Strata contract reports them through the `strata_rejected_tool_calls`
    // response member; the driver interprets that report here at the provider
    // adapter boundary into canonical form. The rejection is reported evidence
    // and a recovery direction: nothing here executes or translates the call,
    // and each reported rejection is published as its own event.
    {
        std::vector<RejectedToolCall> reported;

        interpretRejectedCalls(root, reported);

        if (!reported.empty())
        {
            for (RejectedToolCall& rejection : reported)
            {
                rejectedToolCalls_.push_back(rejection);

                InferenceEvent event;

                event.kind = InferenceEventKind::ToolCallRejected;
                event.rejectedCall = rejection;

                events.push_back(event);
            }
        }
    }

    const protocol::Value* choices = root.member("choices");

    if (choices == nullptr || !choices->isArray() || choices->size() == 0)
        return;

    const protocol::Value* choice = choices->element(0);

    if (choice == nullptr || !choice->isObject())
        return;

    const protocol::Value* finish = choice->member("finish_reason");

    if (finish != nullptr && finish->isString())
    {
        std::string reason;

        if (finish->asString(reason) && !reason.empty())
        {
            finishReason_ = reason;

            InferenceEvent event;

            event.kind = InferenceEventKind::FinishReason;
            event.text = reason;

            events.push_back(event);
        }
    }

    const protocol::Value* delta = choice->member("delta");

    if (delta == nullptr || !delta->isObject())
        return;

    // Assistant response content.
    const protocol::Value* content = delta->member("content");

    if (content != nullptr && content->isString())
    {
        std::string text;

        if (content->asString(text) && !text.empty())
        {
            InferenceEvent event;

            event.kind = InferenceEventKind::Content;
            event.text = std::move(text);

            events.push_back(event);
        }
    }

    // Thinking content, under whichever alias the server uses.
    for (const char* alias : { "reasoning_content", "reasoning", "thinking" })
    {
        const protocol::Value* thinking = delta->member(alias);

        if (thinking != nullptr && thinking->isString())
        {
            std::string text;

            if (thinking->asString(text) && !text.empty())
            {
                InferenceEvent event;

                event.kind = InferenceEventKind::Thinking;
                event.text = std::move(text);

                events.push_back(event);

                break;
            }
        }
    }

    // Incremental tool calls.
    const protocol::Value* toolCalls = delta->member("tool_calls");

    if (toolCalls == nullptr || !toolCalls->isArray())
        return;

    for (const protocol::Value& callDelta : toolCalls->elements())
    {
        if (!callDelta.isObject())
            continue;

        std::int64_t index = static_cast<std::int64_t>(toolCalls_.size());

        std::int64_t reportedIndex = 0;

        if (integerMember(callDelta, "index", reportedIndex))
            index = reportedIndex;

        ToolCallAssembly& assembly = toolCalls_[index];

        const std::string callId = stringMember(callDelta, "id");

        if (!callId.empty())
            assembly.callId = callId;

        const protocol::Value* function = callDelta.member("function");

        if (function != nullptr && function->isObject())
        {
            const std::string name = stringMember(*function, "name");

            if (!name.empty())
                assembly.functionName = name;

            const std::string arguments = stringMember(*function, "arguments");

            if (!arguments.empty())
                assembly.arguments += arguments;
        }

        if (!assembly.started && !assembly.functionName.empty())
        {
            assembly.started = true;
            toolCallOrder_.push_back(index);

            InferenceEvent event;

            event.kind = InferenceEventKind::ToolCallStarted;
            event.toolCall.index = index;
            event.toolCall.callId = assembly.callId;
            event.toolCall.functionName = assembly.functionName;

            events.push_back(event);
        }
        else if (!assembly.arguments.empty())
        {
            InferenceEvent event;

            event.kind = InferenceEventKind::ToolCallArguments;
            event.toolCall.index = index;

            events.push_back(event);
        }
    }
}

SessionStatus OpenAiSession::status() const
{
    return status_;
}

std::string OpenAiSession::errorDescription() const
{
    return errorDescription_;
}

long OpenAiSession::httpStatus() const
{
    return transfer_ ? transfer_->httpStatus() : 0;
}

std::size_t OpenAiSession::bytesReceived() const
{
    return transfer_ ? transfer_->bytesReceived() : 0;
}

ProviderUsage OpenAiSession::usage() const
{
    return usage_;
}

ProviderProgress OpenAiSession::progress() const
{
    return progress_;
}

std::string OpenAiSession::finishReason() const
{
    return finishReason_;
}

// ---------------------------------------------------------------------------
// The provider.
// ---------------------------------------------------------------------------

OpenAiCompatibleProvider::OpenAiCompatibleProvider(OpenAiCompatibleSettings settings)
    : settings_(std::move(settings))
{
}

std::string OpenAiCompatibleProvider::name() const
{
    return "openai-compatible";
}

bool OpenAiCompatibleProvider::supports(const provider::ProviderEntry& entry) const
{
    // An endpoint driver serves configured local endpoints. Sign-in, Copilot,
    // gateway, paired-device and unknown kinds are not supported by this
    // driver, and that is reported by absence rather than accommodated.
    if (entry.kind != provider::ProviderKind::LocalEndpoint)
        return false;

    return isOpenAiCompatibleIdentity(entry.provider);
}

std::vector<DiscoveredModel> OpenAiCompatibleProvider::discoverModels(const provider::ProviderEntry& entry,
                                                                      std::string& message)
{
    message.clear();

    std::vector<DiscoveredModel> models;

    if (!supports(entry))
    {
        message = "no OpenAI-compatible driver can communicate with provider entry " + entry.id;
        return models;
    }

    ProviderSessionConfig config;

    config.protocol = entry.apiProtocol.value_or("http");
    config.hostname = entry.apiHostname.value_or(std::string());
    config.port = entry.apiPort.value_or(0);
    config.path = entry.apiPath.value_or(std::string());
    config.apiKey = entry.hasCredentialReference ? std::string() : std::string();

    CURL* handle = curl_easy_init();

    if (handle == nullptr)
    {
        message = "the HTTP client could not be initialized";
        return models;
    }

    std::string response;

    curl_easy_setopt(handle, CURLOPT_URL, composedUrl(config, "/models").c_str());
    curl_easy_setopt(handle, CURLOPT_HTTPGET, 1L);
    curl_easy_setopt(handle, CURLOPT_WRITEFUNCTION, accumulatingWrite);
    curl_easy_setopt(handle, CURLOPT_WRITEDATA, &response);
    curl_easy_setopt(handle, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(handle, CURLOPT_TIMEOUT, 10L);

    if (!config.apiKey.empty())
    {
        const std::string authorization = "Authorization: Bearer " + config.apiKey;

        struct curl_slist* headers = curl_slist_append(nullptr, authorization.c_str());
        curl_easy_setopt(handle, CURLOPT_HTTPHEADER, headers);
    }

    const CURLcode result = curl_easy_perform(handle);

    long httpStatus = 0;
    curl_easy_getinfo(handle, CURLINFO_RESPONSE_CODE, &httpStatus);

    curl_easy_cleanup(handle);

    if (result != CURLE_OK)
    {
        message = std::string("model discovery failed: ") + curl_easy_strerror(result);
        return models;
    }

    if (httpStatus != 200)
    {
        message = "model discovery responded with HTTP status " + std::to_string(httpStatus);
        return models;
    }

    json::Document document;
    std::string parseMessage;

    if (!json::Document::parse(response, document, parseMessage) || !document.valid())
    {
        message = "the model listing is not well-formed JSON: " + parseMessage;
        return models;
    }

    protocol::Value root = protocol::valueFromJson(document.root());

    const protocol::Value* data = root.isObject() ? root.member("data") : nullptr;

    if (data == nullptr || !data->isArray())
    {
        message = "the model listing carries no data array";
        return models;
    }

    for (const protocol::Value& model : data->elements())
    {
        if (!model.isObject())
            continue;

        DiscoveredModel discovered;

        discovered.id = stringMember(model, "id");

        if (discovered.id.empty())
            continue;

        std::int64_t contextTokens = 0;

        if (!integerMember(model, "context_length", contextTokens)
            && !integerMember(model, "max_model_len", contextTokens)
            && !integerMember(model, "max_context_length", contextTokens))
        {
            const protocol::Value* meta = model.member("meta");

            if (meta != nullptr && meta->isObject())
                integerMember(*meta, "n_ctx", contextTokens);
        }

        if (contextTokens > 0)
            discovered.contextTokens = contextTokens;

        discovered.ownedBy = stringMember(model, "owned_by");

        models.push_back(std::move(discovered));
    }

    return models;
}

std::shared_ptr<InferenceSession> OpenAiCompatibleProvider::startSession(const ProviderSessionConfig& config,
                                                                         const std::vector<CanonicalMessage>& messages,
                                                                         std::string& message)
{
    message.clear();

    std::string settingsMessage;

    if (!settings_.validate(settingsMessage))
    {
        message = settingsMessage;
        return nullptr;
    }

    if (config.model.empty())
    {
        message = "the request carries no model identifier";
        return nullptr;
    }

    if (config.hostname.empty() && config.port <= 0)
    {
        message = "the provider entry carries no reachable endpoint";
        return nullptr;
    }

    auto session = std::make_shared<OpenAiSession>(config, messages, settings_);

    if (session->status() == SessionStatus::Failed)
    {
        message = session->errorDescription();
        return nullptr;
    }

    return session;
}

const OpenAiCompatibleSettings& OpenAiCompatibleProvider::settings() const
{
    return settings_;
}

}