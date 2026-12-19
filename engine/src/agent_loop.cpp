#include "moriarty/engine/agent_loop.h"

#include <chrono>

#include "moriarty/engine/json.h"

namespace moriarty::engine::agent
{

bool AgentLoopSettings::validate(std::string& message) const
{
    if (repetitionLimit == 0)
    {
        message = "the agent repetition limit must be greater than zero";
        return false;
    }

    return true;
}

namespace
{

protocol::Value jsonNodeToValue(const json::Node& node)
{
    if (node.isNull())
        return protocol::Value::null();

    if (node.isBoolean())
    {
        bool value = false;
        std::string message;
        node.asBoolean(value, message);
        return protocol::Value::boolean(value);
    }

    if (node.isNumber())
    {
        std::int64_t integer = 0;
        std::string message;
        if (node.asInteger(integer, message))
            return protocol::Value::integer(integer);

        double number = 0;
        if (node.asNumber(number, message))
            return protocol::Value::number(number);

        return protocol::Value::null();
    }

    if (node.isString())
    {
        std::string value;
        std::string message;
        node.asString(value, message);
        return protocol::Value::text(value);
    }

    if (node.isArray())
    {
        std::vector<protocol::Value> values;
        for (const json::Node& child : node.children())
            values.push_back(jsonNodeToValue(child));
        return protocol::Value::array(std::move(values));
    }

    if (node.isObject())
    {
        protocol::Value value = protocol::Value::object();
        for (const std::string& key : node.keys())
        {
            const json::Node* child = node.member(key);
            if (child != nullptr)
                value.setMember(key, jsonNodeToValue(*child));
        }
        return value;
    }

    return protocol::Value::null();
}

}

AgentLoop::AgentLoop(StateMachineList& machines,
                     AgentLoopSettings settings,
                     std::string sessionId,
                     std::shared_ptr<session::SessionStore> store,
                     protocol::CapabilityRegistry* registry,
                     context::ContextManager* contextManager,
                     notifications::ChangeDispatcher* changeDispatcher,
                     session::NowTracker* nowTracker)
    : machines_(machines),
      settings_(std::move(settings)),
      sessionId_(std::move(sessionId)),
      store_(std::move(store)),
      registry_(registry),
      contextManager_(contextManager),
      changeDispatcher_(changeDispatcher),
      nowTracker_(nowTracker)
{
    state = loop::OBSERVE;
    lastObserveAt_ = std::chrono::steady_clock::now();

    if (changeDispatcher_ != nullptr)
    {
        notifications::SubscriptionInterest interest;
        interest.scopeName = store_ ? store_->scopeName() : std::string();
        std::string subscriptionMessage;
        subscriptionId_ = changeDispatcher_->subscribe("native-agent-loop-" + sessionId_, interest, 64,
                                                       subscriptionMessage);
    }
}

AgentLoop::~AgentLoop()
{
    if (changeDispatcher_ != nullptr && subscriptionId_ != notifications::subscriptionIdNone)
        changeDispatcher_->unsubscribe(subscriptionId_);
}

std::string AgentLoop::implementationName() const
{
    return "native-agent-loop";
}

std::string AgentLoop::describeState(StateValue value) const
{
    switch (value)
    {
        case system::INITIALIZING:
        {
            return "initializing";
        }

        case loop::OBSERVE:
        {
            return "observe";
        }

        case loop::INFER:
        {
            return "infer";
        }

        case loop::AWAIT_INFERENCE:
        {
            return "await-inference";
        }

        case loop::DISPATCH_TOOL:
        {
            return "dispatch-tool";
        }

        case loop::AWAIT_TOOL:
        {
            return "await-tool";
        }

        case loop::PAUSE:
        {
            return "pause";
        }

        case loop::SHUTDOWN_LOOP:
        {
            return "shutdown";
        }

        case system::SHUTDOWN:
        {
            return "shutdown";
        }

        case system::FINISHED:
        {
            return "finished";
        }

        default:
        {
            return "unknown";
        }
    }
}

void AgentLoop::pause()
{
    std::lock_guard<std::mutex> lock(mutex_);
    paused_ = true;
}

void AgentLoop::resume()
{
    std::lock_guard<std::mutex> lock(mutex_);
    paused_ = false;
}

void AgentLoop::stop()
{
    std::lock_guard<std::mutex> lock(mutex_);
    stopped_ = true;
}

void AgentLoop::requestCancellation()
{
    std::lock_guard<std::mutex> lock(mutex_);
    cancellationRequested_ = true;
}

bool AgentLoop::submitUserMessage(const std::string& content,
                                  PendingDisposition disposition)
{
    if (store_ == nullptr || content.empty())
        return false;

    if (disposition == PendingDisposition::Send)
    {
        for (auto& entry : pendingResults_)
            if (!entry.second)
                entry.second = true;
    }
    else if (disposition == PendingDisposition::Delete)
    {
        pendingResults_.clear();
    }

    const std::string recordId = "agent-user-" + sessionId_ + "-" +
                                 std::to_string(std::chrono::steady_clock::now().time_since_epoch().count());

    session::Submitted<session::AppendRecordOutcome> submitted =
        store_->appendRecord(sessionId_, recordId, session::recordUserMessage,
                             "user", recordId, std::string(), content, "{}", "native-agent-loop");

    if (submitted.submitted())
        observedSeq_ = 0;

    return submitted.submitted();
}

bool AgentLoop::sendPendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = pendingResults_.find(invocationId);
    if (found == pendingResults_.end())
        return false;
    found->second = true;
    return true;
}

bool AgentLoop::withholdPendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = pendingResults_.find(invocationId);
    if (found == pendingResults_.end())
        return false;
    found->second = false;
    return true;
}

bool AgentLoop::deletePendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    return pendingResults_.erase(invocationId) != 0;
}

AgentStatus AgentLoop::status() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    AgentStatus status;
    status.sessionId = sessionId_;
    status.state = state;
    status.paused = paused_;
    status.inferenceInFlight = inferenceInFlight_;
    status.toolInFlight = toolInFlight_;
    status.stopped = stopped_;
    status.interventionReason = interventionReason_;
    status.pendingResultCount = pendingResults_.size();
    return status;
}

void AgentLoop::emit(std::string_view, std::string_view,
                     protocol::StreamPhase, const protocol::Value&)
{
}

bool AgentLoop::defer(std::string_view correlationId,
                      const protocol::InvocationCancellation& cancellation)
{
    if (correlationId.empty())
        return false;

    if (activeInferenceCorrelation_ == correlationId || activeToolCorrelation_ == correlationId)
    {
        (void)cancellation;
        return true;
    }

    return true;
}

void AgentLoop::settle(std::string_view correlationId,
                       const protocol::InvocationOutcome& outcome)
{
    const std::string identity(correlationId);

    if (identity == activeInferenceCorrelation_)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        inferenceInFlight_ = false;

        if (!outcome.succeeded)
        {
            interventionReason_ = outcome.error.describe();
            state = loop::PAUSE;
            return;
        }

        std::string text;
        if (const protocol::Value* textMember = outcome.result.member("text")
            ; textMember != nullptr)
            textMember->asString(text);

        bool foundToolCall = false;
        if (const protocol::Value* toolCalls = outcome.result.member("toolCalls")
            ; toolCalls != nullptr && toolCalls->isArray())
        {
            for (const protocol::Value& call : toolCalls->elements())
            {
                bool complete = false;
                if (const protocol::Value* completeMember = call.member("complete")
                    ; completeMember != nullptr)
                    completeMember->asBoolean(complete);

                if (!complete)
                    continue;

                foundToolCall = true;
            }
        }

        if (foundToolCall)
            state = loop::DISPATCH_TOOL;
        else
            state = loop::OBSERVE;

        return;
    }

    if (identity == activeToolCorrelation_)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        toolInFlight_ = false;
        settleToolResult(identity, outcome);
    }
}

void AgentLoop::observe()
{
    if (store_ == nullptr)
    {
        state = loop::PAUSE;
        interventionReason_ = "the session store is unavailable";
        return;
    }

    history_ = store_->fetchHistory(sessionId_, observedSeq_, std::string(), 256,
                                    "native-agent-loop");
}

void AgentLoop::startInference(const std::string& prompt)
{
    if (registry_ == nullptr)
    {
        state = loop::PAUSE;
        interventionReason_ = "the capability registry is unavailable";
        return;
    }

    bool local = false;
    protocol::ProtocolError error;
    if (!registry_->hasOperation("inference.chat", local, error))
    {
        state = loop::PAUSE;
        interventionReason_ = "inference.chat is unavailable: " + error.describe();
        return;
    }

    if (!local)
    {
        state = loop::PAUSE;
        interventionReason_ = "inference.chat is not locally hosted";
        return;
    }

    protocol::Value arguments = protocol::Value::object();
    arguments.setMember("prompt", protocol::Value::text(prompt));
    arguments.setMember("sessionId", protocol::Value::text(sessionId_));
    arguments.setMember("includeTools", protocol::Value::boolean(true));

    std::string systemPrompt;
    contextPrompt(systemPrompt);
    if (!systemPrompt.empty())
        arguments.setMember("system", protocol::Value::text(systemPrompt));
    if (contextManager_ != nullptr)
    {
        std::shared_ptr<context::InferenceContext> active = contextManager_->activeContext(sessionId_);
        if (active != nullptr)
        {
            protocol::Value contextMessages = protocol::Value::array(std::vector<protocol::Value>());
            for (const context::ContextItem& item : active->items())
            {
                protocol::Value message = protocol::Value::object();
                std::string role = item.role.empty() ? "user" : item.role;
                message.setMember("role", protocol::Value::text(role));
                message.setMember("content", protocol::Value::text(item.content));
                contextMessages.push(message);
            }
            arguments.setMember("context", std::move(contextMessages));
        }
    }

    activeInferenceCorrelation_ = "agent-infer-" + sessionId_ + "-" +
                                  std::to_string(std::chrono::steady_clock::now().time_since_epoch().count());

    protocol::InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = std::move(arguments);
    request.correlationId = activeInferenceCorrelation_;
    request.emitter = this;

    protocol::InvocationOutcome outcome;
    if (!registry_->invoke(request, outcome, error))
    {
        state = loop::PAUSE;
        interventionReason_ = "inference request refused: " + error.describe();
        inferenceInFlight_ = false;
        return;
    }

    if (outcome.deferred)
    {
        inferenceInFlight_ = true;
        state = loop::AWAIT_INFERENCE;
    }
}

void AgentLoop::dispatchNextTool()
{
    if (paused_)
    {
        state = loop::PAUSE;
        return;
    }

    if (pendingToolRecords_.empty())
    {
        state = loop::OBSERVE;
        return;
    }

    session::SessionRecord record = std::move(pendingToolRecords_.front());
    pendingToolRecords_.erase(pendingToolRecords_.begin());

    json::Document document;
    std::string parseMessage;
    if (!json::Document::parse(record.payload, document, parseMessage))
    {
        appendToolResult(record, "malformed", "{\"truth\":\"tool invocation payload was not coherent\"}");
        state = !pendingToolRecords_.empty() ? loop::DISPATCH_TOOL : loop::OBSERVE;
        return;
    }

    std::string operation;
    std::string message;
    if (const json::Node* operationNode = document.root().member("operation"); operationNode != nullptr)
        operationNode->asString(operation, message);

    protocol::Value arguments = protocol::Value::null();
    if (const json::Node* argumentsNode = document.root().member("arguments"); argumentsNode != nullptr)
        arguments = jsonNodeToValue(*argumentsNode);

    if (operation.empty() || registry_ == nullptr)
    {
        appendToolResult(record, "unrecognized", "{\"truth\":\"operation was not recognized by the capability registry\"}");
        state = !pendingToolRecords_.empty() ? loop::DISPATCH_TOOL : loop::OBSERVE;
        return;
    }

    bool local = false;
    protocol::ProtocolError invokeError;
    if (!registry_->hasOperation(operation, local, invokeError))
    {
        appendToolResult(record, "unrecognized", "{\"truth\":\"operation was not recognized by the capability registry\"}");
        state = !pendingToolRecords_.empty() ? loop::DISPATCH_TOOL : loop::OBSERVE;
        return;
    }

    // Remote registrations use the same registry invocation path. The registry
    // routes through the protocol context and settles through this emitter.
    (void)local;

    activeToolInvocationId_ = record.id;
    activeToolCorrelation_ = "agent-tool-" + record.id;
    activeToolOperation_ = operation;
    activeToolConditionFingerprint_ = operation + ":" + arguments.serialize();
    protocol::InvocationRequest request;
    request.operation = operation;
    request.arguments = arguments;
    request.correlationId = activeToolCorrelation_;
    request.emitter = this;

    protocol::InvocationOutcome outcome;
    if (!registry_->invoke(request, outcome, invokeError))
    {
        appendToolResult(record, "refused", "{\"truth\":\"capability invocation was refused\"}");
        state = !pendingToolRecords_.empty() ? loop::DISPATCH_TOOL : loop::OBSERVE;
        return;
    }

    if (outcome.deferred)
    {
        toolInFlight_ = true;
        state = loop::AWAIT_TOOL;
    }
    else
    {
        settleToolResult(activeToolCorrelation_, outcome);
    }
}

void AgentLoop::settleToolResult(const std::string& correlationId,
                                 const protocol::InvocationOutcome& outcome)
{
    if (store_ == nullptr)
        return;

    std::string payload = outcome.result.serialize();
    std::string status = outcome.succeeded ? "succeeded" : "failed";


    pendingResults_[activeToolInvocationId_] = false;

    session::Submitted<session::AppendRecordOutcome> submitted =
        store_->appendRecord(sessionId_, "agent-result-" + correlationId,
                             session::recordToolResult, "tool", activeToolInvocationId_,
                             activeToolInvocationId_, status, payload, "native-agent-loop");

    (void)submitted;
    store_->recordExecution(sessionId_, activeToolOperation_, activeToolInvocationId_,
                            activeToolConditionFingerprint_, status + ":" + payload,
                            status, "native-agent-loop");
    repetitionCheck_ = store_->detectRepetition(sessionId_, activeToolOperation_,
                                                settings_.repetitionLimit, "native-agent-loop");
    if (paused_)
    {
        state = loop::PAUSE;
    }
    else if (!pendingToolRecords_.empty())
    {
        state = loop::DISPATCH_TOOL;
    }
    else
    {
        state = loop::OBSERVE;
    }
}

void AgentLoop::appendToolResult(const session::SessionRecord& invocation,
                                 const std::string& status,
                                 const std::string& payload)
{
    if (store_ == nullptr)
        return;

    store_->appendRecord(sessionId_, "agent-result-" + invocation.id,
                         session::recordToolResult, "tool", invocation.id,
                         invocation.id, status, payload, "native-agent-loop");
}

bool AgentLoop::contextPrompt(std::string& systemPrompt) const
{
    if (contextManager_ == nullptr)
        return false;

    std::shared_ptr<context::InferenceContext> active =
        contextManager_->activeContext(sessionId_);
    if (active == nullptr)
        return false;

    systemPrompt.clear();
    for (const context::ContextItem& item : active->items())
    {
        if (item.role == "system" || item.kind == session::recordMissionInstruction)
        {
            if (!systemPrompt.empty())
                systemPrompt += '\n';
            systemPrompt += item.content;
        }
    }

    return true;
}

void AgentLoop::execute()
{
    switch (state)
    {
        case loop::OBSERVE:
        {
            if (paused_)
                state = loop::PAUSE;
            else if (stopped_)
                state = system::SHUTDOWN;
            else
            {
                const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - lastObserveAt_);

                if (!history_.submitted() || elapsed >= settings_.pollingInterval)
                {
                    observe();
                    lastObserveAt_ = std::chrono::steady_clock::now();
                }
                else if (history_.outcome != nullptr && history_.outcome->succeeded)
                {
                    session::SessionRecord selectedUser;
                    bool hasNewUser = false;

                    for (const session::SessionRecord& record : history_.outcome->records)
                    {
                        if (record.seq > observedSeq_)
                            observedSeq_ = record.seq;

                        if ((record.kind == session::recordUserMessage ||
                             record.kind == session::recordMissionInstruction) &&
                            record.seq > lastUserSeq_) 
                        {
                            selectedUser = record;
                            lastUserSeq_ = record.seq;
                            lastUserContent_ = record.content;
                            hasNewUser = true;
                        }

                        if (record.kind == session::recordToolInvocation &&
                            record.seq > lastToolDispatchSeq_)
                        {
                            json::Document document;
                            std::string parseMessage;
                            if (!json::Document::parse(record.payload, document, parseMessage))
                                continue;

                            bool complete = false;
                            std::string message;
                            if (const json::Node* completeNode = document.root().member("complete"); completeNode != nullptr)
                                completeNode->asBoolean(complete, message);

                            std::string operation;
                            if (const json::Node* operationNode = document.root().member("operation"); operationNode != nullptr)
                                operationNode->asString(operation, message);

                            if (complete && !operation.empty())
                            {
                                lastToolDispatchSeq_ = record.seq;
                                pendingToolRecords_.push_back(record);
                            }
                        }
                    }

                    if (!paused_ && !pendingToolRecords_.empty() && !toolInFlight_)
                        state = loop::DISPATCH_TOOL;
                    else if (!paused_ && hasNewUser && !inferenceInFlight_)
                        startInference(selectedUser.content);

                    history_.outcome = nullptr;
                }
            }
        }

            break;

        case loop::INFER:
        {
            if (repetitionCheck_.submitted() && repetitionCheck_.outcome != nullptr
                && repetitionCheck_.outcome->succeeded)
            {
                for (const session::RepetitionRun& run : repetitionCheck_.outcome->runs)
                {
                    if (run.noProgress && run.count >= static_cast<std::int64_t>(settings_.repetitionLimit))
                    {
                        interventionReason_ = "Repeated equivalent operation against unchanged conditions detected; use a genuinely different diagnostic approach.";
                        state = loop::PAUSE;
                        paused_ = true;
                        repetitionCheck_.outcome = nullptr;
                        break;
                    }
                }
            }
            if (!paused_)
            {
                observe();
                if (history_.submitted() && history_.outcome != nullptr && history_.outcome->succeeded
                    && continueAfterToolResult_ && !lastUserContent_.empty())
                {
                    continueAfterToolResult_ = false;
                    startInference(lastUserContent_);
                }
                else if (history_.submitted())
                    state = loop::OBSERVE;
            }
        }

            break;

        case loop::AWAIT_INFERENCE:
        {
            if (stopped_)
                state = system::SHUTDOWN;
        }

            break;

        case loop::DISPATCH_TOOL:
        {
            dispatchNextTool();
        }

            break;

        case loop::AWAIT_TOOL:
        {
            if (stopped_)
                state = system::SHUTDOWN;
        }

            break;

        case loop::PAUSE:
        {
            if (!paused_ && interventionReason_.empty())
                state = loop::OBSERVE;
            else if (stopped_)
                state = system::SHUTDOWN;
        }

            break;

        case loop::SHUTDOWN_LOOP:
        {
            state = system::FINISHED;
        }

            break;

        case system::SHUTDOWN:
        {
            state = system::FINISHED;
        }

            break;

        case system::FINISHED:
        {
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
