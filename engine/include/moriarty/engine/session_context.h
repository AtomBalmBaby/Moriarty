#ifndef MORIARTY_ENGINE_SESSION_CONTEXT_H
#define MORIARTY_ENGINE_SESSION_CONTEXT_H

//
// Inference context management for the Moriarty native engine (Mission 10,
// §§3–6).
//
// The inference context is a disposable working projection of persistent
// session information; it is not the authoritative storage of that
// information. This module constructs model-facing projections from the
// authoritative session records, enforces routine budget limits, maintains an
// active context and an independently constructed candidate context, and
// evaluates economic automatic compaction. Context construction is independent
// of provider serialization, model tool syntax, dashboard presentation,
// physical storage details and the current inference execution state. No
// second authoritative conversation-history store exists, and reconstruction
// never deletes or overwrites authoritative historical records.
//
// Budget enforcement is normal operation, not exceptional recovery. Where
// exact token counting is unavailable, estimates are identified as estimates
// and a conservative margin is used. The operator's configured budget controls
// reconstruction behaviour; it does not change the provider's physical limit.
//
// Automatic compaction is proactive optimization distinct from routine budget
// enforcement: whether replacing the active context is economically
// advantageous before reaching starvation. No knowledge of provider cache
// behaviour that is not actually available is claimed, and no mandatory
// model-generated summarization or reranker dependency exists.
//

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine::context
{

// ---------------------------------------------------------------------------
// Budget representation. The five quantities are kept distinct.
// ---------------------------------------------------------------------------

struct ContextBudget
{
    // Provider/model physical capacity, when established. Absence is absence.
    std::optional<std::int64_t> capacityTokens;

    // Operator-configured context budget. It controls reconstruction behaviour;
    // it does not change the provider's actual physical context limit.
    std::int64_t configuredBudgetTokens = 0;

    // Reserved generation budget kept free for the response.
    std::int64_t generationReserveTokens = 4096;

    // Conservative margin applied because counting is estimated.
    std::int64_t estimateMarginTokens = 512;

    // The effective input ceiling: the lesser of the configured budget and the
    // known capacity, minus the generation reserve and the estimation margin.
    // Zero means nothing was established and no enforcement is possible; that
    // is reported, never silently accommodated.
    std::int64_t effectiveInputCeiling() const;
};

// ---------------------------------------------------------------------------
// Token estimation. Exact token counting is not available in the engine; this
// is an explicitly identified estimate with a conservative ratio, never a
// measured count.
// ---------------------------------------------------------------------------

struct TokenEstimator
{
    // Approximate characters per token used by the conservative estimate.
    static constexpr double charactersPerToken = 3.5;

    // Whether consumption figures are estimates rather than measurements.
    static constexpr bool countingIsEstimate = true;

    static std::int64_t estimate(const std::string& text);
};

// ---------------------------------------------------------------------------
// Context items and provenance. The origin of included information is tracked
// so the context manager can explain what has been included, excluded or
// replaced. Excluded information remains accessible through the database.
// ---------------------------------------------------------------------------

enum class ItemOrigin
{
    Included,
    Excluded
};

struct ContextItem
{
    std::string recordId;
    std::int64_t seq = 0;
    std::string kind;
    std::string role;
    std::string requestId;
    std::string parentId;
    std::string content;
    std::string payload;
    // The intended operation the model stated for a committed tool invocation,
    // carried as committed information. Empty when the record states none: a
    // missing purpose is never fabricated and never affects selection.
    std::string purpose;


    std::int64_t estimatedTokens = 0;

    ItemOrigin origin = ItemOrigin::Included;

    // Why and under which category the information was excluded. Empty for
    // included information.
    std::string exclusionCategory;
    std::string exclusionReason;
};

// Deterministic selection policy. Practical filtering precedes any elaborate
// ranking; no ranking algorithm is introduced before a demonstrated need.
struct ContextSelectionPolicy
{
    // The most recent this-many records are always retained as relevant recent
    // interaction.
    std::int64_t recentInteractionRecords = 12;

    bool excludeSupersededFileReads = true;
    bool excludeRedundantToolResults = true;
    bool excludeRepeatedDirectoryListings = true;
    bool excludeObsoleteDiagnostics = true;
    bool excludeSettledHistoricalReasoning = true;

    bool validate(std::string& message) const;
};

// An explicit, actionable failure: essential information that cannot fit the
// effective budget is reported, never silently exceeded.
struct ContextBuildFailure
{
    bool essentialInformationCannotFit = false;
    std::string message;

    bool occurred() const { return essentialInformationCannotFit || !message.empty(); }
};

// ---------------------------------------------------------------------------
// The context object: one model-facing projection of session information.
// ---------------------------------------------------------------------------

class InferenceContext
{
public:
    InferenceContext() = default;

    const std::string& sessionId() const { return sessionId_; }
    std::int64_t revision() const { return revision_; }
    void setRevision(std::int64_t revision) { revision_ = revision; }

    const std::string& kind() const { return kind_; }
    void setKind(const std::string& kind) { kind_ = kind; }

    const std::string& handoffId() const { return handoffId_; }
    void setHandoffId(const std::string& handoffId) { handoffId_ = handoffId; }

    const std::vector<ContextItem>& items() const { return items_; }
    const std::vector<ContextItem>& excluded() const { return excluded_; }

    std::int64_t consumedEstimatedTokens() const { return consumedEstimatedTokens_; }
    void setConsumedEstimatedTokens(std::int64_t tokens) { consumedEstimatedTokens_ = tokens; }

    bool tokenEstimated() const { return tokenEstimated_; }
    void setTokenEstimated(bool estimated) { tokenEstimated_ = estimated; }

    const std::vector<std::string>& excludedCategories() const { return excludedCategories_; }
    void setExcludedCategories(std::vector<std::string> categories)
    {
        excludedCategories_ = std::move(categories);
    }

    std::int64_t constructionMs() const { return constructionMs_; }
    void setConstructionMs(std::int64_t ms) { constructionMs_ = ms; }

    const ContextBudget& budget() const { return budget_; }
    void setBudget(const ContextBudget& budget) { budget_ = budget; }

    std::chrono::system_clock::time_point builtAt() const { return builtAt_; }
    void setBuiltAt(std::chrono::system_clock::time_point builtAt) { builtAt_ = builtAt; }

    // The canonical projection for provider adapters. Provider adapters remain
    // responsible for converting this into the representation their model
    // understands; nothing here names a provider or a tool syntax.
    std::vector<inference::CanonicalMessage> canonicalMessages() const;

    // The remaining headroom under this context's budget.
    std::int64_t remainingHeadroom() const;

private:
    friend class ContextBuilder;

    std::string sessionId_;
    std::int64_t revision_ = 0;
    std::string kind_;
    std::string handoffId_;

    std::vector<ContextItem> items_;
    std::vector<ContextItem> excluded_;

    std::int64_t consumedEstimatedTokens_ = 0;
    bool tokenEstimated_ = TokenEstimator::countingIsEstimate;

    std::vector<std::string> excludedCategories_;
    std::int64_t constructionMs_ = 0;

    ContextBudget budget_;
    std::chrono::system_clock::time_point builtAt_{};
};

// ---------------------------------------------------------------------------
// Deterministic context construction over authoritative records.
// ---------------------------------------------------------------------------

struct ContextBuildResult
{
    bool succeeded = false;
    std::string message;
    ContextBuildFailure failure;
    InferenceContext context;
};

class ContextBuilder
{
public:
    // Construct one context projection from authoritative records, session
    // TODOs and the latest handoff. Multiple independent contexts of the same
    // session can be constructed. Handoff-rooted construction places the
    // handoff report, required instructions, unresolved work, selected history
    // and current direction into the replacement context.
    static ContextBuildResult build(const std::string& sessionId,
                                    const std::vector<session::SessionRecord>& records,
                                    const std::vector<session::TodoRecord>& todos,
                                    const std::vector<session::HandoffRecord>& handoffs,
                                    const ContextSelectionPolicy& policy,
                                    const ContextBudget& budget,
                                    bool handoffRooted, const std::string& handoffId);
};

// ---------------------------------------------------------------------------
// Economic automatic compaction evaluation.
// ---------------------------------------------------------------------------

struct CompactionFactor
{
    std::string name;
    std::string value;

    // Measured information the provider actually reported, versus an estimate
    // or a fixture value. The distinction is carried in the contract itself.
    bool measured = false;
};

struct CompactionInputs
{
    std::int64_t activeConsumedTokens = 0;
    bool activeMeasured = false;

    // Projected per-interaction growth, when estimable.
    std::optional<std::int64_t> growthPerInteractionTokens;
    bool growthEstimated = true;

    std::int64_t candidateConsumedTokens = 0;
    bool candidateMeasured = false;

    // Prefill throughput, measurable only when the provider reported it.
    std::optional<std::int64_t> prefillTokensPerSecond;
    bool prefillMeasured = false;

    // Provider-reported prefix cache reuse, when actually reported. Absent
    // cache behaviour is never claimed.
    std::optional<std::int64_t> measuredCacheReuseTokens;

    std::optional<std::int64_t> expectedRemainingInteractions;
    bool remainingEstimated = true;

    std::int64_t effectiveCeiling = 0;
    std::int64_t generationReserve = 0;

    // Cost of constructing or promoting the candidate.
    std::int64_t candidateConstructionCostMs = 0;
    bool constructionCostMeasured = false;

    // Recent promotion count, so repeated promotion that would invalidate
    // useful inference caches is avoided.
    std::int64_t recentPromotionCount = 0;
};

struct CompactionDecision
{
    bool promote = false;
    std::string reasoning;
    std::vector<CompactionFactor> factors;
};

class CompactionEvaluator
{
public:
    // Recent promotions beyond which a small benefit does not justify
    // invalidating caches again.
    static constexpr std::int64_t promotionChurnBound = 3;

    static CompactionDecision evaluate(const CompactionInputs& inputs);
};

// ---------------------------------------------------------------------------
// The inference boundary probe. Promotion occurs only at a safe inference
// request boundary: an in-flight inference request keeps its original context.
// ---------------------------------------------------------------------------

class InferenceBoundaryProbe
{
public:
    virtual ~InferenceBoundaryProbe() = default;

    // True when no inference request for this session is in flight, so its
    // submitted context is not mutated underneath an active request.
    virtual bool requestBoundarySafe(const std::string& sessionId) const = 0;
};

// ---------------------------------------------------------------------------
// The context manager: active and candidate contexts, revision tracking,
// stale detection, promotion and economic evaluation.
// ---------------------------------------------------------------------------

struct SessionContextState
{
    std::shared_ptr<InferenceContext> active;
    std::shared_ptr<InferenceContext> candidate;

    // The candidate was built before information committed since its
    // construction, so required intervening information is not incorporated.
    bool candidateStale = false;

    std::int64_t candidateBuiltAtMs = 0;

    CompactionDecision lastDecision;
    bool hasLastDecision = false;

    std::int64_t promotionCount = 0;
    std::int64_t rebuildCount = 0;
    std::int64_t exclusionActivityCount = 0;

    // The most recent explicit construction failure, reported truthfully.
    std::string lastConstructionFailure;
};

namespace contextMgr
{

// Implementation-specific states of the context manager.
enum State : StateValue
{
    // Register interest in committed changes, then observe indications. A
    // notification says information changed; the manager retrieves the
    // authoritative records itself. Returns promptly while idle.
    OBSERVE = 0x0100,

    // Report and settle.
    SHUTDOWN = 0x0101
};

}

class ContextManager final : public StateMachine
{
public:
    static constexpr std::size_t defaultNotificationBatch = 32;

    ContextManager(StateMachineList& machines,
                   notifications::ChangeDispatcher* changeDispatcher,
                   std::string scopeName,
                                       session::SessionReadinessStore& storeReadiness,
                   session::NowTracker* nowTracker,
                   InferenceBoundaryProbe* boundaryProbe,
                   ContextSelectionPolicy policy);

    ~ContextManager() override;

    ContextManager(const ContextManager&) = delete;
    ContextManager& operator=(const ContextManager&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The store this manager's constructions retrieve authoritative sources
    // through. Null when none is established.
        std::shared_ptr<session::SessionStore> store() const;

// The selection policy this manager's constructions apply.
ContextSelectionPolicy policyForConstruction() const;

    // --- On-demand operations, callable from any context -------------------

    // Construct a candidate (or the active context when promote is true) for
    // one session. The construction is submitted through the existing scope
    // boundary and progressed by an independent execution; it never pauses
    // otherwise productive engine activity.
    bool requestConstruction(const std::string& sessionId,
                             const ContextBudget& budget, bool promote,
                             protocol::InvocationEmitter* emitter,
                             std::string correlationId,
                             std::string handoffId = std::string());

    // The active and candidate projections, when they exist.
    std::shared_ptr<InferenceContext> activeContext(const std::string& sessionId) const;
    std::shared_ptr<InferenceContext> candidateContext(const std::string& sessionId) const;

    // Promote the candidate at a safe inference request boundary after
    // establishing that required information committed since its construction
    // has been incorporated. Returns false with a report when promotion is not
    // safe, the candidate is stale, or it does not fit.
    bool promoteCandidate(const std::string& sessionId, std::string& message);

    // Evaluate whether replacing the active context is economically
    // advantageous. The inputs and reasoning are exposed; estimates are
    // distinguished from measured information.
    CompactionDecision evaluateCompaction(const std::string& sessionId);

    const SessionContextState* sessionState(const std::string& sessionId) const;

    // Observable accounting for diagnostics. Counts, never contents.
    std::size_t observedNotificationCount() const;
    std::size_t staleCandidateCount() const;
    std::size_t promotionCount() const;
    std::size_t constructionCount() const;

    // Called by one of its own construction executions when a build settles.
    bool incorporateConstruction(const std::string& sessionId,
                                 const ContextBuildResult& result, bool promote,
                                 std::int64_t& revisionOut);

protected:
    void execute() override;

private:
    void observeNotifications();

    StateMachineList& machines_;
    notifications::ChangeDispatcher* changeDispatcher_;
    notifications::SubscriptionId subscriptionId_ = notifications::subscriptionIdNone;
    std::string scopeName_;
        session::SessionReadinessStore& storeReadiness_;
    session::NowTracker* nowTracker_;
    InferenceBoundaryProbe* boundaryProbe_;
    ContextSelectionPolicy policy_;

    mutable std::mutex mutex_;
    std::unordered_map<std::string, SessionContextState> sessions_;

    std::size_t observedNotificationCount_ = 0;
    std::size_t promotionCount_ = 0;
    std::size_t constructionCount_ = 0;
};

// ---------------------------------------------------------------------------
// One context construction execution: an ordinary independently registered
// state machine. It submits the authoritative-source retrieval through the
// existing scope boundary, observes completion, constructs the projection in
// bounded work and reports the result. It never blocks a scheduling
// opportunity and never obstructs unrelated state machines.
// ---------------------------------------------------------------------------

namespace contextExecution
{

enum State : StateValue
{
    SUBMIT = 0x0100,
    AWAIT_SOURCE = 0x0101,
    BUILD = 0x0102,
    SETTLE = 0x0103
};

}

class ContextConstructionExecution final : public StateMachine
{
public:
    ContextConstructionExecution(StateMachineList& machines,
                                 ContextManager& manager,
                                 std::string sessionId,
                                 ContextBudget budget,
                                 bool promote,
                                 protocol::InvocationEmitter* emitter,
                                 std::string correlationId,
                                 std::string handoffId);

    ~ContextConstructionExecution() override;

    ContextConstructionExecution(const ContextConstructionExecution&) = delete;
    ContextConstructionExecution& operator=(const ContextConstructionExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;

    // The explicit, actionable failure of this construction, when one occurred.
    const std::string& failureMessage() const;

protected:
    void execute() override;

private:
    StateMachineList& machines_;
    ContextManager& manager_;
    std::string sessionId_;
    ContextBudget budget_;
    bool promote_;
    protocol::InvocationEmitter* emitter_;
    std::string correlationId_;
    std::string handoffId_;

    session::Submitted<session::ContextSourceOutcome> source_;
    std::shared_ptr<session::SessionStore> store_;
    std::string owner_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::milliseconds ownTimeout_{ 30000 };

    bool settled_ = false;
    bool becameActive_ = false;
    std::int64_t builtRevision_ = 0;
    std::string failureMessage_;
};

}

#endif // MORIARTY_ENGINE_SESSION_CONTEXT_H