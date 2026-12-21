//
// Inference context management implementation.
//
// Context construction reads authoritative session records through the
// existing scope boundary and assembles a disposable working projection.
// Reconstruction never deletes or overwrites authoritative records; excluded
// information remains accessible through the database and its provenance is
// tracked in the projection. Selection is deterministic: essential information
// is preserved, category-flagged redundancy is filtered, and ordinary historic
// information is included newest-first while the effective ceiling is respected.
//

#include "moriarty/engine/session_context.h"
#include "moriarty/engine/json.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <chrono>
#include <sstream>

#include "moriarty/engine/json.h"

namespace moriarty::engine::context
{

namespace
{

std::atomic<std::int64_t> constructionCounter{ 0 };

std::int64_t systemMillis()
{
    return static_cast<std::int64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count());
}

// A stable, conservative content fingerprint for redundancy comparison. It
// compares recorded content; it never invents equivalence between different
// information.
std::string contentFingerprint(const std::string& text)
{
    std::uint64_t hash = 1469598103934665607ULL;

    for (const char character : text)
    {
        hash ^= static_cast<std::uint8_t>(character);
        hash *= 1099511628211ULL;
    }

    std::ostringstream rendered;

    rendered << std::hex << hash;

    return rendered.str();
}

std::string excludedCategoriesJson(const std::vector<std::string>& categories)
{
    std::ostringstream json;

    json << '[';

    bool first = true;

    for (const std::string& category : categories)
    {
        if (!first)
            json << ',';

        first = false;

                json << '"' << moriarty::engine::escapeJsonString(category) << '"';
    }

    json << ']';

    return json.str();
}

// Parse a payload into its root node. An unparsable payload yields an empty
// node; the information it carried is reported through its absence, never
// coerced.
moriarty::engine::json::Node parsePayload(const std::string& payload)
{
    moriarty::engine::json::Document document;
    std::string parseMessage;

    if (payload.empty() || !moriarty::engine::json::Document::parse(payload, document, parseMessage))
        return moriarty::engine::json::Node();

    return document.root();
}

std::string payloadMember(const moriarty::engine::json::Node& payload, const std::string& key)
{
    const moriarty::engine::json::Node* member = payload.member(key);

    if (member == nullptr || !member->isString())
        return std::string();

    std::string text;
    std::string message;

    if (!member->asString(text, message))
        return std::string();

    return text;
}

}

// ---------------------------------------------------------------------------
// ContextBudget
// ---------------------------------------------------------------------------

std::int64_t ContextBudget::effectiveInputCeiling() const
{
    std::int64_t basis = configuredBudgetTokens;

    if (basis <= 0)
        basis = capacityTokens.value_or(0);
    else if (capacityTokens.has_value() && *capacityTokens > 0 && *capacityTokens < basis)
        basis = *capacityTokens;

    if (basis <= 0)
        return 0;

    return basis - generationReserveTokens - estimateMarginTokens;
}

// ---------------------------------------------------------------------------
// TokenEstimator
// ---------------------------------------------------------------------------

std::int64_t TokenEstimator::estimate(const std::string& text)
{
    if (text.empty())
        return 0;

    return static_cast<std::int64_t>(std::ceil(static_cast<double>(text.size()) / charactersPerToken));
}

// ---------------------------------------------------------------------------
// ContextSelectionPolicy
// ---------------------------------------------------------------------------

bool ContextSelectionPolicy::validate(std::string& message) const
{
    message.clear();

    if (recentInteractionRecords < 1)
    {
        message = "the recent interaction window must retain at least one record";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// InferenceContext
// ---------------------------------------------------------------------------

std::vector<inference::CanonicalMessage> InferenceContext::canonicalMessages() const
{
    std::vector<inference::CanonicalMessage> messages;
    std::unordered_map<std::string, std::string> toolCallIds;

    for (const ContextItem& item : items_)
    {
        if (item.kind == session::recordMissionInstruction || item.kind == "handoff_report")
            messages.push_back(inference::CanonicalMessage{ inference::MessageRole::System, item.content, "", "", "" });
        else if (item.kind == "todo" || item.kind == session::recordUserMessage)
            messages.push_back(inference::CanonicalMessage{ inference::MessageRole::User, item.content, "", "", "" });
        else if (item.kind == session::recordAssistantResponse)
            messages.push_back(inference::CanonicalMessage{ inference::MessageRole::Assistant, item.content, "", "", "" });
        else if (item.kind == session::recordToolInvocation)
        {
            std::string callId;
            std::string functionName;
            std::string arguments = "{}";
            json::Document payload;
            std::string parseMessage;
            if (json::Document::parse(item.payload, payload, parseMessage))
            {
                if (const json::Node* node = payload.root().member("callId"); node != nullptr)
                    node->asString(callId, parseMessage);
                if (const json::Node* node = payload.root().member("functionName"); node != nullptr)
                    node->asString(functionName, parseMessage);
                if (const json::Node* node = payload.root().member("arguments"); node != nullptr)
                    arguments = node->serialize();
            }
            if (callId.empty())
                callId = item.recordId;
            toolCallIds[item.recordId] = callId;
            inference::CanonicalMessage message;
            message.role = inference::MessageRole::Assistant;
            message.content = "";
            message.toolCallId = callId;
            message.toolName = functionName.empty() ? item.content : functionName;
            message.toolArguments = arguments;
            messages.push_back(std::move(message));
        }
        else if (item.kind == session::recordToolResult)
        {
            const auto found = toolCallIds.find(item.parentId);
            inference::CanonicalMessage message;
            message.role = inference::MessageRole::Tool;
            message.content = item.content;
            if (found != toolCallIds.end())
                message.toolCallId = found->second;
            messages.push_back(std::move(message));
        }
    }
    return messages;
}

std::int64_t InferenceContext::remainingHeadroom() const
{
    const std::int64_t ceiling = budget_.effectiveInputCeiling();

    if (ceiling <= 0)
        return 0;

    return ceiling - consumedEstimatedTokens_;
}

// ---------------------------------------------------------------------------
// ContextBuilder
// ---------------------------------------------------------------------------

ContextBuildResult ContextBuilder::build(const std::string& sessionId,
                                         const std::vector<session::SessionRecord>& records,
                                         const std::vector<session::TodoRecord>& todos,
                                         const std::vector<session::HandoffRecord>& handoffs,
                                         const ContextSelectionPolicy& policy,
                                         const ContextBudget& budget,
                                         bool handoffRooted, const std::string& handoffId)
{
    ContextBuildResult result;

    std::string policyMessage;

    if (!policy.validate(policyMessage))
    {
        result.message = policyMessage;
        return result;
    }

    InferenceContext context;

    context.sessionId_ = sessionId;
    context.kind_ = handoffRooted ? "handoff" : "active";
    context.handoffId_ = handoffId;
    context.budget_ = budget;
    context.builtAt_ = std::chrono::system_clock::now();

    // Convert every authoritative record into a tracked item with its own
    // estimate. Nothing is dropped silently.
    std::vector<ContextItem> items;

    items.reserve(records.size());

    for (const session::SessionRecord& record : records)
    {
        ContextItem item;

        item.recordId = record.id;
        item.seq = record.seq;
        item.kind = record.kind;
        item.role = record.role;
        item.requestId = record.requestId;
        item.parentId = record.parentId;
        item.content = record.content;
        item.payload = record.payload;
        item.estimatedTokens = TokenEstimator::estimate(record.content) +
                                TokenEstimator::estimate(record.payload) / 2;
        // The intended operation the model stated is available to context
        // management as committed information. A record that states none carries
        // none: it is never fabricated and never affects selection.
        if (record.kind == session::recordToolInvocation)
            item.purpose = payloadMember(parsePayload(record.payload), "purpose");
        item.origin = ItemOrigin::Excluded;

        items.push_back(std::move(item));
    }

    // Synthetic essential working information: the handoff report and the
    // outstanding TODOs. These are current direction and unresolved work, not
    // historical records, and they precede history in sequence.
    if (handoffRooted && !handoffs.empty())
    {
        ContextItem handoffItem;

        handoffItem.recordId = handoffs.front().id;
        handoffItem.seq = -1;
        handoffItem.kind = "handoff_report";
        handoffItem.role = "system";
        handoffItem.content = handoffs.front().report;
        handoffItem.estimatedTokens = TokenEstimator::estimate(handoffs.front().report);
        handoffItem.origin = ItemOrigin::Included;

        items.push_back(std::move(handoffItem));
    }

    for (const session::TodoRecord& todo : todos)
    {
        if (todo.status == "completed" || todo.status == "cancelled")
            continue;

        ContextItem todoItem;

        todoItem.recordId = todo.id;
        todoItem.seq = -2;
        todoItem.kind = "todo";
        todoItem.role = "user";
        todoItem.content = "[session todo " + todo.status + "] " + todo.title +
                          (todo.details.empty() ? "" : " — " + todo.details);
        todoItem.estimatedTokens = TokenEstimator::estimate(todoItem.content);
        todoItem.origin = ItemOrigin::Included;

        items.push_back(std::move(todoItem));
    }

    // Tool-call relationships: a result is found by its parent invocation
    // identity. An unresolved invocation stays explicitly unresolved; its
    // missing result is never fabricated.
    std::unordered_map<std::string, std::string> resultForInvocation;

    for (const ContextItem& item : items)
        if (item.kind == session::recordToolResult && !item.parentId.empty())
            resultForInvocation[item.parentId] = item.recordId;

    // Payload-derived facts for deterministic filtering.
    std::unordered_map<std::string, std::int64_t> latestReadSeqByPath;
    std::unordered_map<std::string, std::int64_t> latestListingSeqByArguments;
    std::unordered_map<std::string, std::string> payloadByInvocationId;
    std::unordered_map<std::string, std::string> resultContentFingerprint;
    std::int64_t latestDiagnosticResultSeq = -1;

    for (const ContextItem& item : items)
    {
        if (item.kind == session::recordToolInvocation)
        {
            payloadByInvocationId[item.recordId] = item.payload;

            const moriarty::engine::json::Node root = parsePayload(item.payload);
            const std::string operation = payloadMember(root, "operation");
            const std::string arguments = payloadMember(root, "arguments");

            if (operation == "filesystem.read")
            {
                const std::string path = payloadMember(parsePayload(arguments), "path");

                if (!path.empty())
                    latestReadSeqByPath[path] = item.seq;
            }
            else if (operation == "filesystem.list")
                latestListingSeqByArguments[arguments] = item.seq;
        }
        else if (item.kind == session::recordToolResult)
        {
            resultContentFingerprint[item.recordId] = contentFingerprint(item.content);

            const auto payload = payloadByInvocationId.find(item.parentId);

            if (payload != payloadByInvocationId.end())
            {
                const std::string operation = payloadMember(parsePayload(payload->second), "operation");

                if (operation.find("diagnostic") != std::string::npos && item.seq > latestDiagnosticResultSeq)
                    latestDiagnosticResultSeq = item.seq;
            }
        }
    }

    // The recent interaction window and the current direction.
    const std::int64_t windowSize = policy.recentInteractionRecords;

    std::int64_t newestRecordSeq = -1;

    for (const ContextItem& item : items)
        if (item.seq > newestRecordSeq)
            newestRecordSeq = item.seq;

    const std::int64_t windowStartSeq = newestRecordSeq - windowSize + 1;

    std::int64_t lastUserMessageSeq = -1;

    for (const ContextItem& item : items)
        if (item.kind == session::recordUserMessage)
            lastUserMessageSeq = item.seq;

    // Classification. Essential information is never excluded. Category-flagged
    // redundancy stays excluded. Ordinary historic information is provisional
    // and decided by the fit pass newest-first.
    std::vector<bool> essential(items.size(), false);
    std::vector<bool> provisional(items.size(), false);
    std::vector<std::string> seenResultFingerprints;

    for (size_t position = 0; position < items.size(); ++position)
    {
        ContextItem& item = items[position];

        const bool synthetic = item.kind == "handoff_report" || item.kind == "todo";
        const bool inWindow = !synthetic && item.seq >= windowStartSeq;
        const bool isLastUser = item.kind == session::recordUserMessage && item.seq == lastUserMessageSeq;
        const bool unresolvedInvocation =
            item.kind == session::recordToolInvocation &&
            resultForInvocation.find(item.recordId) == resultForInvocation.end();

        essential[position] = synthetic || inWindow || isLastUser || unresolvedInvocation ||
                             item.kind == session::recordMissionInstruction;

        if (essential[position])
        {
            item.origin = ItemOrigin::Included;

            // Essential results also seed redundancy comparison.
            if (item.kind == session::recordToolResult)
            {
                const auto fingerprint = resultContentFingerprint.find(item.recordId);

                if (fingerprint != resultContentFingerprint.end())
                    seenResultFingerprints.push_back(fingerprint->second);
            }

            continue;
        }

        std::string category;
        std::string reason;

        if (item.kind == session::recordThinking && policy.excludeSettledHistoricalReasoning)
        {
            category = "settled_reasoning";
            reason = "historical reasoning settled outside the recent interaction window";
        }
        else if (item.kind == session::recordToolInvocation && policy.excludeSupersededFileReads)
        {
            const moriarty::engine::json::Node root = parsePayload(item.payload);

            if (payloadMember(root, "operation") == "filesystem.read")
            {
                const std::string path = payloadMember(parsePayload(payloadMember(root, "arguments")), "path");

                const auto latest = latestReadSeqByPath.find(path);

                if (!path.empty() && latest != latestReadSeqByPath.end() && latest->second > item.seq)
                {
                    category = "superseded_file_read";
                    reason = "a later read of the same path supersedes this read";
                }
            }
        }
        else if (item.kind == session::recordToolResult && policy.excludeRedundantToolResults)
        {
            const auto fingerprint = resultContentFingerprint.find(item.recordId);

            if (fingerprint != resultContentFingerprint.end())
            {
                const auto existing = std::find(seenResultFingerprints.begin(),
                                               seenResultFingerprints.end(), fingerprint->second);

                if (existing != seenResultFingerprints.end())
                {
                    category = "redundant_tool_result";
                    reason = "this result repeats content already retained";
                }
                else
                    seenResultFingerprints.push_back(fingerprint->second);
            }
        }
        else if (item.kind == session::recordToolInvocation && policy.excludeRepeatedDirectoryListings)
        {
            const std::string arguments = payloadMember(parsePayload(item.payload), "arguments");

            const auto latest = latestListingSeqByArguments.find(arguments);

            if (latest != latestListingSeqByArguments.end() && latest->second > item.seq)
            {
                category = "repeated_directory_listing";
                reason = "a later listing with identical arguments repeats this listing";
            }
        }
        else if (item.kind == session::recordToolResult && policy.excludeObsoleteDiagnostics)
        {
            const auto payload = payloadByInvocationId.find(item.parentId);

            if (payload != payloadByInvocationId.end())
            {
                const std::string operation = payloadMember(parsePayload(payload->second), "operation");

                if (operation.find("diagnostic") != std::string::npos &&
                    item.seq < latestDiagnosticResultSeq)
                {
                    category = "obsolete_diagnostic";
                    reason = "a later diagnostic supersedes this diagnostic result";
                }
            }
        }

        if (!category.empty())
        {
            item.origin = ItemOrigin::Excluded;
            item.exclusionCategory = category;
            item.exclusionReason = reason;
            continue;
        }

        // Ordinary historic interaction: provisional, decided by the fit pass.
        provisional[position] = true;
        item.origin = ItemOrigin::Included;
    }

    // Fit enforcement: routine budget enforcement, normal operation.
    const std::int64_t ceiling = budget.effectiveInputCeiling();

    std::int64_t essentialTotal = 0;

    for (size_t position = 0; position < items.size(); ++position)
        if (essential[position])
            essentialTotal += items[position].estimatedTokens;

    if (ceiling > 0 && essentialTotal > ceiling)
    {
        result.failure.essentialInformationCannotFit = true;
        result.failure.message =
            "essential information alone (" + std::to_string(essentialTotal) + " estimated tokens) "
            "exceeds the effective input ceiling (" + std::to_string(ceiling) + " tokens). Raise the "
            "configured budget or reduce the essential information; the context is never silently "
            "exceeded";
        return result;
    }

    // Include ordinary historic information newest-first while it fits.
    std::vector<size_t> provisionalPositions;

    for (size_t position = 0; position < items.size(); ++position)
        if (provisional[position])
            provisionalPositions.push_back(position);

    std::sort(provisionalPositions.begin(), provisionalPositions.end(),
              [&items](size_t left, size_t right) { return items[left].seq > items[right].seq; });

    std::int64_t consumed = essentialTotal;

    for (const size_t position : provisionalPositions)
    {
        ContextItem& item = items[position];

        if (ceiling > 0 && consumed + item.estimatedTokens > ceiling)
        {
            item.origin = ItemOrigin::Excluded;
            item.exclusionCategory = "budget_ceiling";
            item.exclusionReason = "the effective input ceiling is reached; excluded information "
                                   "remains accessible through the database";
            continue;
        }

        consumed += item.estimatedTokens;
    }

    // Collect the projection with provenance.
    std::vector<std::string> categories;

    for (const ContextItem& item : items)
    {
        if (item.origin == ItemOrigin::Included)
            context.items_.push_back(item);
        else
        {
            context.excluded_.push_back(item);

            if (std::find(categories.begin(), categories.end(), item.exclusionCategory) == categories.end())
                categories.push_back(item.exclusionCategory);
        }
    }

    std::sort(context.items_.begin(), context.items_.end(),
              [](const ContextItem& left, const ContextItem& right) { return left.seq < right.seq; });

    context.consumedEstimatedTokens_ = consumed;
    context.tokenEstimated_ = TokenEstimator::countingIsEstimate;
    context.setExcludedCategories(std::move(categories));

    result.succeeded = true;
    result.context = std::move(context);

    return result;
}

// ---------------------------------------------------------------------------
// CompactionEvaluator
// ---------------------------------------------------------------------------

CompactionDecision CompactionEvaluator::evaluate(const CompactionInputs& inputs)
{
    CompactionDecision decision;

    auto addFactor = [&](const std::string& name, const std::string& value, bool measured)
    {
        CompactionFactor factor;

        factor.name = name;
        factor.value = value;
        factor.measured = measured;

        decision.factors.push_back(std::move(factor));
    };

    const std::int64_t headroom = inputs.effectiveCeiling - inputs.generationReserve -
                                  inputs.activeConsumedTokens;

    addFactor("activeConsumedTokens", std::to_string(inputs.activeConsumedTokens), inputs.activeMeasured);
    addFactor("candidateConsumedTokens", std::to_string(inputs.candidateConsumedTokens), inputs.candidateMeasured);
    addFactor("headroomTokens", std::to_string(headroom), false);
    addFactor("effectiveCeilingTokens", std::to_string(inputs.effectiveCeiling), false);

    std::optional<std::int64_t> projected;

    if (inputs.growthPerInteractionTokens.has_value() && inputs.expectedRemainingInteractions.has_value())
    {
        projected = inputs.activeConsumedTokens +
                    *inputs.growthPerInteractionTokens * *inputs.expectedRemainingInteractions;

        addFactor("projectedConsumptionTokens", std::to_string(*projected), false);
    }
    else
        addFactor("projectedConsumptionTokens", "not estimable from available information", false);

    // Budget pressure: projected consumption approaching the ceiling, or the
    // active context already consuming most of it when projection is unknown.
    bool budgetPressure = false;

    if (projected.has_value())
        budgetPressure = *projected > inputs.effectiveCeiling - inputs.generationReserve;
    else if (inputs.effectiveCeiling > 0 &&
             inputs.activeConsumedTokens * 10 >= inputs.effectiveCeiling * 9)
        budgetPressure = true;

    addFactor("budgetPressure", budgetPressure ? "yes" : "no", false);

    const bool candidateSmaller =
        inputs.candidateConsumedTokens > 0 && inputs.candidateConsumedTokens < inputs.activeConsumedTokens;

    addFactor("candidateSmaller", candidateSmaller ? "yes" : "no", false);

    // Cache behaviour: only what the provider actually reported. Absent cache
    // information is reported as absent, never claimed.
    const bool cacheReuseMeasured =
        inputs.measuredCacheReuseTokens.has_value() && *inputs.measuredCacheReuseTokens > 0;

    addFactor("measuredCacheReuseTokens",
              inputs.measuredCacheReuseTokens.has_value() ? std::to_string(*inputs.measuredCacheReuseTokens)
                                                          : "not reported by the provider",
              cacheReuseMeasured);

    if (inputs.prefillMeasured && inputs.prefillTokensPerSecond.has_value())
        addFactor("prefillTokensPerSecond", std::to_string(*inputs.prefillTokensPerSecond), true);
    else
        addFactor("prefillTokensPerSecond", "not reported by the provider", false);

    addFactor("recentPromotionCount", std::to_string(inputs.recentPromotionCount), false);

    if (!candidateSmaller)
    {
        decision.promote = false;
        decision.reasoning =
            "the candidate is not smaller than the active context; promoting it has no projected benefit";
        return decision;
    }

    if (inputs.recentPromotionCount >= promotionChurnBound && !budgetPressure)
    {
        decision.promote = false;
        decision.reasoning =
            "recent promotions already reach the churn bound and no budget pressure is projected; "
            "promoting again would invalidate useful inference caches without meaningful benefit";
        return decision;
    }

    if (cacheReuseMeasured && !budgetPressure)
    {
        decision.promote = false;
        decision.reasoning =
            "measured prefix-cache reuse exists and no budget pressure is projected; retaining the "
            "active context preserves cache value";
        return decision;
    }

    if (budgetPressure || headroom <= 0)
    {
        decision.promote = true;
        decision.reasoning =
            "the active context approaches its effective ceiling; replacing it with the smaller "
            "candidate is economically advantageous before starvation";
        return decision;
    }

    decision.promote = false;
    decision.reasoning =
        "no budget pressure and no measured cache loss; retaining the active context is advantageous";

    return decision;
}

// ---------------------------------------------------------------------------
// ContextManager
// ---------------------------------------------------------------------------

ContextManager::ContextManager(StateMachineList& machines,
                               notifications::ChangeDispatcher* changeNotifications,
                               std::string scopeName,
                                                               session::SessionReadinessStore& storeReadiness,
                               session::NowTracker* nowTracker,
                               InferenceBoundaryProbe* boundaryProbe,
                               ContextSelectionPolicy policy)
    : StateMachine(contextMgr::OBSERVE),
      machines_(machines),
      changeDispatcher_(changeNotifications),
      scopeName_(std::move(scopeName)),
             storeReadiness_(storeReadiness),
      nowTracker_(nowTracker),
      boundaryProbe_(boundaryProbe),
      policy_(std::move(policy))
{
}

ContextManager::~ContextManager()
{
    if (changeDispatcher_ != nullptr && subscriptionId_ != notifications::subscriptionIdNone)
        changeDispatcher_->unsubscribe(subscriptionId_);
}

std::string ContextManager::implementationName() const
{
    return "context-manager";
}

std::string ContextManager::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case contextMgr::OBSERVE:
            return "context:OBSERVE";

        case contextMgr::SHUTDOWN:
            return "context:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

std::shared_ptr<session::SessionStore> ContextManager::store() const
{
    return storeReadiness_.tryAcquire(scopeName_);
}

ContextSelectionPolicy ContextManager::policyForConstruction() const
{
    return policy_;
}

void ContextManager::observeNotifications()
{
    if (changeDispatcher_ == nullptr)
        return;

    if (subscriptionId_ == notifications::subscriptionIdNone)
    {
        notifications::SubscriptionInterest interest;

        interest.scopeName = scopeName_;
        interest.categories = { "session_records", "session_executions",
                               "context_projections", "handoffs" };

        std::string message;

        subscriptionId_ = changeDispatcher_->subscribe("context-manager", interest,
                                                       notifications::ChangeDispatcher::defaultSubscriptionCapacity,
                                                       message);

        // A refused subscription is reported by its absence; correctness never
        // depends on it because the manager rebuilds from authoritative records.
        return;
    }

    std::vector<notifications::ChangeNotification> notifications;

    const bool drained = changeDispatcher_->takeNotifications(subscriptionId_, notifications,
                                                              defaultNotificationBatch);

    if (!drained && !changeDispatcher_->refreshRequired(subscriptionId_))
        return;

    if (changeDispatcher_->refreshRequired(subscriptionId_))
    {
        changeDispatcher_->clearRefreshRequired(subscriptionId_);

        // The buffered indications were lost, so the manager's view of candidate
        // freshness requires refreshing from the authoritative database: every
        // candidate is conservatively marked stale.
        std::lock_guard<std::mutex> lock(mutex_);

        for (auto& entry : sessions_)
            if (entry.second.candidate != nullptr)
                entry.second.candidateStale = true;

        return;
    }

    observedNotificationCount_ += notifications.size();

    // A notification says information changed. The manager does not interpret
    // it as authoritative content; candidates that may no longer incorporate
    // the committed information are marked stale, and the authoritative records
    // are retrieved by the manager's own construction.
    std::lock_guard<std::mutex> lock(mutex_);

    for (auto& entry : sessions_)
        if (entry.second.candidate != nullptr)
            entry.second.candidateStale = true;
}

void ContextManager::execute()
{
    switch (state)
    {
        case contextMgr::OBSERVE:
        {
            observeNotifications();
        }

        break;

        case system::SHUTDOWN:
        {
            if (changeDispatcher_ != nullptr && subscriptionId_ != notifications::subscriptionIdNone)
            {
                changeDispatcher_->unsubscribe(subscriptionId_);
                subscriptionId_ = notifications::subscriptionIdNone;
            }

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

bool ContextManager::requestConstruction(const std::string& sessionId,
                                         const ContextBudget& budget, bool promote,
                                         protocol::InvocationEmitter* emitter,
                                         std::string correlationId,
                                         std::string handoffId)
{
        if (storeReadiness_.tryAcquire(scopeName_) == nullptr)
        return false;

    machines_.create<ContextConstructionExecution>(machines_, *this, sessionId, budget,
                                                  promote, emitter, std::move(correlationId),
                                                  std::move(handoffId));

    ++constructionCount_;

    return true;
}

std::shared_ptr<InferenceContext> ContextManager::activeContext(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = sessions_.find(sessionId);

    if (found == sessions_.end())
        return std::shared_ptr<InferenceContext>();

    return found->second.active;
}

std::shared_ptr<InferenceContext> ContextManager::candidateContext(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = sessions_.find(sessionId);

    if (found == sessions_.end())
        return std::shared_ptr<InferenceContext>();

    return found->second.candidate;
}

bool ContextManager::promoteCandidate(const std::string& sessionId, std::string& message)
{
    message.clear();

    std::lock_guard<std::mutex> lock(mutex_);

    SessionContextState& state = sessions_[sessionId];

    if (state.candidate == nullptr)
    {
        message = "no candidate context exists for this session";
        return false;
    }

    if (state.candidateStale)
    {
        message = "the candidate does not incorporate information committed since its construction; "
                  "rebuild it before promotion";
        return false;
    }

    if (boundaryProbe_ != nullptr && !boundaryProbe_->requestBoundarySafe(sessionId))
    {
        message = "an inference request for this session is in flight; promotion occurs only at a "
                  "safe inference request boundary";
        return false;
    }

    const std::int64_t ceiling = state.candidate->budget().effectiveInputCeiling();

    if (ceiling > 0 && state.candidate->consumedEstimatedTokens() > ceiling)
    {
        message = "the candidate does not fit the effective input ceiling";
        return false;
    }

    // Promotion at a safe boundary: the active context is replaced by the
    // reconciled candidate. The authoritative history is untouched.
    state.active = state.candidate;
    state.candidate.reset();
    state.candidateStale = false;
    ++state.promotionCount;
    ++promotionCount_;

    return true;
}

CompactionDecision ContextManager::evaluateCompaction(const std::string& sessionId)
{
    CompactionInputs inputs;

    {
        std::lock_guard<std::mutex> lock(mutex_);

        const auto found = sessions_.find(sessionId);

        if (found != sessions_.end())
        {
            const SessionContextState& state = found->second;

            if (state.active != nullptr)
            {
                inputs.activeConsumedTokens = state.active->consumedEstimatedTokens();
                inputs.activeMeasured = !state.active->tokenEstimated();
                inputs.effectiveCeiling = state.active->budget().effectiveInputCeiling();
                inputs.generationReserve = state.active->budget().generationReserveTokens;
            }

            if (state.candidate != nullptr)
                inputs.candidateConsumedTokens = state.candidate->consumedEstimatedTokens();

            inputs.recentPromotionCount = state.promotionCount;
            inputs.candidateConstructionCostMs =
                state.candidate != nullptr ? state.candidate->constructionMs() : 0;
        }
    }

    // Prefill performance and cache reuse are measurable only when the provider
    // actually reported them. Nothing unavailable is claimed.
    if (nowTracker_ != nullptr)
    {
        const std::optional<session::SessionNow> now = nowTracker_->snapshot(sessionId);

        if (now.has_value())
        {
            for (const session::NowRequest& request : now->requests)
            {
                if (!request.prefillReported || request.prefillTimeMs <= 0)
                    continue;

                inputs.prefillMeasured = true;
                inputs.prefillTokensPerSecond =
                    request.prefillProcessed * 1000 / request.prefillTimeMs;
                inputs.measuredCacheReuseTokens = request.prefillCache;
            }
        }
    }

    // Growth is an estimate; it is identified as such, never presented as
    // measured. Expected remaining activity is not known here.
    inputs.growthEstimated = true;
    inputs.growthPerInteractionTokens = 512;

    CompactionDecision decision = CompactionEvaluator::evaluate(inputs);

    {
        std::lock_guard<std::mutex> lock(mutex_);

        SessionContextState& state = sessions_[sessionId];

        state.lastDecision = decision;
        state.hasLastDecision = true;
    }

    return decision;
}

const SessionContextState* ContextManager::sessionState(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = sessions_.find(sessionId);

    return (found != sessions_.end()) ? &found->second : nullptr;
}

std::size_t ContextManager::observedNotificationCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return observedNotificationCount_;
}

std::size_t ContextManager::staleCandidateCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::size_t count = 0;

    for (const auto& entry : sessions_)
        if (entry.second.candidate != nullptr && entry.second.candidateStale)
            ++count;

    return count;
}

std::size_t ContextManager::promotionCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return promotionCount_;
}

std::size_t ContextManager::constructionCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return constructionCount_;
}

bool ContextManager::incorporateConstruction(const std::string& sessionId,
                                             const ContextBuildResult& result, bool promote,
                                             std::int64_t& revisionOut)
{
    std::lock_guard<std::mutex> lock(mutex_);

    SessionContextState& state = sessions_[sessionId];

    if (!result.succeeded)
    {
        // The explicit, actionable failure is recorded truthfully; no context
        // is silently exceeded or fabricated.
        state.lastConstructionFailure = result.failure.message.empty() ? result.message
                                                                      : result.failure.message;
        ++state.rebuildCount;
        revisionOut = 0;
        return false;
    }

        InferenceContext context = result.context;

    const std::int64_t previousRevision =
        state.active != nullptr ? state.active->revision()
                                : (state.candidate != nullptr ? state.candidate->revision() : 0);

    context.setRevision(previousRevision + 1);
    revisionOut = context.revision();

    // Persist the reconstruction record through the existing scope boundary.
    // It describes the projection; it is never authoritative history.
    const std::shared_ptr<session::SessionStore> store = storeReadiness_.tryAcquire(scopeName_);

    if (store != nullptr)
    {
        const std::string projectionId = "projection-" + sessionId + "-" + std::to_string(context.revision());

                store->recordContextProjection(
            sessionId, projectionId, context.kind(), context.handoffId(),
            context.budget().configuredBudgetTokens,
            context.budget().capacityTokens.value_or(0),
            context.budget().generationReserveTokens,
            context.consumedEstimatedTokens(),
            context.tokenEstimated(),
            static_cast<std::int64_t>(context.items().size()),
            excludedCategoriesJson(context.excludedCategories()),
            context.constructionMs(),
            "context-projection-" + projectionId);
    }

    ++state.rebuildCount;

    if (promote)
    {
        if (boundaryProbe_ != nullptr && !boundaryProbe_->requestBoundarySafe(sessionId))
        {
            // Promotion waits for a safe boundary: the construction becomes the
            // candidate instead of replacing an in-flight request's context.
            state.candidate = std::make_shared<InferenceContext>(context);
            state.candidateStale = false;
            state.candidateBuiltAtMs = systemMillis();
                    return false;
        }

        state.active = std::make_shared<InferenceContext>(context);
        state.candidate.reset();
        state.candidateStale = false;
        state.lastConstructionFailure.clear();
        ++state.promotionCount;
        ++promotionCount_;
                return true;
    }

    state.candidate = std::make_shared<InferenceContext>(context);
    state.candidateStale = false;
    state.candidateBuiltAtMs = systemMillis();
    state.lastConstructionFailure.clear();
    return false;
}

// ---------------------------------------------------------------------------
// ContextConstructionExecution
// ---------------------------------------------------------------------------

ContextConstructionExecution::ContextConstructionExecution(StateMachineList& machines,
                                                            ContextManager& manager,
                                                            std::string sessionId,
                                                            ContextBudget budget,
                                                            bool promote,
                                                            protocol::InvocationEmitter* emitter,
                                                            std::string correlationId,
                                                            std::string handoffId)
    : machines_(machines),
      manager_(manager),
      sessionId_(std::move(sessionId)),
      budget_(budget),
      promote_(promote),
      emitter_(emitter),
      correlationId_(std::move(correlationId)),
      handoffId_(std::move(handoffId)),
      startedAt_(std::chrono::steady_clock::now())
{
    state = contextExecution::SUBMIT;
}

ContextConstructionExecution::~ContextConstructionExecution() = default;

std::string ContextConstructionExecution::implementationName() const
{
    return "context-construction";
}

std::string ContextConstructionExecution::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case contextExecution::SUBMIT:
            return "context:SUBMIT";

        case contextExecution::AWAIT_SOURCE:
            return "context:AWAIT_SOURCE";

        case contextExecution::BUILD:
            return "context:BUILD";

        case contextExecution::SETTLE:
            return "context:SETTLE";

        default:
            return StateMachine::describeState(value);
    }
}

bool ContextConstructionExecution::settled() const
{
    return settled_;
}

const std::string& ContextConstructionExecution::failureMessage() const
{
    return failureMessage_;
}

void ContextConstructionExecution::execute()
{
    switch (state)
    {
        case contextExecution::SUBMIT:
        {
            // Retrieve the authoritative source through the existing scope
            // boundary. Submission never blocks.
            owner_ = "context-source-" + sessionId_ + "-" +
                     std::to_string(constructionCounter.fetch_add(1) + 1);

            store_ = manager_.store();

            if (store_ == nullptr)
            {
                failureMessage_ = "the session store is not available";
                state = contextExecution::SETTLE;
                return;
            }

            source_ = store_->fetchContextSource(sessionId_, 0, owner_);

            if (!source_.submitted())
            {
                failureMessage_ = source_.failureMessage;
                state = contextExecution::SETTLE;
            }
            else
                state = contextExecution::AWAIT_SOURCE;
        }

        break;

        case contextExecution::AWAIT_SOURCE:
        {
            // Own waiting and own timeout. The completion is observed, never
            // called back, and unrelated state machines are never obstructed.
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the context source retrieval did not complete within this "
                                  "execution's own bound";
                state = contextExecution::SETTLE;
                return;
            }

            database::CompletedOperation record;

                        if (!store_->scope()->takeCompletedFor(owner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded ||
                source_.outcome == nullptr || !source_.outcome->succeeded)
            {
                failureMessage_ = source_.outcome != nullptr && !source_.outcome->message.empty()
                                     ? source_.outcome->message : record.message;
                state = contextExecution::SETTLE;
                return;
            }

            state = contextExecution::BUILD;
        }

        break;

        case contextExecution::BUILD:
        {
            // Deterministic construction over authoritative records. Excluded
            // information remains accessible through the database; nothing here
            // deletes or overwrites authoritative history.
            ContextBuildResult built = ContextBuilder::build(
                sessionId_, source_.outcome->records, source_.outcome->todos,
                source_.outcome->handoffs, manager_.policyForConstruction(), budget_,
                !handoffId_.empty(), handoffId_);

                        becameActive_ = manager_.incorporateConstruction(sessionId_, built, promote_, builtRevision_);

            if (!built.succeeded)
                failureMessage_ = built.failure.message.empty() ? built.message : built.failure.message;

            state = contextExecution::SETTLE;
        }

        break;

        case contextExecution::SETTLE:
        {
            settled_ = true;

            if (emitter_ != nullptr && !correlationId_.empty())
            {
                protocol::InvocationOutcome outcome;

                if (failureMessage_.empty())
                {
                    outcome.succeeded = true;
                    outcome.resultType = "session_context_build";

                    protocol::Value value = protocol::Value::object();

                    value.setMember("sessionId", protocol::Value::text(sessionId_));
                    value.setMember("revision", protocol::Value::integer(builtRevision_));
                    value.setMember("kind", protocol::Value::text(promote_ ? "active" : "candidate"));
                    value.setMember("promoted", protocol::Value::boolean(becameActive_));
                    value.setMember("tokenEstimated", protocol::Value::boolean(true));

                    if (!handoffId_.empty())
                        value.setMember("handoffId", protocol::Value::text(handoffId_));

                    outcome.result = std::move(value);
                }
                else
                {
                    outcome.succeeded = false;

                    outcome.error.failure = protocol::ProtocolFailure::InvalidArgument;
                    outcome.error.message = failureMessage_;
                    outcome.error.executed = false;
                    outcome.error.retryable = false;
                }

                emitter_->settle(correlationId_, outcome);
            }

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