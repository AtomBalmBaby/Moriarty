#ifndef MORIARTY_ENGINE_INFERENCE_CAPABILITIES_H
#define MORIARTY_ENGINE_INFERENCE_CAPABILITIES_H

//
// Native inference capability and per-request inference execution
// (the inference provider communication mission, §4 and §6).
//
// Each inference request is an independent state machine instance registered
// through the common collection. It owns its initialization, submission,
// streaming reception, progress observation, timeouts, cancellation,
// successful completion, failure and resource cleanup. Multiple independent
// requests coexist without any global inference state, and no centralized
// transition controller or scheduler is involved.
//
// The absence or failure of an inference provider never prevents the engine
// from starting: the capability resolves its provider per invocation and
// reports absence explicitly. The engine starts and every other subsystem
// operates with no provider registered, no provider configuration loaded and
// no connected participant.
//
// Incremental inference information is exposed separately from coherent
// completed results. Live chunks are observable while the request runs; the
// completed result is settled independently of the live stream. This prepares
// the contract for the authoritative NOW/WAS storage architecture without
// implementing session persistence or context management (Mission 10).
//
// Tool executions are never dispatched from the stream parser. Completed tool
// calls are produced as coherent canonical invocation objects for a future
// agentic loop; incomplete or malformed calls are reported as such.
//
// The provider vocabulary comes from moriarty::engine::inference (the common
// provider contract); this header's own `execution` namespace holds only this
// subsystem's state identifiers, so the two never collide.
//

#include <atomic>
#include <chrono>
#include <cstddef>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>
#include <unordered_map>

#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/model_tool_adapter.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine::capabilities
{

// The capability identity. Hierarchical, not a flat function name.
constexpr const char* inferenceNamespace = "inference";

// Reporting information only, shared vocabulary with the native filesystem
// capability: where the capability is implemented. Not part of the functional
// contract.
constexpr const char* inferenceHostingOrigin = "native-engine-c++";

// Explicit resource boundaries. Each is reported rather than accommodated.
struct InferenceCapabilitySettings
{
    // Bounded number of simultaneously running inference requests.
    std::size_t maximumConcurrentRequests = 8;

    // Bounded number of simultaneously running model discovery operations.
    std::size_t maximumConcurrentDiscoveries = 4;

    // The request's own idle timeout: no received bytes for this long is a
    // reported timeout, checked by the execution itself.
    std::chrono::milliseconds idleTimeout{ 60000 };

    // The request's own total bound, checked by the execution itself.
    std::chrono::milliseconds totalTimeout{ 900000 };

    // Bounded event publication performed per streaming opportunity.
    std::size_t streamIncrementEvents = 256;

    bool validate(std::string& message) const;
};

// Implementation-specific states of the inference subsystem's executions.
namespace execution
{

enum State : StateValue
{
    // Resolve the provider entry, the driver and the tool encoding.
    RESOLVE = 0x0100,

    // Submit the streaming request to the driver. Returns promptly after
    // submission; the network work runs in the driver's own context.
    SUBMIT = 0x0101,

    // Receive and interpret streaming information within bounded increments,
    // publishing incremental events and observing progress and timeouts.
    STREAM = 0x0102,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0103,

    // Submit model discovery to its own isolated execution context.
    DISCOVER = 0x0104,

    // Check whether the isolated discovery has completed. Returns promptly
    // while waiting; the execution owns its own waiting.
    AWAIT = 0x0105,

    // Commit the resolved outcome's coherent WAS records exactly once and
    // observe that commitment. Entered only when the execution carries a
    // session identity; otherwise settlement finishes directly.
    PERSIST = 0x0106
};

}

class NativeInferenceCapability;

//
// One inference request execution.
//
// It owns its identity, state, timing, result and cleanup. Several instances
// coexist, so several inference requests remain in flight independently. A
// cancellation request reaches this execution directly; it establishes nothing
// about the outcome, and the execution reports what actually happened.
//
class InferenceRequestExecution final : public StateMachine
{
public:
    InferenceRequestExecution(const StateMachineList& machines,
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
                               std::vector<inference::CanonicalMessage> contextMessages = {});

    ~InferenceRequestExecution() override;

    InferenceRequestExecution(const InferenceRequestExecution&) = delete;
    InferenceRequestExecution& operator=(const InferenceRequestExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Cancellation reaches this execution. It requests cancellation; it does
    // not assert it.
    void requestCancellation();
    bool cancellationRequested() const;

    // The stable request identity, derived from the correlation identity that
    // produced this execution. Never recovered from presentation text.
    std::string requestId() const;

    // The coherent completed result, readable after settlement. Before
    // settlement it is whatever is actually known.
    inference::InferenceResult result() const;

    // Accounting for verification only. Counts, never contents.
    std::size_t eventsPublished() const;
    std::size_t bytesReceived() const;
    bool settled() const;

    // The WAS commitment accounting of this request's resolved outcome.
    bool persistenceConfirmed() const;
    const std::string& persistenceMessage() const;
    std::size_t committedComponentCount() const;
    std::size_t duplicateComponentCount() const;

    protocol::InvocationOutcome outcome() const;

protected:
    void execute() override;

private:
    void resolve();
    void submit();
    void stream();
    void settle(const protocol::ProtocolError& error);
    bool timedOut() const;
    void emitEvent(const inference::InferenceEvent& event);
    void emitTerminal();
    protocol::Value buildResultValue() const;

    const StateMachineList& machines_;
    InferenceCapabilitySettings settings_;
    NativeInferenceCapability* owner_;
    inference::InferenceProviderRegistry& providers_;
    protocol::CapabilityRegistry* capabilityRegistry_;
    configuration::ConfigurationStore* configurationStore_;

    std::string providerSelection_;
    std::string prompt_;
    std::string systemPrompt_;
    std::string modelOverride_;
    inference::SamplingParameters sampling_;
    bool includeTools_;
    std::optional<std::int64_t> contextLimitTokens_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    inference::ModelToolAdapter adapter_;

    std::shared_ptr<inference::InferenceProvider> provider_;
    std::shared_ptr<inference::InferenceSession> session_;

    inference::ProviderSessionConfig sessionConfig_;

    // The resolved entry's reporting identity, for the stream's begin record.
    std::string providerLabel_;
    std::string providerIdentity_;

    // Accumulated coherent result of this request.
    inference::InferenceResult accumulated_;

    std::string streamId_;
    bool streamOpen_ = false;

    // Events received but not yet published, so bounded publication per
    // opportunity never discards received information.
    std::vector<inference::InferenceEvent> pendingEvents_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::steady_clock::time_point lastProgressAt_{};

    std::atomic<bool> cancellationRequested_{ false };
    bool settled_ = false;
    protocol::InvocationOutcome outcome_;

    std::size_t eventsPublished_ = 0;

    // Session identity and the WAS commitment of this request's resolved
    // outcome. A null store or empty session means no commitment: the engine
    // operates normally without session persistence.
    std::string sessionId_;
    std::shared_ptr<session::SessionStore> sessionStore_;
    session::NowTracker* nowTracker_ = nullptr;
    std::vector<inference::CanonicalMessage> contextMessages_;

    bool persistenceSubmitted_ = false;
    bool persistenceConfirmed_ = false;
    std::string persistenceOwner_;
    std::chrono::steady_clock::time_point persistStartedAt_{};
    std::string persistenceMessage_;
        std::shared_ptr<session::CommitCompletionOutcome> persistenceOutcome_;
    std::size_t committedComponentCount_ = 0;
    std::size_t duplicateComponentCount_ = 0;
};

//
// One model discovery execution. It submits the blocking discovery to its own
// isolated execution context through a future, checks completion in its own
// state and settles through the emitter from the processing context, so the
// discovery never runs inside a scheduling opportunity and never obstructs
// unrelated state machines.
//
class ModelDiscoveryExecution final : public StateMachine
{
public:
    ModelDiscoveryExecution(NativeInferenceCapability* owner,
                            inference::InferenceProviderRegistry& providers,
                            configuration::ConfigurationStore* configurationStore,
                            std::string providerSelection,
                            std::string correlationId,
                            protocol::InvocationEmitter* emitter);

    ~ModelDiscoveryExecution() override;

    ModelDiscoveryExecution(const ModelDiscoveryExecution&) = delete;
    ModelDiscoveryExecution& operator=(const ModelDiscoveryExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;
    protocol::InvocationOutcome outcome() const;

protected:
    void execute() override;

private:
    void submit();
    bool discoveryComplete() const;
    void settle();

    NativeInferenceCapability* owner_;
    inference::InferenceProviderRegistry& providers_;
    configuration::ConfigurationStore* configurationStore_;
    std::string providerSelection_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    std::shared_ptr<std::future<std::pair<std::vector<inference::DiscoveredModel>, std::string>>> discovery_;
    bool submitted_ = false;
    bool settled_ = false;

    // Resolution facts established on the processing context before the
    // blocking discovery is submitted, so the isolated task captures copies.
    bool resolveFailed_ = false;
    std::string resolveMessage_;
    provider::ProviderEntry entry_;
    std::shared_ptr<inference::InferenceProvider> provider_;

    protocol::InvocationOutcome outcome_;
};

//
// The native inference capability.
//
// One registration describes every operation. An invocation claims its
// correlation identity for deferred settlement, admits one independent
// execution and returns: the terminal response arrives later from that
// execution, correlated to the identity that produced it. The capability
// performs no blocking work inside the invocation itself: model discovery
// runs in its own isolated execution context.
//
class NativeInferenceCapability final : public protocol::CapabilityImplementation,
                                  public context::InferenceBoundaryProbe
{
public:
    NativeInferenceCapability(StateMachineList& machines,
                              InferenceCapabilitySettings settings,
                              inference::InferenceProviderRegistry& providers,
                              protocol::CapabilityRegistry* capabilityRegistry,
                              configuration::ConfigurationStore* configurationStore,
                              session::SessionReadinessStore& sessionStoreReadiness,
                              std::string sessionScopeName,
                              session::NowTracker* nowTracker);

    ~NativeInferenceCapability() override;

    NativeInferenceCapability(const NativeInferenceCapability&) = delete;
    NativeInferenceCapability& operator=(const NativeInferenceCapability&) = delete;

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                       protocol::ProtocolError& error) override;

    // Accounting for verification only. Counts, never contents.
    std::size_t invocationCount() const;
    std::size_t spawnedExecutionCount() const;
    std::size_t settledExecutionCount() const;
    std::size_t refusedExecutionCount() const;
    std::size_t cancelledExecutionCount() const;
    std::size_t deferredRefusalCount() const;
    std::size_t discoveryCount() const;

    std::size_t maximumConcurrentRequests() const;

    // Called by one of its own executions when it settles, so the in-flight
    // count reflects executions that have actually settled. The session
    // identity releases that session's inference-boundary claim.
    void recordExecutionSettled(const std::string& sessionId);

    // The inference boundary probe: context promotion occurs only when no
    // inference request for the session is in flight, so an in-flight
    // request's submitted context is never mutated underneath it.
    bool requestBoundarySafe(const std::string& sessionId) const override;

    // Called by one of its own discovery executions when it settles.
    void recordDiscoverySettled();

    // Connects the context manager so that discovery publishes the reported
    // model context capacity through the existing context accounting. Null
    // means the engine operates without it; the absence is reported by its
    // absence.
    void setContextManager(context::ContextManager* manager);

    // Called by one of its own discovery executions when it settles: publishes
    // each discovered model's reported context capacity to the context manager.

    void publishDiscoveredCapacities(const std::vector<inference::DiscoveredModel>& models);

    // Request cancellation of every execution this capability spawned that is
    // still in flight. Used by the engine's graceful shutdown so outstanding
    // obligations settle through their own states instead of burning the
    // settlement window. It requests cancellation; it does not assert it.
    void cancelAllExecutions();

private:
    StateMachineList& machines_;
    InferenceCapabilitySettings settings_;
    inference::InferenceProviderRegistry& providers_;
    protocol::CapabilityRegistry* capabilityRegistry_;
    configuration::ConfigurationStore* configurationStore_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedExecutionCount_ = 0;
    std::size_t settledExecutionCount_ = 0;
    std::size_t refusedExecutionCount_ = 0;
    std::size_t cancelledExecutionCount_ = 0;
    std::size_t deferredRefusalCount_ = 0;
    std::size_t discoveryCount_ = 0;

    // Executions currently in flight, so the concurrency bound is observable.
    std::size_t inFlight_ = 0;
    std::size_t inFlightDiscoveries_ = 0;

    // In-flight inference requests per session, for the boundary probe.
    std::unordered_map<std::string, std::size_t> inFlightBySession_;

    // Session persistence and NOW observation targets. Null means the engine
    // operates normally without them; the absence is reported, never invented.
    session::SessionReadinessStore& sessionStoreReadiness_;
    std::string sessionScopeName_;
    session::NowTracker* nowTracker_ = nullptr;

    // The context manager that receives discovered model capacities. Null when
    // none is established.
    context::ContextManager* contextManager_ = nullptr;

    // Weak references to spawned executions, for graceful shutdown only.
    std::vector<std::weak_ptr<InferenceRequestExecution>> spawnedExecutions_;
};

}

#endif // MORIARTY_ENGINE_INFERENCE_CAPABILITIES_H