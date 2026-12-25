#ifndef MORIARTY_ENGINE_AGENT_LOOP_H
#define MORIARTY_ENGINE_AGENT_LOOP_H

//
// The native agentic loop (Mission 11.1, §5).
//
// The agentic loop is a simple information dispatcher. It spends most of its
// lifetime in WAIT. In WAIT it examines the session database and NOW for newly
// available actionable information. Its responsibilities are:
//
//   - Observe newly available user messages.
//   - Observe complete model-generated tool invocations.
//   - Observe resolved tool results.
//   - Request creation of appropriate tool workers.
//   - Submit work to existing persistent workers.
//   - Arrange delivery of eligible information to the outgoing inference queue.
//   - Return to WAIT.
//
// It does not execute tools. It does not communicate with inference providers.
// It does not assemble inference streams. It does not duplicate the context
// manager. It does not monitor another state machine's internal execution
// state. It requires no flags such as inferenceInFlight_, toolInFlight_ or
// continueAfterToolResult_: the provider and tool workers already own their
// respective lifecycles. The loop requests work and returns to WAIT.
//
// The loop runs in its own independent OS execution thread, registered through
// the threaded registry; its execution routine and waiting are owned by the
// instance itself. Lifecycle is represented by the published state alone; no
// Boolean flag duplicates lifecycle progression. Genuinely orthogonal
// conditions — pause, stop, the operator's pending delivery dispositions and
// the selected provider/model — remain independent of lifecycle state.
//
// NOW and WAS: the loop operates on coherent, eligible, committed information.
// Only complete, coherent tool invocations are executable. Only eligible,
// sufficiently resolved information is submitted for subsequent inference,
// through the one outgoing inference queue — there is no separate, special
// continuation implementation for tool results. Stable identities and
// authoritative execution records prevent duplicate side effects and duplicate
// delivery.
//

#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/execution_deadlines.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/threaded_registry.h"
#include "moriarty/engine/tool_workers.h"

namespace moriarty::engine::agent
{

struct AgentLoopSettings
{
    std::chrono::milliseconds pollingInterval{ 100 };

    // The loop's own bound for observing that committed information became
    // visible in the authoritative records. Checked by the loop itself.
    std::chrono::milliseconds observationTimeout{ 60000 };

    bool validate(std::string& message) const;

    // The one authoritative execution deadline policy. Every dispatched
    // execution takes its deadline from it, and the independent deadline monitor
    // measures outstanding invocations against the same policy. Neither derives
    // a bound of its own.
    execution::DeadlinePolicy deadlinePolicy;
};

// The operator's delivery disposition of a committed tool result. Orthogonal
// operator input, not lifecycle progression.
enum class PendingDisposition
{
    Undecided,
    Send,
    Withhold,
    Delete
};

// One dispatched tool invocation awaiting its committed result, with the
// durable information about how long it has been awaiting it.
struct PendingInvocation
{
    // The committed tool invocation record identity.
    std::string id;

    // The operation address the invocation carries.
    std::string operation;

    // The invocation's own originating time in epoch milliseconds, taken from its
    // committed record and therefore durable across a restart. Zero when that
    // origin was never captured.
    std::int64_t outstandingAtMillis = 0;

    // How long the invocation has been outstanding, in milliseconds. Negative
    // when its origin was never captured: nothing is estimated in its place.
    std::int64_t ageMillis = -1;

    // The deadline this policy gives the invocation's operation, in milliseconds.
    std::int64_t deadlineMillis = 0;
};

struct AgentStatus
{
    std::string sessionId;
    StateValue state = system::INITIALIZING;

    bool paused = false;
    bool stopped = false;

    std::string interventionReason;

    // Committed tool results currently withheld, awaiting the operator's
    // delivery decision.
    std::size_t pendingResultCount = 0;

    // Dispatched tool invocations whose results have not yet been committed,
    // carried with their durable outstanding information so an operator can see
    // how long one has been sitting outstanding and cancel it individually.
    std::vector<PendingInvocation> pendingInvocations;

    // The same identities as bare strings, kept for consumers that read only the
    // identities.
    std::vector<std::string> pendingInvocationIds;

    // Committed tool results whose delivery has not yet been arranged:
    // withheld results remain here awaiting the operator's decision.
    std::vector<std::string> pendingResultIds;

    // Count of arranged outgoing inference requests. Orthogonal accounting.
    std::size_t deliveredRequestCount = 0;

    // The immutable context revision the last arranged request carried.
    std::int64_t lastDeliveredContextRevision = 0;

    // The reasoning token budget this session's setting carries, when one of
    // the ladder's rungs is selected. Absence means Auto: no budget is asked
    // for. The setting is orthogonal to lifecycle progression and is applied
    // on the next arranged request without an engine restart.
    std::optional<std::int64_t> reasoningBudgetTokens;
};

namespace loop
{

enum State : StateValue
{
    // Wait for eligible coherent information. Examine the session database and
    // NOW for newly available actionable information: a new user message, a
    // complete model-generated tool invocation, or a resolved tool result.
    // Completes when actionable information is found. Outgoing: DISPATCH,
    // ARRANGE_DELIVERY, SHUTDOWN, or stay.
    WAIT = 0x0100,

    // Request creation of a tool worker for the next complete eligible
    // invocation, or submit work to an existing persistent worker. The worker
    // owns its own execution; the loop returns to WAIT.
    // Outgoing: WAIT, SHUTDOWN.
    DISPATCH = 0x0101,

    // Arrange delivery of eligible information to the outgoing inference
    // queue. A new user message and an eligible completed tool result cause an
    // ordinary request through the one queue. Completes when the request is
    // arranged. Outgoing: WAIT, SHUTDOWN, or stay while paused.
    ARRANGE_DELIVERY = 0x0102,

    // Settle outstanding obligations and finish. Outgoing: FINISHED.
    SHUTDOWN = 0x0103
};

}

class AgentLoop final : public StateMachine
{
public:
    AgentLoop(ThreadedRegistry& workers,
              AgentLoopSettings settings,
              std::string sessionId,
              std::shared_ptr<session::SessionStore> store,
              protocol::CapabilityRegistry* registry,
              queue::OutgoingInferenceQueue* outgoing,
              session::NowTracker* nowTracker = nullptr,
              context::ContextManager* contextManager = nullptr,
              projects::WorkspaceResolver* workspaceResolver = nullptr);

    ~AgentLoop() override;

    AgentLoop(const AgentLoop&) = delete;
    AgentLoop& operator=(const AgentLoop&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // Orthogonal operator requests, independent of lifecycle progression.
    void pause();
    void resume();
    void stop();

    // Cancellation is directed to the appropriate executing subsystem: the
    // workers this loop requested. It requests cancellation; it does not
    // assert it, and those subsystems report what actually happened.
    void requestCancellation();

    // Commit one operator direction as a durable user message. The loop
    // observes it in the authoritative records and arranges its delivery.
    bool submitUserMessage(const std::string& content,
                           const std::string& provider = std::string(),
                           const std::string& model = std::string());

    // The same submission, reporting what actually happened. A direction that
    // could not be committed is refused with its real reason; acceptance is
    // never reported for a commitment that did not occur.
    bool submitUserMessage(const std::string& content, const std::string& provider,
                           const std::string& model, std::string& failureMessage);

    bool sendPendingResult(const std::string& invocationId);
    bool withholdPendingResult(const std::string& invocationId);
    bool deletePendingResult(const std::string& invocationId);
    void deleteAllPendingResults();

    // Terminate the execution behind one outstanding tool invocation, through
    // the responsible execution subsystem. It reports what actually happened:
    // an identity this engine does not hold, or an invocation whose command is
    // not executing, is refused rather than reported as terminated.
    bool cancelInvocation(const std::string& invocationId, std::string& report);

    // Bring one unsettled tool invocation to a truthful terminal settlement
    // through the ordinary persistence boundary. This is execution lifecycle
    // recovery, not an exception to inference scheduling: the invocation stops
    // gating delivery because its result is committed, and what it says is only
    // what is actually known. The disposition distinguishes a confirmed
    // cancellation whose result never committed from an execution whose outcome
    // is unknown; the two are never collapsed into one. Once the invocation is
    // settled, the existing delivery mechanism carries corrective instructions
    // normally and no supervisory gate is bypassed.
    bool settleOrphanedInvocation(const std::string& invocationId,
                                  const std::string& disposition,
                                  const std::string& content,
                                  std::string& report);

    // The repetition admission guard the loop hands to the tool workers it
    // dispatches (the ported Twinny repeat guard). Null leaves admission
    // unguarded as before. The loop holds this dependency; it contains no
    // repetition detection logic itself.
    void setToolRepetitionGuard(workers::ToolRepetitionGuard* guard);

    bool initialScanComplete() const;

    // The session's reasoning token budget setting (Mission 13.3): the rung
    // the operator selected, applied on the next arranged request without an
    // engine restart. The value is validated against the established ladder;
    // a value off the ladder is refused with its reason, never coerced.
    bool setReasoningBudgetTokens(std::int64_t tokens, std::string& refusalMessage);

    // The rung currently held, reported as-is. Absence is Auto.
    std::optional<std::int64_t> reasoningBudgetTokens() const;

    AgentStatus status() const;

protected:
    void execute() override;

private:
    // One committed tool invocation eligible for dispatch, recovered from
    // authoritative records.
    struct InvocationCandidate
    {
        std::string recordId;
        std::string operation;
        std::string functionName;
        std::string callId;
        protocol::Value arguments;
    };

    // Bounded observation of authoritative history. Returns whether records
    // were observed, and reports failure truthfully.
    enum class HistoryObservation
    {
        Pending,
        Observed,
        Failed
    };

    HistoryObservation observeHistory();
    void processObservedRecords(const std::vector<session::SessionRecord>& records);
    void dispatchNext();
    void arrangeDelivery();
    // Whether eligible information may be arranged into an outgoing request:
    // no dispatched invocation may lack its committed result, and no withheld
    // result may await the operator's decision.
    bool deliveryReady() const;
    std::shared_ptr<workers::BashSessionWorker> ensureBashWorker();
    void requestInterruption(const std::string& reason);
    // The stable identity of one operator direction. It carries this instance's
    // own tag, so an identity is never reused across loop recreations.
    // It advances the operator sequence under the loop mutex.

    ThreadedRegistry& workers_;
    AgentLoopSettings settings_;
    std::string sessionId_;
    std::shared_ptr<session::SessionStore> store_;
    protocol::CapabilityRegistry* registry_;
    queue::OutgoingInferenceQueue* outgoing_;
    session::NowTracker* nowTracker_;

    mutable std::mutex mutex_;
    std::atomic<bool> paused_{ false };
    std::atomic<bool> stopped_{ false };
    std::string interventionReason_;
    std::string selectedProvider_;
    std::string selectedModel_;
    // The session's reasoning token budget setting (Mission 13.3): one rung of
    // the established ladder, or absence for Auto. Orthogonal operator input,
    // carried by every arranged request from the moment it is set.
    std::optional<std::int64_t> reasoningBudgetTokens_;

    // Authoritative history observation.
    session::Submitted<session::HistoryOutcome> history_;
    std::string historyOwner_;
    std::uint64_t historySubmitCount_ = 0;
    std::int64_t observedSeq_ = 0;
    std::chrono::steady_clock::time_point lastObserveAt_{};
    std::atomic<bool> initialScanDone_{ false };

    // The context manager is the sole authority for session context
    // construction. The loop obtains every session-backed request's messages
    // and its immutable revision from it; it never assembles an inference
    // context itself and keeps no alternative message-log authority.
    context::ContextManager* contextManager_;

    // The workspace resolution the persistent Bash session uses to establish a
    // command's working directory through the session's project association
    // (Mission 11.7 defect correction). Null leaves commands running in the
    // engine's working directory as before.
    projects::WorkspaceResolver* workspaceResolver_;
    std::unordered_set<std::string> processedRecordIds_;
    std::string lastUserContent_;

    // Identity bookkeeping preventing duplicate side effects and delivery.
    std::unordered_set<std::string> consumedUserRecords_;
    // Operator directions submitted while the initial scan is in progress.
    // They become actionable only when processObservedRecords sees their
    // authoritative committed record; restart has an empty set.
    std::unordered_set<std::string> outstandingUserRecordIds_;
    std::unordered_set<std::string> deliveredRequestIds_;
    std::unordered_set<std::string> dispatchedInvocationIds_;
    // Invocations whose work was actually requested: a worker created or work
    // submitted to a persistent worker. Delivery gating reads this set, so a
    // request is never arranged before its necessary results are available.
    std::unordered_set<std::string> dispatchedForExecution_;
    std::unordered_set<std::string> knownResultInvocations_;
    std::unordered_set<std::string> deliveredResults_;

    // Model tool-call identities excluded from delivered inference requests:
    // withheld and deleted committed results.
    std::unordered_set<std::string> excludedCallIds_;

    // Invocation record identity -> model tool-call identity, from committed
    // records. Used to give tool results their correct tool-call identity.
    std::unordered_map<std::string, std::string> invocationCallIds_;
    // Reverse lookup: model tool-call identity -> invocation record identity.
    // Provider requests carry canonical tool-result call IDs; this identity
    // lets the loop persist exactly which result obligations were delivered.
    std::unordered_map<std::string, std::string> toolCallInvocationIds_;

    // Invocation identities committed by a settled request's explicit delivery
    // evidence. This reconciles pre/post record ordering without guessing from
    // record sequence positions.
    std::unordered_set<std::string> settledDeliveredResultIds_;

    // Invocation record identity -> the operation address it carries, and ->
    // its own originating time in epoch milliseconds from its committed record.
    // Both are durable information read from authoritative records; neither is
    // estimated, and an origin that was never captured stays zero.
    std::unordered_map<std::string, std::string> invocationOperations_;
    std::unordered_map<std::string, std::int64_t> invocationOutstandingAtMillis_;

    // Committed tool invocations awaiting dispatch, in discovery order.
    std::vector<InvocationCandidate> pendingInvocations_;

    // True when an eligible committed tool result awaits delivery arrangement.
    std::atomic<bool> deliveryNeeded_ = false;

    // Operator delivery dispositions of committed tool results.
    std::unordered_map<std::string, PendingDisposition> pendingDispositions_;

    // Stable outgoing request identity sequence.
    std::uint64_t requestSeq_ = 0;
    std::uint64_t operatorSeq_ = 0;

    // This instance's own identity tag, established when the loop was created.
    // Every operator record identity carries it, so a recreated instance never
    // reuses an operator record identity the authoritative history already
    // carries, and commit-once never suppresses an accepted instruction as a
    // duplicate of one an earlier instance committed.
    std::string instanceTag_;

    // Process-wide discriminator, so instance tags stay distinct for instances
    // created within the same millisecond.
    static std::atomic<std::uint64_t> instanceCounter;

    // The immutable context revision the last arranged request carried.
    std::int64_t lastDeliveredContextRevision_ = 0;

    // Persistent workers this loop spawned, for cancellation and identity.
    std::unordered_map<std::string, std::weak_ptr<workers::BashSessionWorker>> bashWorkers_;
    std::vector<std::weak_ptr<workers::ToolWorker>> spawnedWorkers_;

    // The repetition admission guard handed to dispatched tool workers. Set
    // through the setter; the loop itself contains no repetition detection.
    workers::ToolRepetitionGuard* repetitionGuard_ = nullptr;
};

}

#endif // MORIARTY_ENGINE_AGENT_LOOP_H