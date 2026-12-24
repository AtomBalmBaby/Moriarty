#ifndef MORIARTY_ENGINE_SESSION_CAPABILITIES_H
#define MORIARTY_ENGINE_SESSION_CAPABILITIES_H

//
// Native session and context capabilities (Mission 10, §8).
//
// Session and context operations are exposed through the existing universal
// capability registration and protocol: create and discover sessions, inspect
// session state, retrieve committed history, observe NOW information, inspect
// active and candidate contexts, reconstruct a context, and prepare and
// activate a handoff. No separate context-management protocol exists and
// nothing is hardwired into a particular model's tool language.
//
// The three distinct operations are distinct here and are not equivalent:
//
//  - session.rebuild reconstructs a working context from authoritative records.
//  - session.handoff.prepare / session.handoff.activate prepare and activate a
//    session-preserving handoff: the inference-layer projection is replaced
//    while the session identity, complete authoritative history, TODOs,
//    evidence, execution records, mission objectives and working metadata are
//    retained.
//  - session.create creates a new session.
//
// A handoff never orphans an in-flight execution, duplicates a side effect or
// discards an outstanding result: promotion of a handoff-rooted context occurs
// only at a safe inference request boundary, and an in-flight request keeps its
// original context.
//
// Each execution is an ordinary independently registered state machine owning
// its own progression, timing, timeout, result and cleanup. No blocking work
// occurs inside an invocation itself.
//

#include <atomic>
#include <chrono>
#include <cstdint>
#include <optional>
#include <cstddef>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/agent_loop.h"
#include "moriarty/engine/mission_commander.h"
#include "moriarty/engine/tool_repetition.h"
#include "moriarty/engine/execution_monitor.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/threaded_registry.h"
#include "moriarty/engine/provider_connection.h"
#include <mutex>
#include <unordered_map>

namespace moriarty::engine::capabilities
{

// The capability identity. Hierarchical, not a flat function name.
constexpr const char* sessionNamespace = "session";

// Reporting information only, shared vocabulary with the native filesystem
// capability: where the capability is implemented. Not part of the functional
// contract.
constexpr const char* sessionHostingOrigin = "native-engine-c++";

// Explicit resource boundaries.
struct SessionCapabilitySettings
{
    // The execution's own timeout, checked by the execution itself.
    std::chrono::milliseconds operationTimeout{ 30000 };

    // Bounded number of simultaneously running session operations.
    std::size_t maximumConcurrentOperations = 32;

    bool validate(std::string& message) const;
};

// Implementation-specific states of one session operation execution.
namespace sessionOperation
{

enum State : StateValue
{
    // Submit the store operation through the existing scope boundary.
    SUBMIT = 0x0100,

    // Observe the completion. Returns promptly while waiting.
    AWAIT = 0x0101,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0102
};

}

//
// One session store operation as an independent state machine. It submits the
// operation, observes its completion, builds the coherent result and settles
// the correlated invocation. It never blocks a scheduling opportunity.
//
class SessionOperationExecution final : public StateMachine
{
public:
    // Submits the store operation. Returns false with a report when submission
    // is refused. The typed outcome is captured by the submitter's lambda.
    using SubmitWork = std::function<bool(std::string& failureMessage)>;

    // Builds the coherent result value from the completed outcome.
    using BuildResult = std::function<protocol::Value()>;

    SessionOperationExecution(StateMachineList& machines,
                                                            std::shared_ptr<session::SessionStore> store,
                              std::string owner,
                              std::string correlationId,
                              protocol::InvocationEmitter* emitter,
                              std::string resultType,
                              SubmitWork submitWork,
                              BuildResult buildResult);

    ~SessionOperationExecution() override;

    SessionOperationExecution(const SessionOperationExecution&) = delete;
    SessionOperationExecution& operator=(const SessionOperationExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;

protected:
    void execute() override;

private:
    StateMachineList& machines_;
        std::shared_ptr<session::SessionStore> store_;
    std::string owner_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;
    std::string resultType_;
    SubmitWork submitWork_;
    BuildResult buildResult_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::milliseconds ownTimeout_{ 30000 };

    bool settled_ = false;
    std::string failureMessage_;
};

//
// Captures one model-generated continuity report requested through the existing
// inference capability. The capture is settled from whatever execution context
// the inference work runs in; this execution polls readiness in its own state.
// Automatic agentic dispatch is not a prerequisite.
//
class HandoffReportCapture final : public protocol::InvocationEmitter
{
public:
    void emit(std::string_view streamId, std::string_view topic, protocol::StreamPhase phase,
              const protocol::Value& content) override;

    bool defer(std::string_view correlationId, const protocol::InvocationCancellation& cancellation) override;
    void settle(std::string_view correlationId, const protocol::InvocationOutcome& outcome) override;

    bool ready() const;
    bool succeeded() const;
    std::string text() const;
    std::string errorMessage() const;

private:
    std::atomic<bool> ready_{ false };
    bool succeeded_ = false;
    std::string text_;
    std::string errorMessage_;
};

// Implementation-specific states of one handoff preparation execution.
namespace handoffPrepare
{

enum State : StateValue
{
    // Persist a supplied report, or request one through the existing inference
    // capability when requested.
    RESOLVE = 0x0100,

    // Observe the persistence completion of a supplied report.
    AWAIT_PERSIST = 0x0101,

    // Poll whether the requested continuity report has settled.
    AWAIT_REPORT = 0x0102,

    // Persist the requested report once it has settled.
    PERSIST_REPORT = 0x0103,

    // Account for the known outcome and release owned resources.
    SETTLE = 0x0104
};

}

class NativeSessionCapability;

class HandoffPrepareExecution final : public StateMachine
{
public:
    HandoffPrepareExecution(StateMachineList& machines,
                            NativeSessionCapability* owner,
                            std::string sessionId,
                            std::string handoffId,
                            std::string report,
                            std::string provider,
                            std::string model,
                            bool requestReport,
                            std::string correlationId,
                            protocol::InvocationEmitter* emitter);

    ~HandoffPrepareExecution() override;

    HandoffPrepareExecution(const HandoffPrepareExecution&) = delete;
    HandoffPrepareExecution& operator=(const HandoffPrepareExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;

protected:
    void execute() override;

private:
    void persistReport(const std::string& reportText);

    StateMachineList& machines_;
    NativeSessionCapability* owner_;
    std::string sessionId_;
    std::string handoffId_;
    std::string report_;
    std::string provider_;
    std::string model_;
    bool requestReport_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    std::shared_ptr<HandoffReportCapture> capture_;

    session::Submitted<session::HandoffOutcome> persistence_;
    std::shared_ptr<session::SessionStore> store_;
    std::string persistOwner_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::milliseconds ownTimeout_{ 120000 };

    bool settled_ = false;
    std::string failureMessage_;
};

// Implementation-specific states of one handoff activation execution.
namespace handoffActivate
{

enum State : StateValue
{
    // Mark the handoff activated in the durable record. Session identity,
    // history, TODOs, evidence and execution records are untouched.
    SUBMIT = 0x0100,

    // Observe the activation completion.
    AWAIT = 0x0101,

    // Request the handoff-rooted context construction; it settles the
    // correlated response when it completes, at a safe boundary.
    REQUEST = 0x0102,

    // Account for the known outcome and release owned resources.
    SETTLE = 0x0103
};

}

class HandoffActivationExecution final : public StateMachine
{
public:
    HandoffActivationExecution(StateMachineList& machines,
                               NativeSessionCapability* owner,
                               std::string sessionId,
                               std::string handoffId,
                               context::ContextBudget budget,
                               std::string correlationId,
                               protocol::InvocationEmitter* emitter);

    ~HandoffActivationExecution() override;

    HandoffActivationExecution(const HandoffActivationExecution&) = delete;
    HandoffActivationExecution& operator=(const HandoffActivationExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;

protected:
    void execute() override;

private:
    StateMachineList& machines_;
    NativeSessionCapability* owner_;
    std::string sessionId_;
    std::string handoffId_;
    context::ContextBudget budget_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    session::Submitted<session::HandoffActivateOutcome> activation_;
    std::shared_ptr<session::SessionStore> store_;
    std::string activationOwner_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::milliseconds ownTimeout_{ 30000 };

    bool settled_ = false;
    std::string failureMessage_;
};

//
// The native session capability. One registration describes every operation.
// Database-backed operations claim their correlation identity for deferred
// settlement and admit one independent execution; the coherent result arrives
// later from that execution, correlated to the identity that produced it.
//
class NativeSessionCapability final : public protocol::CapabilityImplementation
{
public:
    NativeSessionCapability(StateMachineList& machines,
                            session::SessionReadinessStore& storeReadiness,
                            std::string scopeName,
                            session::NowTracker* nowTracker,
                            context::ContextManager* contextManager,
                            protocol::CapabilityRegistry* capabilityRegistry,
                            ThreadedRegistry* workers = nullptr,
                            inference::InferenceProviderRegistry* providers = nullptr,
                            configuration::ConfigurationStore* configurationStore = nullptr,
                            connection::ProviderConnectionSettings connectionSettings = {},
                            projects::WorkspaceResolver* workspaceResolver = nullptr,
                            projects::ProjectRegistry* projectRegistry = nullptr,
                            commander::MissionCommanderRegistry* commanders = nullptr,
                            std::function<void(const protocol::Value&)> missionNotifier = {});

    ~NativeSessionCapability() override;

    NativeSessionCapability(const NativeSessionCapability&) = delete;
    NativeSessionCapability& operator=(const NativeSessionCapability&) = delete;

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                       protocol::ProtocolError& error) override;

    // The session store for one scope, when published. Null when absent; the
    // absence is reported per invocation, never accommodated.
    std::shared_ptr<session::SessionStore> tryAcquireStore() const;

// The capability registry this capability requests continuity reports through.
// It is the existing registry; no second dispatch path exists.
    protocol::CapabilityRegistry* registry() const;

    // The context manager and NOW tracker these capabilities serve.
    context::ContextManager* contextManager() const;
    session::NowTracker* nowTracker() const;

    // Observable accounting for verification. Counts, never contents.
    std::size_t invocationCount() const;
    std::size_t spawnedExecutionCount() const;
    std::size_t refusedExecutionCount() const;
    std::size_t deferredRefusalCount() const;

    std::shared_ptr<agent::AgentLoop> ensureAgentLoop(const std::string& sessionId);
    std::shared_ptr<agent::AgentLoop> tryAgentLoop(const std::string& sessionId) const;

    // The one authoritative execution deadline policy shared by this capability's
    // established loops and their independent deadline monitors. Established once;
    // an unpublished policy keeps the documented defaults and no consumer derives
    // a bound of its own.
    void setExecutionDeadlinePolicy(const ::moriarty::engine::execution::DeadlinePolicy& policy);

    // Mission 13.3: restore the session's persisted reasoning budget setting
    // onto its established loop. Asynchronous through the existing persistence
    // boundary; it never blocks establishment and never overwrites an operator
    // setting applied while the load was in flight.
    void restoreReasoningBudget(const std::string& sessionId,
                                std::shared_ptr<agent::AgentLoop> loop);
    // Restore the session's persisted Repetition lookback setting onto its
    // repetition guard. Asynchronous through the existing persistence
    // boundary; it never blocks establishment and reports what the durable
    // metadata actually holds.
    void restoreRepetitionLookback(const std::string& sessionId);

    // Mission 13.3: commit the session's reasoning budget setting through the
    // existing persistence boundary. Returns whether the submission was
    // accepted; a refusal is reported with its real reason.
    bool persistReasoningBudget(const std::string& sessionId, std::int64_t tokens);

    // The Mission Commander established for one session, when one exists.
    // Absence is reported per invocation, never accommodated.
    std::shared_ptr<commander::MissionCommander> tryCommander(const std::string& sessionId) const;
    // Called by one of its own executions when it settles.
    void recordExecutionSettled();

private:
    protocol::InvocationOutcome refuse(protocol::ProtocolError& error,
                                       protocol::ProtocolFailure kind,
                                       const std::string& message,
                                       bool executed, bool retryable);

    // Reports the workspace the session's project association resolves to,
    // when one resolves (Mission 11.7, §5). Absence stays absence: a session
    // without a resolved association reports no workspace member.
    void setResolvedWorkspace(protocol::Value& value, const std::string& sessionId) const;

    StateMachineList& machines_;
    session::SessionReadinessStore& storeReadiness_;
    std::string scopeName_;
    session::NowTracker* nowTracker_;
    context::ContextManager* contextManager_;
    protocol::CapabilityRegistry* capabilityRegistry_;
    // The registry that admits each session's agent loop for independent
    // execution. Null when the engine has not established it; the absence is
    // reported per invocation, never accommodated.
    ThreadedRegistry* workers_;
    // The provider registry and configuration interpretation each session's
    // provider connection resolves through. Null when the engine has not
    // established them; the session then operates without inference delivery.
    inference::InferenceProviderRegistry* providers_;
    configuration::ConfigurationStore* configurationStore_;
    connection::ProviderConnectionSettings connectionSettings_;

    // The workspace resolution and project registry the session capability
    // feeds and validates its association against. Null when the engine has
    // not established them; the session then operates without project
    // association handling, and existing sessions remain accessible.
    projects::WorkspaceResolver* workspaceResolver_ = nullptr;
    projects::ProjectRegistry* projectRegistry_ = nullptr;

    // A malformed inference bounds section is reported, never accommodated.
    std::string connectionBoundsMessage_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedExecutionCount_ = 0;
    std::size_t refusedExecutionCount_ = 0;
    std::size_t deferredRefusalCount_ = 0;
    std::size_t inFlight_ = 0;
    mutable std::mutex loopsMutex_;

    // Stable owner identities for the reasoning budget setting's persistence
    // submissions (Mission 13.3).
    std::uint64_t persistSubmitCount_ = 0;
    std::uint64_t restoreSubmitCount_ = 0;
    mutable std::unordered_map<std::string, std::weak_ptr<agent::AgentLoop>> agentLoops_;
    // One outgoing inference queue per session, associated with that session's
    // agent loop and its provider connection.
    std::unordered_map<std::string, std::shared_ptr<queue::OutgoingInferenceQueue>> agentQueues_;
    // One provider connection per session, admitted for independent execution
    // alongside that session's agent loop.
    std::unordered_map<std::string, std::weak_ptr<connection::ProviderConnection>> providerConnections_;
    // The published commanders of the established sessions and the supervisor
    // notification bridge. Null/empty when the engine has not established
    // them; the session then operates without supervisory continuation.
    commander::MissionCommanderRegistry* commanders_ = nullptr;
    std::function<void(const protocol::Value&)> missionNotifier_;
    std::unordered_map<std::string, std::weak_ptr<commander::MissionCommander>> commandersBySession_;

    // The one authoritative execution deadline policy every established session's
    // loop and deadline monitor take from it.
    ::moriarty::engine::execution::DeadlinePolicy deadlinePolicy_;
    // One independent deadline monitor per established session, admitted for
    // independent execution alongside its loop.
    std::unordered_map<std::string, std::weak_ptr<::moriarty::engine::execution::ExecutionDeadlineMonitor>>
        deadlineMonitors_;

    // The tool repetition admission guard handed to each established session's
    // agent loop: one guard instance serves every session, because its
    // repetition evidence is the authoritative session database and it owns no
    // history of its own.
    std::unique_ptr<workers::ToolRepetitionGuard> repetitionGuard_;
};

}

#endif // MORIARTY_ENGINE_SESSION_CAPABILITIES_H