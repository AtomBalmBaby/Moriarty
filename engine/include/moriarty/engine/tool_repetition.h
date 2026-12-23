#ifndef MORIARTY_ENGINE_TOOL_REPETITION_H
#define MORIARTY_ENGINE_TOOL_REPETITION_H

//
// Tool repetition intervention — the ported Twinny repeat guard.
//
// The original Twinny tool loop stops a model that keeps asking for what it
// already has: identical calls keyed by name and normalized arguments, counted
// against a three-call bound, refused before execution with a corrective
// message delivered through the ordinary tool-result path. This module ports
// that established semantics to the native engine at the common tool-dispatch
// admission boundary, so native and remotely supplied capabilities are covered
// identically, extended to a bounded lookback window: the guard considers the
// session's last N actual tool executions and matching executions need not be
// consecutive.
//
// It is one small indexed database query and one deterministic admission
// decision, not a subsystem:
//
//   - No separate repetition-history database, no duplicated in-memory
//     execution history, no continuously running detector, no dedicated
//     monitoring state machine and no per-tool implementations of the same
//     detector exist.
//   - The repetition evidence is read from the authoritative session database
//     through the existing SessionStore retrieval boundary: the originating
//     session's last N actual tool executions within its persistent
//     Repetition lookback setting (default 20, minimum 3), each invocation
//     joined to its correlated committed result through the authoritative
//     correlation identity, selected before any operation or argument
//     filtering. A synthetic repetition-refusal result is never execution
//     evidence.
//   - The corrective warning is committed truthfully through the existing WAS
//     persistence as the refused invocation's correlated result. It is never
//     an executed tool result, so it never counts toward a later repetition.
//   - Detection logic never lives in AgentLoop: the tool workers consult this
//     guard at their own admission step and act on its decision.
//
// The intervention is independent of the Auto-continue setting and of the
// Mission Commander's availability: the refusal and its delivery proceed
// regardless. The occurrence published for the Mission Commander is recorded
// by the commander; no supervisory decision is established in response.
//

#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/mission_commander.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/session.h"

namespace moriarty::engine::workers
{

// The corrective warning, stated exactly once and delivered through the
// ordinary tool-result mechanism.
constexpr const char* repetitionWarning =
    "WARNING: You have performed the same tool call three times within the "
    "repetition lookback window and the output has not changed. "
    "This redundant invocation was not executed. Try a different approach.";

// The number of matching executions within the lookback window that establish
// the guard: the three most recent executions whose effective operation and
// canonical arguments match the proposal. They need not be consecutive.
constexpr std::int64_t repetitionThreshold = 3;

// One deterministic admission decision.
struct RepetitionDecision
{
    // True when the proposal was intercepted before execution.
    bool intercepted = false;

    // The three most recent matching executions observed within the lookback
    // window behind the proposal.
    std::int64_t repetitionCount = 0;

    // References to those three matching executions: their invocation record
    // identities and committed sequence positions, oldest first.
    std::vector<std::string> precedingInvocationIds;
    std::vector<std::int64_t> precedingSeqs;

    // The intervention reason, reported truthfully.
    std::string reason;
};

class ToolRepetitionGuard
{
public:
    explicit ToolRepetitionGuard(commander::MissionCommanderRegistry* commanders = nullptr);

    ToolRepetitionGuard(const ToolRepetitionGuard&) = delete;
    ToolRepetitionGuard& operator=(const ToolRepetitionGuard&) = delete;

    // Submit the single bounded retrieval of the originating session's last
    // lookback-window actual tool executions, bounded by the session's
    // persistent Repetition lookback setting. Never blocks; the caller
    // observes completion through the existing scope boundary.
    session::Submitted<session::RecentExecutionsOutcome> observe(
        session::SessionStore& store, const std::string& sessionId, const std::string& owner);

    // The deterministic admission decision: within the retrieved window the
    // three most recent executions whose effective operation and canonical
    // argument identity match the proposal are selected — they need not be
    // consecutive — and the proposal is intercepted when their three committed
    // result contents are equivalent excluding incidental execution metadata.
    // Fewer than three matching executions within the window, or a genuinely
    // changed result among them, never intercept.
    static RepetitionDecision decide(const std::string& operation,
                                     const protocol::Value& arguments,
                                     const std::vector<session::RecentExecution>& recent);

    // The canonical argument identity: compact JSON with object keys in
    // lexicographic order and numeric values normalized, so key order, spacing
    // and numeric form never create a false difference.
    static std::string canonicalArguments(const protocol::Value& arguments);

    // The canonical identity of one committed argument text, parsed through
    // the existing JSON boundary. Unparseable text stays absence (empty) and
    // is never repaired.
    static std::string canonicalArgumentsJson(const std::string& committedJson);

    // Publish the intervention occurrence for the Mission Commander of the
    // originating session through the existing notification infrastructure.
    // Absence stays absence: with no registry or no commander the intervention
    // itself still proceeds.
    void publishIntervention(const std::string& sessionId,
                             const std::string& invocationRecordId,
                             const std::string& operation,
                             const RepetitionDecision& decision) const;

    commander::MissionCommanderRegistry* commanders() const;

    // The effective per-session repetition lookback as the guard holds it, for
    // operator status reporting: refreshed from authoritative retrievals and
    // from operator settings, and the documented default until observed.
    std::int64_t lookback(const std::string& sessionId) const;

    // Whether the effective lookback is persisted for the session.
    bool lookbackPersisted(const std::string& sessionId) const;

    // Record the authoritative lookback for one session.
    void rememberLookback(const std::string& sessionId, std::int64_t value, bool persisted);

    // Whether the guard holds any recorded setting for one session.
    bool holdsLookback(const std::string& sessionId) const;

private:
    struct LookbackSetting
    {
        std::int64_t value = session::defaultRepetitionLookback;
        bool persisted = false;
    };

    commander::MissionCommanderRegistry* commanders_;
    mutable std::mutex lookbackMutex_;
    std::unordered_map<std::string, LookbackSetting> lookbackBySession_;
};

}

#endif // MORIARTY_ENGINE_TOOL_REPETITION_H