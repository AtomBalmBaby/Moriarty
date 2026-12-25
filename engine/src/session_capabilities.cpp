//
// Native session and context capability implementation.
//
// Every database-backed operation claims its correlation identity for deferred
// settlement and admits one independent state machine execution. No blocking
// work occurs inside an invocation. The existing capability registry serves
// continuity-report requests; no second dispatch path exists.
//

#include "moriarty/engine/session_capabilities.h"

#include <atomic>
#include <chrono>
#include <sstream>

namespace moriarty::engine::capabilities
{

namespace
{

// One history window is a transport page over the existing retrieval contract,
// never a limit on history: a consumer advances the offset until the window reports
// completion, so the whole committed history is still retrieved. The serialized
// response stays below the native protocol frame bound with a margin that covers the
// envelope members a window response carries beside its records, so one window
// always frames into exactly one protocol frame.
constexpr std::size_t historyWindowSerializedBudget =
    protocol::defaultMaximumFrameBytes - (64u * 1024u);

// The number of records one window asks the store for. Larger histories are reached
// by successive windows, not by a bigger single response.
constexpr std::int64_t historyWindowRecords = 256;

std::atomic<std::int64_t> generatedIdentityCounter{ 0 };

std::string generatedIdentity(const std::string& prefix)
{
    std::ostringstream identity;

    identity << prefix << "-"
             << std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::system_clock::now().time_since_epoch()).count()
             << "-" << generatedIdentityCounter.fetch_add(1) + 1;

    return identity.str();
}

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
                                         bool streamed = false)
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

// The concise supervisory state of one session's Mission Commander, rendered
// through the existing value representation. It is operator diagnostics; it is
// never model-facing conversation content.
protocol::Value buildCommanderValue(const commander::CommanderStatus& status)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("sessionId", protocol::Value::text(status.sessionId));
    value.setMember("autoContinue", protocol::Value::boolean(status.autoContinue));
    value.setMember("autoContinuePersisted", protocol::Value::boolean(status.autoContinuePersisted));
    value.setMember("missionComplete", protocol::Value::boolean(status.missionComplete));
    value.setMember("awaitingOperator", protocol::Value::boolean(status.awaitingOperator));
    value.setMember("lastTerminationCondition", protocol::Value::text(status.lastTerminationCondition));
    value.setMember("lastDisposition", protocol::Value::text(status.lastDisposition));
    value.setMember("lastDecision", protocol::Value::text(status.lastDecision));
    value.setMember("lastProvenance", protocol::Value::text(status.lastProvenance));
    value.setMember("refusalReason", protocol::Value::text(status.refusalReason));
    value.setMember("unsuccessfulAttempts", protocol::Value::integer(
        static_cast<std::int64_t>(status.unsuccessfulAttempts)));
    value.setMember("outstandingObligationId", protocol::Value::text(status.outstandingObligationId));
    value.setMember("suspensionReason", protocol::Value::text(status.suspensionReason));
    value.setMember("outstandingTaskCount", protocol::Value::integer(
        static_cast<std::int64_t>(status.outstandingTaskCount)));
    value.setMember("lastTaskTransition", protocol::Value::text(status.lastTaskTransition));

    protocol::Value records = protocol::Value::array(std::vector<protocol::Value>());

    for (const commander::CommanderRecord& record : status.records)
    {
        protocol::Value entry = protocol::Value::object();

        entry.setMember("atMs", protocol::Value::integer(
            static_cast<std::int64_t>(record.atMs)));
        entry.setMember("terminationCondition", protocol::Value::text(record.terminationCondition));
        entry.setMember("disposition", protocol::Value::text(record.disposition));
        entry.setMember("decision", protocol::Value::text(record.decision));
        entry.setMember("provenance", protocol::Value::text(record.provenance));
        entry.setMember("reason", protocol::Value::text(record.reason));
        entry.setMember("unsuccessfulAttempts", protocol::Value::integer(
            static_cast<std::int64_t>(record.unsuccessfulAttempts)));
        entry.setMember("obligationId", protocol::Value::text(record.obligationId));
        entry.setMember("suspensionReason", protocol::Value::text(record.suspensionReason));

        records.push(std::move(entry));
    }

    value.setMember("records", std::move(records));

    return value;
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


// The session's reasoning budget setting value as reported: one rung of the
// established ladder, or null for Auto. Absence stays absence and is never
// invented as a figure.
protocol::Value reasoningBudgetValue(std::optional<std::int64_t> tokens)
{
    return tokens.has_value() ? protocol::Value::integer(*tokens) : protocol::Value::null();
}

// The metadata key the session's reasoning budget setting is persisted under.
// One owned setting per session and key: a repeated write replaces the stored
// value, so switching sessions, reconnecting and restarting the engine all
// restore what the operator last selected.
constexpr const char* reasoningBudgetMetadataKey = "reasoning_budget_tokens";

// A whole stored token count, or absence for any text that is not one.
std::optional<std::int64_t> parseStoredInteger(const std::string& text)
{
    if (text.empty())
        return std::nullopt;

    std::int64_t value = 0;
    std::size_t consumed = 0;

    try
    {
        value = std::stoll(text, &consumed);
    }
    catch (const std::exception&)
    {
        return std::nullopt;
    }

    return consumed == text.size() ? std::optional<std::int64_t>(value) : std::nullopt;
}


protocol::Value sessionInfoValue(const session::SessionInfo& info)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(info.id));
    value.setMember("projectScope", protocol::Value::text(info.projectScope));
    value.setMember("title", protocol::Value::text(info.title));
    value.setMember("status", protocol::Value::text(info.status));
    value.setMember("mission", protocol::Value::text(info.mission));
    value.setMember("createdAt", protocol::Value::text(info.createdAt));
    value.setMember("updatedAt", protocol::Value::text(info.updatedAt));

    return value;
}

protocol::Value recordValue(const session::SessionRecord& record)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(record.id));
    value.setMember("seq", protocol::Value::integer(record.seq));
    value.setMember("kind", protocol::Value::text(record.kind));
    value.setMember("role", protocol::Value::text(record.role));
    value.setMember("requestId", protocol::Value::text(record.requestId));
    value.setMember("parentId", protocol::Value::text(record.parentId));
    value.setMember("content", protocol::Value::text(record.content));
    value.setMember("payload", protocol::Value::text(record.payload));
    value.setMember("recordedAt", protocol::Value::text(record.recordedAt));
    if (record.originAtMs != 0)
        value.setMember("originAtMs", protocol::Value::integer(static_cast<std::int64_t>(record.originAtMs)));
    if (record.originSeq != 0)
        value.setMember("originSeq", protocol::Value::integer(record.originSeq));

    return value;
    return value;
}

protocol::Value todoValue(const session::TodoRecord& todo)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(todo.id));
    value.setMember("seq", protocol::Value::integer(todo.seq));
    value.setMember("title", protocol::Value::text(todo.title));
    value.setMember("status", protocol::Value::text(todo.status));
    value.setMember("details", protocol::Value::text(todo.details));
    value.setMember("createdAt", protocol::Value::text(todo.createdAt));
    value.setMember("updatedAt", protocol::Value::text(todo.updatedAt));

    return value;
}

protocol::Value handoffValue(const session::HandoffRecord& handoff)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(handoff.id));
    value.setMember("sessionId", protocol::Value::text(handoff.sessionId));
    value.setMember("status", protocol::Value::text(handoff.status));
    value.setMember("provider", protocol::Value::text(handoff.provider));
    value.setMember("model", protocol::Value::text(handoff.model));
    value.setMember("contextId", protocol::Value::text(handoff.contextId));
    value.setMember("reportChars", protocol::Value::integer(static_cast<std::int64_t>(handoff.report.size())));
    value.setMember("createdAt", protocol::Value::text(handoff.createdAt));
    value.setMember("activatedAt", protocol::Value::text(handoff.activatedAt));

    return value;
}

// Report one originating timestamp. Absence stays absence: an item whose
// origin was never captured reports no timestamp rather than a substituted one.
void setOriginMillis(protocol::Value& value, const char* name, std::uint64_t millis)
{
    if (millis > 0)
        value.setMember(name, protocol::Value::integer(static_cast<std::int64_t>(millis)));
}

protocol::Value accountingValue(const context::ContextAccounting& accounting)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("capacityEstablished", protocol::Value::boolean(accounting.capacityEstablished));
    value.setMember("capacityTokens", accounting.capacityEstablished
        ? protocol::Value::integer(accounting.capacityTokens) : protocol::Value::null());
    value.setMember("occupiedTokens", protocol::Value::integer(accounting.occupiedTokens));
    value.setMember("contextTokens", protocol::Value::integer(accounting.contextTokens));
    value.setMember("toolDefinitionTokens", protocol::Value::integer(accounting.toolDefinitionTokens));
    value.setMember("commonInstructionTokens", protocol::Value::integer(accounting.commonInstructionTokens));
    value.setMember("toolDefinitionsReported", protocol::Value::boolean(accounting.toolDefinitionsReported));
    value.setMember("commonInstructionsReported", protocol::Value::boolean(accounting.commonInstructionsReported));
    value.setMember("generationReserveTokens", protocol::Value::integer(accounting.generationReserveTokens));
    value.setMember("estimateMarginTokens", protocol::Value::integer(accounting.estimateMarginTokens));
    value.setMember("remainingCapacityTokens", protocol::Value::integer(accounting.remainingCapacityTokens));
    value.setMember("remainingCapacityTokens", protocol::Value::integer(accounting.remainingCapacityTokens));
    // The effective admission budget: the ceiling information may actually reach,
    // which is distinct from the occupied tokens and from the provider's physical
    // context capacity. All three are reported as their own quantities and are
    // never conflated. Zero means nothing was established, which is reported.
    value.setMember("effectiveAdmissionTokens", protocol::Value::integer(accounting.effectiveAdmissionTokens));
    value.setMember("countingIsEstimate", protocol::Value::boolean(accounting.countingIsEstimate));
    value.setMember("countingIsEstimate", protocol::Value::boolean(accounting.countingIsEstimate));

    protocol::Value categories = protocol::Value::array(std::vector<protocol::Value>());

    for (const context::ContextCategoryAccounting& category : accounting.categories)
    {
        protocol::Value entry = protocol::Value::object();

        entry.setMember("category", protocol::Value::text(category.category));
        entry.setMember("tokens", protocol::Value::integer(category.tokens));
        entry.setMember("records", protocol::Value::integer(category.records));
        entry.setMember("percentage", protocol::Value::number(category.percentage));

        categories.push(std::move(entry));
    }

    value.setMember("categoryBreakdown", std::move(categories));

    return value;
}

protocol::Value contextSummaryValue(const std::shared_ptr<context::InferenceContext>& context,
                                    const context::ContextManager* manager, bool candidate)
{
    if (context == nullptr)
        return protocol::Value::null();

    protocol::Value value = protocol::Value::object();

    value.setMember("sessionId", protocol::Value::text(context->sessionId()));
    value.setMember("revision", protocol::Value::integer(context->revision()));
    value.setMember("kind", protocol::Value::text(context->kind()));
    value.setMember("consumedEstimatedTokens", protocol::Value::integer(context->consumedEstimatedTokens()));
    value.setMember("tokenEstimated", protocol::Value::boolean(context->tokenEstimated()));
    value.setMember("remainingHeadroom", protocol::Value::integer(context->remainingHeadroom()));
    if (context->budget().capacityTokens.has_value())
        value.setMember("capacityTokens", protocol::Value::integer(*context->budget().capacityTokens));
    else
        value.setMember("capacityTokens", protocol::Value::null());
    value.setMember("generationReserveTokens", protocol::Value::integer(context->budget().generationReserveTokens));
    value.setMember("estimateMarginTokens", protocol::Value::integer(context->budget().estimateMarginTokens));
    value.setMember("itemCount", protocol::Value::integer(static_cast<std::int64_t>(context->items().size())));
    value.setMember("excludedCount", protocol::Value::integer(static_cast<std::int64_t>(context->excluded().size())));
    value.setMember("coveredSeq", protocol::Value::integer(context->coveredSeq()));
    value.setMember("coveredSeq", protocol::Value::integer(context->coveredSeq()));
    // The effective admission budget of this projection, distinct from its
    // occupied tokens and from the physical context capacity.
    value.setMember("effectiveAdmissionTokens",
                   protocol::Value::integer(context->budget().effectiveInputCeiling()));

    // Truthful accounting from the context manager: total capacity, occupied
    // tokens, generation reserve, estimation margin, remaining capacity and
    // per-category token and record counts, including model-facing tool
    // definitions and the common instruction. Estimates are distinguished from
    // measured values; unavailable information is reported as unavailable.
    if (manager != nullptr)
        value.setMember("accounting",
            accountingValue(manager->accounting(context->sessionId(), candidate)));

    protocol::Value categories = protocol::Value::array(std::vector<protocol::Value>());

    for (const std::string& category : context->excludedCategories())
        categories.push(protocol::Value::text(category));

    value.setMember("excludedCategories", std::move(categories));

    return value;
}

protocol::Value decisionValue(const context::CompactionDecision& decision)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("promote", protocol::Value::boolean(decision.promote));
    value.setMember("reasoning", protocol::Value::text(decision.reasoning));

    protocol::Value factors = protocol::Value::array(std::vector<protocol::Value>());

    for (const context::CompactionFactor& factor : decision.factors)
    {
        protocol::Value entry = protocol::Value::object();

        entry.setMember("name", protocol::Value::text(factor.name));
        entry.setMember("value", protocol::Value::text(factor.value));
        entry.setMember("measured", protocol::Value::boolean(factor.measured));

        factors.push(std::move(entry));
    }

    value.setMember("factors", std::move(factors));

    return value;
}

context::ContextBudget budgetFromArguments(const protocol::Value& arguments)
{
    context::ContextBudget budget;

    budget.configuredBudgetTokens = integerArgument(arguments, "budgetTokens").value_or(0);
    budget.generationReserveTokens = integerArgument(arguments, "reserveTokens").value_or(4096);

    const std::optional<std::int64_t> capacity = integerArgument(arguments, "capacityTokens");

    if (capacity.has_value())
        budget.capacityTokens = capacity;

    return budget;
}

}

bool SessionCapabilitySettings::validate(std::string& message) const
{
    message.clear();

    if (operationTimeout.count() <= 0 || maximumConcurrentOperations == 0)
    {
        message = "the timeout bound and the concurrency bound must be positive";
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------
// SessionOperationExecution
// ---------------------------------------------------------------------------

SessionOperationExecution::SessionOperationExecution(StateMachineList& machines,
                                                     std::shared_ptr<session::SessionStore> store,
                                                     std::string owner,
                                                     std::string correlationId,
                                                     protocol::InvocationEmitter* emitter,
                                                     std::string resultType,
                                                     SubmitWork submitWork,
                                                     BuildResult buildResult)
    : machines_(machines),
      store_(std::move(store)),
      owner_(std::move(owner)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      resultType_(std::move(resultType)),
      submitWork_(std::move(submitWork)),
      buildResult_(std::move(buildResult)),
      startedAt_(std::chrono::steady_clock::now())
{
    state = sessionOperation::SUBMIT;
}

SessionOperationExecution::~SessionOperationExecution() = default;

std::string SessionOperationExecution::implementationName() const
{
    return "session-operation";
}

std::string SessionOperationExecution::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case sessionOperation::SUBMIT:
            return "session:SUBMIT";

        case sessionOperation::AWAIT:
            return "session:AWAIT";

        case sessionOperation::SETTLE:
            return "session:SETTLE";

        default:
            return StateMachine::describeState(value);
    }
}

bool SessionOperationExecution::settled() const
{
    return settled_;
}

void SessionOperationExecution::execute()
{
    switch (state)
    {
        case sessionOperation::SUBMIT:
        {
            // Submit through the existing scope boundary. Never blocks.
            const bool submitted = submitWork_(failureMessage_);

            state = submitted ? sessionOperation::AWAIT : sessionOperation::SETTLE;
        }

        break;

        case sessionOperation::AWAIT:
        {
            // Own waiting and own timeout. The completion is observed, never
            // called back.
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the session operation did not complete within this "
                                  "execution's own bound";
                state = sessionOperation::SETTLE;
                return;
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(owner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded)
            {
                failureMessage_ = record.message;
                state = sessionOperation::SETTLE;
                return;
            }

            state = sessionOperation::SETTLE;
        }

        break;

        case sessionOperation::SETTLE:
        {
            settled_ = true;

            if (emitter_ != nullptr && !correlationId_.empty())
            {
                protocol::InvocationOutcome outcome;

                if (failureMessage_.empty())
                {
                    outcome.succeeded = true;
                    outcome.resultType = resultType_;
                    outcome.result = buildResult_();
                }
                else
                {
                    outcome.succeeded = false;

                    outcome.error.failure = protocol::ProtocolFailure::Internal;
                    outcome.error.message = failureMessage_;
                    outcome.error.executed = false;
                    outcome.error.retryable = false;
                }

                emitter_->settle(correlationId_, outcome);
            }

            // An emitter-less execution still reports its coherent result: the
            // result builder is invoked so a consumer observing the execution
            // applies what the load actually reported. The result itself is
            // not published anywhere; the execution owns its observation.
            if (emitter_ == nullptr && failureMessage_.empty())
                buildResult_();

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

// ---------------------------------------------------------------------------
// HandoffReportCapture
// ---------------------------------------------------------------------------

void HandoffReportCapture::emit(std::string_view, std::string_view, protocol::StreamPhase,
                                const protocol::Value&)
{
    // Streamed report increments are not presented here; the coherent settled
    // report is what the handoff persists.
}

bool HandoffReportCapture::defer(std::string_view, const protocol::InvocationCancellation&)
{
    // The single capture claims its correlation identity; the bounded capacity
    // of the serving session is not exhausted by one capture.
    return true;
}

void HandoffReportCapture::settle(std::string_view, const protocol::InvocationOutcome& outcome)
{
    succeeded_ = outcome.succeeded;

    if (outcome.succeeded)
    {
        std::string text;

        if (outcome.result.isObject() && outcome.result.member("text") != nullptr &&
            outcome.result.member("text")->isString() &&
            outcome.result.member("text")->asString(text))
            text_ = text;
    }
    else
        errorMessage_ = outcome.error.describe();

    ready_.store(true);
}

bool HandoffReportCapture::ready() const
{
    return ready_.load();
}

bool HandoffReportCapture::succeeded() const
{
    return succeeded_;
}

std::string HandoffReportCapture::text() const
{
    return text_;
}

std::string HandoffReportCapture::errorMessage() const
{
    return errorMessage_;
}

// ---------------------------------------------------------------------------
// HandoffPrepareExecution
// ---------------------------------------------------------------------------

HandoffPrepareExecution::HandoffPrepareExecution(StateMachineList& machines,
                                                 NativeSessionCapability* owner,
                                                 std::string sessionId,
                                                 std::string handoffId,
                                                 std::string report,
                                                 std::string provider,
                                                 std::string model,
                                                 bool requestReport,
                                                 std::string correlationId,
                                                 protocol::InvocationEmitter* emitter)
    : machines_(machines),
      owner_(owner),
      sessionId_(std::move(sessionId)),
      handoffId_(std::move(handoffId)),
      report_(std::move(report)),
      provider_(std::move(provider)),
      model_(std::move(model)),
      requestReport_(requestReport),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      startedAt_(std::chrono::steady_clock::now())
{
    state = handoffPrepare::RESOLVE;
}

HandoffPrepareExecution::~HandoffPrepareExecution() = default;

std::string HandoffPrepareExecution::implementationName() const
{
    return "handoff-prepare";
}

std::string HandoffPrepareExecution::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case handoffPrepare::RESOLVE:
            return "session:RESOLVE";

        case handoffPrepare::AWAIT_PERSIST:
            return "session:AWAIT_PERSIST";

        case handoffPrepare::AWAIT_REPORT:
            return "session:AWAIT_REPORT";

        case handoffPrepare::PERSIST_REPORT:
            return "session:PERSIST_REPORT";

        case handoffPrepare::SETTLE:
            return "session:SETTLE";

        default:
            return StateMachine::describeState(value);
    }
}

bool HandoffPrepareExecution::settled() const
{
    return settled_;
}

void HandoffPrepareExecution::persistReport(const std::string& reportText)
{
    persistOwner_ = correlationId_ + "-handoff";

    persistence_ = store_->createHandoff(sessionId_, handoffId_, reportText,
                                          provider_, model_, persistOwner_);

    if (!persistence_.submitted())
        failureMessage_ = persistence_.failureMessage;
}

void HandoffPrepareExecution::execute()
{
    switch (state)
    {
        case handoffPrepare::RESOLVE:
        {
            store_ = owner_->tryAcquireStore();

            if (store_ == nullptr)
            {
                failureMessage_ = "the session store is not available";
                state = handoffPrepare::SETTLE;
                return;
            }

            if (requestReport_)
            {
                // Request the continuity report through the existing inference
                // capability. Automatic agentic dispatch is not a prerequisite;
                // the capture settles from whatever context the inference work
                // runs in.
                capture_ = std::make_shared<HandoffReportCapture>();

                protocol::InvocationRequest reportRequest;

                reportRequest.operation = "inference.chat";

                protocol::Value arguments = protocol::Value::object();

                arguments.setMember("prompt", protocol::Value::text(
                    "Produce a continuity report for this session: summarize the mission "
                    "objectives, completed work, outstanding work, unresolved tool-call "
                    "relationships, important decisions and the current direction. The report "
                    "will replace your inference context; the session's durable state is "
                    "retained unchanged."));
                arguments.setMember("sessionId", protocol::Value::text(sessionId_));

                reportRequest.arguments = std::move(arguments);
                reportRequest.correlationId = correlationId_ + "-report";
                reportRequest.emitter = capture_.get();

                protocol::InvocationOutcome reportOutcome;
                protocol::ProtocolError reportError;

                const bool invoked =
                    owner_->registry()->invoke(reportRequest, reportOutcome, reportError);

                if (!invoked || (!reportOutcome.deferred && !reportOutcome.succeeded))
                {
                    failureMessage_ = reportError.describe();
                    state = handoffPrepare::SETTLE;
                    return;
                }

                state = handoffPrepare::AWAIT_REPORT;
            }
            else
            {
                persistReport(report_);

                state = persistence_.submitted() ? handoffPrepare::AWAIT_PERSIST
                                                : handoffPrepare::SETTLE;
            }
        }

        break;

        case handoffPrepare::AWAIT_PERSIST:
        {
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the handoff persistence did not complete within this "
                                  "execution's own bound";
                state = handoffPrepare::SETTLE;
                return;
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(persistOwner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded ||
                persistence_.outcome == nullptr || !persistence_.outcome->succeeded)
            {
                failureMessage_ = persistence_.outcome != nullptr && !persistence_.outcome->message.empty()
                                      ? persistence_.outcome->message : record.message;
                state = handoffPrepare::SETTLE;
                return;
            }

            state = handoffPrepare::SETTLE;
        }

        break;

        case handoffPrepare::AWAIT_REPORT:
        {
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the requested continuity report did not settle within this "
                                  "execution's own bound";
                state = handoffPrepare::SETTLE;
                return;
            }

            if (!capture_->ready())
                return;

            if (!capture_->succeeded())
            {
                failureMessage_ = capture_->errorMessage();
                state = handoffPrepare::SETTLE;
                return;
            }

            state = handoffPrepare::PERSIST_REPORT;
        }

        break;

        case handoffPrepare::PERSIST_REPORT:
        {
            persistReport(capture_->text());

            state = persistence_.submitted() ? handoffPrepare::AWAIT_PERSIST
                                            : handoffPrepare::SETTLE;
        }

        break;

        case handoffPrepare::SETTLE:
        {
            settled_ = true;

            if (emitter_ != nullptr && !correlationId_.empty())
            {
                protocol::InvocationOutcome outcome;

                if (failureMessage_.empty() && persistence_.outcome != nullptr &&
                    persistence_.outcome->succeeded)
                {
                    outcome.succeeded = true;
                    outcome.resultType = "session_handoff";

                    protocol::Value value = handoffValue(persistence_.outcome->handoff);

                    value.setMember("created", protocol::Value::boolean(persistence_.outcome->created));
                    value.setMember("requestedReport", protocol::Value::boolean(requestReport_));

                    outcome.result = std::move(value);
                }
                else
                {
                    outcome.succeeded = false;

                    outcome.error.failure = protocol::ProtocolFailure::Internal;
                    outcome.error.message = failureMessage_;
                    outcome.error.executed = false;
                    outcome.error.retryable = false;
                }

                emitter_->settle(correlationId_, outcome);
            }

            owner_->recordExecutionSettled();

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

// ---------------------------------------------------------------------------
// HandoffActivationExecution
// ---------------------------------------------------------------------------

HandoffActivationExecution::HandoffActivationExecution(StateMachineList& machines,
                                                        NativeSessionCapability* owner,
                                                        std::string sessionId,
                                                        std::string handoffId,
                                                        context::ContextBudget budget,
                                                        std::string correlationId,
                                                        protocol::InvocationEmitter* emitter)
    : machines_(machines),
      owner_(owner),
      sessionId_(std::move(sessionId)),
      handoffId_(std::move(handoffId)),
      budget_(budget),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      startedAt_(std::chrono::steady_clock::now())
{
    state = handoffActivate::SUBMIT;
}

HandoffActivationExecution::~HandoffActivationExecution() = default;

std::string HandoffActivationExecution::implementationName() const
{
    return "handoff-activate";
}

std::string HandoffActivationExecution::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case handoffActivate::SUBMIT:
            return "session:SUBMIT";

        case handoffActivate::AWAIT:
            return "session:AWAIT";

        case handoffActivate::REQUEST:
            return "session:REQUEST";

        case handoffActivate::SETTLE:
            return "session:SETTLE";

        default:
            return StateMachine::describeState(value);
    }
}

bool HandoffActivationExecution::settled() const
{
    return settled_;
}

void HandoffActivationExecution::execute()
{
    switch (state)
    {
        case handoffActivate::SUBMIT:
        {
            store_ = owner_->tryAcquireStore();

            if (store_ == nullptr)
            {
                failureMessage_ = "the session store is not available";
                state = handoffActivate::SETTLE;
                return;
            }

            // The activation marks the durable handoff record. Session identity,
            // complete authoritative history, TODOs, evidence and execution
            // records are untouched by it.
            activationOwner_ = correlationId_ + "-activate";

            activation_ = store_->activateHandoff(handoffId_, handoffId_, activationOwner_);

            state = activation_.submitted() ? handoffActivate::AWAIT
                                            : handoffActivate::SETTLE;
        }

        break;

        case handoffActivate::AWAIT:
        {
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the handoff activation did not complete within this "
                                  "execution's own bound";
                state = handoffActivate::SETTLE;
                return;
            }

            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor(activationOwner_, record))
                return;

            if (record.status != database::OperationStatus::Succeeded ||
                activation_.outcome == nullptr || !activation_.outcome->succeeded)
            {
                failureMessage_ = activation_.outcome != nullptr && !activation_.outcome->message.empty()
                                      ? activation_.outcome->message : record.message;
                state = handoffActivate::SETTLE;
                return;
            }

            state = handoffActivate::REQUEST;
        }

        break;

        case handoffActivate::REQUEST:
        {
            // Request the handoff-rooted context construction. It settles the
            // correlated response when it completes, at a safe inference request
            // boundary; an in-flight request keeps its original context.
            const bool requested = owner_->contextManager()->requestConstruction(
                sessionId_, budget_, true, emitter_, correlationId_, handoffId_);

            if (!requested)
            {
                failureMessage_ = "the handoff-rooted context construction could not be requested";
                state = handoffActivate::SETTLE;
                return;
            }

            // This execution's own obligations are settled; the correlated
            // response arrives later from the construction execution.
            owner_->recordExecutionSettled();
            settled_ = true;

            state = system::FINISHED;
        }

        break;

        case handoffActivate::SETTLE:
        {
            settled_ = true;

            if (emitter_ != nullptr && !correlationId_.empty())
            {
                protocol::InvocationOutcome outcome;

                outcome.succeeded = false;

                outcome.error.failure = protocol::ProtocolFailure::Internal;
                outcome.error.message = failureMessage_;
                outcome.error.executed = false;
                outcome.error.retryable = false;

                emitter_->settle(correlationId_, outcome);
            }

            owner_->recordExecutionSettled();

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

// ---------------------------------------------------------------------------
// NativeSessionCapability
// ---------------------------------------------------------------------------

NativeSessionCapability::NativeSessionCapability(StateMachineList& machines,
                                                session::SessionReadinessStore& storeReadiness,
                                                std::string scopeName,
                                                session::NowTracker* nowTracker,
                                                context::ContextManager* contextManager,
                                                protocol::CapabilityRegistry* capabilityRegistry,
                                                ThreadedRegistry* workers,
                                                inference::InferenceProviderRegistry* providers,
                                                configuration::ConfigurationStore* configurationStore,
                                                connection::ProviderConnectionSettings connectionSettings,
                                                projects::WorkspaceResolver* workspaceResolver,
                                                projects::ProjectRegistry* projectRegistry,
                                                commander::MissionCommanderRegistry* commanders,
                                                std::function<void(const protocol::Value&)> missionNotifier)
    : machines_(machines),
      storeReadiness_(storeReadiness),
      scopeName_(std::move(scopeName)),
      nowTracker_(nowTracker),
      contextManager_(contextManager),
      capabilityRegistry_(capabilityRegistry),
      workers_(workers),
      providers_(providers),
      configurationStore_(configurationStore),
      connectionSettings_(std::move(connectionSettings)),
      workspaceResolver_(workspaceResolver),
      projectRegistry_(projectRegistry),
      commanders_(commanders),
      missionNotifier_(std::move(missionNotifier)),
      repetitionGuard_(std::make_unique<workers::ToolRepetitionGuard>(commanders))
{
}

NativeSessionCapability::~NativeSessionCapability() = default;

// Mission 13.3: commit the session's reasoning budget setting through the
// existing persistence boundary. A repeated write replaces the stored value,
// so the operator's last selection is what reconnecting and restarting the
// engine restore. Returns whether the persistence submission was accepted;
// a refusal is reported with its real reason and is never accommodated.
bool NativeSessionCapability::persistReasoningBudget(const std::string& sessionId,
                                                     std::int64_t tokens)
{
    std::shared_ptr<session::SessionStore> store = tryAcquireStore();

    if (store == nullptr)
        return false;

    const std::string owner = "session-reasoning-budget-set-" + sessionId + "-"
                            + std::to_string(++persistSubmitCount_);

    const auto submitted = store->setSessionMetadata(sessionId, reasoningBudgetMetadataKey,
                                                    std::to_string(tokens), owner);

    return submitted.submitted();
}

void NativeSessionCapability::setResolvedWorkspace(protocol::Value& value,
                                                  const std::string& sessionId) const
{
    if (workspaceResolver_ == nullptr)
        return;

    const projects::WorkspaceResolution resolution = workspaceResolver_->resolve(sessionId);

    if (resolution.resolved)
    {
        value.setMember("projectId", protocol::Value::text(resolution.projectId));
        value.setMember("workspaceRoot", protocol::Value::text(resolution.workspaceRoot));
        value.setMember("projectName", protocol::Value::text(resolution.projectName));
    }
}


std::shared_ptr<agent::AgentLoop> NativeSessionCapability::ensureAgentLoop(const std::string& sessionId)
{
    std::lock_guard<std::mutex> lock(loopsMutex_);

    const auto found = agentLoops_.find(sessionId);

    if (found != agentLoops_.end())
    {
        std::shared_ptr<agent::AgentLoop> existing = found->second.lock();
        if (existing != nullptr)
            return existing;
    }

    std::shared_ptr<session::SessionStore> store = tryAcquireStore();

    if (store == nullptr || sessionId.empty() || workers_ == nullptr)
        return nullptr;

    // The session's outgoing inference queue is established with its loop;
    // the loop is admitted for independent execution through the threaded
    // registry. Its initialization function is the instance's own entry point.
    auto queue = std::make_shared<queue::OutgoingInferenceQueue>();
    agentQueues_[sessionId] = queue;

    agent::AgentLoopSettings settings;

    // The one authoritative deadline policy this session's loop takes from. No
    // bound is derived here.
    settings.deadlinePolicy = deadlinePolicy_;
    std::shared_ptr<agent::AgentLoop> loop = std::make_shared<agent::AgentLoop>(
        *workers_, settings, sessionId, store, capabilityRegistry_, queue.get(), nowTracker_,
        contextManager_, workspaceResolver_);

    // The repetition admission guard: the loop hands it to the tool workers it
    // dispatches, covering native and remotely supplied capabilities at their
    // common admission boundary. The loop itself contains no repetition
    // detection logic.
    loop->setToolRepetitionGuard(repetitionGuard_.get());
    // The session's persisted Repetition lookback setting is restored onto
    // the guard through the existing persistence boundary; the load never
    // blocks establishment.
    restoreRepetitionLookback(sessionId);

    workers_->registerThread("agent-loop-" + sessionId, loop);

    // The Mission Commander for this session: an independent registered state
    // machine evaluating and establishing continuation obligations. It is
    // admitted for independent execution alongside the loop, observes the
    // session's task records through the existing committed-change
    // notification infrastructure, and is published for the model-facing
    // mission capability.
    auto commander = std::make_shared<commander::MissionCommander>(
        sessionId, store, commander::MissionCommanderSettings(), loop, queue.get(),
        nowTracker_, store != nullptr ? store->changeNotifications() : nullptr,
        missionNotifier_);

    workers_->registerThread("mission-commander-" + sessionId, commander);

    // The independent execution deadline monitor for this session: it measures
    // the dispatched invocations against the same authoritative policy, requests
    // cancellation through the responsible execution subsystem on expiry and
    // reports an unresolved cancellation or settlement failure to this session's
    // commander. It is admitted for independent execution alongside the loop and
    // never executes anything itself.
    auto monitor = std::make_shared<execution::ExecutionDeadlineMonitor>(
        sessionId, store, deadlinePolicy_,
          [this, sessionId](const std::string& invocationId, std::string& report) {
              std::shared_ptr<agent::AgentLoop> loop = tryAgentLoop(sessionId);

              if (loop == nullptr)
              {
                  report = "the session's agent loop is unavailable";
                  return false;
              }

              return loop->cancelInvocation(invocationId, report);
          },
          [this, sessionId](const protocol::Value& occurrence) {
              std::shared_ptr<commander::MissionCommander> commander =
                  tryCommander(sessionId);

              if (commander == nullptr)
                  return;

              commander->reportExecutionFailure(occurrence);
          },
          // Execution lifecycle recovery: an unrecoverable invocation reaches a
          // truthful terminal settlement through the ordinary persistence boundary,
          // so it stops gating inference scheduling. No supervisory gate is
          // bypassed; once the invocation is settled, the existing delivery
          // mechanism carries corrective instructions normally.
          [this, sessionId](const std::string& invocationId,
                            const std::string& disposition,
                            const std::string& content, std::string& report) {
              std::shared_ptr<agent::AgentLoop> loop = tryAgentLoop(sessionId);

              if (loop == nullptr)
              {
                  report = "the session's agent loop is unavailable";
                  return false;
              }

              return loop->settleOrphanedInvocation(invocationId, disposition,
                                                   content, report);
          });

    workers_->registerThread("execution-deadline-monitor-" + sessionId, monitor);

    deadlineMonitors_[sessionId] = monitor;

    commandersBySession_[sessionId] = commander;

    if (commanders_ != nullptr)
        commanders_->publish(sessionId, commander);

    // The connection's own bounds load through the existing engine
    // configuration infrastructure. An unpublished configuration keeps the
    // documented defaults; a malformed section is reported, never accommodated.
    connection::ProviderConnectionSettings connectionBounds = connectionSettings_;

    const auto engineConfiguration = configurationStore_ != nullptr
        ? configurationStore_->tryAcquireEngine()
        : nullptr;

    if (engineConfiguration != nullptr)
    {
        connection::ProviderConnectionSettings configured;
        std::string message;

        if (connection::ProviderConnectionSettings::loadFromConfiguration(*engineConfiguration, configured, message))
            connectionBounds = configured;
        else
            connectionBoundsMessage_ = message;
    }

    // Each session's provider connection is admitted for independent execution
    // alongside its loop: it consumes that session's outgoing inference queue
    // through the production provider interface. When the engine has not
    // established the provider registry and configuration, the session simply
    // has no inference delivery; the loop reports its waiting truthfully.
    if (providers_ != nullptr && configurationStore_ != nullptr)
    {
        auto providerConnection = std::make_shared<connection::ProviderConnection>(
            connectionBounds, sessionId, queue.get(), *providers_, configurationStore_,
            capabilityRegistry_, store, nowTracker_, commanders_);

        workers_->registerThread("provider-connection-" + sessionId, providerConnection);
        providerConnections_[sessionId] = providerConnection;
    }

    // Mission 13.3: the session's persisted reasoning budget setting is
    // restored when its loop is established — switching sessions, reconnecting
    // and restarting the engine all reconstruct from the authoritative store.
    // Absence stays absence (Auto); an off-ladder value is reported and not
    // applied. The load is asynchronous through the existing persistence
    // boundary and never blocks establishment.
    restoreReasoningBudget(sessionId, loop);
    agentLoops_[sessionId] = loop;
    return loop;
}
std::shared_ptr<agent::AgentLoop> NativeSessionCapability::tryAgentLoop(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(loopsMutex_);
    const auto found = agentLoops_.find(sessionId);
    return found == agentLoops_.end() ? nullptr : found->second.lock();
}

std::shared_ptr<commander::MissionCommander> NativeSessionCapability::tryCommander(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(loopsMutex_);

    const auto found = commandersBySession_.find(sessionId);

    return found == commandersBySession_.end() ? nullptr : found->second.lock();
}

void NativeSessionCapability::setExecutionDeadlinePolicy(const execution::DeadlinePolicy& policy)
{
    deadlinePolicy_ = policy;
}


const protocol::CapabilityDeclaration& NativeSessionCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = sessionNamespace;
        declaration.description =
            "Native session persistence and context management. Sessions carry information "
            "independent of any inference request, model, provider or process lifetime. The "
            "inference context is a disposable working projection of durable session records; "
            "reconstruction never rewrites history. The model is already executing within an "
            "established session: operations that act on the current session target it by "
            "default, with the originating session identity supplied authoritatively by the "
            "engine, so the model need not supply a session identifier. An explicit sessionId "
            "supports intentional cross-session operations. session.create establishes a "
            "separate, independent session; session.rename changes the title of the existing "
            "session; TODO creation, updates and retrieval default to the session the model "
            "executes in.";
        declaration.origin = sessionHostingOrigin;

        declaration.operations.push_back(operation(
            "create",
            "Create a new, separate and independent session with a stable identity. This "
            "establishes a session distinct from the one you are executing in; it never "
            "targets the current session. Repeating creation with the same identity reports "
            "the existing session.",
            "session_created",
            {
                parameter("sessionId", "string", "A stable session identity. Generated when empty.", false, false),
                parameter("projectScope", "string", "The registered project identity the session belongs to. Empty leaves the session unassociated; a supplied identity must name a registered project.", false, false),
                parameter("title", "string", "A human-readable session title.", false, false),
                parameter("mission", "string", "The mission instruction carried by the session.", false, false)
            }));
        declaration.operations.push_back(operation(
            "rename",
            "Change the title of the existing session. The rename defaults to the session the "
            "model executes in and never creates another session; an explicit sessionId renames "
            "another session intentionally. Session history, TODOs, evidence and execution "
            "records are untouched.",
            "session_renamed",
            {
                parameter("sessionId", "string", "The session to rename. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session rename.", false, false),
                parameter("title", "string", "The new human-readable session title.", true)
            }));

        declaration.operations.push_back(operation(
            "agent.status", "Inspect the native agent loop state.", "agent_status",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));
        declaration.operations.push_back(operation(
            "agent.pause", "Pause automatic model delivery.", "agent_pause",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));
        declaration.operations.push_back(operation(
            "agent.resume", "Resume normal automatic progression.", "agent_resume",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));
        declaration.operations.push_back(operation(
            "agent.stop", "Stop the native agent loop for this session.", "agent_stop",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));
        declaration.operations.push_back(operation(
            "agent.cancel", "Request cancellation of affected running work.", "agent_cancel",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));
        declaration.operations.push_back(operation(
            "agent.cancel_invocation", "Terminate the execution behind one outstanding tool invocation through the responsible execution subsystem. It reports what actually happened: an identity this engine does not hold, or an invocation whose command is not executing, is refused rather than reported as terminated.",
            "agent_cancel_invocation",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("invocationId", "string", "The outstanding tool invocation to terminate.", true) }));
        declaration.operations.push_back(operation(
            "agent.submit", "Submit a user message.", "agent_submit",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("content", "string", "The user message.", true),
              parameter("provider", "string", "A configured provider entry id.", false),
              parameter("model", "string", "A model override.", false) }));
        declaration.operations.push_back(operation(
            "agent.pending.send", "Send one pending tool result with operator intervention.", "agent_pending_send",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("invocationId", "string", "The pending tool invocation identity.", true) }));
        declaration.operations.push_back(operation(
            "agent.pending.withhold", "Keep one pending tool result without delivery.", "agent_pending_withhold",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("invocationId", "string", "The pending tool invocation identity.", true) }));
        declaration.operations.push_back(operation(
            "agent.pending.delete", "Delete the pending delivery obligation without erasing history.", "agent_pending_delete",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("invocationId", "string", "The pending tool invocation identity.", true) }));
        declaration.operations.push_back(operation(
            "agent.pending.delete_all", "Delete every pending tool-result delivery obligation without erasing history.", "agent_pending_delete_all",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "agent.auto_continue", "Read or set the session's Auto-continue setting. The setting is owned by the engine session, persisted across interface reloads and engine restarts, independently configurable for each session, and applied without an engine restart. Its absence reports the current setting; its presence sets it.",
            "agent_auto_continue",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("enabled", "boolean", "Set the setting when present.", false) }));
        declaration.operations.push_back(operation(
            "agent.repetition_lookback", "Read or set the session's Repetition lookback setting: how many of the session's most recent actual tool executions the repetition guard considers. The setting is owned by the engine session, persisted across interface reloads and engine restarts, independently configurable for each session, and applied without an engine restart. Default 20; minimum 3. Its absence reports the current setting; its presence sets it.",
            "agent_repetition_lookback",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("lookback", "integer", "Set the setting when present.", false) }));


        declaration.operations.push_back(operation(
            "agent.reasoning_budget", "Read or set the session's reasoning budget setting. The setting is owned by the engine session, persisted across interface reloads and engine restarts, independently configurable for each session, and applied without an engine restart on the next inference request. Its absence reports the current setting; its presence sets it.",
            "agent_reasoning_budget",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
              parameter("tokens", "integer", "Set the setting when present.", false) }));
        declaration.operations.push_back(operation(
            "agent.continue", "Request continuation explicitly: the Mission Commander establishes the continuation obligation through the authoritative boundary without fabricating user authorship.",
            "agent_continue",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "list", "Discover the sessions this engine has persisted.", "session_list", {}));

        declaration.operations.push_back(operation(
            "get", "Inspect one session's current state and committed record counts.",
            "session_state",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "history", "Retrieve the committed history of a session. Context filtering never "
                       "deletes authoritative records; the full history remains available.",
            "session_history",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("afterSeq", "integer", "Only records after this sequence.", false, false),
                parameter("kind", "string", "Only records of this kind.", false, false),
                parameter("offset", "integer", "Start this window at this position of the committed history.", false, false),
                parameter("limit", "integer", "Records one window asks the store for.", false, false)
            }));
        declaration.operations.push_back(operation(
            "now", "Observe NOW information for a session: requests currently being assembled, "
                   "their evolving thinking, response text, tool calls and reported progress. "
                   "NOW is runtime observation, not durable authority.",
            "session_now",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "context", "Inspect the active and candidate context projections of a session: "
                       "revision, estimated consumption, headroom, excluded categories and the "
                       "last optimization decision.",
            "session_context",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "rebuild", "Reconstruct a working context from authoritative records under the "
                       "effective budget. This is routine operation, not exceptional recovery.",
            "session_context_build",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("budgetTokens", "integer", "The operator-configured context budget.", false, false),
                parameter("capacityTokens", "integer", "The provider/model physical capacity.", false, false),
                parameter("reserveTokens", "integer", "The reserved generation budget.", false, false),
                parameter("promote", "boolean", "Promote the constructed context at a safe boundary.",
                          false, true, protocol::Value::boolean(false))
            }));

        declaration.operations.push_back(operation(
            "promote", "Promote the candidate context at a safe inference request boundary after "
                       "its reconciliation with committed information.",
            "session_promotion",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "optimize", "Evaluate whether replacing the active context is economically "
                       "advantageous. Inputs and reasoning are exposed; estimates are "
                       "distinguished from measured information.",
            "session_optimization",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        declaration.operations.push_back(operation(
            "handoff.prepare", "Prepare a session-preserving handoff from a supplied report, or "
                               "request a continuity report through the existing inference "
                               "capability. The durable session state is retained unchanged.",
            "session_handoff",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("handoffId", "string", "A stable handoff identity. Generated when empty.", false, false),
                parameter("report", "string", "The supplied continuity report.", false, false),
                parameter("provider", "string", "The provider selection for the replacement context.", false, false),
                parameter("model", "string", "The model selection for the replacement context.", false, false),
                parameter("requestReport", "boolean", "Request the report through inference instead.",
                          false, true, protocol::Value::boolean(false))
            }));

        declaration.operations.push_back(operation(
            "handoff.activate", "Activate a prepared handoff: the inference-layer projection is "
                                "replaced while session identity, history, TODOs, evidence and "
                                "execution records are retained. Provider or model may change at "
                                "this boundary.",
            "session_handoff_activation",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("handoffId", "string", "The prepared handoff identity.", true),
                parameter("budgetTokens", "integer", "The operator-configured context budget.", false, false),
                parameter("capacityTokens", "integer", "The provider/model physical capacity.", false, false),
                parameter("reserveTokens", "integer", "The reserved generation budget.", false, false)
            }));

        declaration.operations.push_back(operation(
            "todo.add", "Add a session-scoped TODO. The TODO belongs to the session you are "
                        "executing in by default; the originating session identity is supplied "
                        "authoritatively by the engine. An explicit sessionId targets another "
                        "session intentionally.", "session_todo",
            {
                parameter("sessionId", "string", "The target session. The TODO belongs to the session you are executing in by default; supply an explicit identity only for an intentional cross-session TODO.", false, false),
                parameter("todoId", "string", "A stable TODO identity. Generated when empty.", false, false),
                parameter("title", "string", "The TODO title.", true),
                parameter("details", "string", "The TODO details.", false, false)
            }));

        declaration.operations.push_back(operation(
            "todo.list", "List the TODOs of the session you are executing in by default; an "
                        "explicit sessionId lists another session's TODOs intentionally.", "session_todo_list",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session TODO.", false, false) }));

        declaration.operations.push_back(operation(
            "todo.update", "Update a session TODO's status. The TODO defaults to the session "
                        "you are executing in; an explicit sessionId updates another session's "
                        "TODO intentionally.", "session_todo",
            {
                parameter("sessionId", "string", "The target session. The TODO defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session TODO.", false, false),
                parameter("todoId", "string", "The TODO identity.", true),
                parameter("status", "string", "The new status.", true)
            }));

        declaration.operations.push_back(operation(
            "execution.record", "Record one execution attempt against a session. This is the "
                                "foundation for repetition evidence: repeated equivalent "
                                "operations against unchanged conditions are identifiable.",
            "session_execution",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("operation", "string", "The operation performed.", true),
                parameter("invocationId", "string", "The invocation identity, when one exists.", false, false),
                parameter("conditionFingerprint", "string", "The fingerprint of the relevant conditions.", false, false),
                parameter("resultFingerprint", "string", "The fingerprint of the result.", false, false),
                parameter("outcome", "string", "The truthful recorded outcome.", false, false)
            }));

        declaration.operations.push_back(operation(
            "repetition", "Identify repeated equivalent operations against unchanged recorded "
                          "conditions and compare their results. The objective is detecting "
                          "absence of progress, not counting identical commands.",
            "session_repetition",
            {
                parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false),
                parameter("operation", "string", "The operation to examine.", true),
                parameter("minRun", "integer", "The minimum run length reported.", false, true,
                          protocol::Value::integer(2))
            }));

        declaration.operations.push_back(operation(
            "handoffs.list", "List a session's handoff history with lifecycle status.",
            "session_handoff_list",
            { parameter("sessionId", "string", "The target session. Defaults to the session you are executing in; supply an explicit identity only for an intentional cross-session operation.", false, false) }));

        return declaration;
    }();

    return declared;
}


// Mission 13.3: restore the session's persisted reasoning budget setting
// onto its loop. The load goes through the existing persistence boundary and
// never blocks establishment; the loop observes the completion on its own
// opportunities. Absence stays absence (Auto); an off-ladder value is
// reported and never applied. An operator setting applied while the load is
// in flight is never overwritten by the persisted value.
void NativeSessionCapability::restoreReasoningBudget(const std::string& sessionId,
                                                     std::shared_ptr<agent::AgentLoop> loop)
{
    std::shared_ptr<session::SessionStore> store = tryAcquireStore();

    if (store == nullptr)
        return;

    auto outcomeHolder = std::make_shared<std::shared_ptr<session::SessionMetadataOutcome>>();
    const std::string owner = "session-reasoning-budget-" + sessionId + "-"
                             + std::to_string(++restoreSubmitCount_);

    // An ordinary independently registered execution over the existing
    // persistence boundary. It submits the load once under its own owner,
    // observes its completion and applies the persisted value; it never blocks
    // establishment and never overwrites an operator setting applied while the
    // load was in flight.
    machines_.create<SessionOperationExecution>(
        machines_, store, owner, owner, nullptr, "session_reasoning_budget",
        [store, sessionId, owner, outcomeHolder](std::string& failureMessage) -> bool
        {
            const auto submitted = store->getSessionMetadata(
                sessionId, reasoningBudgetMetadataKey, owner);

            if (!submitted.submitted())
            {
                failureMessage = submitted.failureMessage;
                return false;
            }

            *outcomeHolder = submitted.outcome;

            return true;
        },
        [sessionId, loop, outcomeHolder]() -> protocol::Value
        {
            protocol::Value value = protocol::Value::object();

            const session::SessionMetadataOutcome& outcome = **outcomeHolder;

            // Absence stays absence: Auto. An off-ladder value is reported
            // and never applied; it is never coerced or substituted.
            if (!outcome.found)
                return value;

            const std::optional<std::int64_t> stored = parseStoredInteger(outcome.value);
            const std::optional<std::int64_t> rung =
                stored.has_value() ? provider::normalizeReasoningBudgetTokens(*stored)
                                   : std::nullopt;

            if (!rung.has_value())
            {
                value.setMember("sessionId", protocol::Value::text(sessionId));
                value.setMember("restored", protocol::Value::boolean(false));
                value.setMember("reason", protocol::Value::text(
                    "the persisted reasoning budget is not one of the established ladder rungs"));
                return value;
            }

            std::string refusalMessage;

            if (!loop->setReasoningBudgetTokens(*rung, refusalMessage))
            {
                value.setMember("sessionId", protocol::Value::text(sessionId));
                value.setMember("restored", protocol::Value::boolean(false));
                value.setMember("reason", protocol::Value::text(refusalMessage));
                return value;
            }

            value.setMember("sessionId", protocol::Value::text(sessionId));
            value.setMember("restored", protocol::Value::boolean(true));
            value.setMember("reasoningBudgetTokens", protocol::Value::integer(*rung));

            return value;
        });
}

void NativeSessionCapability::restoreRepetitionLookback(const std::string& sessionId)
{
    std::shared_ptr<session::SessionStore> store = tryAcquireStore();

    if (store == nullptr)
        return;

    auto outcomeHolder = std::make_shared<std::shared_ptr<session::SessionMetadataOutcome>>();
    const std::string owner = "session-repetition-lookback-" + sessionId + "-"
                             + std::to_string(++restoreSubmitCount_);

    // An ordinary independently registered execution over the existing
    // persistence boundary: it submits the load once under its own owner,
    // observes its completion and applies the resolved persisted value to the
    // guard. It never blocks establishment, and a setting already held for the
    // session — an operator setting or an authoritative observation — is never
    // overwritten by the in-flight load.
    machines_.create<SessionOperationExecution>(
        machines_, store, owner, owner, nullptr, "session_repetition_lookback",
        [store, sessionId, owner, outcomeHolder](std::string& failureMessage) -> bool
        {
            const auto submitted = store->getSessionMetadata(
                sessionId, session::repetitionLookbackMetadataKey, owner);

            if (!submitted.submitted())
            {
                failureMessage = submitted.failureMessage;
                return false;
            }

            *outcomeHolder = submitted.outcome;

            return true;
        },
        [sessionId, this, outcomeHolder]() -> protocol::Value
        {
            const session::SessionMetadataOutcome& outcome = **outcomeHolder;

            // Absence stays the default; text that is not a whole number stays
            // the default and is never repaired; a value below the minimum is
            // raised to the minimum.
            const std::int64_t resolved =
                session::resolveRepetitionLookback(outcome.value, outcome.found);

            if (!repetitionGuard_->holdsLookback(sessionId))
                repetitionGuard_->rememberLookback(sessionId, resolved, outcome.found);

            protocol::Value value = protocol::Value::object();

            value.setMember("sessionId", protocol::Value::text(sessionId));
            value.setMember("restored", protocol::Value::boolean(true));
            value.setMember("repetitionLookback",
                protocol::Value::integer(repetitionGuard_->lookback(sessionId)));

            return value;
        });
}

std::shared_ptr<session::SessionStore> NativeSessionCapability::tryAcquireStore() const
{
    return storeReadiness_.tryAcquire(scopeName_);
}

protocol::CapabilityRegistry* NativeSessionCapability::registry() const
{
    return capabilityRegistry_;
}

context::ContextManager* NativeSessionCapability::contextManager() const
{
    return contextManager_;
}

session::NowTracker* NativeSessionCapability::nowTracker() const
{
    return nowTracker_;
}

std::size_t NativeSessionCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeSessionCapability::spawnedExecutionCount() const
{
    return spawnedExecutionCount_;
}

std::size_t NativeSessionCapability::refusedExecutionCount() const
{
    return refusedExecutionCount_;
}

std::size_t NativeSessionCapability::deferredRefusalCount() const
{
    return deferredRefusalCount_;
}

void NativeSessionCapability::recordExecutionSettled()
{
    if (inFlight_ > 0)
        --inFlight_;
}

protocol::InvocationOutcome NativeSessionCapability::refuse(protocol::ProtocolError& error,
                                                            protocol::ProtocolFailure kind,
                                                            const std::string& message,
                                                            bool executed, bool retryable)
{
    error.failure = kind;
    error.message = message;
    error.executed = executed;
    error.retryable = retryable;

    protocol::InvocationOutcome outcome;

    outcome.succeeded = false;
    outcome.error = error;

    return outcome;
}

protocol::InvocationOutcome NativeSessionCapability::invoke(const protocol::InvocationRequest& request,
                                                             protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    const std::string suffix = request.operation.size() > std::string(sessionNamespace).size() + 1
                                ? request.operation.substr(std::string(sessionNamespace).size() + 1)
                                : std::string();
    if (suffix.rfind("agent.", 0) == 0)
    {
        std::string sessionId;
        const protocol::Value* sessionMember = request.arguments.member("sessionId");
        if (sessionMember != nullptr)
            sessionMember->asString(sessionId);
        // The originating session is the default target: an invocation from a
        // serving tool worker carries the session identity through the request,
        // authoritatively. The model need not supply it; an explicit argument
        // supports an intentional cross-session operation.
        if (sessionId.empty())
            sessionId = request.sessionId;

        if (sessionId.empty())
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session identity is required and no originating session was established",
                          false, false);
        // Observing is not initiating: the status observation reads an already
        // established loop and reports its absence. Selecting a session and
        // polling its state must not start execution.
        const bool observational = suffix == "agent.status"
            || (suffix == "agent.auto_continue"
                && request.arguments.member("enabled") == nullptr)
            || (suffix == "agent.repetition_lookback"
                && request.arguments.member("lookback") == nullptr)
            || (suffix == "agent.reasoning_budget"
                && request.arguments.member("tokens") == nullptr);

        std::shared_ptr<agent::AgentLoop> loop = observational
            ? tryAgentLoop(sessionId)
            : ensureAgentLoop(sessionId);

        if (loop == nullptr)
        {
            if (!observational)
                return refuse(error, protocol::ProtocolFailure::NotFound,
                              "the session or session store is unavailable", false, true);

            // An unestablished loop is reported as absence, never invented.
            protocol::InvocationOutcome absent;
            absent.succeeded = true;
            absent.result = protocol::Value::object();
            absent.result.setMember("sessionId", protocol::Value::text(sessionId));
            absent.result.setMember("established", protocol::Value::boolean(false));

            return absent;
        }

        protocol::InvocationOutcome outcome;
        outcome.succeeded = true;
        outcome.result = protocol::Value::object();
        outcome.result.setMember("established", protocol::Value::boolean(true));
        if (suffix == "agent.pause")
            loop->pause();
        else if (suffix == "agent.resume")
            loop->resume();
        else if (suffix == "agent.stop")
            loop->stop();
        else if (suffix == "agent.cancel")
            loop->requestCancellation();
        else if (suffix == "agent.submit")
        {
            std::string content;
            std::string provider;
            std::string model;
            const protocol::Value* contentMember = request.arguments.member("content");
            const protocol::Value* providerMember = request.arguments.member("provider");
            const protocol::Value* modelMember = request.arguments.member("model");
            if (providerMember != nullptr)
                providerMember->asString(provider);
            if (modelMember != nullptr)
                modelMember->asString(model);
            if (contentMember == nullptr || !contentMember->asString(content) || content.empty())
                return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                              "a non-empty user message is required", false, true);

            // A direction that could not be committed is reported with its real
            // reason. Acceptance is never reported for a commitment that did
            // not occur, so an accepted instruction is committed exactly once.
            std::string failureMessage;

            if (!loop->submitUserMessage(content, provider, model, failureMessage))
                return refuse(error, protocol::ProtocolFailure::Internal,
                              "the operator direction could not be committed: " + failureMessage,
                              false, true);
        }
        else if (suffix == "agent.pending.send")
        {
            std::string invocationId;
            const protocol::Value* idMember = request.arguments.member("invocationId");
            if (idMember != nullptr)
                idMember->asString(invocationId);
            loop->sendPendingResult(invocationId);
        }
        else if (suffix == "agent.pending.withhold")
        {
            std::string invocationId;
            const protocol::Value* idMember = request.arguments.member("invocationId");
            if (idMember != nullptr)
                idMember->asString(invocationId);
            loop->withholdPendingResult(invocationId);
        }
        else if (suffix == "agent.pending.delete")
        {
            std::string invocationId;
            const protocol::Value* idMember = request.arguments.member("invocationId");
            if (idMember != nullptr)
                idMember->asString(invocationId);
            loop->deletePendingResult(invocationId);
        }
        else if (suffix == "agent.pending.delete_all")
        {
            loop->deleteAllPendingResults();
        }

        else if (suffix == "agent.cancel_invocation")
        {
            std::string invocationId;
            const protocol::Value* idMember = request.arguments.member("invocationId");

            if (idMember != nullptr)
                idMember->asString(invocationId);

            if (invocationId.empty())
                return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                              "an invocation identity is required", false, false);

            std::string report;
            const bool acted = loop->cancelInvocation(invocationId, report);

            // What actually happened is reported. A refusal names its reason;
            // termination is never asserted where the subsystem did not confirm it.
            protocol::InvocationOutcome outcome;
            outcome.succeeded = acted;
            outcome.result = protocol::Value::object();
            outcome.result.setMember("sessionId", protocol::Value::text(sessionId));
            outcome.result.setMember("invocationId", protocol::Value::text(invocationId));
            outcome.result.setMember("acted", protocol::Value::boolean(acted));
            outcome.result.setMember("report", protocol::Value::text(report));

            if (!acted)
                return refuse(error, protocol::ProtocolFailure::NotFound, report,
                              false, true);

            return outcome;
        }
        else if (suffix == "agent.auto_continue")
        {
            const protocol::Value* enabledMember = request.arguments.member("enabled");

            std::shared_ptr<commander::MissionCommander> commander = tryCommander(sessionId);

            if (commander == nullptr)
            {
                // An unestablished commander is reported as absence, never
                // invented.
                protocol::InvocationOutcome absent;
                absent.succeeded = true;
                absent.result = protocol::Value::object();
                absent.result.setMember("sessionId", protocol::Value::text(sessionId));
                absent.result.setMember("established", protocol::Value::boolean(false));
                absent.result.setMember("commander", protocol::Value::boolean(false));
                return absent;
            }

            protocol::InvocationOutcome outcome;
            outcome.succeeded = true;
            outcome.result = protocol::Value::object();
            outcome.result.setMember("sessionId", protocol::Value::text(sessionId));
            outcome.result.setMember("established", protocol::Value::boolean(true));
            outcome.result.setMember("commander", protocol::Value::boolean(true));

            if (enabledMember != nullptr)
            {
                bool enabled = false;
                enabledMember->asBoolean(enabled);

                // The setting is applied immediately, without an engine
                // restart, and persisted for the session. A persistence
                // refusal is reported with its real reason.
                const bool persisted = commander->setAutoContinue(enabled);

                outcome.result.setMember("autoContinue",
                    protocol::Value::boolean(commander->autoContinue()));
                outcome.result.setMember("autoContinuePersisted",
                    protocol::Value::boolean(persisted));
            }

            outcome.result.setMember("commanderState",
                buildCommanderValue(commander->status()));

            return outcome;
        }
        else if (suffix == "agent.repetition_lookback")
        {
            const protocol::Value* lookbackMember = request.arguments.member("lookback");

            std::shared_ptr<session::SessionStore> store = tryAcquireStore();

            if (store == nullptr)
                return refuse(error, protocol::ProtocolFailure::NotFound,
                              "the session or session store is unavailable", false, true);

            protocol::InvocationOutcome outcome;
            outcome.succeeded = true;
            outcome.result = protocol::Value::object();
            outcome.result.setMember("sessionId", protocol::Value::text(sessionId));
            outcome.result.setMember("established", protocol::Value::boolean(true));
            outcome.result.setMember("loop", protocol::Value::boolean(true));

            // The setting is owned by the session: applied immediately on the
            // next admission observation, without an engine restart, and
            // persisted for the session. A value below the minimum is refused
            // with its reason, never coerced and never substituted. A
            // persistence refusal is reported with its real reason and the
            // prior setting stands.
            bool persisted = repetitionGuard_->lookbackPersisted(sessionId);

            if (lookbackMember != nullptr)
            {
                std::int64_t value = 0;

                if (!lookbackMember->isInteger() || !lookbackMember->asInteger(value))
                    return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                                  "the repetition lookback must be a whole number", false, true);

                if (value < session::minimumRepetitionLookback)
                    return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                                  "the repetition lookback must be at least "
                                  + std::to_string(session::minimumRepetitionLookback)
                                  + " actual tool executions", false, true);

                const std::string owner = "session-repetition-lookback-set-" + sessionId + "-"
                                          + std::to_string(++persistSubmitCount_);

                persisted = store->setSessionMetadata(sessionId,
                                                     session::repetitionLookbackMetadataKey,
                                                     std::to_string(value), owner).submitted();

                if (persisted)
                    repetitionGuard_->rememberLookback(sessionId, value, true);
                else
                    outcome.result.setMember("reason", protocol::Value::text(
                        "the repetition lookback could not be persisted; the prior setting stands"));
            }

            // The setting as the engine now holds it, reported as-is.
            outcome.result.setMember("repetitionLookback",
                protocol::Value::integer(repetitionGuard_->lookback(sessionId)));
            outcome.result.setMember("repetitionLookbackPersisted",
                protocol::Value::boolean(persisted));

            return outcome;
        }
        else if (suffix == "agent.reasoning_budget")
        {
            const protocol::Value* tokensMember = request.arguments.member("tokens");

            // The setting is owned by the loop's session: applied immediately
            // on the next arranged request, without an engine restart, and
            // persisted for the session. The value is validated against the
            // established ladder; an off-ladder value is refused with its
            // reason, never coerced and never substituted. A persistence
            // refusal is reported with its real reason.
            protocol::InvocationOutcome outcome;
            outcome.succeeded = true;
            outcome.result = protocol::Value::object();
            outcome.result.setMember("sessionId", protocol::Value::text(sessionId));
            outcome.result.setMember("established", protocol::Value::boolean(true));
            outcome.result.setMember("loop", protocol::Value::boolean(true));

            std::optional<std::int64_t> requested;

            if (tokensMember != nullptr)
            {
                std::int64_t tokens = 0;
                tokensMember->asInteger(tokens);
                requested = tokens;
            }

            if (requested.has_value())
            {
                std::string refusalMessage;

                if (!loop->setReasoningBudgetTokens(*requested, refusalMessage))
                {
                    // The refusal names what is wrong. The setting is not
                    // applied, not persisted, and never substituted.
                    outcome.result.setMember("reasoningBudgetTokens",
                        reasoningBudgetValue(loop->reasoningBudgetTokens()));
                    outcome.result.setMember("reasoningBudgetPersisted",
                        protocol::Value::boolean(false));
                    outcome.result.setMember("refused", protocol::Value::boolean(true));
                    outcome.result.setMember("reason", protocol::Value::text(refusalMessage));
                    return outcome;
                }

                const bool persisted = persistReasoningBudget(sessionId, *requested);

                outcome.result.setMember("reasoningBudgetTokens",
                    protocol::Value::integer(*requested));
                outcome.result.setMember("reasoningBudgetPersisted",
                    protocol::Value::boolean(persisted));
            }

            // The setting as the engine now holds it, reported as-is.
            outcome.result.setMember("reasoningBudgetTokens",
                reasoningBudgetValue(loop->reasoningBudgetTokens()));

            return outcome;
        }
        else if (suffix == "agent.continue")
        {
            std::shared_ptr<commander::MissionCommander> commander = tryCommander(sessionId);

            if (commander == nullptr)
                return refuse(error, protocol::ProtocolFailure::NotFound,
                              "the session or session store is unavailable", false, true);

            // The explicit operator continuation request is one of the three
            // distinct inputs to the one supervisory mechanism.
            commander->requestOperatorContinuation();

            protocol::InvocationOutcome outcome;
            outcome.succeeded = true;
            outcome.result = protocol::Value::object();
            outcome.result.setMember("sessionId", protocol::Value::text(sessionId));
            outcome.result.setMember("established", protocol::Value::boolean(true));
            outcome.result.setMember("commander", protocol::Value::boolean(true));
            outcome.result.setMember("commanderState",
                buildCommanderValue(commander->status()));

            return outcome;
        }
        agent::AgentStatus status = loop->status();
        outcome.result.setMember("sessionId", protocol::Value::text(status.sessionId));
        outcome.result.setMember("paused", protocol::Value::boolean(status.paused));
        outcome.result.setMember("stopped", protocol::Value::boolean(status.stopped));
        outcome.result.setMember("state", protocol::Value::text(loop->describeState(status.state)));
        outcome.result.setMember("deliveredRequestCount", protocol::Value::integer(
            static_cast<std::int64_t>(status.deliveredRequestCount)));

        protocol::Value pendingResultIds = protocol::Value::array(std::vector<protocol::Value>());
        for (const std::string& invocationId : status.pendingResultIds)
            pendingResultIds.push(protocol::Value::text(invocationId));
        outcome.result.setMember("pendingResultIds", std::move(pendingResultIds));
        outcome.result.setMember("pendingResultCount", protocol::Value::integer(
            static_cast<std::int64_t>(status.pendingResultCount)));
        protocol::Value pendingInvocationIds = protocol::Value::array(std::vector<protocol::Value>());
        for (const std::string& invocationId : status.pendingInvocationIds)
            pendingInvocationIds.push(protocol::Value::text(invocationId));
        outcome.result.setMember("pendingInvocationIds", std::move(pendingInvocationIds));

        // Each outstanding invocation with its durable outstanding information:
        // its operation, its own originating time from its committed record, how
        // long it has been outstanding and the deadline the one authoritative
        // policy gives its operation. An origin that was never captured reports
        // zero and a negative age; nothing is estimated in its place.
        protocol::Value pendingInvocations = protocol::Value::array(std::vector<protocol::Value>());

        for (const agent::PendingInvocation& pending : status.pendingInvocations)
        {
            protocol::Value entry = protocol::Value::object();
            entry.setMember("id", protocol::Value::text(pending.id));
            entry.setMember("operation", protocol::Value::text(pending.operation));
            entry.setMember("outstandingAtMillis", protocol::Value::integer(pending.outstandingAtMillis));
            entry.setMember("ageMillis", protocol::Value::integer(pending.ageMillis));
            entry.setMember("deadlineMillis", protocol::Value::integer(pending.deadlineMillis));
            pendingInvocations.push(std::move(entry));
        }

        outcome.result.setMember("pendingInvocations", std::move(pendingInvocations));
        outcome.result.setMember("interventionReason", protocol::Value::text(status.interventionReason));

        // Mission 13.3: the session's reasoning budget setting as the engine
        // holds it. Null is Auto: no budget asked for. Never invented.
        outcome.result.setMember("reasoningBudgetTokens",
            reasoningBudgetValue(status.reasoningBudgetTokens));
        // The session's Repetition lookback setting as the repetition guard
        // holds it: the persistent per-session window the admission boundary
        // considers. Never invented.
        outcome.result.setMember("repetitionLookback",
            protocol::Value::integer(repetitionGuard_->lookback(sessionId)));
        outcome.result.setMember("repetitionLookbackPersisted",
            protocol::Value::boolean(repetitionGuard_->lookbackPersisted(sessionId)));

        // The concise supervisory state, when a commander is established for
        // this session. Its absence stays absence and is never invented.
        std::shared_ptr<commander::MissionCommander> commander = tryCommander(sessionId);

        if (commander != nullptr)
            outcome.result.setMember("commanderState", buildCommanderValue(commander->status()));
        return outcome;
    }


    // Immediate, in-memory observations first.
    if (suffix == "now")
    {
        std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());

        // The originating session is the default target; an explicit argument
        // supports an intentional cross-session observation.
        if (sessionId.empty())
            sessionId = request.sessionId;

        if (sessionId.empty())
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session identity is required and no originating session was established",
                          false, false);
        }

        if (nowTracker_ == nullptr)
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::Internal,
                          "NOW observation is not established", false, true);
        }

        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "session_now";

        protocol::Value value = protocol::Value::object();

        value.setMember("sessionId", protocol::Value::text(sessionId));

        const std::optional<session::SessionNow> now = nowTracker_->snapshot(sessionId);

        value.setMember("found", protocol::Value::boolean(now.has_value()));

        protocol::Value requests = protocol::Value::array(std::vector<protocol::Value>());

        if (now.has_value())
        {
            for (const session::NowRequest& tracked : now->requests)
            {
                protocol::Value entry = protocol::Value::object();

                entry.setMember("requestId", protocol::Value::text(tracked.requestId));
                entry.setMember("provider", protocol::Value::text(tracked.provider));
                entry.setMember("model", protocol::Value::text(tracked.model));
                entry.setMember("thinking", protocol::Value::text(tracked.thinking));
                entry.setMember("content", protocol::Value::text(tracked.content));
                entry.setMember("queued", protocol::Value::boolean(tracked.queued));
                entry.setMember("submitted", protocol::Value::boolean(tracked.submitted));
                entry.setMember("terminal", protocol::Value::boolean(tracked.terminal));
                entry.setMember("outcome", protocol::Value::text(tracked.outcome));
                entry.setMember("errorCode", protocol::Value::text(tracked.errorCode));
                entry.setMember("errorMessage", protocol::Value::text(tracked.errorMessage));
                entry.setMember("errorExecuted", protocol::Value::boolean(tracked.errorExecuted));
                entry.setMember("prefillReported", protocol::Value::boolean(tracked.prefillReported));
                entry.setMember("prefillProcessed", protocol::Value::integer(tracked.prefillProcessed));
                entry.setMember("prefillCache", protocol::Value::integer(tracked.prefillCache));
                entry.setMember("prefillTotal", protocol::Value::integer(tracked.prefillTotal));
                entry.setMember("prefillTimeMs", protocol::Value::integer(tracked.prefillTimeMs));

                // The originating timestamps of this request's own information:
                // when it was queued and submitted, when its reasoning and its
                // response began to be generated, when its prefill began and
                // when it settled. Absence stays absence and is never replaced
                // by queueing, commitment or session creation time.
                setOriginMillis(entry, "queuedAtMs", tracked.queuedAtMs);
                setOriginMillis(entry, "submittedAtMs", tracked.submittedAtMs);
                setOriginMillis(entry, "thinkingStartedAtMs", tracked.thinkingStartedAtMs);
                setOriginMillis(entry, "contentStartedAtMs", tracked.contentStartedAtMs);
                setOriginMillis(entry, "prefillStartedAtMs", tracked.prefillStartedAtMs);
                setOriginMillis(entry, "settledAtMs", tracked.settledAtMs);

                protocol::Value toolCalls = protocol::Value::array(std::vector<protocol::Value>());

                for (const session::NowToolCall& call : tracked.toolCalls)
                {
                    protocol::Value callEntry = protocol::Value::object();

                    callEntry.setMember("index", protocol::Value::integer(call.index));
                    callEntry.setMember("callId", protocol::Value::text(call.callId));
                    callEntry.setMember("functionName", protocol::Value::text(call.functionName));
                    // The intended operation the model stated for this call,
                    // reported when it was actually supplied. Absence stays
                    // absence; it is never fabricated.
                    if (!call.purpose.empty())
                        callEntry.setMember("purpose", protocol::Value::text(call.purpose));
                    callEntry.setMember("arguments", protocol::Value::text(call.arguments));
                    callEntry.setMember("argumentsParsed", protocol::Value::boolean(call.argumentsParsed));
                    callEntry.setMember("complete", protocol::Value::boolean(call.complete));

                    if (!call.problem.empty())
                        callEntry.setMember("problem", protocol::Value::text(call.problem));

                    if (!call.resultStatus.empty())
                        callEntry.setMember("resultStatus", protocol::Value::text(call.resultStatus));

                    if (!call.resultContent.empty())
                        callEntry.setMember("resultContent", protocol::Value::text(call.resultContent));

                    // When this call's generation began and when its result
                    // originated. Absence stays absence; nothing is invented.
                    setOriginMillis(callEntry, "startedAtMs", call.startedAtMs);
                    setOriginMillis(callEntry, "resultAtMs", call.resultAtMs);

                    toolCalls.push(std::move(callEntry));
                }

                entry.setMember("toolCalls", std::move(toolCalls));

                requests.push(std::move(entry));
            }
        }

        value.setMember("requests", std::move(requests));

        outcome.result = std::move(value);

        return outcome;
    }

    if (suffix == "context")
    {
        std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());

        // The originating session is the default target; an explicit argument
        // supports an intentional cross-session observation.
        if (sessionId.empty())
            sessionId = request.sessionId;

        if (sessionId.empty())
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session identity is required and no originating session was established",
                          false, false);
        }

        if (contextManager_ == nullptr)
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::Internal,
                          "context management is not established", false, true);
        }

        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "session_context";

        protocol::Value value = protocol::Value::object();

        value.setMember("sessionId", protocol::Value::text(sessionId));
        value.setMember("active", contextSummaryValue(contextManager_->activeContext(sessionId),
                                                      contextManager_, false));
        value.setMember("candidate", contextSummaryValue(contextManager_->candidateContext(sessionId),
                                                      contextManager_, true));

        const context::SessionContextState* contextState = contextManager_->sessionState(sessionId);

        if (contextState != nullptr)
        {
            value.setMember("candidateStale", protocol::Value::boolean(contextState->candidateStale));
            value.setMember("promotionCount", protocol::Value::integer(contextState->promotionCount));
            value.setMember("rebuildCount", protocol::Value::integer(contextState->rebuildCount));

            if (contextState->hasLastDecision)
                value.setMember("lastDecision", decisionValue(contextState->lastDecision));

            if (!contextState->lastConstructionFailure.empty())
                value.setMember("lastConstructionFailure",
                               protocol::Value::text(contextState->lastConstructionFailure));

            if (!contextState->lastProjectionFailure.empty())
                value.setMember("lastProjectionFailure",
                               protocol::Value::text(contextState->lastProjectionFailure));
        }

        outcome.result = std::move(value);

        return outcome;
    }

    if (suffix == "promote")
    {
        std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());

        // The originating session is the default target; an explicit argument
        // supports an intentional cross-session operation.
        if (sessionId.empty())
            sessionId = request.sessionId;

        if (sessionId.empty())
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session identity is required and no originating session was established",
                          false, false);
        }

        if (contextManager_ == nullptr)
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::Internal,
                          "context management is not established", false, true);
        }

        std::string message;

        const bool promoted = contextManager_->promoteCandidate(sessionId, message);

        protocol::InvocationOutcome outcome;

        outcome.succeeded = promoted;
        outcome.resultType = "session_promotion";

        protocol::Value value = protocol::Value::object();

        value.setMember("sessionId", protocol::Value::text(sessionId));
        value.setMember("promoted", protocol::Value::boolean(promoted));

        if (!message.empty())
            value.setMember("message", protocol::Value::text(message));

        outcome.result = std::move(value);

        if (!promoted)
        {
            error.failure = protocol::ProtocolFailure::InvalidArgument;
            error.message = message;
            error.executed = false;
            error.retryable = false;
        }

        return outcome;
    }

    if (suffix == "optimize")
    {
        std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());

        // The originating session is the default target; an explicit argument
        // supports an intentional cross-session operation.
        if (sessionId.empty())
            sessionId = request.sessionId;

        if (sessionId.empty())
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session identity is required and no originating session was established",
                          false, false);
        }

        if (contextManager_ == nullptr)
        {
            ++refusedExecutionCount_;
            return refuse(error, protocol::ProtocolFailure::Internal,
                          "context management is not established", false, true);
        }

        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "session_optimization";

        protocol::Value value = decisionValue(contextManager_->evaluateCompaction(sessionId));

        value.setMember("sessionId", protocol::Value::text(sessionId));

        outcome.result = std::move(value);

        return outcome;
    }

    // Everything below is database-backed and deferred.
    if (request.emitter == nullptr)
    {
        ++refusedExecutionCount_;
        return refuse(error, protocol::ProtocolFailure::Internal,
                      "this invocation provides no emitter to settle its outcome", false, false);
    }

    if (request.correlationId.empty())
    {
        ++refusedExecutionCount_;
        return refuse(error, protocol::ProtocolFailure::InvalidMessage,
                      "this invocation carries no correlation identity to settle", false, false);
    }

    std::string sessionId = stringArgument(request.arguments, "sessionId", std::string());
    // The originating session is the default target for session-scoped operations:
    // an invocation originating from a serving tool worker carries the session
    // identity through the request, authoritatively, exactly as the capability
    // contract provides it. An operator invocation supplies it as an argument.
    // An explicit argument supports an intentional cross-session operation.
    // Creation is the exception: it establishes a separate, independent session
    // and never defaults to the originating session.
    if (sessionId.empty() && suffix != "create")
        sessionId = request.sessionId;

    if (sessionId.empty() && suffix != "create" && suffix != "list")
    {
        ++refusedExecutionCount_;
        return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                      "a session identity is required", false, false);
    }

    std::shared_ptr<session::SessionStore> store = tryAcquireStore();

        if (store == nullptr)
    {
        // The absence is reported, never accommodated.
        ++refusedExecutionCount_;
        return refuse(error, protocol::ProtocolFailure::Internal,
                      "the session store is not available for scope '" + scopeName_ + "'",
                      false, true);
    }

    if (!request.emitter->defer(request.correlationId, [] { /* inert by design */ }))
    {
        ++deferredRefusalCount_;
        return refuse(error, protocol::ProtocolFailure::CapacityExhausted,
                      "the deferred settlement capacity is exhausted", false, true);
    }

    ++spawnedExecutionCount_;
    ++inFlight_;

    const std::string owner = "session-op-" + request.correlationId;

    protocol::InvocationOutcome outcome;

    if (suffix == "create")
    {
        const std::string identity = sessionId.empty() ? generatedIdentity("session") : sessionId;
        const std::string projectScope = stringArgument(request.arguments, "projectScope", std::string());
        const std::string title = stringArgument(request.arguments, "title", std::string());
        const std::string mission = stringArgument(request.arguments, "mission", std::string());

        // Every explicitly supplied association must name a registered project.
        // The refusal names what is wrong; an association is never invented and
        // an existing session is never silently reassigned.
        if (!projectScope.empty() && projectScope != projects::unassociatedScope
            && projectRegistry_ != nullptr && projectRegistry_->isReady()
            && !projectRegistry_->contains(projectScope))
        {
            ++refusedExecutionCount_;

            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "no registered project with identifier '" + projectScope +
                          "'; register it through projects.register first",
                          false, false);
        }

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::CreateSessionOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_created",
            [store, outcomeHolder, identity, projectScope, title, mission, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->createSession(identity, projectScope, title,
                                                             mission, "{}", owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                // The outcome pointer is set at submission; its contents are
                // filled on the scope's worker thread and read after the
                // completion is observed. Never copied while empty.
                *outcomeHolder = submitted.outcome;

                return true;
            },
            [this, outcomeHolder, identity, projectScope]() -> protocol::Value
            {
                const session::CreateSessionOutcome& outcome = **outcomeHolder;

                // The association is committed with the session it was created
                // with, so restarting the engine or reconnecting a browser
                // preserves it (Mission 11.7, §4).
                if (workspaceResolver_ != nullptr)
                    workspaceResolver_->rememberSessionProject(identity, projectScope);

                protocol::Value value = sessionInfoValue(outcome.session);

                value.setMember("alreadyExisted", protocol::Value::boolean(outcome.alreadyExisted));

                setResolvedWorkspace(value, identity);

                return value;
            });
    }
    else if (suffix == "list")
    {
        auto outcomeHolder = std::make_shared<std::shared_ptr<session::SessionListOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_list",
            [store, outcomeHolder, owner](std::string& failureMessage) -> bool
            {
                const auto submitted = store->listSessions(owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [this, outcomeHolder]() -> protocol::Value
            {
                const session::SessionListOutcome& outcome = **outcomeHolder;

                protocol::Value sessions = protocol::Value::array(std::vector<protocol::Value>());

                for (const session::SessionInfo& info : outcome.sessions)
                {
                    protocol::Value entry = sessionInfoValue(info);

                    // The association each session carries is recorded with the
                    // workspace resolution, so reconnecting a browser restores
                    // the association without inventing one (Mission 11.7, §4).
                    if (workspaceResolver_ != nullptr)
                        workspaceResolver_->rememberSessionProject(info.id, info.projectScope);

                    setResolvedWorkspace(entry, info.id);

                    // The stored status column is written once when a session is
                    // created and is never transitioned, so it is not the session's
                    // activity. The runtime fact this engine actually holds is
                    // reported with it: whether this session's agent loop is
                    // established, and what that loop reports.
                    const std::shared_ptr<agent::AgentLoop> loop = tryAgentLoop(info.id);

                    entry.setMember("agentEstablished", protocol::Value::boolean(loop != nullptr));

                    if (loop != nullptr)
                    {
                        const agent::AgentStatus status = loop->status();

                        entry.setMember("agentState", protocol::Value::text(loop->describeState(status.state)));
                        entry.setMember("agentPaused", protocol::Value::boolean(status.paused));
                        entry.setMember("agentStopped", protocol::Value::boolean(status.stopped));

                        // Mission 13.3: the reasoning budget setting as the
                        // engine holds it for this session.
                        entry.setMember("reasoningBudgetTokens",
                            reasoningBudgetValue(status.reasoningBudgetTokens));
                    }

                    // The committed record count this list retrieval computed for
                    // the session; it is reported, never invented.
                    entry.setMember("recordCount", protocol::Value::integer(info.recordCount));

                    sessions.push(std::move(entry));
                }

                protocol::Value value = protocol::Value::object();

                value.setMember("sessions", std::move(sessions));
                value.setMember("count",
                               protocol::Value::integer(static_cast<std::int64_t>(outcome.sessions.size())));

                return value;
            });
    }
    else if (suffix == "get")
    {
        auto outcomeHolder = std::make_shared<std::shared_ptr<session::GetSessionOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_state",
            [store, outcomeHolder, sessionId, owner](std::string& failureMessage) -> bool
            {
                const auto submitted = store->getSession(sessionId, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [this, outcomeHolder, sessionId]() -> protocol::Value
            {
                const session::GetSessionOutcome& outcome = **outcomeHolder;

                protocol::Value value = protocol::Value::object();

                value.setMember("found", protocol::Value::boolean(outcome.found));

                if (outcome.found)
                {
                    // The association is recorded so the workspace resolution
                    // carries it across restarts and reconnects.
                    if (workspaceResolver_ != nullptr)
                        workspaceResolver_->rememberSessionProject(sessionId,
                                                                 outcome.session.projectScope);

                    protocol::Value sessionValue = sessionInfoValue(outcome.session);

                    setResolvedWorkspace(sessionValue, sessionId);

                    // Mission 13.3: the reasoning budget setting as the engine
                    // holds it, when this session's loop is established.
                    // Absence stays absence and is never invented.
                    if (std::shared_ptr<agent::AgentLoop> loop = tryAgentLoop(sessionId))
                        sessionValue.setMember("reasoningBudgetTokens",
                            reasoningBudgetValue(loop->reasoningBudgetTokens()));

                    value.setMember("session", std::move(sessionValue));
                }

                value.setMember("recordCount", protocol::Value::integer(outcome.recordCount));
                value.setMember("executionCount", protocol::Value::integer(outcome.executionCount));
                value.setMember("todoCount", protocol::Value::integer(outcome.todoCount));

                return value;
            });
    }
    else if (suffix == "rename")
    {
        const std::string title = stringArgument(request.arguments, "title", std::string());

        if (title.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a session title is required", false, false);
        }

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::RenameSessionOutcome>>();

        machines_.create<SessionOperationExecution>
            (machines_, store, owner, request.correlationId, request.emitter, "session_renamed",
            [store, outcomeHolder, sessionId, title, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->renameSession(sessionId, title, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [this, outcomeHolder, sessionId]() -> protocol::Value
            {
                const session::RenameSessionOutcome& outcome = **outcomeHolder;

                protocol::Value value = protocol::Value::object();

                value.setMember("sessionId", protocol::Value::text(sessionId));
                value.setMember("renamed", protocol::Value::boolean(outcome.found));

                if (outcome.found)
                {
                    protocol::Value sessionValue = sessionInfoValue(outcome.session);

                    setResolvedWorkspace(sessionValue, sessionId);

                    value.setMember("session", std::move(sessionValue));
                }

                return value;
            });
    }
    else if (suffix == "history")
    {
        const std::int64_t afterSeq = integerArgument(request.arguments, "afterSeq").value_or(0);
        const std::string kind = stringArgument(request.arguments, "kind", std::string());
        const std::int64_t offset = integerArgument(request.arguments, "offset").value_or(0);
        const std::int64_t requested = integerArgument(request.arguments, "limit").value_or(0);

        // A window is a transport page over the existing retrieval contract, never a
        // limit on history. A consumer that names no record count receives one window
        // and advances the offset until the engine reports the committed history is
        // complete, so the whole history is still retrieved.
        const std::int64_t windowRecords = requested > 0 ? requested : historyWindowRecords;

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::HistoryWindowOutcome>>();

        machines_.create<SessionOperationExecution>
            (machines_, store, owner, request.correlationId, request.emitter, "session_history",
            [store, outcomeHolder, sessionId, afterSeq, kind, offset, windowRecords, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted =
                    store->fetchHistoryWindow(sessionId, kind, afterSeq, offset, windowRecords, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder, offset]() -> protocol::Value
            {
                const session::HistoryWindowOutcome& outcome = **outcomeHolder;

                protocol::Value records = protocol::Value::array(std::vector<protocol::Value>());

                // One window carries only as much as frames into exactly one protocol
                // frame. Each record's own serialized size is measured, so the bound is
                // the actual serialized size rather than an assumption taken from raw
                // byte counts. Records that do not fit are never discarded: the offset
                // advances only by the records this window returned, so the next window
                // begins with them and the committed history stays whole.
                std::size_t serializedBytes = 0;
                std::size_t included = 0;

                for (const session::SessionRecord& record : outcome.records)
                {
                    protocol::Value value = recordValue(record);
                    const std::size_t recordBytes = value.serialize().size();

                    if (serializedBytes + recordBytes > historyWindowSerializedBudget)
                        break;

                    serializedBytes += recordBytes;
                    records.push(std::move(value));
                    ++included;
                }

                // A window that carried no record although the store returned some
                // states that explicitly rather than presenting an empty history as
                // the session's committed information.
                const bool stalled = included == 0 && !outcome.records.empty();

                protocol::Value value = protocol::Value::object();

                value.setMember("records", std::move(records));
                value.setMember("count", protocol::Value::integer(static_cast<std::int64_t>(included)));
                value.setMember("offset", protocol::Value::integer(offset));
                value.setMember("nextOffset",
                               protocol::Value::integer(offset + static_cast<std::int64_t>(included)));
                value.setMember("windowCount",
                               protocol::Value::integer(static_cast<std::int64_t>(outcome.records.size())));
                value.setMember("complete", protocol::Value::boolean(outcome.complete && included == outcome.records.size()));
                value.setMember("stalled", protocol::Value::boolean(stalled));
                value.setMember("serializedBytes", protocol::Value::integer(static_cast<std::int64_t>(serializedBytes)));

                // The reported committed count the retrieval filter matches. A
                // consumer presenting progress states this reported information;
                // a count that could not be observed is absent rather than an
                // invented zero.
                if (outcome.total >= 0)
                    value.setMember("total", protocol::Value::integer(outcome.total));

                return value;
            });
    }
    else if (suffix == "rebuild")
    {
        // Routine budget enforcement and candidate construction. The capacity
        // argument establishes the provider/model capacity for this session
        // through the existing context accounting. The construction execution
        // settles this invocation when it completes.
        const std::optional<std::int64_t> capacity = integerArgument(request.arguments, "capacityTokens");

        if (capacity.has_value() && *capacity > 0)
            contextManager_->establishCapacity(sessionId, *capacity);

        if (!contextManager_->requestConstruction(sessionId, budgetFromArguments(request.arguments),
                                                 booleanArgument(request.arguments, "promote", false),
                                                 request.emitter, request.correlationId))
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::Internal,
                          "the context construction could not be requested", false, true);
        }
    }
    else if (suffix == "handoff.prepare")
    {
        const std::string handoffId = stringArgument(request.arguments, "handoffId", std::string());
        const std::string report = stringArgument(request.arguments, "report", std::string());
        const bool requestReport = booleanArgument(request.arguments, "requestReport", false);

        if (!requestReport && report.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a report is required unless requestReport is set", false, false);
        }

        const std::string identity = handoffId.empty() ? generatedIdentity("handoff") : handoffId;

        machines_.create<HandoffPrepareExecution>(
            machines_, this, sessionId, identity, report,
            stringArgument(request.arguments, "provider", std::string()),
            stringArgument(request.arguments, "model", std::string()),
            requestReport, request.correlationId, request.emitter);
    }
    else if (suffix == "handoff.activate")
    {
        const std::string handoffId = stringArgument(request.arguments, "handoffId", std::string());

        if (handoffId.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a handoff identity is required", false, false);
        }

        machines_.create<HandoffActivationExecution>(
            machines_, this, sessionId, handoffId, budgetFromArguments(request.arguments),
            request.correlationId, request.emitter);
    }
    else if (suffix == "todo.add")
    {
        const std::string title = stringArgument(request.arguments, "title", std::string());
        const std::string details = stringArgument(request.arguments, "details", std::string());

        if (title.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "a TODO title is required", false, false);
        }

        const std::string todoId = stringArgument(request.arguments, "todoId", std::string());
        const std::string identity = todoId.empty() ? generatedIdentity("todo") : todoId;

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::TodoOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_todo",
            [store, outcomeHolder, sessionId, identity, title, details, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->addTodo(sessionId, identity, title, details, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder]() -> protocol::Value
            {
                                return todoValue((**outcomeHolder).todo);
            });
    }
    else if (suffix == "todo.list")
    {
        auto outcomeHolder = std::make_shared<std::shared_ptr<session::TodoListOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_todo_list",
            [store, outcomeHolder, sessionId, owner](std::string& failureMessage) -> bool
            {
                const auto submitted = store->listTodos(sessionId, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder]() -> protocol::Value
            {
                const session::TodoListOutcome& outcome = **outcomeHolder;

                protocol::Value todos = protocol::Value::array(std::vector<protocol::Value>());

                for (const session::TodoRecord& todo : outcome.todos)
                    todos.push(todoValue(todo));

                protocol::Value value = protocol::Value::object();

                value.setMember("todos", std::move(todos));
                value.setMember("count",
                               protocol::Value::integer(static_cast<std::int64_t>(outcome.todos.size())));

                return value;
            });
    }
    else if (suffix == "todo.update")
    {
        const std::string todoId = stringArgument(request.arguments, "todoId", std::string());
        const std::string status = stringArgument(request.arguments, "status", std::string());

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::TodoOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_todo",
            [store, outcomeHolder, sessionId, todoId, status, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->updateTodoStatus(sessionId, todoId, status, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder]() -> protocol::Value
            {
                                return todoValue((**outcomeHolder).todo);
            });
    }
    else if (suffix == "execution.record")
    {
        const std::string performedOperation = stringArgument(request.arguments, "operation", std::string());

        if (performedOperation.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "an operation is required", false, false);
        }

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::ExecutionRecordOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_execution",
            [store, outcomeHolder, sessionId, performedOperation,
             invocationId = stringArgument(request.arguments, "invocationId", std::string()),
             conditionFingerprint = stringArgument(request.arguments, "conditionFingerprint", std::string()),
             resultFingerprint = stringArgument(request.arguments, "resultFingerprint", std::string()),
             outcome = stringArgument(request.arguments, "outcome", std::string()), owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->recordExecution(
                    sessionId, performedOperation, invocationId, conditionFingerprint,
                    resultFingerprint, outcome, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder]() -> protocol::Value
            {
                const session::ExecutionRecordOutcome& record = **outcomeHolder;

                protocol::Value value = protocol::Value::object();

                value.setMember("recordId", protocol::Value::text(record.recordId));
                value.setMember("seq", protocol::Value::integer(record.seq));

                return value;
            });
    }
    else if (suffix == "repetition")
    {
        const std::string performedOperation = stringArgument(request.arguments, "operation", std::string());

        if (performedOperation.empty())
        {
            --inFlight_;
            return refuse(error, protocol::ProtocolFailure::InvalidArgument,
                          "an operation is required", false, false);
        }

        const std::int64_t minRun = integerArgument(request.arguments, "minRun").value_or(2);

        auto outcomeHolder = std::make_shared<std::shared_ptr<session::RepetitionOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_repetition",
            [store, outcomeHolder, sessionId, performedOperation, minRun, owner]
            (std::string& failureMessage) -> bool
            {
                const auto submitted = store->detectRepetition(sessionId, performedOperation,
                                                               minRun, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder, minRun]() -> protocol::Value
            {
                const session::RepetitionOutcome& outcome = **outcomeHolder;

                protocol::Value runs = protocol::Value::array(std::vector<protocol::Value>());

                for (const session::RepetitionRun& run : outcome.runs)
                {
                    protocol::Value entry = protocol::Value::object();

                    entry.setMember("operation", protocol::Value::text(run.operation));
                    entry.setMember("conditionFingerprint",
                                   protocol::Value::text(run.conditionFingerprint));
                    entry.setMember("count", protocol::Value::integer(run.count));
                    entry.setMember("firstSeq", protocol::Value::integer(run.firstSeq));
                    entry.setMember("lastSeq", protocol::Value::integer(run.lastSeq));
                    entry.setMember("identicalResults", protocol::Value::boolean(run.identicalResults));
                    entry.setMember("noProgress", protocol::Value::boolean(run.noProgress));

                    runs.push(std::move(entry));
                }

                protocol::Value value = protocol::Value::object();

                value.setMember("runs", std::move(runs));
                value.setMember("minRun", protocol::Value::integer(minRun));

                return value;
            });
    }
    else if (suffix == "handoffs.list")
    {
        auto outcomeHolder = std::make_shared<std::shared_ptr<session::HandoffListOutcome>>();

        machines_.create<SessionOperationExecution>(
            machines_, store, owner, request.correlationId, request.emitter, "session_handoff_list",
            [store, outcomeHolder, sessionId, owner](std::string& failureMessage) -> bool
            {
                const auto submitted = store->listHandoffs(sessionId, owner);

                if (!submitted.submitted())
                {
                    failureMessage = submitted.failureMessage;
                    return false;
                }

                *outcomeHolder = submitted.outcome;

                return true;
            },
            [outcomeHolder]() -> protocol::Value
            {
                const session::HandoffListOutcome& outcome = **outcomeHolder;

                protocol::Value handoffs = protocol::Value::array(std::vector<protocol::Value>());

                for (const session::HandoffRecord& handoff : outcome.handoffs)
                {
                    protocol::Value entry = protocol::Value::object();

                    entry.setMember("id", protocol::Value::text(handoff.id));
                    entry.setMember("status", protocol::Value::text(handoff.status));
                    entry.setMember("provider", protocol::Value::text(handoff.provider));
                    entry.setMember("model", protocol::Value::text(handoff.model));
                    entry.setMember("reportChars",
                                   protocol::Value::integer(static_cast<std::int64_t>(handoff.report.size())));
                    entry.setMember("createdAt", protocol::Value::text(handoff.createdAt));
                    entry.setMember("activatedAt", protocol::Value::text(handoff.activatedAt));

                    handoffs.push(std::move(entry));
                }

                protocol::Value value = protocol::Value::object();

                value.setMember("handoffs", std::move(handoffs));
                value.setMember("count",
                               protocol::Value::integer(static_cast<std::int64_t>(outcome.handoffs.size())));

                return value;
            });
    }
    else
    {
        --inFlight_;
        return refuse(error, protocol::ProtocolFailure::UnknownOperation,
                      "the session capability does not provide " + request.operation, false, false);
    }

    outcome.deferred = true;

    return outcome;
}

}