//
// The native agentic loop (Mission 11.1).
//
// A simple information dispatcher running in its own independent execution
// thread. It observes the session database and NOW for newly available
// actionable information, requests tool worker creation, submits work to
// existing persistent workers and arranges delivery of eligible information
// to the outgoing inference queue. It executes no tools, communicates with no
// providers and assembles no inference streams.
//
// See engine/include/moriarty/engine/agent_loop.h for the governing contract.
//

#include "moriarty/engine/agent_loop.h"
#include "moriarty/engine/provider_configuration.h"

#include <chrono>

#include "moriarty/engine/json.h"

namespace moriarty::engine::agent
{

bool AgentLoopSettings::validate(std::string& message) const
{
    if (pollingInterval.count() <= 0)
    {
        message = "the agent polling interval must be positive";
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

void readNodeString(const json::Node& node, std::string& output)
{
    std::string message;
    node.asString(output, message);
}

void readNodeBoolean(const json::Node& node, bool& output)
{
    std::string message;
    node.asBoolean(output, message);
}

}

// Process-wide discriminator for loop instance identity tags.
std::atomic<std::uint64_t> AgentLoop::instanceCounter{ 0 };

AgentLoop::AgentLoop(ThreadedRegistry& workers,
                     AgentLoopSettings settings,
                     std::string sessionId,
                     std::shared_ptr<session::SessionStore> store,
                     protocol::CapabilityRegistry* registry,
                     queue::OutgoingInferenceQueue* outgoing,
                     session::NowTracker* nowTracker,
                      context::ContextManager* contextManager,
                      projects::WorkspaceResolver* workspaceResolver)
    : workers_(workers),
      settings_(std::move(settings)),
      sessionId_(std::move(sessionId)),
      store_(std::move(store)),
      registry_(registry),
      outgoing_(outgoing),
      nowTracker_(nowTracker),
      contextManager_(contextManager),
      workspaceResolver_(workspaceResolver)
{
    state = loop::WAIT;
    lastObserveAt_ = std::chrono::steady_clock::now();

    // Keep only the existing polling and observation normalization.
    if (settings_.pollingInterval.count() <= 0)
        settings_.pollingInterval = std::chrono::milliseconds(100);
    if (settings_.observationTimeout.count() <= 0)
        settings_.observationTimeout = std::chrono::milliseconds(60000);

    // This instance's own identity tag: when it was created, plus a
    // process-wide discriminator. Every operator record identity carries it,
    // so a recreated loop never emits an identity the authoritative history
    // already carries.
    const std::uint64_t millis = static_cast<std::uint64_t>
        (std::chrono::duration_cast<std::chrono::milliseconds>
         (std::chrono::system_clock::now().time_since_epoch()).count());

    instanceTag_ = "loop-" + std::to_string(millis) + "-"
                 + std::to_string(instanceCounter.fetch_add(1) + 1);
}

AgentLoop::~AgentLoop() = default;

std::string AgentLoop::implementationName() const
{
    return "native-agent-loop";
}

std::string AgentLoop::describeState(StateValue value) const
{
    switch (value)
    {
        case system::INITIALIZING:
            return "initializing";

        case loop::WAIT:
            return "wait: examining the session database and NOW for actionable information";

        case loop::DISPATCH:
            return "dispatch: requesting tool worker creation or submitting persistent work";

        case loop::ARRANGE_DELIVERY:
            return "arrange-delivery: arranging eligible information into the outgoing inference queue";

        case loop::SHUTDOWN:
            return "shutdown: settling outstanding obligations";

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

void AgentLoop::pause()
{
    paused_.store(true);
}

void AgentLoop::resume()
{
    paused_.store(false);
}

void AgentLoop::stop()
{
    stopped_.store(true);
}

bool AgentLoop::initialScanComplete() const
{
    return initialScanDone_.load();
}

void AgentLoop::setToolRepetitionGuard(workers::ToolRepetitionGuard* guard)
{
    repetitionGuard_ = guard;
}


// The session's reasoning token budget setting (Mission 13.3). The value is
// validated against the established ladder; a value off the ladder is refused
// with its reason, never coerced and never substituted with a different budget.
// The setting is applied immediately: every request arranged from now on
// carries it, and no engine restart is required.
bool AgentLoop::setReasoningBudgetTokens(std::int64_t tokens, std::string& refusalMessage)
{
    refusalMessage.clear();

    const std::optional<std::int64_t> rung = provider::normalizeReasoningBudgetTokens(tokens);

    if (!rung.has_value())
    {
        refusalMessage = "the requested reasoning budget " + std::to_string(tokens) +
            " is not one of the established ladder rungs (2048, 4096, 6144, 8192, 65536)";
        return false;
    }

    std::lock_guard<std::mutex> lock(mutex_);
    reasoningBudgetTokens_ = *rung;

    return true;
}

std::optional<std::int64_t> AgentLoop::reasoningBudgetTokens() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return reasoningBudgetTokens_;
}

void AgentLoop::requestCancellation()
{
    // Cancellation is directed to the appropriate executing subsystem: the
    // workers this loop requested. It requests cancellation; it does not
    // assert it, and those subsystems report what actually happened.
    std::vector<std::shared_ptr<workers::ToolWorker>> live;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const std::weak_ptr<workers::ToolWorker>& weak : spawnedWorkers_)
            if (std::shared_ptr<workers::ToolWorker> worker = weak.lock())
                live.push_back(std::move(worker));
    }

    for (const std::shared_ptr<workers::ToolWorker>& worker : live)
        worker->requestCancellation();
}

bool AgentLoop::submitUserMessage(const std::string& content,
                                  const std::string& provider,
                                  const std::string& model,
                                  std::string& failureMessage)
{
    failureMessage.clear();

    if (content.empty())
    {
        failureMessage = "a non-empty user message is required";
        return false;
    }

    std::string recordId;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (!provider.empty())
            selectedProvider_ = provider;
        if (!model.empty())
            selectedModel_ = model;

        // The identity carries this instance's own tag, so a recreated loop
        // never re-emits an operator record identity the authoritative history
        // already carries. Commit-once therefore never suppresses an accepted
        // instruction as a duplicate of one an earlier instance committed.
        recordId = "operator-" + sessionId_ + "-" + instanceTag_ + "-"
                 + std::to_string(++operatorSeq_);
    }

    if (store_ == nullptr)
    {
        failureMessage = "the session store is unavailable; the direction cannot be committed";
        requestInterruption(failureMessage);
        return false;
    }

    // The direction becomes a durable user message. The loop observes it in
    // the authoritative records and arranges its delivery through the one
    // outgoing inference queue. Its originating timestamp is the acceptance
    // time, captured when the information is created.
    const auto submitted = store_->appendRecord(sessionId_, recordId, session::recordUserMessage,
                                                "user", "", "", content, "{}",
                                                "agent-operator-" + recordId);

    if (!submitted.submitted())
    {
        failureMessage = "the operator direction could not be committed: " +
                         submitted.failureMessage;
        requestInterruption(failureMessage);
        return false;
    }

    // Database submission is asynchronous. Keep the record identity as
    // outstanding; delivery becomes actionable only when the authoritative
    // history observation includes this committed record.
    {
        std::lock_guard<std::mutex> lock(mutex_);
        outstandingUserRecordIds_.insert(recordId);
    }

    return true;
}

bool AgentLoop::submitUserMessage(const std::string& content,
                                  const std::string& provider,
                                  const std::string& model)
{
    std::string failureMessage;
    return submitUserMessage(content, provider, model, failureMessage);
}

bool AgentLoop::sendPendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const bool known = knownResultInvocations_.count(invocationId) != 0 ||
                       pendingDispositions_.count(invocationId) != 0;

    if (!known)
        return false;

    pendingDispositions_[invocationId] = PendingDisposition::Send;

    const auto callId = invocationCallIds_.find(invocationId);
    if (callId != invocationCallIds_.end() && !callId->second.empty())
        excludedCallIds_.erase(callId->second);

    if (knownResultInvocations_.count(invocationId) != 0 &&
        deliveredResults_.count(invocationId) == 0)
        deliveryNeeded_ = true;

    return true;
}

bool AgentLoop::withholdPendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    // A disposition applies only to an invocation this engine actually knows.
    // An already-delivered result cannot be retroactively withheld, and an
    // identity the engine does not know is refused rather than silently
    // accommodated: an impossible delivery obligation is never created.
    const bool known = knownResultInvocations_.count(invocationId) != 0 ||
                       pendingDispositions_.count(invocationId) != 0;

    if (!known || deliveredResults_.count(invocationId) != 0)
        return false;

    pendingDispositions_[invocationId] = PendingDisposition::Withhold;

    const auto callId = invocationCallIds_.find(invocationId);
    if (callId != invocationCallIds_.end() && !callId->second.empty())
        excludedCallIds_.insert(callId->second);

    return true;
}

bool AgentLoop::deletePendingResult(const std::string& invocationId)
{
    std::lock_guard<std::mutex> lock(mutex_);

    // A disposition applies only to an invocation this engine actually knows;
    // an unknown identity is refused rather than silently accommodated, so no
    // impossible delivery obligation is created.
    const bool known = knownResultInvocations_.count(invocationId) != 0 ||
                       pendingDispositions_.count(invocationId) != 0;

    if (!known)
        return false;

    // The delivery obligation is removed; the truthful historical record
    // remains committed and is never erased.
    pendingDispositions_[invocationId] = PendingDisposition::Delete;
    deliveredResults_.insert(invocationId);

    const auto callId = invocationCallIds_.find(invocationId);
    if (callId != invocationCallIds_.end() && !callId->second.empty())
        excludedCallIds_.insert(callId->second);

    bool remainingEligibleResult = false;
    for (const std::string& resultId : knownResultInvocations_)
    {
        if (deliveredResults_.count(resultId) != 0)
            continue;

        const auto disposition = pendingDispositions_.find(resultId);
        if (disposition == pendingDispositions_.end() ||
            disposition->second == PendingDisposition::Send)
        {
            remainingEligibleResult = true;
            break;
        }
    }

    if (!remainingEligibleResult)
        deliveryNeeded_ = false;

    return true;
}

void AgentLoop::deleteAllPendingResults()
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (const std::string& invocationId : knownResultInvocations_)
    {
        if (deliveredResults_.count(invocationId) != 0)
            continue;

        pendingDispositions_[invocationId] = PendingDisposition::Delete;
        deliveredResults_.insert(invocationId);

        const auto callId = invocationCallIds_.find(invocationId);
        if (callId != invocationCallIds_.end() && !callId->second.empty())
            excludedCallIds_.insert(callId->second);
    }

    deliveryNeeded_ = false;
}

AgentStatus AgentLoop::status() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    AgentStatus status;
    status.sessionId = sessionId_;
    status.state = static_cast<StateValue>(state);
    status.paused = paused_.load();
    status.stopped = stopped_.load();
    status.interventionReason = interventionReason_;
    status.deliveredRequestCount = deliveredRequestIds_.size();
    status.lastDeliveredContextRevision = lastDeliveredContextRevision_;
    status.reasoningBudgetTokens = reasoningBudgetTokens_;

    // The wall-clock time outstanding ages are measured against: a durable
    // comparison against a committed record's own originating time. The
    // execution's own elapsed measurement uses the monotonic clock it owns.
    const std::int64_t nowMillis = execution::wallClockMillis();

    for (const std::string& invocationId : dispatchedInvocationIds_)
    {
        if (knownResultInvocations_.count(invocationId) != 0)
            continue;

        PendingInvocation pending;
        pending.id = invocationId;

        const auto operation = invocationOperations_.find(invocationId);

        if (operation != invocationOperations_.end())
            pending.operation = operation->second;

        const auto origin = invocationOutstandingAtMillis_.find(invocationId);

        // The origin, the age and the policy's deadline for this operation are
        // reported only when the origin was actually captured. Absence stays
        // absence: nothing is estimated in its place.
        if (origin != invocationOutstandingAtMillis_.end() && origin->second > 0)
        {
            pending.outstandingAtMillis = origin->second;
            pending.ageMillis = nowMillis - origin->second;
            pending.deadlineMillis =
                settings_.deadlinePolicy.deadlineFor(pending.operation).count();
        }

        status.pendingInvocations.push_back(std::move(pending));
        status.pendingInvocationIds.push_back(invocationId);
    }

    for (const std::string& invocationId : knownResultInvocations_)
        if (deliveredResults_.count(invocationId) == 0)
            status.pendingResultIds.push_back(invocationId);

    for (const auto& entry : pendingDispositions_)
        if (entry.second == PendingDisposition::Withhold &&
            knownResultInvocations_.count(entry.first) != 0)
            ++status.pendingResultCount;

    return status;
}

bool AgentLoop::cancelInvocation(const std::string& invocationId, std::string& report)
{
    report.clear();

    {
        std::lock_guard<std::mutex> lock(mutex_);

        // The identity must be one this engine actually dispatched, and its
        // result must not already be committed. An unknown identity is refused
        // rather than silently accommodated, so nothing impossible is reported as
        // terminated.
        if (dispatchedInvocationIds_.count(invocationId) == 0 ||
            knownResultInvocations_.count(invocationId) != 0)
        {
            report = "this engine holds no outstanding tool invocation with that identity";
            return false;
        }
    }

    std::shared_ptr<workers::BashSessionWorker> bashWorker;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        const auto found = bashWorkers_.find(sessionId_);

        if (found != bashWorkers_.end())
            bashWorker = found->second.lock();
    }

    if (bashWorker != nullptr)
    {
        // Cancellation is directed to the responsible execution subsystem: the
        // persistent Bash session that owns the running command. It requests
        // termination and reports what actually happened; this loop does not
        // assert that termination succeeded.
        if (bashWorker->cancelExecution(invocationId, report))
            return true;
    }

    // The invocation's work may belong to a one-shot tool worker instead. The
    // same request is directed there, and that subsystem reports what actually
    // happened.
    std::vector<std::shared_ptr<workers::ToolWorker>> live;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        for (const std::weak_ptr<workers::ToolWorker>& weak : spawnedWorkers_)
            if (std::shared_ptr<workers::ToolWorker> worker = weak.lock())
                live.push_back(std::move(worker));
    }

    for (const std::shared_ptr<workers::ToolWorker>& worker : live)
        if (worker->invocationRecordId() == invocationId)
        {
            worker->requestCancellation();
            report = "cancellation requested for the execution of " + invocationId;
            return true;
        }

    if (report.empty())
        report = "no running execution answers that invocation";

    return false;
}

bool AgentLoop::settleOrphanedInvocation(const std::string& invocationId,
                                         const std::string& disposition,
                                         const std::string& content,
                                         std::string& report)
{
    report.clear();

    {
        std::lock_guard<std::mutex> lock(mutex_);

        // The identity must be one this engine dispatched and its result must
        // not already be committed. An identity that is not unsettled is refused
        // rather than settled a second time, so no invented result is committed
        // against an invocation that already settled.
        if (dispatchedInvocationIds_.count(invocationId) == 0 ||
            knownResultInvocations_.count(invocationId) != 0)
        {
            report = "this engine holds no unsettled tool invocation with that identity";
            return false;
        }
    }

    if (store_ == nullptr)
    {
        report = "the session store is unavailable; the settlement cannot be committed";
        return false;
    }

    // The terminal settlement is committed through the ordinary persistence
    // boundary as the tool result this invocation answers. What it states is only
    // what is actually known, and the disposition distinguishes a confirmed
    // cancellation whose result never committed from an execution whose outcome
    // is unknown. Nothing about an execution the engine never saw is asserted.
    protocol::Value metadata = protocol::Value::object();
    metadata.setMember("executionOrigin", protocol::Value::text("native-engine"));
    metadata.setMember("terminalSettlement", protocol::Value::text(disposition));

    const auto submitted = store_->recordToolResult(sessionId_, invocationId, "failed",
                                                   content, metadata.serialize(),
                                                   "orphan-settlement-" + invocationId);

    if (!submitted.submitted())
    {
        report = "the terminal settlement could not be committed: "
                 + submitted.failureMessage;
        return false;
    }

    {
        std::lock_guard<std::mutex> lock(mutex_);

        // The invocation's outstanding information is retired. The loop observes
        // the committed result and arranges its delivery through the ordinary
        // path; no delivery gate is bypassed here.
        invocationOperations_.erase(invocationId);
        invocationOutstandingAtMillis_.erase(invocationId);
    }

    report = "a truthful terminal settlement was committed for " + invocationId;

    return true;
}

AgentLoop::HistoryObservation AgentLoop::observeHistory()
{
    std::string failureMessage;

    if (store_ == nullptr)
    {
        failureMessage = "the session store is unavailable";
        requestInterruption("the authoritative history could not be observed: " + failureMessage);
        return HistoryObservation::Failed;
    }

    const auto now = std::chrono::steady_clock::now();
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastObserveAt_);

    // An outstanding observation is checked for its completion on every
    // opportunity first: the completion is consumed by this instance alone,
    // and the polling interval only governs when a fresh observation is
    // submitted while one is still outstanding.
    if (history_.submitted())
    {
        database::CompletedOperation record;

        if (store_->scope()->takeCompletedFor(historyOwner_, record))
        {
            if (record.status != database::OperationStatus::Succeeded ||
                history_.outcome == nullptr || !history_.outcome->succeeded)
            {
                failureMessage = history_.outcome != nullptr && !history_.outcome->message.empty()
                    ? history_.outcome->message : record.message;
                return HistoryObservation::Failed;
            }

            processObservedRecords(history_.outcome->records);
            history_.outcome = nullptr;

            // The first completed observation of the authoritative history is
            // the initial scan; directions and invocations committed while the
            // loop is running are newly available actionable information from
            // here on.
            initialScanDone_.store(true);

            return HistoryObservation::Observed;
        }

        if (elapsed < settings_.pollingInterval)
            return HistoryObservation::Pending;
    }

    historyOwner_ = "agent-history-" + sessionId_ + "-" + std::to_string(++historySubmitCount_);
    history_ = store_->fetchHistory(sessionId_, observedSeq_, std::string(), 256, historyOwner_);
    lastObserveAt_ = now;

    if (!history_.submitted())
    {
        failureMessage = history_.failureMessage;
        return HistoryObservation::Failed;
    }

    return HistoryObservation::Pending;
}
void AgentLoop::processObservedRecords(const std::vector<session::SessionRecord>& records)
{
    // The bookkeeping is updated under the loop mutex so status() readers
    // observe it safely from other contexts; the observation itself runs on
    // the loop's own execution thread.
    std::lock_guard<std::mutex> lock(mutex_);

    // Outstanding obligations are recovered from the authoritative records and
    // admitted after the whole observation: an invocation whose result is not
    // committed, and a result that no settled request has carried yet.
    std::vector<InvocationCandidate> outstandingInvocations;

    for (const session::SessionRecord& record : records)
    {
        if (record.seq > observedSeq_)
            observedSeq_ = record.seq;

        if (processedRecordIds_.count(record.id) != 0)
            continue;

        processedRecordIds_.insert(record.id);

        if (record.kind == session::recordUserMessage ||
            record.kind == session::recordMissionInstruction)
        {
            // A user message committed by an inference request this loop
            // already arranged is not newly available information.
            if (!record.requestId.empty() &&
                deliveredRequestIds_.count(record.requestId) != 0)
                continue;

            if (consumedUserRecords_.count(record.id) != 0)
                continue;

            consumedUserRecords_.insert(record.id);

            if (!record.content.empty())
            {
                lastUserContent_ = record.content;

                // Pre-existing directions are not re-delivered after restart.
                // A direction submitted while this loop existed becomes
                // actionable only when its committed record is observed.
                const bool outstanding = outstandingUserRecordIds_.erase(record.id) != 0;
                if (outstanding || initialScanDone_)
                    deliveryNeeded_ = true;
            }

            continue;
        }

        if (record.kind == session::recordToolInvocation)
        {
            json::Document document;
            std::string parseMessage;

            if (!json::Document::parse(record.payload, document, parseMessage))
                continue;

            const json::Node& root = document.root();

            std::string callId;
            std::string functionName;
            std::string operation;
            bool complete = false;

            if (const json::Node* callIdNode = root.member("callId"))
                readNodeString(*callIdNode, callId);
            if (const json::Node* functionNameNode = root.member("functionName"))
                readNodeString(*functionNameNode, functionName);
            if (const json::Node* operationNode = root.member("operation"))
                readNodeString(*operationNode, operation);
            if (const json::Node* completeNode = root.member("complete"))
                readNodeBoolean(*completeNode, complete);

            if (!callId.empty())
            {
                invocationCallIds_[record.id] = callId;
                toolCallInvocationIds_[callId] = record.id;
            }

            // An incomplete call is recorded as incomplete with its problem
            // and is never an executable invocation. Only complete, coherent
            // calls are consumed here.
            if (!complete || operation.empty())
                continue;

            InvocationCandidate candidate;
            candidate.recordId = record.id;
            candidate.operation = operation;
            candidate.functionName = functionName;
            candidate.callId = callId;

            if (const json::Node* argumentsNode = root.member("arguments"))
                candidate.arguments = jsonNodeToValue(*argumentsNode);

            if (dispatchedInvocationIds_.count(record.id) != 0)
                continue;

            dispatchedInvocationIds_.insert(record.id);

            // The invocation's own operation address and its own originating time
            // from its committed record: durable information read from authoritative
            // records, never estimated. An origin that was never captured stays
            // zero, so no age is invented for it.
            invocationOperations_[record.id] = operation;
            invocationOutstandingAtMillis_[record.id] =
                record.originAtMs > 0 ? static_cast<std::int64_t>(record.originAtMs) : 0;

            // An invocation is collected here and admitted after the whole
            // observation, so one already settled is never re-executed merely
            // because its result was committed in the same batch.
            outstandingInvocations.push_back(candidate);
        }
        else if (record.kind == session::recordToolResult && !record.parentId.empty())
        {
            knownResultInvocations_.insert(record.parentId);

            // Its result is committed: the outstanding information is retired, so
            // nothing stale is reported about an invocation that has settled.
            invocationOperations_.erase(record.parentId);
            invocationOutstandingAtMillis_.erase(record.parentId);

            PendingDisposition disposition = PendingDisposition::Undecided;
            const auto found = pendingDispositions_.find(record.parentId);
            if (found != pendingDispositions_.end())
                disposition = found->second;

            const auto callId = invocationCallIds_.find(record.parentId);
            const std::string toolCallId =
                callId != invocationCallIds_.end() ? callId->second : std::string();

            std::string status = "succeeded";
            if (record.payload.find("\"status\":\"failed\"") != std::string::npos)
                status = "failed";
            else if (record.payload.find("\"status\":\"refused\"") != std::string::npos)
                status = "refused";

            if (nowTracker_ != nullptr)
                nowTracker_->toolResult(sessionId_, toolCallId, status, record.content);

            // Withheld results await the operator's decision and deleted
            // results are excluded permanently; both are excluded from every
            // delivered request while the truthful record remains committed.
            if (disposition == PendingDisposition::Withhold ||
                disposition == PendingDisposition::Delete)
            {
                if (!toolCallId.empty())
                    excludedCallIds_.insert(toolCallId);

                if (disposition == PendingDisposition::Delete)
                    deliveredResults_.insert(record.parentId);

                continue;
            }

            if (settledDeliveredResultIds_.count(record.parentId) != 0 ||
                deliveredResults_.count(record.parentId) != 0)
            {
                deliveredResults_.insert(record.parentId);
                continue;
            }

            // This result was not named by any settled request that carried it.
            deliveryNeeded_ = true;
        }
        else if (record.kind == session::recordEvent)
        {
            json::Document payloadDocument;
            std::string parseMessage;

            if (json::Document::parse(record.payload, payloadDocument, parseMessage))
            {
                const json::Node* delivered = payloadDocument.root().member("deliveredToolResultIds");

                if (delivered != nullptr && delivered->isArray())
                {
                    for (const json::Node& entry : delivered->children())
                    {
                        std::string invocationId;
                        if (!entry.asString(invocationId, parseMessage))
                            continue;

                        settledDeliveredResultIds_.insert(invocationId);

                        if (knownResultInvocations_.count(invocationId) == 0)
                            continue;

                        const auto disposition = pendingDispositions_.find(invocationId);
                        if (disposition != pendingDispositions_.end() &&
                            (disposition->second == PendingDisposition::Withhold ||
                             disposition->second == PendingDisposition::Delete))
                            continue;

                        deliveredResults_.insert(invocationId);
                    }
                }
            }

        }
    }

    // An invocation whose result is not committed is outstanding work and is
    // admitted for execution. Recreation therefore resumes it without a
    // repeated operator instruction, and settled work stays history.
    std::size_t recoveredCount = 0;

    for (const InvocationCandidate& candidate : outstandingInvocations)
        if (knownResultInvocations_.count(candidate.recordId) == 0)
        {
            pendingInvocations_.push_back(candidate);
            ++recoveredCount;
        }


    if (recoveredCount > 0)
        interventionReason_ = std::to_string(recoveredCount) +
            " outstanding tool invocations recovered from the committed records";
}

void AgentLoop::dispatchNext()
{
    InvocationCandidate candidate = pendingInvocations_.front();
    pendingInvocations_.erase(pendingInvocations_.begin());

    if (candidate.operation.rfind("bash.", 0) == 0)
    {
        // Persistent tool: the work is submitted to the existing instance. It
        // does not reinitialize for every inference turn.
        std::shared_ptr<workers::BashSessionWorker> worker = ensureBashWorker();

        std::string command;
        const protocol::Value* commandValue = candidate.arguments.member("command");

        if (commandValue != nullptr)
            commandValue->asString(command);

        // The command's invocation carries its operation address and its
        // committed argument set, so the persistent worker's repetition
        // admission observes the same effective identity the capability path
        // observes.
        workers::BashWorkItem item;
        item.invocationRecordId = candidate.recordId;
        item.command = std::move(command);
        item.operation = candidate.operation;
        item.arguments = std::move(candidate.arguments);
        // The deadline this command's execution is given, taken from the one
        // authoritative deadline policy for its operation address.
        item.deadline = settings_.deadlinePolicy.deadlineFor(candidate.operation);
        worker->submitWork(item);

        std::lock_guard<std::mutex> lock(mutex_);
        dispatchedForExecution_.insert(candidate.recordId);
        return;
    }

    // A simple or complicated tool: request creation of a worker through the
    // threaded registry. The worker independently executes its assigned work;
    // the loop requires no additional functionality to accommodate it.
    auto worker = std::make_shared<workers::ToolWorker>(
        sessionId_, candidate.recordId, candidate.operation, candidate.functionName,
        candidate.callId, std::move(candidate.arguments), registry_, store_, repetitionGuard_);

    {
        std::lock_guard<std::mutex> lock(mutex_);
        spawnedWorkers_.push_back(worker);
        dispatchedForExecution_.insert(candidate.recordId);
    }

    workers_.registerThread("tool-worker-" + candidate.recordId, worker);
}

std::shared_ptr<workers::BashSessionWorker> AgentLoop::ensureBashWorker()
{
    const std::string key = sessionId_;

    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = bashWorkers_.find(key);

    if (found != bashWorkers_.end())
    {
        if (std::shared_ptr<workers::BashSessionWorker> existing = found->second.lock())
            return existing;
    }

    // The command's working directory: the session's resolved project workspace
    // (Mission 11.7 defect correction). An unresolved association leaves the
    // command running in the engine's working directory as before; the
    // resolution is bounded in-memory observation and never blocks.
    std::string workingDirectory;

    if (workspaceResolver_ != nullptr)
    {
        const projects::WorkspaceResolution resolution = workspaceResolver_->resolve(sessionId_);

        if (resolution.resolved)
            workingDirectory = resolution.workspaceRoot;
    }

    auto worker = std::make_shared<workers::BashSessionWorker>(sessionId_, store_, workingDirectory,
                                                std::chrono::milliseconds(50), repetitionGuard_);
    bashWorkers_[key] = worker;

    workers_.registerThread("bash-session-" + sessionId_, worker);

    return worker;
}

bool AgentLoop::deliveryReady() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    // A dispatched invocation whose result is not yet committed must not be
    // followed by a request before its necessary tool result is available.
        for (const std::string& invocationId : dispatchedForExecution_)
        if (knownResultInvocations_.count(invocationId) == 0)
            return false;

    // Withheld committed results gate automatic delivery until the operator's
    // decision. Deleted results are excluded permanently and never gate; an
    // undecided result is the information this arrangement delivers.
    for (const auto& entry : pendingDispositions_)
        if (entry.second == PendingDisposition::Withhold &&
            knownResultInvocations_.count(entry.first) != 0 &&
            deliveredResults_.count(entry.first) == 0)
            return false;

    return true;
}

void AgentLoop::arrangeDelivery()
{
    if (outgoing_ == nullptr)
    {
        requestInterruption("the outgoing inference queue is not established");
        deliveryNeeded_ = false;
        return;
    }

    // The context manager is the sole authority for session context
    // construction. The loop obtains the request's messages and its immutable
    // revision from it; it never assembles an inference context itself.
    if (contextManager_ == nullptr)
    {
        requestInterruption("the context manager is not established; a session-backed "
                            "request cannot obtain its context");
        deliveryNeeded_ = false;
        return;
    }

    std::shared_ptr<context::InferenceContext> active = contextManager_->activeContext(sessionId_);

    if (active == nullptr)
    {
        // Establish the active context automatically through the context
        // manager, including the first request of a newly created session. The
        // delivery remains needed until the construction settles.
        const context::ContextBudget budget = contextManager_->budgetFor(sessionId_, selectedModel_);

        contextManager_->requestConstruction(sessionId_, budget, true, nullptr, "");

        return;
    }

    if (active->coveredSeq() < observedSeq_)
    {
        // Incremental maintenance: reconcile the active context with the
        // authoritative records committed since its covered sequence. The
        // existing prefix and stable ordering are preserved for cache
        // retention; the entire context is not reconstructed on every
        // inference request.
        const context::ContextBudget budget = contextManager_->budgetFor(sessionId_, selectedModel_);

        contextManager_->requestReconciliation(sessionId_, budget, nullptr, "");

        return;
    }

    // Ceiling pressure: construct a candidate independently; its promotion is
    // evaluated and occurs at this arrangement boundary, affecting the actual
    // subsequent request.
    const std::int64_t ceiling = active->budget().effectiveInputCeiling();

    if (ceiling > 0 && active->remainingHeadroom() <= 0 &&
        contextManager_->candidateContext(sessionId_) == nullptr)
    {
        const context::ContextBudget budget = contextManager_->budgetFor(sessionId_, selectedModel_);

        contextManager_->requestConstruction(sessionId_, budget, false, nullptr, "");
    }

    const context::SessionContextState* contextState = contextManager_->sessionState(sessionId_);

    if (contextState != nullptr && contextState->candidate != nullptr &&
        !contextState->candidateStale)
    {
        const context::CompactionDecision decision = contextManager_->evaluateCompaction(sessionId_);

        if (decision.promote)
        {
            std::string message;

            if (contextManager_->promoteCandidate(sessionId_, message))
                active = contextManager_->activeContext(sessionId_);
        }
    }

    if (active == nullptr)
        return;

    if (active->coveredSeq() < observedSeq_)
    {
        // The reconciled or promoted context still trails the committed
        // position; reconciliation continues on the next opportunity.
        const context::ContextBudget budget = contextManager_->budgetFor(sessionId_, selectedModel_);

        contextManager_->requestReconciliation(sessionId_, budget, nullptr, "");

        return;
    }

    // A new user message and an eligible completed tool result cause an
    // ordinary request through the one queue. There is no separate, special
    // continuation implementation for tool results. Withheld and deleted
    // results are excluded from the delivered projection while the truthful
    // record remains committed.
    queue::OutgoingInferenceRequest request;
    std::string requestId;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        std::vector<inference::CanonicalMessage> messages;
        request.deliveredToolResultIds.clear();

        for (const inference::CanonicalMessage& message : active->canonicalMessages())
        {
            if (message.role == inference::MessageRole::Tool &&
                !message.toolCallId.empty() &&
                excludedCallIds_.count(message.toolCallId) != 0)
                continue;

            messages.push_back(message);

            if (message.role == inference::MessageRole::Tool &&
                !message.toolCallId.empty())
            {
                const auto found = toolCallInvocationIds_.find(message.toolCallId);
                if (found != toolCallInvocationIds_.end())
                    request.deliveredToolResultIds.push_back(found->second);
            }
        }

        // Request identities continue from the session's committed position. A
        // recreated instance therefore never reuses an identity history already
        // carries, and commit-once never suppresses its records as duplicates.
        if (static_cast<std::int64_t>(requestSeq_) < observedSeq_)
            requestSeq_ = static_cast<std::uint64_t>(observedSeq_);
        requestId = "infer-" + sessionId_ + "-" + std::to_string(++requestSeq_);

        request.requestId = requestId;
        request.sessionId = sessionId_;
        request.provider = selectedProvider_;
        request.model = selectedModel_;
        request.prompt = lastUserContent_;
        request.messages = std::move(messages);
        request.contextRevision = active->revision();
        request.includeTools = true;
        // The session's reasoning budget setting travels with the request it
        // was held when the request was arranged. The provider connection
        // honours it only for an entry that actually takes a count.
        request.sampling.reasoningBudgetTokens = reasoningBudgetTokens_;
        request.createdAt = std::chrono::steady_clock::now();

        lastDeliveredContextRevision_ = active->revision();
    }

    std::vector<std::string> deliveredResultIds = request.deliveredToolResultIds;
    const queue::QueueSubmission submission = outgoing_->submit(std::move(request));

    if (submission == queue::QueueSubmission::Accepted)
    {
        if (nowTracker_ != nullptr)
            nowTracker_->queueRequest(sessionId_, requestId, selectedProvider_, selectedModel_);

        std::lock_guard<std::mutex> lock(mutex_);

        deliveredRequestIds_.insert(requestId);

        // Only the tool-result identities actually present in this request are
        // settled. A result omitted by context projection or operator withhold
        // remains an outstanding or withheld obligation.
        for (const std::string& invocationId : deliveredResultIds)
        {
            settledDeliveredResultIds_.insert(invocationId);

            const auto disposition = pendingDispositions_.find(invocationId);
            if (disposition == pendingDispositions_.end() ||
                disposition->second == PendingDisposition::Send ||
                disposition->second == PendingDisposition::Undecided)
                deliveredResults_.insert(invocationId);
        }

    }
    else if (submission == queue::QueueSubmission::Refused)
    {
        requestInterruption("the outgoing inference queue refused the request");
    }

    deliveryNeeded_ = false;
}

void AgentLoop::requestInterruption(const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);
    interventionReason_ = reason;
}

void AgentLoop::execute()
{
    switch (state)
    {
        case loop::WAIT:
        {
            if (stopped_)
            {
                state = loop::SHUTDOWN;
                break;
            }

            const auto observation = observeHistory();

            if (observation == HistoryObservation::Failed)
            {
                // The failure is reported truthfully; the loop returns to
                // waiting and examines again on its next opportunity.
            }
            else if (!pendingInvocations_.empty())
            {
                state = loop::DISPATCH;
            }
            else if (deliveryNeeded_ && deliveryReady())
            {
                state = loop::ARRANGE_DELIVERY;
            }
        }

        break;

        case loop::DISPATCH:
        {
            if (stopped_)
            {
                state = loop::SHUTDOWN;
                break;
            }

            if (!pendingInvocations_.empty())
                dispatchNext();

            state = loop::WAIT;
        }

        break;

        case loop::ARRANGE_DELIVERY:
        {
            if (stopped_)
            {
                state = loop::SHUTDOWN;
                break;
            }

            // Pause gates automatic inference delivery. It does not stop other
            // independently executing state machines; tool workers may complete
            // their operations while paused. The arrangement re-checks readiness
            // when it executes, so information withheld after the transition is
            // not delivered.
            if (!paused_ && deliveryReady())
                arrangeDelivery();

            state = loop::WAIT;
        }

        break;

        case loop::SHUTDOWN:
        {
            state = system::FINISHED;
        }

        break;

        case system::SHUTDOWN:
        {
            state = system::FINISHED;
        }

        break;

        case system::ERROR:
        {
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