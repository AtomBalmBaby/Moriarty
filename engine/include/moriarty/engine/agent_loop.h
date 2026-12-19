#ifndef MORIARTY_ENGINE_AGENT_LOOP_H
#define MORIARTY_ENGINE_AGENT_LOOP_H

#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine::agent
{

struct AgentLoopSettings
{
    std::size_t repetitionLimit = 3;
    std::chrono::milliseconds pollingInterval{100};
    bool validate(std::string& message) const;
};

enum class PendingDisposition
{
    Undecided,
    Send,
    Withhold,
    Delete
};

struct AgentStatus
{
    std::string sessionId;
    StateValue state = system::INITIALIZING;
    bool paused = false;
    bool inferenceInFlight = false;
    bool toolInFlight = false;
    bool stopped = false;
    std::string interventionReason;
    std::size_t pendingResultCount = 0;
};

namespace loop
{

enum State : StateValue
{
    OBSERVE = 0x0100,
    INFER = 0x0101,
    AWAIT_INFERENCE = 0x0102,
    DISPATCH_TOOL = 0x0103,
    AWAIT_TOOL = 0x0104,
    PAUSE = 0x0105,
    SHUTDOWN_LOOP = 0x0106
};

}

class AgentLoop final : public StateMachine, public protocol::InvocationEmitter
{
public:
    AgentLoop(StateMachineList& machines,
              AgentLoopSettings settings,
              std::string sessionId,
              std::shared_ptr<session::SessionStore> store,
              protocol::CapabilityRegistry* registry,
              context::ContextManager* contextManager,
              notifications::ChangeDispatcher* changeDispatcher,
              session::NowTracker* nowTracker);

    ~AgentLoop() override;

    AgentLoop(const AgentLoop&) = delete;
    AgentLoop& operator=(const AgentLoop&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    void pause();
    void resume();
    void stop();
    void requestCancellation();

    bool submitUserMessage(const std::string& content,
                           PendingDisposition disposition = PendingDisposition::Undecided);

    bool sendPendingResult(const std::string& invocationId);
    bool withholdPendingResult(const std::string& invocationId);
    bool deletePendingResult(const std::string& invocationId);

    AgentStatus status() const;

    void emit(std::string_view streamId, std::string_view topic,
              protocol::StreamPhase phase, const protocol::Value& content) override;
    bool defer(std::string_view correlationId,
               const protocol::InvocationCancellation& cancellation) override;
    void settle(std::string_view correlationId,
                const protocol::InvocationOutcome& outcome) override;

protected:
    void execute() override;

private:
    void observe();
    void startInference(const std::string& prompt);
    void dispatchNextTool();
    void settleToolResult(const std::string& correlationId,
                          const protocol::InvocationOutcome& outcome);
    void appendToolResult(const session::SessionRecord& invocation,
                          const std::string& status,
                          const std::string& payload);
    bool contextPrompt(std::string& systemPrompt) const;

    StateMachineList& machines_;
    AgentLoopSettings settings_;
    std::string sessionId_;
    std::shared_ptr<session::SessionStore> store_;
    protocol::CapabilityRegistry* registry_;
    context::ContextManager* contextManager_;
    notifications::ChangeDispatcher* changeDispatcher_;
    session::NowTracker* nowTracker_;

    notifications::SubscriptionId subscriptionId_ = notifications::subscriptionIdNone;

    mutable std::mutex mutex_;
    bool paused_ = false;
    bool stopped_ = false;
    bool inferenceInFlight_ = false;
    bool toolInFlight_ = false;
    bool cancellationRequested_ = false;
    std::string interventionReason_;

    session::Submitted<session::HistoryOutcome> history_;
    session::Submitted<session::RepetitionOutcome> repetitionCheck_;
    std::int64_t observedSeq_ = 0;
    std::int64_t lastUserSeq_ = 0;
    std::int64_t lastToolDispatchSeq_ = 0;
    std::int64_t lastToolResultSeq_ = 0;
    std::string lastUserContent_;
    std::string activeInferenceCorrelation_;
    std::string activeToolCorrelation_;
    std::string activeToolInvocationId_;
    std::string activeToolOperation_;
    std::string activeToolConditionFingerprint_;
    std::unordered_map<std::string, std::size_t> repetitionCounts_;
    std::unordered_map<std::string, bool> pendingResults_;
    std::vector<session::SessionRecord> pendingToolRecords_;
    bool continueAfterToolResult_ = false;
    std::chrono::steady_clock::time_point lastObserveAt_{};
};

}

#endif
