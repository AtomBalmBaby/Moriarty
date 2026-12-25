#ifndef MORIARTY_ENGINE_PROVIDER_CONNECTION_H
#define MORIARTY_ENGINE_PROVIDER_CONNECTION_H

//
// The provider connection state machine (Mission 11.1, §7).
//
// A provider connection runs in its own execution thread. It monitors its
// outgoing inference queue. When an inference request is available it:
//
//  1. obtains the request;
//  2. communicates with the configured provider;
//  3. receives the provider stream;
//  4. assembles and publishes evolving information into NOW;
//  5. resolves complete components;
//  6. publishes settled information through the existing persistence
//     infrastructure;
//  7. returns to waiting.
//
// The provider connection does not require knowledge of the agentic loop. It
// consumes outgoing inference requests and produces incoming inference
// information. Provider-specific protocol handling, tool syntax, connection
// lifecycle, cancellation and timeouts belong to this subsystem: the driver is
// resolved through the existing provider registry and the existing provider
// configuration interpretation, and network work runs in the driver's own
// isolated context. The connection performs bounded stream interpretation and
// publication per opportunity and never blocks beyond its own bounded waits.
//

#include <chrono>
#include <memory>
#include <string>
#include <vector>

#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/mission_commander.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/model_tool_adapter.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::connection
{

// Explicit resource boundaries and selection for one provider connection.
struct ProviderConnectionSettings
{
    // The configured provider entry selection. Empty selects the intent role.
    std::string providerSelection;

    // The model override, when one is selected.
    std::string modelOverride;

    // Whether model tool descriptors are encoded for requests.
    bool includeTools = true;

    // Bounded blocking wait on the outgoing queue per waiting opportunity.
    std::chrono::milliseconds pollInterval{ 50 };

    // The connection's own no-progress bound: this long without received bytes
    // is a reported timeout, checked by the connection itself. Two hours by
    // default, so a genuine prefill of a large context is never cut short.
    // Zero removes the bound.
    std::chrono::milliseconds idleTimeout{ 7200000 };

    // The connection's own absolute duration bound, checked by the connection
    // itself. Zero means no absolute limit: progression is bounded by real
    // provider progress instead.
    std::chrono::milliseconds totalTimeout{ 0 };

    // Bounded event publication performed per streaming opportunity.
    std::size_t streamIncrementEvents = 256;

    bool validate(std::string& message) const;

    // Both bounds load through the existing engine configuration infrastructure.
    // An absent section is not an error: every value takes its documented
    // default. A present section of the wrong kind is reported.
    static bool loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                      ProviderConnectionSettings& output, std::string& message);
};

// Which of the connection's own bounds actually fired. A zero bound is no
// bound, so an unlimited connection reports no bound at all.
enum class TimeoutBound
{
    NONE,

    // No provider progress for the no-progress bound.
    NO_PROGRESS,

    // The absolute duration bound.
    ABSOLUTE_DURATION
};

// Implementation-specific states of one provider connection.
namespace conn
{

enum State : StateValue
{
    // Monitor the outgoing inference queue with a bounded blocking wait.
    // Completes when a request is available. Outgoing: RESOLVE, or stay.
    WAIT = 0x0100,

    // Resolve the configured provider entry, the driver and the tool encoding,
    // and begin the streaming request. Outgoing: STREAM, SETTLE (reported
    // failure), or stay while the configuration is unavailable.
    RESOLVE = 0x0101,

    // Receive and interpret the provider stream within bounded increments,
    // publishing evolving information into NOW and accumulating resolved
    // components. Outgoing: SETTLE on completion, failure or abort.
    STREAM = 0x0102,

    // Account for the known outcome, publish the terminal NOW fact and release
    // owned resources. Outgoing: PERSIST (when a session identity is carried),
    // WAIT otherwise.
    SETTLE = 0x0103,

    // Commit the resolved outcome's coherent WAS records exactly once through
    // the existing persistence boundary and observe that commitment.
    // Outgoing: WAIT.
    PERSIST = 0x0104,

    // Settle and finish. Outgoing: FINISHED.
    SHUTDOWN = 0x0105
};

}

class ProviderConnection final : public StateMachine
{
public:
    ProviderConnection(ProviderConnectionSettings settings,
                       std::string sessionId,
                       queue::OutgoingInferenceQueue* outgoing,
                       inference::InferenceProviderRegistry& providers,
                       configuration::ConfigurationStore* configurationStore,
                       protocol::CapabilityRegistry* capabilityRegistry,
                       std::shared_ptr<session::SessionStore> sessionStore,
                       session::NowTracker* nowTracker,
                       commander::MissionCommanderRegistry* commanders = nullptr);

    ~ProviderConnection() override;

    ProviderConnection(const ProviderConnection&) = delete;
    ProviderConnection& operator=(const ProviderConnection&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Cancellation is directed to this executing subsystem. It requests
    // cancellation of the connection's active request; it does not assert it.
    void requestCancellation();

    // Accounting for verification only. Counts, never contents.
    std::size_t requestsServed() const;
    std::size_t eventsPublished() const;

    // The WAS commitment accounting of the most recently settled request.
    bool persistenceConfirmed() const;
    const std::string& persistenceMessage() const;

protected:
    void execute() override;

    // The connection performs its own blocking queue wait inside WAIT, so the
    // between-opportunity interval is short.
    std::chrono::milliseconds executionWait() const override;

private:
    void resolve();
    void submit();
    void stream();
    void settle();
    void persist();
    TimeoutBound elapsedBound() const;
    void publishEvent(const inference::InferenceEvent& event);
    // Tool calls streamed before a failure or abort are preserved as
    // incomplete information with their available arguments, identity and
    // the failure that settled the request.
    void preserveStreamedCallsIncomplete(const std::string& failureReason);
    // Mission 21: a provider-reported rejected tool invocation is notified to
    // the session's Mission Commander once its rejection evidence is committed
    // in WAS. The occurrence carries the rejection event identity so the
    // commander coalesces duplicate notifications and never injects the same
    // corrective instruction twice. Absence stays absence: with no registry or
    // no commander nothing is published, and the committed evidence stands.
    void notifyRejectedToolCall(const inference::RejectedToolCall& rejection);
    // The rejection occurrences of the most recently settled request, notified
    // after its WAS commitment succeeded, together with the request identity
    // they belong to.
    std::vector<inference::RejectedToolCall> notifiedRejections_;
    std::string notifiedRequestId_;

    ProviderConnectionSettings settings_;
    std::string sessionId_;
    queue::OutgoingInferenceQueue* outgoing_;
    inference::InferenceProviderRegistry& providers_;
    configuration::ConfigurationStore* configurationStore_;
    protocol::CapabilityRegistry* capabilityRegistry_;
    std::shared_ptr<session::SessionStore> sessionStore_;
    session::NowTracker* nowTracker_;
    commander::MissionCommanderRegistry* commanders_;

    // The request currently being served.
    queue::OutgoingInferenceRequest activeRequest_;

    inference::ModelToolAdapter adapter_;
    std::shared_ptr<inference::InferenceProvider> provider_;
    std::shared_ptr<inference::InferenceSession> session_;

    inference::ProviderSessionConfig sessionConfig_;
    std::string providerLabel_;
    std::string providerIdentity_;

    // Accumulated coherent result of the request being served.
    inference::InferenceResult accumulated_;
    std::vector<inference::InferenceEvent> pendingEvents_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::steady_clock::time_point lastProgressAt_{};

    bool cancellationRequested_ = false;

    std::size_t requestsServed_ = 0;
    std::size_t eventsPublished_ = 0;

    // WAS commitment of the settled request.
    bool persistenceSubmitted_ = false;
    bool persistenceConfirmed_ = false;
    std::string persistOwner_;
    std::string persistedRequestId_;
    std::string persistenceMessage_;
    std::shared_ptr<session::CommitCompletionOutcome> persistenceOutcome_;
};

}

#endif // MORIARTY_ENGINE_PROVIDER_CONNECTION_H