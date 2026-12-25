#ifndef MORIARTY_ENGINE_SESSION_H
#define MORIARTY_ENGINE_SESSION_H

//
// Native session persistence and NOW information (Mission 10, §1 and §2).
//
// The central principle: the inference context is a disposable working
// projection of persistent session information; it is not the authoritative
// storage of that information. This module establishes the authoritative
// side: sessions, their coherent typed records, execution records, TODOs,
// context reconstruction records and handoff records, persisted through the
// existing SQLite infrastructure and the existing per-scope database execution
// boundary. No second database subsystem, no per-capability table and no
// competing authority is introduced.
//
// NOW/WAS separation:
//
//  - NOW is information currently being produced and assembled. It lives here
//    as bounded runtime observation (NowTracker): evolving information that
//    interested consumers read independently. It is never authoritative and
//    never survives a crash uncommitted; that is stated rather than papered
//    over.
//  - WAS is coherent, resolved information committed as durable records. Each
//    producing subsystem decides when its information is sufficiently resolved.
//    A completed component is committed exactly once: record identities are
//    stable and assigned by the producer, and a repeated commit of the same
//    identity is reported as already-committed rather than committed twice
//    merely because several consumers observed it.
//
// Committed-change notification: the existing dispatcher is used unchanged.
// Notifications say information changed; consumers retrieve authoritative
// records themselves. No centralized transition controller exists.
//
// Session identity is independent of any inference request, active context,
// model, provider, extension connection or engine process lifetime. Sessions
// survive an actual process restart because their records are durable.
//
// Truthfulness: failed, cancelled and interrupted outcomes are recorded as
// such. An incomplete tool call is recorded as incomplete with its problem;
// it is never recorded as an executable invocation, and a missing result stays
// missing rather than being fabricated.
//

#include <cstddef>
#include <cstdint>
#include <memory>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "moriarty/engine/change_notification.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::session
{

// ---------------------------------------------------------------------------
// Record vocabulary. Kinds are stable strings shared by both languages.
// ---------------------------------------------------------------------------

constexpr const char* recordUserMessage = "user_message";
constexpr const char* recordMissionInstruction = "mission_instruction";
constexpr const char* recordAssistantResponse = "assistant_response";
constexpr const char* recordThinking = "thinking";
constexpr const char* recordToolInvocation = "tool_invocation";
constexpr const char* recordToolResult = "tool_result";
constexpr const char* recordEvidence = "evidence";
// A tool invocation the provider itself rejected and reported through its
// response metadata (Mission 21): committed WAS evidence of the rejection,
// never an executed invocation and never dispatchable.
constexpr const char* recordRejectedToolInvocation = "rejected_tool_invocation";
constexpr const char* recordEvent = "event";

// Handoff lifecycle states, reported truthfully.
constexpr const char* handoffPrepared = "prepared";
constexpr const char* handoffActivated = "activated";
constexpr const char* handoffSuperseded = "superseded";

// Context projection roles.
constexpr const char* projectionActive = "active";
constexpr const char* projectionCandidate = "candidate";

// ---------------------------------------------------------------------------
// Durable record representations.
// ---------------------------------------------------------------------------

struct SessionInfo
{
    std::string id;
    std::string projectScope;
    std::string title;
    std::string status;
    std::string mission;
    std::string metadata;
    std::string createdAt;
    std::string updatedAt;

    // The committed record count a retrieval computed for this session (the
    // session list reports it); it stays zero where no retrieval computed it.
    std::int64_t recordCount = 0;
};

struct SessionRecord
{
    std::string id;
    std::string sessionId;
    std::int64_t seq = 0;
    std::string kind;
    std::string role;
    std::string requestId;
    std::string parentId;
    std::string content;
    std::string payload;
    std::string recordedAt;
    std::uint64_t originAtMs = 0;
    std::int64_t originSeq = 0;
};

// One independently managed execution attempt against a session. This is the
// foundation for repetition evidence (Mission 10 §10): repeated equivalent
// operations against unchanged relevant conditions can be identified from
// recorded information, and their results compared. It detects absence of
// progress; it is not a language-model repetition detector.
struct SessionExecutionRecord
{
    std::string id;
    std::string sessionId;
    std::int64_t seq = 0;
    std::string operation;
    std::string invocationId;
    std::string conditionFingerprint;
    std::string resultFingerprint;
    std::string outcome;
    std::string recordedAt;
};

// One detected repetition run: the same operation executed repeatedly while
// the relevant recorded condition stayed unchanged.
struct RepetitionRun
{
    std::string operation;
    std::string conditionFingerprint;
    std::int64_t count = 0;
    std::int64_t firstSeq = 0;
    std::int64_t lastSeq = 0;

    // Whether every execution in the run recorded the same result fingerprint.
    bool identicalResults = false;

    // The run shows absence of progress: unchanged conditions and unchanged
    // results across the whole run. Legitimate repetition (changed
    // circumstances) does not appear here.
    bool noProgress = false;
};

struct TodoRecord
{
    std::string id;
    std::string sessionId;
    std::int64_t seq = 0;
    std::string title;
    std::string status;
    std::string details;
    std::string createdAt;
    std::string updatedAt;
};

// One reconstructed context projection record. It describes a working
// projection; it is never the authoritative history and never rewrites it.
struct ContextProjectionRecord
{
    std::string id;
    std::string sessionId;
    std::int64_t revision = 0;
    std::string kind;
    std::int64_t budgetTokens = 0;
    std::int64_t capacityTokens = 0;
    std::int64_t reserveTokens = 0;
    std::int64_t consumedTokens = 0;
    bool tokenEstimated = true;
    std::int64_t itemCount = 0;
    std::string excludedCategories;
    std::int64_t constructionMs = 0;
    std::string handoffId;
    std::string createdAt;
};

struct HandoffRecord
{
    std::string id;
    std::string sessionId;
    std::string report;
    std::string status;
    std::string provider;
    std::string model;
    std::string contextId;
    std::string createdAt;
    std::string activatedAt;
};

// ---------------------------------------------------------------------------
// Completed inference component representation for WAS commitment.
// ---------------------------------------------------------------------------

struct UsageCommit
{
    bool reported = false;
    std::int64_t promptTokens = 0;
    std::int64_t completionTokens = 0;
    std::int64_t totalTokens = 0;
};

struct OriginCommit
{
    std::uint64_t atMs = 0;
    std::int64_t seq = 0;
};

struct TimelineCommit
{
    std::string id;
    std::string kind;
    std::string role;
    std::string content;
    std::string payload;
    std::string parentId;
    OriginCommit origin;
};

struct ToolCallCommit
{
    std::int64_t index = 0;
    std::string callId;
    std::string functionName;
    // The model's own statement of the intended operation, committed alongside
    // the invocation when it supplied one. Empty when none was supplied: a
    // missing purpose is never fabricated, and history keeps whatever was
    // committed regardless of the current configuration setting.
    std::string purpose;

    std::string operation;
    bool operationResolved = false;
    std::string receiver;
    std::string arguments;
    bool argumentsParsed = false;
    // The available argument text, preserved exactly as accumulated when the
    // argument set never parsed into a coherent object.
    std::string availableArguments;
    bool complete = false;
    std::string problem;
};

// One provider-rejected tool invocation, preserved as committed WAS evidence
// (Mission 21): the provider's own reported facts exactly. Never an executed
// invocation and never dispatchable; the durable record carries the reported
// reason and the available argument text with a stable rejection identity, so
// a repeated commitment of the same outcome is reported as already-committed
// rather than duplicated.
struct RejectedCallCommit
{
    // The provider-assigned call identity, when the provider supplied one.
    std::string callId;

    // The model-facing function name exactly as the provider reported it.
    std::string functionName;

    // The provider's own reported reason for the rejection. Absence stays
    // absence and is never invented.
    std::string reason;

    // The available argument text, exactly as the provider streamed it.
    std::string arguments;

    // The provider-reported index of the call within the streamed sequence.
    std::int64_t index = 0;

    // The stable rejection-event identity the driver derived (the provider's
    // call identity when supplied, otherwise the function name with its
    // reported index). Duplicate notifications coalesce on it.
    std::string eventId;

    // When the provider reported the rejection, in epoch milliseconds. Zero
    // when the provider never reported a time; nothing is estimated.
    std::int64_t reportedAtMs = 0;
};

// One resolved inference outcome, committed as coherent WAS records. The
// stable identity is the request identity; repeated commitment of the same
// identity is reported as already-committed, never committed twice.
struct InferenceCompletion
{
    std::string requestId;
    std::string prompt;
    std::string provider;
    std::string model;
    bool succeeded = false;
    std::string text;
    std::string thinking;
    std::string finishReason;
    UsageCommit usage;
    std::string errorCode;
    std::string errorMessage;
    bool errorExecuted = false;
    std::vector<ToolCallCommit> toolCalls;
    // Every tool invocation the provider rejected and reported through its
    // response metadata (Mission 21), preserved as committed WAS evidence:
    // the provider's own reported facts exactly, never an execution, never
    // dispatchable. The rejection identity is stable, so a repeated commitment
    // of the same outcome is reported as already-committed, never duplicated.
    std::vector<RejectedCallCommit> rejectedCalls;
    std::vector<TimelineCommit> timeline;
    // Invocation identities whose committed tool-result records were included
    // in the provider request that settled as this outcome.
    std::vector<std::string> deliveredToolResultIds;
};

// ---------------------------------------------------------------------------
// Operation outcomes. Every outcome carries an explicit success flag and a
// report; absence is reported, never inferred.
// ---------------------------------------------------------------------------

struct CreateSessionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    SessionInfo session;
    bool alreadyExisted = false;
};

struct AppendRecordOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::string recordId;
    std::int64_t seq = 0;
    bool committed = false;
    bool duplicate = false;
};

// One persisted session metadata entry (Mission 13.2). A session setting owned
// by the engine session: it survives interface reloads and engine restarts,
// is independently configurable for each session and is applied without a
// restart. Absence stays absence: a missing key is reported as not found and
// is never invented as a value.
struct SessionMetadataOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    // Whether the key actually exists. Absence stays absence.
    bool found = false;
    std::string value;
};

struct CommitCompletionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::size_t committedCount = 0;
    std::size_t duplicateCount = 0;
};

struct HistoryOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<SessionRecord> records;
};

// One bounded chronological window of a session's committed history. A window is a
// transport page over the existing retrieval contract, never a limit on history: the
// caller advances the offset until the window reports completion, so every committed
// record is still retrieved and none is discarded.
struct HistoryWindowOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<SessionRecord> records;

    // The offset this window started from and the offset the next window starts from.
    // The next offset advances only by the records this window actually returned.
    std::int64_t offset = 0;
    std::int64_t nextOffset = 0;

    // Whether the store found no record after this window's returned records. A
    // window that reports completion is the last window of the committed history.
    bool complete = false;

    // The number of committed records the retrieval filter matches: the whole
    // committed history when no sequence or kind filter applies, and the records
    // after the named sequence otherwise. A consumer presenting progress states
    // this reported information; absence of a reported count stays absence and
    // is never invented as a total.
    std::int64_t total = -1;
};

struct SessionListOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<SessionInfo> sessions;
};

struct GetSessionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    bool found = false;
    SessionInfo session;
    std::int64_t recordCount = 0;
    std::int64_t executionCount = 0;
    std::int64_t todoCount = 0;
};

// One session rename: the title of the existing session is changed. The rename
// never creates a second session and never touches committed history, TODOs or
// execution records. Absence stays absence: a session that does not exist is
// reported as such, never invented.
struct RenameSessionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    bool found = false;
    SessionInfo session;
};

struct ExecutionRecordOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::string recordId;
    std::int64_t seq = 0;
};

// The outcome of one committed-history fingerprint lookup (Mission 20): whether
// a whole-document fingerprint was previously issued by a successful native
// source operation for one session and one canonical file path. A single SQL
// EXISTS query over the committed WAS records establishes it; no history table,
// cache or state machine is introduced.
struct SourceFingerprintOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    // Whether a committed record establishes the fingerprint was previously
    // issued by a successful native source operation for this session and path.
    bool issued = false;
};

struct RepetitionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<RepetitionRun> runs;
};

// One actual tool execution observed for the tool repetition intervention:
// the committed tool invocation joined to its correlated committed result
// through the authoritative correlation identity, by one bounded retrieval
// over the existing session database. It carries the invocation's effective
// operation and its committed argument text exactly as committed, and the
// result's truthful status and content. Incidental execution metadata is not
// part of this representation.
struct RecentExecution
{
    std::string invocationId;
    std::int64_t seq = 0;
    std::string operation;
    std::string arguments;
    std::string status;
    std::string content;
    std::string resultId;
};

struct RecentExecutionsOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;

    // The session's last actual tool executions in chronological order, oldest
    // first. The count is bounded by the requested limit; retrieval cost never
    // grows with the total session history.
    std::vector<RecentExecution> executions;

    // Reported only by the repetition-evidence retrieval: the effective
    // repetition lookback window the retrieval applied, and whether the
    // setting was actually persisted for the session. Absence stays absence.
    std::int64_t lookback = 0;
    bool lookbackPersisted = false;
};

// The metadata key the per-session Repetition lookback setting is persisted
// under: one owned setting per session and key, surviving interface reloads
// and engine restarts.
constexpr const char* repetitionLookbackMetadataKey = "repetition_lookback";

// The default and the minimum of the repetition lookback window: how many of
// the session's most recent actual tool executions the repetition guard
// considers.
constexpr std::int64_t defaultRepetitionLookback = 20;
constexpr std::int64_t minimumRepetitionLookback = 3;

// The effective lookback of one committed persisted value: absence stays the
// default, text that is not a whole number stays the default and is never
// repaired, and a value below the minimum is raised to the minimum.
std::int64_t resolveRepetitionLookback(const std::string& committedValue, bool found);

struct TodoOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    TodoRecord todo;
};

struct TodoListOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<TodoRecord> todos;
};

struct ProjectionOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::string projectionId;
    std::int64_t revision = 0;
};

struct ProjectionFetchOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    bool found = false;
    ContextProjectionRecord projection;
};

struct HandoffOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    bool created = false;
    HandoffRecord handoff;
};

struct HandoffActivateOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    bool activated = false;
    HandoffRecord handoff;
};

struct HandoffListOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<HandoffRecord> handoffs;
};

// The authoritative information a context construction reads: committed
// history, session TODOs and the latest handoff, in one boundary operation.
struct ContextSourceOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    std::vector<SessionRecord> records;
    std::vector<TodoRecord> todos;
    std::vector<HandoffRecord> handoffs;
};

// ---------------------------------------------------------------------------
// One submitted store operation. Submission never blocks. The outcome object
// is filled on the scope's worker thread when the operation completes; the
// submitter observes completion through its own states and then reads it.
// ---------------------------------------------------------------------------

template <typename Outcome>
struct Submitted
{
    std::uint64_t handle = 0;
    std::shared_ptr<Outcome> outcome;
    std::string failureMessage;

    bool submitted() const { return handle != 0 && failureMessage.empty(); }
};

// ---------------------------------------------------------------------------
// The session store: authoritative session information on the existing
// per-scope database execution boundary.
// ---------------------------------------------------------------------------

class SessionStore
{
public:
    explicit SessionStore(std::shared_ptr<database::DatabaseScope> scope,
                          notifications::ChangeDispatcher* changeNotifications = nullptr);

    SessionStore(const SessionStore&) = delete;
    SessionStore& operator=(const SessionStore&) = delete;

    const std::string& scopeName() const;
    std::shared_ptr<database::DatabaseScope> scope() const;
    notifications::ChangeDispatcher* changeNotifications() const;

    // Session lifecycle. Creation is idempotent on the stable session identity:
    // a repeated creation reports the existing session rather than a second one.
    Submitted<CreateSessionOutcome> createSession(const std::string& sessionId,
                                                  const std::string& projectScope,
                                                  const std::string& title,
                                                  const std::string& mission,
                                                  const std::string& metadataJson,
                                                  const std::string& owner);

    Submitted<SessionListOutcome> listSessions(const std::string& owner);

    Submitted<GetSessionOutcome> getSession(const std::string& sessionId,
                                             const std::string& owner);

    // Change the title of the existing session. The rename acts on the session
    // named by its identity; it never creates a second session and never touches
    // committed history, TODOs or execution records. The committed row change is
    // published through the existing notification boundary.
    Submitted<RenameSessionOutcome> renameSession(const std::string& sessionId,
                                                  const std::string& title,
                                                  const std::string& owner);

    // Append one coherent typed history record. The record identity is
    // supplied by the producer and is stable; reappending the same identity
    // reports duplicate rather than committing twice.
    Submitted<AppendRecordOutcome> appendRecord(const std::string& sessionId,
                                                const std::string& recordId,
                                                const std::string& kind,
                                                const std::string& role,
                                                const std::string& requestId,
                                                const std::string& parentId,
                                                const std::string& content,
                                                const std::string& payload,
                                                const std::string& owner);

    // Commit one resolved inference outcome as coherent WAS records in a
    // single transaction: the user message, the assistant response, its
    // thinking, every tool invocation with its true completeness, and the
    // outcome event. Exactly once per request identity.
    Submitted<CommitCompletionOutcome> commitInferenceCompletion(
        const std::string& sessionId, const InferenceCompletion& completion,
        const std::string& owner);

    // Record the result of one tool invocation against its invocation record.
    // Status is reported truthfully; a missing result stays missing.
    Submitted<AppendRecordOutcome> recordToolResult(const std::string& sessionId,
                                                    const std::string& invocationRecordId,
                                                    const std::string& status,
                                                    const std::string& content,
                                                    const std::string& payload,
                                                    const std::string& owner);

    // One persisted session metadata entry. Read from, or written to, the
    // session's durable metadata. A repeated write of the same key replaces the
    // stored value; the entry is owned by the session and never by an interface.
    Submitted<SessionMetadataOutcome> getSessionMetadata(const std::string& sessionId,
                                                          const std::string& key,
                                                          const std::string& owner);

    Submitted<SessionMetadataOutcome> setSessionMetadata(const std::string& sessionId,
                                                          const std::string& key,
                                                          const std::string& value,
                                                          const std::string& owner);

    Submitted<HistoryOutcome> fetchHistory(const std::string& sessionId,
                                           std::int64_t afterSeq,
                                           const std::string& kindFilter,
                                           std::int64_t limit,
                                           const std::string& owner);

    // One bounded chronological window of a session's committed history. The window
    // applies the same chronology fetchHistory applies and returns at most
    // recordLimit records, reporting whether any record remains after them. Successive
    // windows over ascending offsets retrieve the whole committed history, so a window
    // never truncates history away and never reorders it.
    Submitted<HistoryWindowOutcome> fetchHistoryWindow(const std::string& sessionId,
                                                       const std::string& kindFilter,
                                                       std::int64_t afterSeq,
                                                       std::int64_t offset,
                                                       std::int64_t recordLimit,
                                                       const std::string& owner);

    // Execution records: the repetition-evidence foundation.
    Submitted<ExecutionRecordOutcome> recordExecution(const std::string& sessionId,
                                                      const std::string& operation,
                                                      const std::string& invocationId,
                                                      const std::string& conditionFingerprint,
                                                      const std::string& resultFingerprint,
                                                      const std::string& outcome,
                                                      const std::string& owner);

    // Mission 20: whether one whole-document fingerprint was previously issued
    // by a successful native source operation for this session and one canonical
    // file path. One SQL EXISTS query over the committed WAS tool_result records
    // establishes it; no history query retrieves records and no new table exists.
    Submitted<SourceFingerprintOutcome> fingerprintPreviouslyIssued(
        const std::string& sessionId, const std::string& fingerprint,
        const std::string& canonicalPath, const std::string& owner);

    // Identify repeated equivalent operations against unchanged recorded
    // conditions and compare their results. minRun is the minimum run length
    // reported. Absence of progress is reported, not merely identical counts.
    Submitted<RepetitionOutcome> detectRepetition(const std::string& sessionId,
                                                 const std::string& operation,
                                                 std::int64_t minRun,
                                                 const std::string& owner);

    // One bounded retrieval of the session's last actual tool executions: each
    // committed tool invocation joined to its correlated committed result
    // through the authoritative correlation identity, restricted to executions
    // that actually ran (a truthful succeeded or failed result). The rows are
    // selected before any operation or argument filtering, so a matching run
    // interrupted by unrelated executions remains observable. It never blocks
    // and its cost is bounded by the limit, not by the history size.
    Submitted<RecentExecutionsOutcome> fetchRecentExecutions(const std::string& sessionId,
                                                             std::int64_t limit,
                                                             const std::string& owner);
    // One bounded repetition-evidence retrieval for the tool repetition
    // guard: resolve the session's persisted Repetition lookback setting
    // (default 20, minimum 3), then retrieve the last that many actual tool
    // executions through the existing indexed history query. Only invocations
    // whose correlated committed result reports a truthful execution count as
    // evidence; a synthetic repetition-refusal result is never an actual
    // execution. It never blocks and its cost is bounded by the resolved
    // lookback, not by the history size.
    Submitted<RecentExecutionsOutcome> fetchRepetitionWindow(const std::string& sessionId,
                                                             const std::string& owner);

    // Session-scoped TODOs.
    Submitted<TodoOutcome> addTodo(const std::string& sessionId,
                                   const std::string& todoId,
                                   const std::string& title,
                                   const std::string& details,
                                   const std::string& owner);

    Submitted<TodoOutcome> updateTodoStatus(const std::string& sessionId,
                                            const std::string& todoId,
                                            const std::string& status,
                                            const std::string& owner);

    Submitted<TodoListOutcome> listTodos(const std::string& sessionId,
                                         const std::string& owner);

    // Context reconstruction records: a description of a working projection.
    Submitted<ProjectionOutcome> recordContextProjection(const std::string& sessionId,
                                                          const std::string& projectionId,
                                                          const std::string& kind,
                                                          const std::string& handoffId,
                                                          std::int64_t budgetTokens,
                                                          std::int64_t capacityTokens,
                                                          std::int64_t reserveTokens,
                                                          std::int64_t consumedTokens,
                                                          bool tokenEstimated,
                                                          std::int64_t itemCount,
                                                          const std::string& excludedCategoriesJson,
                                                          std::int64_t constructionMs,
                                                          const std::string& owner);

    Submitted<ProjectionFetchOutcome> fetchLatestProjection(const std::string& sessionId,
                                                             const std::string& kind,
                                                             const std::string& owner);

    // Session-preserving handoff records. A handoff never rewrites durable
    // history, TODOs, evidence or execution records; it replaces only the
    // inference-layer projection.
    Submitted<HandoffOutcome> createHandoff(const std::string& sessionId,
                                            const std::string& handoffId,
                                            const std::string& report,
                                            const std::string& provider,
                                            const std::string& model,
                                            const std::string& owner);

    Submitted<HandoffActivateOutcome> activateHandoff(const std::string& handoffId,
                                                       const std::string& contextId,
                                                       const std::string& owner);

    Submitted<HandoffListOutcome> listHandoffs(const std::string& sessionId,
                                               const std::string& owner);

    // One boundary operation returning the authoritative information a
    // context construction reads.
    Submitted<ContextSourceOutcome> fetchContextSource(const std::string& sessionId,
                                                       std::int64_t recordLimit,
                                                       const std::string& owner);

private:
    template <typename Outcome>
    Submitted<Outcome> submitOperation(database::DatabaseOperation operation,
                                       const std::string& owner,
                                       std::shared_ptr<Outcome>& outcome);

    std::shared_ptr<database::DatabaseScope> scope_;
    notifications::ChangeDispatcher* changeNotifications_;
};

// ---------------------------------------------------------------------------
// Published session-store availability. Consumers acquire it and handle its
// absence themselves; there is no central startup dependency resolver.
// ---------------------------------------------------------------------------

enum class SessionStoreReadiness
{
    NotReady,
    Ready,
    Failed
};

class SessionReadinessStore
{
public:
    SessionReadinessStore() = default;

    void publishReady(const std::string& scopeName, std::shared_ptr<SessionStore> store);
    void publishFailed(const std::string& scopeName, const std::string& reason);
    void removeScope(const std::string& scopeName);

    SessionStoreReadiness readiness(const std::string& scopeName) const;
    std::shared_ptr<SessionStore> tryAcquire(const std::string& scopeName) const;
    std::string failureReason(const std::string& scopeName) const;

private:
    struct Entry
    {
        SessionStoreReadiness readiness = SessionStoreReadiness::NotReady;
        std::shared_ptr<SessionStore> store;
        std::string failureReason;
    };

    mutable std::mutex mutex_;
    std::unordered_map<std::string, Entry> entries_;
};

// ---------------------------------------------------------------------------
// Session schema initialization.
// ---------------------------------------------------------------------------

// Initialize the additive session schema on an open connection. Transactional
// and idempotent; it never touches the database's schema version, which the
// existing versioned schema owns. Existing committed information is never
// rewritten or deleted by it.
bool initializeSessionSchema(sqlite::Connection& connection, std::string& message);

// ---------------------------------------------------------------------------
// The session subsystem state machine.
// ---------------------------------------------------------------------------

namespace sess
{

// Implementation-specific states of the session subsystem.
enum State : StateValue
{
    // Observe database scope readiness locally. Check, return, check again.
    AWAIT_DATABASE = 0x0100,

    // Submit the additive idempotent session schema initialization.
    INITIALIZE = 0x0101,

    // Observe the initialization completion. Returns promptly while waiting.
    AWAIT_INITIALIZATION = 0x0102,

    // Operational: the session store is published.
    READY = 0x0103,

    // Report failure and settle.
    FAILED = 0x0104,

    // Settle and finish.
    SHUTDOWN = 0x0105
};

}

class SessionSubsystem final : public StateMachine
{
public:
    SessionSubsystem(database::DatabaseReadinessStore& readinessStore,
                      SessionReadinessStore& storeReadiness,
                      std::string scopeName,
                      notifications::ChangeDispatcher* changeNotifications = nullptr);

    ~SessionSubsystem() override;

    SessionSubsystem(const SessionSubsystem&) = delete;
    SessionSubsystem& operator=(const SessionSubsystem&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    database::DatabaseReadinessStore& readinessStore_;
    SessionReadinessStore& storeReadiness_;
    std::string scopeName_;
    notifications::ChangeDispatcher* changeNotifications_;

    std::shared_ptr<SessionStore> store_;
    std::uint64_t initializationHandle_ = 0;
    bool initializationSubmitted_ = false;
    std::string failureReason_;
};

// ---------------------------------------------------------------------------
// NOW: bounded runtime observation of information currently being assembled.
// ---------------------------------------------------------------------------

struct NowToolCall
{
    std::int64_t index = 0;
    std::string callId;
    std::string functionName;
    // The intended operation the model stated while this call was streamed.
    // Absence stays absence; it is never fabricated.
    std::string purpose;

    std::string arguments;
    bool argumentsParsed = false;
    bool complete = false;
    std::string problem;
    std::string resultStatus;
    std::string resultContent;

    // When this call's generation began, and when its result originated.
    // Timezone-independent epoch milliseconds; absence stays absence.
    std::uint64_t startedAtMs = 0;
    std::uint64_t resultAtMs = 0;
};

struct NowTimelineEntry
{
    std::string id;
    std::string kind;
    std::string role;
    std::string content;
    std::string payload;
    std::string parentId;
    OriginCommit origin;
};

struct NowRequest
{
    std::string requestId;
    std::string provider;
    std::string model;

    // Evolving accumulated information, observed while it is being produced.
    std::string thinking;
    std::string content;
    std::vector<NowToolCall> toolCalls;
    std::vector<NowTimelineEntry> timeline;
    std::int64_t originSeqCounter = 0;

    // Provider-reported progress as last reported; absence stays absence.
    bool prefillReported = false;
    std::int64_t prefillTotal = 0;
    std::int64_t prefillCache = 0;
    std::int64_t prefillProcessed = 0;
    std::int64_t prefillTimeMs = 0;

    // Queue and submission state distinguish requests waiting in the outgoing
    // queue from requests actually submitted to the provider.
    bool queued = false;
    bool submitted = false;

    // Terminal fact when the request settled; empty while it runs.
    bool terminal = false;
    std::string outcome;
    std::string errorCode;
    std::string errorMessage;
    bool errorExecuted = false;

    std::uint64_t updatedAtMs = 0;

    // The originating timestamps of this request's own information: when it was
    // queued, when it was submitted to the provider, when its reasoning and its
    // response began to be generated, when its prefill began and when it settled.
    // They are timezone-independent epoch milliseconds captured when each item
    // originated; they are never substituted by queueing, commitment or session
    // creation time. Absence stays absence and is never invented.
    std::uint64_t queuedAtMs = 0;
    std::uint64_t submittedAtMs = 0;
    std::uint64_t thinkingStartedAtMs = 0;
    std::uint64_t contentStartedAtMs = 0;
    std::uint64_t prefillStartedAtMs = 0;
    std::uint64_t settledAtMs = 0;
};

struct SessionNow
{
    std::string sessionId;
    std::vector<NowRequest> requests;
};

//
// The bounded NOW observation. Producers publish evolving information;
// interested consumers read snapshots independently. It is runtime data:
// not authoritative, never a durable record, and its loss on restart is not
// a loss of durable information because every completed component is
// committed to WAS by its producer.
//
class NowTracker
{
public:
    static constexpr std::size_t maximumTrackedRequests = 8;

    void queueRequest(const std::string& sessionId, const std::string& requestId,
                      const std::string& provider, const std::string& model);

    void beginRequest(const std::string& sessionId, const std::string& requestId,
                      const std::string& provider, const std::string& model);

    void observeThinking(const std::string& sessionId, const std::string& requestId,
                         const std::string& text);
    void observeContent(const std::string& sessionId, const std::string& requestId,
                        const std::string& text);
    void observePrefill(const std::string& sessionId, const std::string& requestId,
                        const inference::ProviderProgress& progress);

    void toolStarted(const std::string& sessionId, const std::string& requestId,
                     std::int64_t index, const std::string& callId,
                     const std::string& functionName);
    void toolArguments(const std::string& sessionId, const std::string& requestId,
                       std::int64_t index, const std::string& text);
    void toolSettled(const std::string& sessionId, const std::string& requestId,
                     const inference::CanonicalToolCall& call);
    void toolResult(const std::string& sessionId, const std::string& callId,
                    const std::string& status, const std::string& content);

    void settleRequest(const std::string& sessionId, const std::string& requestId,
                       bool succeeded, const std::string& outcome);
    void settleRequest(const std::string& sessionId, const std::string& requestId,
                       bool succeeded, const std::string& outcome,
                       const std::string& errorCode, const std::string& errorMessage,
                       bool errorExecuted);

    void retireRequest(const std::string& sessionId, const std::string& requestId);

    std::optional<SessionNow> snapshot(const std::string& sessionId) const;
    std::vector<SessionNow> snapshots() const;
    std::size_t activeRequestCount() const;

    // Mission 12: one observation of a NOW activity occurrence for the activity
    // notification bridge. Producers publish through it on mutations; it carries
    // the session identity, the request identity and the occurrence kind only,
    // never activity contents. It is invoked under the tracker's own mutex and
    // its consumer is enqueue-only, so it never waits for a consumer.
    using ActivityObserver = std::function<void(const std::string& sessionId,
                                                const std::string& requestId,
                                                const std::string& kind)>;

    void setActivityObserver(ActivityObserver observer);

private:
    std::uint64_t nowMs() const;
    void publishOccurrence(const std::string& sessionId, const std::string& requestId,
                           const std::string& kind) const;

    mutable std::mutex mutex_;
    std::vector<SessionNow> sessions_;
    ActivityObserver activityObserver_;
};

}

#endif // MORIARTY_ENGINE_SESSION_H