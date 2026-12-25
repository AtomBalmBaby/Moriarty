//
// Native session persistence and NOW observation implementation.
//
// Every store operation runs on the scope's own worker thread through the
// existing database execution boundary: submission never blocks, completions
// are observed, never called back, and committed-change publication happens
// through the existing dispatcher after successful transaction completion.
//
// Record identities are producer-assigned and stable. A repeated commit of
// the same identity is reported as already-committed, never committed twice.
// Execution records are attempt records: each attempt is recorded, because
// repeated attempts are legitimate facts and repetition detection reads them.
//

#include "moriarty/engine/session.h"
#include "moriarty/engine/json.h"
#include <atomic>
#include <algorithm>
#include <chrono>
#include <ctime>
#include <sstream>

namespace moriarty::engine::session
{

namespace
{

std::string currentTimestamp()
{
    const std::time_t time = std::chrono::system_clock::to_time_t(std::chrono::system_clock::now());

    std::tm parts{};

#if defined(_WIN32)
    gmtime_s(&parts, &time);
#else
    gmtime_r(&time, &parts);
#endif

    char buffer[32];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%SZ", &parts);

    return buffer;
}

// The arguments member of one committed tool invocation.
// The actual parsed argument object is preserved exactly as it was assembled.
// An argument set that was never parsed into a coherent object is reported as
// absence, never replaced by an empty object invented to satisfy validation,
// and an argument set that does not parse cannot corrupt the record payload.
//
// Returns null JSON for absence; otherwise the argument object itself.
std::string committedArgumentsJson(const std::string& arguments, bool parsed)
{
    if (!parsed || arguments.empty())
        return "null";

    json::Document document;
    std::string message;

    if (!json::Document::parse(arguments, document, message))
        return "null";

    if (!document.root().isObject())
        return "null";

    return arguments;
}

std::uint64_t currentMillis()
{
    return static_cast<std::uint64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count());
}

// Execution attempt identities are generated per attempt and never reused.
std::atomic<std::int64_t> attemptCounter{ 0 };

// The additive session schema. It is idempotent and never touches the
// database's schema version: the existing versioned schema is unchanged, and
// these tables are an additive extension established transactionally.
const char* sessionsTableSql =
    "CREATE TABLE IF NOT EXISTS sessions ("
    "id TEXT PRIMARY KEY,"
    "project_scope TEXT NOT NULL,"
    "title TEXT NOT NULL DEFAULT '',"
    "status TEXT NOT NULL DEFAULT 'active',"
    "mission TEXT NOT NULL DEFAULT '',"
    "metadata TEXT NOT NULL DEFAULT '{}',"
    "created_at TEXT NOT NULL,"
    "updated_at TEXT NOT NULL DEFAULT '')";

const char* sessionRecordsTableSql =
    "CREATE TABLE IF NOT EXISTS session_records ("
    "id TEXT PRIMARY KEY,"
    "session_id TEXT NOT NULL,"
    "seq INTEGER NOT NULL,"
    "kind TEXT NOT NULL,"
    "role TEXT NOT NULL DEFAULT '',"
    "request_id TEXT NOT NULL DEFAULT '',"
    "parent_id TEXT NOT NULL DEFAULT '',"
    "content TEXT NOT NULL DEFAULT '',"
    "payload TEXT NOT NULL DEFAULT '',"
    "recorded_at TEXT NOT NULL,"
    "origin_at_ms INTEGER NOT NULL DEFAULT 0,"
    "origin_seq INTEGER NOT NULL DEFAULT 0,"
    "UNIQUE (session_id, seq),"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";

const char* sessionExecutionsTableSql =
    "CREATE TABLE IF NOT EXISTS session_executions ("
    "id TEXT PRIMARY KEY,"
    "session_id TEXT NOT NULL,"
    "seq INTEGER NOT NULL,"
    "operation TEXT NOT NULL,"
    "invocation_id TEXT NOT NULL DEFAULT '',"
    "condition_fingerprint TEXT NOT NULL DEFAULT '',"
    "result_fingerprint TEXT NOT NULL DEFAULT '',"
    "outcome TEXT NOT NULL DEFAULT '',"
    "recorded_at TEXT NOT NULL,"
    "UNIQUE (session_id, seq),"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";

const char* sessionTodosTableSql =
    "CREATE TABLE IF NOT EXISTS session_todos ("
    "id TEXT PRIMARY KEY,"
    "session_id TEXT NOT NULL,"
    "seq INTEGER NOT NULL,"
    "title TEXT NOT NULL,"
    "status TEXT NOT NULL DEFAULT 'pending',"
    "details TEXT NOT NULL DEFAULT '',"
    "created_at TEXT NOT NULL,"
    "updated_at TEXT NOT NULL,"
    "UNIQUE (session_id, seq),"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";

const char* sessionMetadataTableSql =
    "CREATE TABLE IF NOT EXISTS session_metadata ("
    "session_id TEXT NOT NULL,"
    "key TEXT NOT NULL,"
    "value TEXT NOT NULL,"
    "updated_at TEXT NOT NULL,"
    "PRIMARY KEY (session_id, key),"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";

const char* contextProjectionsTableSql =
    "CREATE TABLE IF NOT EXISTS context_projections ("
    "id TEXT PRIMARY KEY,"
    "session_id TEXT NOT NULL,"
    "revision INTEGER NOT NULL,"
    "kind TEXT NOT NULL,"
    "budget_tokens INTEGER NOT NULL DEFAULT 0,"
    "capacity_tokens INTEGER NOT NULL DEFAULT 0,"
    "reserve_tokens INTEGER NOT NULL DEFAULT 0,"
    "consumed_tokens INTEGER NOT NULL DEFAULT 0,"
    "token_estimated INTEGER NOT NULL DEFAULT 1,"
    "item_count INTEGER NOT NULL DEFAULT 0,"
    "excluded_categories TEXT NOT NULL DEFAULT '[]',"
    "construction_ms INTEGER NOT NULL DEFAULT 0,"
    "handoff_id TEXT NOT NULL DEFAULT '',"
    "created_at TEXT NOT NULL,"
    "UNIQUE (session_id, revision),"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";

const char* handoffsTableSql =
    "CREATE TABLE IF NOT EXISTS handoffs ("
    "id TEXT PRIMARY KEY,"
    "session_id TEXT NOT NULL,"
    "report TEXT NOT NULL,"
    "status TEXT NOT NULL DEFAULT 'prepared',"
    "provider TEXT NOT NULL DEFAULT '',"
    "model TEXT NOT NULL DEFAULT '',"
    "context_id TEXT NOT NULL DEFAULT '',"
    "created_at TEXT NOT NULL,"
    "activated_at TEXT NOT NULL DEFAULT '',"
    "FOREIGN KEY (session_id) REFERENCES sessions(id))";
// The correlated-result lookup index: one invocation's committed result is
// found through the parent-lookup index, so the bounded repetition retrieval
// never probes the whole record history. Additive and idempotent; existing
// committed information is never rewritten or deleted by it.
const char* sessionRecordsParentIndexSql =
    "CREATE INDEX IF NOT EXISTS session_records_parent_lookup"
    " ON session_records(session_id, parent_id)";

// Assign the next sequence within one session's named table, inside a
// transaction. Callers hold an open write transaction.
bool nextSequence(sqlite::Connection& connection, const std::string& sessionId,
                  const std::string& table, std::int64_t& sequence, sqlite::ErrorInfo& error)
{
    sqlite::Statement statement;

    const std::string sql = "SELECT COALESCE(MAX(seq), 0) + 1 FROM " + table +
                            " WHERE session_id = ?";

    if (!connection.prepare(sql, statement, error))
        return false;

    if (!statement.bindText(1, sessionId, error))
        return false;

    if (!statement.step(error))
        return false;

    sequence = statement.columnInteger(0);
    return true;
}

void failOperation(database::OperationResult& result, const std::string& message)
{
    result.succeeded = false;
    result.message = message;
}

}

// ---------------------------------------------------------------------------
// SessionStore
// ---------------------------------------------------------------------------

SessionStore::SessionStore(std::shared_ptr<database::DatabaseScope> scope,
                           notifications::ChangeDispatcher* changeNotifications)
    : scope_(std::move(scope)),
      changeNotifications_(changeNotifications)
{
}

const std::string& SessionStore::scopeName() const
{
    return scope_->scopeName();
}

std::shared_ptr<database::DatabaseScope> SessionStore::scope() const
{
    return scope_;
}

notifications::ChangeDispatcher* SessionStore::changeNotifications() const
{
    return changeNotifications_;
}

template <typename Outcome>
Submitted<Outcome> SessionStore::submitOperation(database::DatabaseOperation operation,
                                                const std::string& owner,
                                                std::shared_ptr<Outcome>& outcome)
{
    Submitted<Outcome> submitted;

    submitted.outcome = outcome;

    database::SubmissionFailure failure;

    if (!scope_->submit(std::move(operation), submitted.handle, failure, owner))
        submitted.failureMessage = failure.describe();

    return submitted;
}

Submitted<CreateSessionOutcome> SessionStore::createSession(const std::string& sessionId,
                                                             const std::string& projectScope,
                                                             const std::string& title,
                                                             const std::string& mission,
                                                             const std::string& metadataJson,
                                                             const std::string& owner)
{
    auto outcome = std::make_shared<CreateSessionOutcome>();

    return submitOperation(
        [outcome, sessionId, projectScope, title, mission, metadataJson]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty())
            {
                failOperation(result, "a session identity is required");
                outcome->message = "a session identity is required";
                return;
            }

            // A repeated creation reports the existing session rather than a
            // second one: identity is stable and independent of process.
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, project_scope, title, status, mission, metadata,"
                    "created_at, updated_at FROM sessions WHERE id = ?",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!statement.bindText(1, sessionId, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (statement.step(error))
            {
                outcome->succeeded = true;
                outcome->alreadyExisted = true;
                outcome->session.id = statement.columnText(0);
                outcome->session.projectScope = statement.columnText(1);
                outcome->session.title = statement.columnText(2);
                outcome->session.status = statement.columnText(3);
                outcome->session.mission = statement.columnText(4);
                outcome->session.metadata = statement.columnText(5);
                outcome->session.createdAt = statement.columnText(6);
                outcome->session.updatedAt = statement.columnText(7);
                result.succeeded = true;
                return;
            }

            statement.reset();

            const std::string stamp = currentTimestamp();

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT INTO sessions (id, project_scope, title, status, mission,"
                    "metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    insert, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            insert.bindText(1, sessionId);
            insert.bindText(2, projectScope.empty() ? std::string("default") : projectScope);
            insert.bindText(3, title);
            insert.bindText(4, "active");
            insert.bindText(5, mission);
            insert.bindText(6, metadataJson.empty() ? std::string("{}") : metadataJson);
            insert.bindText(7, stamp);
            insert.bindText(8, stamp);

            if (!insert.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->session.id = sessionId;
            outcome->session.projectScope = projectScope.empty() ? std::string("default") : projectScope;
            outcome->session.title = title;
            outcome->session.status = "active";
            outcome->session.mission = mission;
            outcome->session.metadata = metadataJson.empty() ? std::string("{}") : metadataJson;
            outcome->session.createdAt = stamp;
            outcome->session.updatedAt = stamp;

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<SessionListOutcome> SessionStore::listSessions(const std::string& owner)
{
    auto outcome = std::make_shared<SessionListOutcome>();

    return submitOperation(
        [outcome](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT s.id, s.project_scope, s.title, s.status, s.mission, s.metadata,"
                    "s.created_at, s.updated_at,"
                    "(SELECT COUNT(*) FROM session_records r WHERE r.session_id = s.id)"
                                        " FROM sessions s ORDER BY s.created_at ASC",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            while (statement.step(error))
            {
                SessionInfo info;

                info.id = statement.columnText(0);
                info.projectScope = statement.columnText(1);
                info.title = statement.columnText(2);
                info.status = statement.columnText(3);
                info.mission = statement.columnText(4);
                info.metadata = statement.columnText(5);
                info.createdAt = statement.columnText(6);
                info.updatedAt = statement.columnText(7);
                // The committed record count this retrieval computed for the session.
                info.recordCount = statement.columnInteger(8);

                outcome->sessions.push_back(std::move(info));
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<GetSessionOutcome> SessionStore::getSession(const std::string& sessionId,
                                                      const std::string& owner)
{
    auto outcome = std::make_shared<GetSessionOutcome>();

    return submitOperation(
        [outcome, sessionId](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, project_scope, title, status, mission, metadata,"
                    "created_at, updated_at FROM sessions WHERE id = ?",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!statement.bindText(1, sessionId, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (statement.step(error))
            {
                outcome->found = true;
                outcome->session.id = statement.columnText(0);
                outcome->session.projectScope = statement.columnText(1);
                outcome->session.title = statement.columnText(2);
                outcome->session.status = statement.columnText(3);
                outcome->session.mission = statement.columnText(4);
                outcome->session.metadata = statement.columnText(5);
                outcome->session.createdAt = statement.columnText(6);
                outcome->session.updatedAt = statement.columnText(7);
            }

            statement.reset();

            sqlite::Statement count;

            if (!connection.prepare("SELECT COUNT(*) FROM session_records WHERE session_id = ?",
                                   count, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            count.bindText(1, sessionId);

            if (count.step(error))
                outcome->recordCount = count.columnInteger(0);

            count.reset();

            if (!connection.prepare("SELECT COUNT(*) FROM session_executions WHERE session_id = ?",
                                   count, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            count.bindText(1, sessionId);

            if (count.step(error))
                outcome->executionCount = count.columnInteger(0);

            count.reset();

            if (!connection.prepare("SELECT COUNT(*) FROM session_todos WHERE session_id = ?",
                                   count, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            count.bindText(1, sessionId);

            if (count.step(error))
                outcome->todoCount = count.columnInteger(0);

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<RenameSessionOutcome> SessionStore::renameSession(const std::string& sessionId,
                                                             const std::string& title,
                                                             const std::string& owner)
{
    auto outcome = std::make_shared<RenameSessionOutcome>();

    return submitOperation(
        [outcome, sessionId, title]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || title.empty())
            {
                failOperation(result, "a session identity and a title are required");
                outcome->message = "a session identity and a title are required";
                return;
            }

            // The rename changes the title of the existing session. It never
            // creates a second session and never touches committed history,
            // TODOs or execution records. The committed row change is published
            // through the existing notification boundary once the transaction
            // completes.
            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement update;

            if (!connection.prepare(
                    "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
                    update, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            update.bindText(1, title);
            update.bindText(2, currentTimestamp());
            update.bindText(3, sessionId);

            if (!update.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (connection.changes() == 0)
            {
                failOperation(result, "no session named " + sessionId + " exists");
                outcome->message = "no session named " + sessionId + " exists";
                return;
            }

            // Read the renamed record back so the report is authoritative.
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, project_scope, title, status, mission, metadata,"
                    "created_at, updated_at FROM sessions WHERE id = ?",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);

            if (statement.step(error))
            {
                outcome->found = true;
                outcome->session.id = statement.columnText(0);
                outcome->session.projectScope = statement.columnText(1);
                outcome->session.title = statement.columnText(2);
                outcome->session.status = statement.columnText(3);
                outcome->session.mission = statement.columnText(4);
                outcome->session.metadata = statement.columnText(5);
                outcome->session.createdAt = statement.columnText(6);
                outcome->session.updatedAt = statement.columnText(7);
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<AppendRecordOutcome> SessionStore::appendRecord(const std::string& sessionId,
                                                           const std::string& recordId,
                                                           const std::string& kind,
                                                           const std::string& role,
                                                           const std::string& requestId,
                                                           const std::string& parentId,
                                                           const std::string& content,
                                                           const std::string& payload,
                                                           const std::string& owner)
{
    auto outcome = std::make_shared<AppendRecordOutcome>();

    return submitOperation(
        [outcome, sessionId, recordId, kind, role, requestId, parentId, content, payload]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || recordId.empty() || kind.empty())
            {
                failOperation(result, "a session identity, record identity and kind are required");
                outcome->message = "a session identity, record identity and kind are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            std::int64_t sequence = 0;

            if (!nextSequence(connection, sessionId, "session_records", sequence, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT OR IGNORE INTO session_records (id, session_id, seq, kind, role,"
                    "request_id, parent_id, content, payload, recorded_at, origin_at_ms,"
                    "origin_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    insert, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            insert.bindText(1, recordId);
            insert.bindText(2, sessionId);
            insert.bindInteger(3, sequence);
            insert.bindText(4, kind);
            insert.bindText(5, role);
            insert.bindText(6, requestId);
            insert.bindText(7, parentId);
            insert.bindText(8, content);
            insert.bindText(9, payload);
            insert.bindText(10, currentTimestamp());

            // The originating timestamp is captured when this information is
            // created. Absence stays absence: it is never invented from the
            // database commitment time.
            insert.bindInteger(11, static_cast<std::int64_t>(currentMillis()));
            insert.bindInteger(12, 0);

            if (!insert.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->recordId = recordId;
            outcome->seq = sequence;

            // A completed component is committed exactly once. A repeated
            // commitment of the same stable identity is reported as
            // already-committed, never committed twice.
            if (connection.changes() == 0)
            {
                outcome->duplicate = true;
                outcome->committed = false;
            }
            else
            {
                outcome->committed = true;
            }

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<SessionMetadataOutcome> SessionStore::getSessionMetadata(const std::string& sessionId,
                                                                  const std::string& key,
                                                                  const std::string& owner)
{
    auto outcome = std::make_shared<SessionMetadataOutcome>();

    return submitOperation(
        [outcome, sessionId, key]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || key.empty())
            {
                failOperation(result, "a session identity and metadata key are required");
                outcome->message = "a session identity and metadata key are required";
                return;
            }

            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT value FROM session_metadata WHERE session_id = ? AND key = ?",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!statement.bindText(1, sessionId, error) ||
                !statement.bindText(2, key, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            // A missing key stays missing: absence is reported, never invented.
            if (statement.step(error))
            {
                outcome->found = true;
                outcome->value = statement.columnText(0);
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<SessionMetadataOutcome> SessionStore::setSessionMetadata(const std::string& sessionId,
                                                                  const std::string& key,
                                                                  const std::string& value,
                                                                  const std::string& owner)
{
    auto outcome = std::make_shared<SessionMetadataOutcome>();

    return submitOperation(
        [outcome, sessionId, key, value]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || key.empty())
            {
                failOperation(result, "a session identity and metadata key are required");
                outcome->message = "a session identity and metadata key are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement statement;

            // One owned setting per session and key: a repeated write replaces
            // the stored value rather than accumulating duplicates.
            if (!connection.prepare(
                    "INSERT INTO session_metadata (session_id, key, value, updated_at) "
                    "VALUES (?, ?, ?, ?) "
                    "ON CONFLICT(session_id, key) DO UPDATE SET "
                    "value = excluded.value, updated_at = excluded.updated_at",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!statement.bindText(1, sessionId, error) ||
                !statement.bindText(2, key, error) ||
                !statement.bindText(3, value, error) ||
                !statement.bindText(4, currentTimestamp(), error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!statement.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->found = true;
            outcome->value = value;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<CommitCompletionOutcome> SessionStore::commitInferenceCompletion(
    const std::string& sessionId, const InferenceCompletion& completion,
    const std::string& owner)
{
    auto outcome = std::make_shared<CommitCompletionOutcome>();

    return submitOperation(
        [outcome, sessionId, completion]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || completion.requestId.empty())
            {
                failOperation(result, "a session identity and request identity are required");
                outcome->message = "a session identity and request identity are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            std::int64_t sequence = 0;

            if (!nextSequence(connection, sessionId, "session_records", sequence, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            const std::string stamp = currentTimestamp();
            const std::string requestId = completion.requestId;

            // One coherent commitment of the resolved outcome, in one
            // transaction, with stable producer-assigned identities.
            auto commitOne = [&](const std::string& recordSuffix, const std::string& kind,
                                 const std::string& role, const std::string& content,
                                 const std::string& payload,
                                 std::uint64_t originAtMs, std::int64_t originSeq) -> bool
            {
                sqlite::Statement insert;

                if (!connection.prepare(
                        "INSERT OR IGNORE INTO session_records (id, session_id, seq, kind, role,"
                        "request_id, parent_id, content, payload, recorded_at, origin_at_ms,"
                        "origin_seq) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)",
                        insert, error))
                {
                    outcome->message = error.describe();
                    return false;
                }

                insert.bindText(1, requestId + recordSuffix);
                insert.bindText(2, sessionId);
                insert.bindInteger(3, sequence++);
                insert.bindText(4, kind);
                insert.bindText(5, role);
                insert.bindText(6, requestId);
                insert.bindText(7, content);
                insert.bindText(8, payload);
                insert.bindText(9, stamp);
                insert.bindInteger(10, static_cast<std::int64_t>(originAtMs));
                insert.bindInteger(11, originSeq);

                if (!insert.run(error))
                {
                    outcome->message = error.describe();
                    return false;
                }

                if (connection.changes() == 0)
                    ++outcome->duplicateCount;
                else
                    ++outcome->committedCount;

                return true;
            };

            const std::string usagePayload =
                completion.usage.reported ? "true" : "false";

            // The response payload carries provider-reported facts only as
            // reported; absence stays absence.
            const std::string responsePayload =
                "{\"finishReason\":\"" + escapeJsonString(completion.finishReason) +
                "\",\"usageReported\":" + usagePayload +
                ",\"promptTokens\":" + std::to_string(completion.usage.promptTokens) +
                ",\"completionTokens\":" + std::to_string(completion.usage.completionTokens) +
                ",\"totalTokens\":" + std::to_string(completion.usage.totalTokens) + "}";

            std::string eventPayload;

            std::string deliveredIdsPayload = "[";
            for (std::size_t index = 0; index < completion.deliveredToolResultIds.size(); ++index)
            {
                if (index > 0)
                    deliveredIdsPayload += ",";
                deliveredIdsPayload += "\"" +
                    escapeJsonString(completion.deliveredToolResultIds[index]) + "\"";
            }
            deliveredIdsPayload += "]";

            if (completion.succeeded)
                eventPayload = "{\"succeeded\":true,\"finishReason\":\"" +
                               escapeJsonString(completion.finishReason) +
                               "\",\"deliveredToolResultIds\":" + deliveredIdsPayload + "}";
            else
                eventPayload = "{\"succeeded\":false,\"errorCode\":\"" +
                               escapeJsonString(completion.errorCode) +
                               "\",\"errorMessage\":\"" + escapeJsonString(completion.errorMessage) +
                               "\",\"errorExecuted\":" + (completion.errorExecuted ? "true" : "false") +
                               ",\"deliveredToolResultIds\":" + deliveredIdsPayload + "}";

            // One committed tool invocation payload. The actual parsed argument
            // object is carried exactly as it was assembled; absence is reported
            // as absence, never replaced by an invented empty object.
            const auto toolCallPayload = [](const ToolCallCommit& call)
            {
                std::string payload = std::string("{\"index\":" + std::to_string(call.index) +
                    ",\"callId\":\"" + escapeJsonString(call.callId) + "\"" +
                    ",\"functionName\":\"" + escapeJsonString(call.functionName) + "\"" +
                    ",\"operation\":\"" + escapeJsonString(call.operation) + "\"" +
                    ",\"operationResolved\":" + (call.operationResolved ? "true" : "false") +
                    ",\"receiver\":\"" + escapeJsonString(call.receiver) + "\"" +
                    ",\"arguments\":" + committedArgumentsJson(call.arguments, call.argumentsParsed) +
                    ",\"argumentsParsed\":" + (call.argumentsParsed ? "true" : "false") +
                    // A true completeness fact: an incomplete call is recorded
                    // as incomplete with its problem and is never an executable
                    // invocation.
                    ",\"complete\":" + (call.complete ? "true" : "false") +
                    ",\"problem\":\"" + escapeJsonString(call.problem) + "\"");
                // The intended operation the model stated is committed as
                // information it actually supplied. Absence stays absence and is
                // never fabricated, so history keeps it whatever the current
                // configuration setting says.
                if (!call.purpose.empty())
                    payload += ",\"purpose\":\"" + escapeJsonString(call.purpose) + "\"";

                // An argument set that never parsed into a coherent object keeps
                // its available text exactly as it was accumulated, so the
                // incomplete call is preserved with what was actually available.
                if (!call.argumentsParsed && !call.availableArguments.empty())
                    payload += ",\"availableArguments\":\"" +
                               escapeJsonString(call.availableArguments) + "\"";

                payload += "}";

                return payload;
            };

            if (!completion.timeline.empty())
            {
                std::vector<TimelineCommit> chronological = completion.timeline;
                std::sort(chronological.begin(), chronological.end(),
                          [](const TimelineCommit& left, const TimelineCommit& right)
                          {
                              if (left.origin.atMs != right.origin.atMs)
                                  return left.origin.atMs < right.origin.atMs;
                              return left.origin.seq < right.origin.seq;
                          });
                for (const TimelineCommit& timeline : chronological)
                {
                    std::string timelinePayload = timeline.payload;
                    if (timeline.kind == recordToolInvocation)
                    {
                        const ToolCallCommit* found = nullptr;
                        for (const ToolCallCommit& call : completion.toolCalls)
                            if (timeline.id == requestId + ":tool:" + std::to_string(call.index))
                                found = &call;
                        if (found != nullptr)
                            timelinePayload = toolCallPayload(*found);
                    }
                    else if (timeline.kind == recordAssistantResponse)
                        timelinePayload = responsePayload;
                    else if (timeline.kind == recordThinking)
                        timelinePayload = "{}";

                    const std::string suffix = timeline.id.rfind(requestId, 0) == 0
                        ? timeline.id.substr(requestId.size()) : ":" + timeline.id;
                    // The originating timestamp captured in NOW is preserved when
                    // this information becomes WAS; the database commitment time
                    // does not replace it.
                    if (!commitOne(suffix, timeline.kind, timeline.role, timeline.content,
                                   timelinePayload, timeline.origin.atMs, timeline.origin.seq))
                    {
                        failOperation(result, outcome->message);
                        return;
                    }
                }

                // Every completed component still reaches WAS exactly once. A
                // component whose originating timestamp was never captured in NOW
                // is committed from the resolved outcome and keeps no invented
                // timestamp; its database commitment time stays separate from it.
                bool responseCaptured = false;
                bool thinkingCaptured = false;
                std::vector<bool> invocationCaptured(completion.toolCalls.size(), false);

                for (const TimelineCommit& timeline : chronological)
                {
                    if (timeline.kind == recordAssistantResponse)
                        responseCaptured = true;
                    else if (timeline.kind == recordThinking)
                        thinkingCaptured = true;
                    else if (timeline.kind == recordToolInvocation)
                        for (std::size_t position = 0; position < completion.toolCalls.size(); ++position)
                            if (timeline.id == requestId + ":tool:" + std::to_string(completion.toolCalls[position].index))
                                invocationCaptured[position] = true;
                }

                if (!thinkingCaptured && !completion.thinking.empty())
                {
                    if (!commitOne(":thinking", recordThinking, "assistant", completion.thinking, "{}", 0, 0))
                    {
                        failOperation(result, outcome->message);
                        return;
                    }
                }

                for (std::size_t position = 0; position < completion.toolCalls.size(); ++position)
                {
                    if (invocationCaptured[position])
                        continue;

                    if (!commitOne(":tool:" + std::to_string(completion.toolCalls[position].index),
                                   recordToolInvocation, "assistant",
                                   completion.toolCalls[position].functionName,
                                   toolCallPayload(completion.toolCalls[position]), 0, 0))
                    {
                        failOperation(result, outcome->message);
                        return;
                    }
                }

                if (!responseCaptured)
                {
                    if (!commitOne(":response", recordAssistantResponse, "assistant",
                                   completion.text, responsePayload, 0, 0))
                    {
                        failOperation(result, outcome->message);
                        return;
                    }
                }
            }
            else
            {
                // Original sequence fallback for records whose origin was never captured.
                if (!completion.thinking.empty() &&
                    !commitOne(":thinking", recordThinking, "assistant", completion.thinking, "{}", 0, 0))
                    return;

                for (const ToolCallCommit& call : completion.toolCalls)
                {
                    if (!commitOne(":tool:" + std::to_string(call.index), recordToolInvocation,
                                   "assistant", call.functionName, toolCallPayload(call), 0, 0))
                        return;
                }

                if (!commitOne(":response", recordAssistantResponse, "assistant", completion.text, responsePayload, 0, 0))
                    return;
            }

            // Every provider-reported rejected tool invocation is preserved as
            // committed WAS evidence (Mission 21): the provider's own reported
            // facts exactly, one stable record per rejection identity, so a
            // repeated commitment of the same outcome reports the rejection as
            // already-committed rather than duplicating it. Nothing here
            // executes or translates the call; the record is evidence and the
            // recovery direction it implies.
            {
                const auto rejectedPayload = [](const RejectedCallCommit& rejection)
                {
                    std::string payload = std::string("{\"index\":" + std::to_string(rejection.index) +
                        ",\"callId\":\"" + escapeJsonString(rejection.callId) + "\"" +
                        ",\"functionName\":\"" + escapeJsonString(rejection.functionName) + "\"" +
                        ",\"eventId\":\"" + escapeJsonString(rejection.eventId) + "\"" +
                        ",\"reason\":\"" + escapeJsonString(rejection.reason) + "\"" +
                        ",\"arguments\":\"" + escapeJsonString(rejection.arguments) + "\"" +
                        ",\"reportedAtMs\":" + std::to_string(rejection.reportedAtMs) + "}");

                    return payload;
                };

                for (const RejectedCallCommit& rejection : completion.rejectedCalls)
                {
                    if (!commitOne(":rejected:" + std::to_string(rejection.index),
                                   recordRejectedToolInvocation, "assistant",
                                   rejection.functionName, rejectedPayload(rejection), 0, 0))
                        return;
                }
            }

            // The outcome event is information created when the request resolves,
            // so its originating timestamp is captured here.
            if (!commitOne(":event", recordEvent, "", "", eventPayload,
                           static_cast<std::uint64_t>(currentMillis()), 0))
            {
                failOperation(result, outcome->message);
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<AppendRecordOutcome> SessionStore::recordToolResult(const std::string& sessionId,
                                                               const std::string& invocationRecordId,
                                                               const std::string& status,
                                                               const std::string& content,
                                                               const std::string& payload,
                                                               const std::string& owner)
{
    // The result identity derives from its invocation identity: a result is
    // committed once per invocation, and a missing result stays missing.
    const std::string recordId = invocationRecordId + ":result";
    const std::string mergedPayload = "{\"status\":\"" + status + "\",\"data\":" +
                                      (payload.empty() ? std::string("null") : payload) + "}";

    return appendRecord(sessionId, recordId, ::moriarty::engine::session::recordToolResult,
                        "tool", "", invocationRecordId, content, mergedPayload, owner);
}

Submitted<HistoryOutcome> SessionStore::fetchHistory(const std::string& sessionId,
                                                     std::int64_t afterSeq,
                                                     const std::string& kindFilter,
                                                     std::int64_t limit,
                                                     const std::string& owner)
{
    auto outcome = std::make_shared<HistoryOutcome>();
    return submitOperation(
        [outcome, sessionId, afterSeq, kindFilter, limit]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            std::string sql =
                "SELECT id, session_id, seq, kind, role, request_id, parent_id,"
                "content, payload, recorded_at, origin_at_ms, origin_seq FROM session_records"
                " WHERE session_id = ? AND seq > ?";

            if (!kindFilter.empty())
                sql += " AND kind = ?";

            // Chronology is actual generation order, not insertion order. A record
            // whose originating timestamp was captured is ordered by it; a record
            // whose origin was never captured is ordered by its own recorded
            // timestamp, converted through SQLite's date/time facilities for
            // ordering purposes only. Its origin metadata stays absent and is
            // never fabricated. The record sequence breaks coincident ties.
            sql += " ORDER BY CASE WHEN origin_at_ms > 0 THEN origin_at_ms"
                   " ELSE CAST(strftime('%s', recorded_at) AS INTEGER) * 1000 END ASC,"
                   " seq ASC";

            if (limit > 0)
                sql += " LIMIT ?";

            sqlite::Statement statement;

            if (!connection.prepare(sql, statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            int parameter = 1;

            statement.bindText(parameter++, sessionId);
            statement.bindInteger(parameter++, afterSeq);

            if (!kindFilter.empty())
                statement.bindText(parameter++, kindFilter);

            if (limit > 0)
                statement.bindInteger(parameter++, limit);

            while (statement.step(error))
            {
                SessionRecord record;

                record.id = statement.columnText(0);
                record.sessionId = statement.columnText(1);
                record.seq = statement.columnInteger(2);
                record.kind = statement.columnText(3);
                record.role = statement.columnText(4);
                record.requestId = statement.columnText(5);
                record.parentId = statement.columnText(6);
                record.content = statement.columnText(7);
                record.payload = statement.columnText(8);
                record.recordedAt = statement.columnText(9);
                record.originAtMs = static_cast<std::uint64_t>(statement.columnInteger(10));
                record.originSeq = statement.columnInteger(11);

                outcome->records.push_back(std::move(record));
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<HistoryWindowOutcome> SessionStore::fetchHistoryWindow(const std::string& sessionId,
                                                                const std::string& kindFilter,
                                                                std::int64_t afterSeq,
                                                                std::int64_t offset,
                                                                std::int64_t recordLimit,
                                                                const std::string& owner)
{
    auto outcome = std::make_shared<HistoryWindowOutcome>();

    // A negative offset is not a position in the committed history. It is reported as
    // the beginning of it rather than accommodated as an unbounded backwards window.
    const std::int64_t startOffset = offset > 0 ? offset : 0;

    return submitOperation(
        [outcome, sessionId, kindFilter, afterSeq, startOffset, recordLimit]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            std::string sql =
                "SELECT id, session_id, seq, kind, role, request_id, parent_id,"
                "content, payload, recorded_at, origin_at_ms, origin_seq FROM session_records"
                " WHERE session_id = ?";

            if (!kindFilter.empty())
                sql += " AND kind = ?";

            if (afterSeq > 0)
                sql += " AND seq > ?";

            // The chronology fetchHistory applies: actual generation order, with the
            // record sequence breaking coincident ties. A window therefore never
            // reorders the committed history relative to an unbounded retrieval.
            sql += " ORDER BY CASE WHEN origin_at_ms > 0 THEN origin_at_ms"
                   " ELSE CAST(strftime('%s', recorded_at) AS INTEGER) * 1000 END ASC,"
                   " seq ASC";

            // One row beyond the requested window establishes whether any record
            // remains after it. That row is observed and never returned.
            if (recordLimit > 0)
                sql += " LIMIT ? OFFSET ?";

            sqlite::Statement statement;

            if (!connection.prepare(sql, statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            int parameter = 1;

            statement.bindText(parameter++, sessionId);

            if (!kindFilter.empty())
                statement.bindText(parameter++, kindFilter);

            if (afterSeq > 0)
                statement.bindInteger(parameter++, afterSeq);

            if (recordLimit > 0)
            {
                statement.bindInteger(parameter++, recordLimit + 1);
                statement.bindInteger(parameter++, startOffset);
            }

            std::int64_t returned = 0;
            bool remainder = false;

            while (statement.step(error))
            {
                if (recordLimit > 0 && returned >= recordLimit)
                {
                    remainder = true;
                    break;
                }

                SessionRecord record;

                record.id = statement.columnText(0);
                record.sessionId = statement.columnText(1);
                record.seq = statement.columnInteger(2);
                record.kind = statement.columnText(3);
                record.role = statement.columnText(4);
                record.requestId = statement.columnText(5);
                record.parentId = statement.columnText(6);
                record.content = statement.columnText(7);
                record.payload = statement.columnText(8);
                record.recordedAt = statement.columnText(9);
                record.originAtMs = static_cast<std::uint64_t>(statement.columnInteger(10));
                record.originSeq = statement.columnInteger(11);

                outcome->records.push_back(std::move(record));
                ++returned;
            }

            // The retrieval filter's own committed count, observed from the store:
            // a consumer presenting progress states this reported information, and
            // no total is ever assumed where none is actually counted. A count that
            // could not be observed stays absence (-1) rather than an invented zero.
            sqlite::Statement countStatement;

            std::string countSql = "SELECT COUNT(*) FROM session_records WHERE session_id = ?";

            if (!kindFilter.empty())
                countSql += " AND kind = ?";

            if (afterSeq > 0)
                countSql += " AND seq > ?";

            sqlite::ErrorInfo countError;

            if (connection.prepare(countSql, countStatement, countError))
            {
                int countParameter = 1;

                countStatement.bindText(countParameter++, sessionId);

                if (!kindFilter.empty())
                    countStatement.bindText(countParameter++, kindFilter);

                if (afterSeq > 0)
                    countStatement.bindInteger(countParameter++, afterSeq);

                if (countStatement.step(countError))
                    outcome->total = countStatement.columnInteger(0);
            }

            outcome->offset = startOffset;
            outcome->nextOffset = startOffset + returned;
            outcome->complete = !remainder;
            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}
// Mission 20: one committed-history fingerprint lookup. A single SQL EXISTS
// query establishes whether the fingerprint was previously issued by a
// successful native source operation for this session and canonical path. The
// committed tool_result records of native source operations carry the resolved
// path and the resulting content_hash in their serialized result content, and
// their payload reports the truthful succeeded status; the EXISTS probe
// compares those actual JSON fields exactly through SQLite's json_extract,
// never pattern matching: no wildcard or substring coincidence in a fingerprint
// or path can stand as prior issuance. No history retrieval, no new table, no
// cache and no state machine: when the fingerprints match, no history query
// happens at all.
Submitted<SourceFingerprintOutcome> SessionStore::fingerprintPreviouslyIssued(
    const std::string& sessionId, const std::string& fingerprint,
    const std::string& canonicalPath, const std::string& owner)
{
    auto outcome = std::make_shared<SourceFingerprintOutcome>();

    return submitOperation(
        [outcome, sessionId, fingerprint, canonicalPath]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || fingerprint.empty() || canonicalPath.empty())
            {
                failOperation(result, "a session identity, fingerprint and canonical path are required");
                outcome->message = "a session identity, fingerprint and canonical path are required";
                return;
            }

            sqlite::Statement statement;

            // One EXISTS probe over the committed tool_result records. The
            // resolved path and the resulting content_hash are read from the
            // serialized result content and the truthful status from the payload
            // through SQLite's json_extract, so the actual JSON fields are
            // compared exactly: no wildcard or substring coincidence in a
            // fingerprint or path can stand as prior issuance.
            if (!connection.prepare(
                    "SELECT EXISTS (SELECT 1 FROM session_records"
                    " WHERE session_id = ? AND kind = 'tool_result'"
                    " AND json_extract(content, '$.content_hash') = ?"
                    " AND json_extract(content, '$.path') = ?"
                    " AND json_extract(payload, '$.status') = 'succeeded')",
                    statement, error))
            {
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);
            statement.bindText(2, fingerprint);
            statement.bindText(3, canonicalPath);

            if (!statement.step(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->issued = statement.columnInteger(0) != 0;
            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<ExecutionRecordOutcome> SessionStore::recordExecution(const std::string& sessionId,
                                                                 const std::string& operation,
                                                                 const std::string& invocationId,
                                                                 const std::string& conditionFingerprint,
                                                                 const std::string& resultFingerprint,
                                                                 const std::string& outcomeString,
                                                                 const std::string& owner)
{
    auto result = std::make_shared<ExecutionRecordOutcome>();

    // Execution records are attempt records: each attempt is recorded, because
    // repeated attempts are legitimate facts that repetition detection reads.
    // The identity is generated per attempt, never reused.
    const std::string recordId = "execution-" + std::to_string(currentMillis()) + "-" +
                                 std::to_string(++attemptCounter);

    return submitOperation(
        [result, sessionId, operation, invocationId, conditionFingerprint,
         resultFingerprint, outcomeString, recordId]
        (sqlite::Connection& connection, database::OperationResult& operationResult)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || operation.empty())
            {
                failOperation(operationResult, "a session identity and operation are required");
                result->message = "a session identity and operation are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(operationResult, error.describe());
                result->message = error.describe();
                return;
            }

            std::int64_t sequence = 0;

            if (!nextSequence(connection, sessionId, "session_executions", sequence, error))
            {
                failOperation(operationResult, error.describe());
                result->message = error.describe();
                return;
            }

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT INTO session_executions (id, session_id, seq, operation,"
                    "invocation_id, condition_fingerprint, result_fingerprint, outcome,"
                    "recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    insert, error))
            {
                failOperation(operationResult, error.describe());
                result->message = error.describe();
                return;
            }

            insert.bindText(1, recordId);
            insert.bindText(2, sessionId);
            insert.bindInteger(3, sequence);
            insert.bindText(4, operation);
            insert.bindText(5, invocationId);
            insert.bindText(6, conditionFingerprint);
            insert.bindText(7, resultFingerprint);
            insert.bindText(8, outcomeString);
            insert.bindText(9, currentTimestamp());

            if (!insert.run(error))
            {
                failOperation(operationResult, error.describe());
                result->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(operationResult, error.describe());
                result->message = error.describe();
                return;
            }

            result->succeeded = true;
            result->recordId = recordId;
            result->seq = sequence;

            operationResult.succeeded = true;
        },
        owner, result);
}

Submitted<RepetitionOutcome> SessionStore::detectRepetition(const std::string& sessionId,
                                                             const std::string& operation,
                                                             std::int64_t minRun,
                                                             const std::string& owner)
{
    auto outcome = std::make_shared<RepetitionOutcome>();

    return submitOperation(
        [outcome, sessionId, operation, minRun]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT seq, condition_fingerprint, result_fingerprint, outcome"
                    " FROM session_executions WHERE session_id = ? AND operation = ?"
                    " ORDER BY seq ASC",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);
            statement.bindText(2, operation);

            // Consecutive executions against an unchanged recorded condition
            // form a run. The objective is detecting absence of progress, not
            // counting identical commands: repetition against changed
            // circumstances is legitimate and does not appear as a run.
            std::int64_t runCount = 0;
            std::int64_t runFirstSeq = 0;
            std::int64_t runLastSeq = 0;
            std::string runCondition;
            bool identicalResults = true;
            std::string firstResultFingerprint;

            auto flushRun = [&]()
            {
                if (runCount == 0)
                    return;

                RepetitionRun run;

                run.operation = operation;
                run.conditionFingerprint = runCondition;
                run.count = runCount;
                run.firstSeq = runFirstSeq;
                run.lastSeq = runLastSeq;
                run.identicalResults = identicalResults;
                run.noProgress = identicalResults && runCount >= (minRun > 0 ? minRun : 2);

                if (run.noProgress)
                    outcome->runs.push_back(std::move(run));

                runCount = 0;
                identicalResults = true;
            };

            while (statement.step(error))
            {
                const std::int64_t sequence = statement.columnInteger(0);
                const std::string condition = statement.columnText(1);
                const std::string resultFingerprint = statement.columnText(2);

                if (runCount == 0)
                {
                    runCondition = condition;
                    runFirstSeq = sequence;
                    runLastSeq = sequence;
                    runCount = 1;
                    identicalResults = true;
                    firstResultFingerprint = resultFingerprint;
                }
                else if (condition != runCondition)
                {
                    flushRun();

                    runCondition = condition;
                    runFirstSeq = sequence;
                    runLastSeq = sequence;
                    runCount = 1;
                    identicalResults = true;
                    firstResultFingerprint = resultFingerprint;
                }
                else
                {
                    runLastSeq = sequence;
                    ++runCount;

                    if (resultFingerprint != firstResultFingerprint)
                        identicalResults = false;
                }
            }

            flushRun();

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

namespace
{

// The existing indexed bounded history query: the session's last N actual
// tool executions, each committed tool invocation joined to its correlated
// committed result through the authoritative correlation identity (a result's
// parent is its invocation). The inner selection is bounded before any
// operation or argument comparison, scans the session's sequence index and
// probes correlated results through the parent-lookup index, so retrieval
// cost stays bounded by the limit rather than the total history size. Only
// invocations whose committed result reports a truthful execution (succeeded
// or failed) are actual executions; a refusal — including a synthetic
// repetition-refusal result — never counts as one.
const char* recentExecutionsSql()
{
    return "SELECT inv.id, inv.seq, inv.payload, res.id, res.content, res.payload"
           " FROM (SELECT rec.id, rec.session_id, rec.seq, rec.payload"
           " FROM session_records rec"
           " WHERE rec.session_id = ? AND rec.kind = 'tool_invocation'"
           " AND EXISTS (SELECT 1 FROM session_records res"
           " WHERE res.parent_id = rec.id AND res.session_id = rec.session_id"
            " AND res.kind = 'tool_result'"
           " AND (res.payload LIKE '{\"status\":\"succeeded\",%'"
           " OR res.payload LIKE '{\"status\":\"failed\",%'))"
           " ORDER BY rec.seq DESC"
           " LIMIT ?) inv"
           " JOIN session_records res"
           " ON res.parent_id = inv.id AND res.session_id = inv.session_id"
            " AND res.kind = 'tool_result'"
           " WHERE (res.payload LIKE '{\"status\":\"succeeded\",%'"
           " OR res.payload LIKE '{\"status\":\"failed\",%')"
           " ORDER BY inv.seq ASC";
}

// One execution of that bounded query into the collected window. The query
// returns the executions in chronological order, oldest first; no reordering
// is applied.
bool runRecentExecutionsQuery(sqlite::Connection& connection,
                              const std::string& sessionId,
                              std::int64_t limit,
                              std::vector<RecentExecution>& collected,
                              std::string& message)
{
    sqlite::ErrorInfo error;
    sqlite::Statement statement;

    if (!connection.prepare(recentExecutionsSql(), statement, error))
    {
        message = error.describe();
        return false;
    }

    statement.bindText(1, sessionId);
    statement.bindInteger(2, limit);

    while (statement.step(error))
    {
        RecentExecution execution;

        execution.invocationId = statement.columnText(0);
        execution.seq = statement.columnInteger(1);

        // The invocation payload carries the effective operation and the
        // committed arguments exactly as committed. An unreadable payload
        // stays absence and is never repaired.
        json::Document invocation;
        std::string invocationMessage;

        if (json::Document::parse(statement.columnText(2), invocation, invocationMessage) &&
            invocation.root().type() == json::Type::Object)
        {
            if (const json::Node* operation = invocation.root().member("operation"))
                operation->asString(execution.operation, invocationMessage);

            if (const json::Node* arguments = invocation.root().member("arguments"))
                if (!arguments->isNull())
                    execution.arguments = arguments->serialize();
        }

        execution.resultId = statement.columnText(3);
        execution.content = statement.columnText(4);

        // The result payload reports the truthful status.
        json::Document toolResult;
        std::string resultMessage;

        if (json::Document::parse(statement.columnText(5), toolResult, resultMessage) &&
            toolResult.root().type() == json::Type::Object)
        {
            if (const json::Node* status = toolResult.root().member("status"))
                status->asString(execution.status, resultMessage);
        }

        collected.push_back(std::move(execution));
    }

    return true;
}

}

std::int64_t resolveRepetitionLookback(const std::string& committedValue, bool found)
{
    if (!found)
        return defaultRepetitionLookback;

    std::int64_t value = 0;
    std::size_t consumed = 0;

    try
    {
        value = std::stoll(committedValue, &consumed);
    }
    catch (const std::exception&)
    {
        return defaultRepetitionLookback;
    }

    if (consumed != committedValue.size())
        return defaultRepetitionLookback;

    return value < minimumRepetitionLookback ? minimumRepetitionLookback : value;
}

Submitted<RecentExecutionsOutcome> SessionStore::fetchRecentExecutions(const std::string& sessionId,
                                                                      std::int64_t limit,
                                                                      const std::string& owner)
{
    auto outcome = std::make_shared<RecentExecutionsOutcome>();

    const std::int64_t boundedLimit = limit > 0 ? limit : 3;

    return submitOperation(
        [outcome, sessionId, boundedLimit]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            if (sessionId.empty())
            {
                failOperation(result, "a session identity is required");
                outcome->message = "a session identity is required";
                return;
            }

            std::vector<RecentExecution> collected;
            std::string message;

            if (!runRecentExecutionsQuery(connection, sessionId, boundedLimit, collected, message))
            {
                failOperation(result, message);
                outcome->message = message;
                return;
            }

            outcome->executions = std::move(collected);
            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<RecentExecutionsOutcome> SessionStore::fetchRepetitionWindow(const std::string& sessionId,
                                                                      const std::string& owner)
{
    auto outcome = std::make_shared<RecentExecutionsOutcome>();

    return submitOperation(
        [outcome, sessionId]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty())
            {
                failOperation(result, "a session identity is required");
                outcome->message = "a session identity is required";
                return;
            }

            // The persisted Repetition lookback setting resolves the window
            // before the bounded retrieval. Absence stays the default; text
            // that is not a whole number stays the default and is never
            // repaired; a value below the minimum is raised to the minimum.
            sqlite::Statement setting;

            if (!connection.prepare(
                    "SELECT value FROM session_metadata WHERE session_id = ? AND key = ?",
                    setting, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!setting.bindText(1, sessionId, error) ||
                !setting.bindText(2, repetitionLookbackMetadataKey, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            std::string storedValue;
            bool found = false;

            if (setting.step(error))
            {
                found = true;
                storedValue = setting.columnText(0);
            }

            outcome->lookbackPersisted = found;
            outcome->lookback = resolveRepetitionLookback(storedValue, found);

            std::vector<RecentExecution> collected;
            std::string message;

            if (!runRecentExecutionsQuery(connection, sessionId, outcome->lookback, collected, message))
            {
                failOperation(result, message);
                outcome->message = message;
                return;
            }

            outcome->executions = std::move(collected);
            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}


Submitted<TodoOutcome> SessionStore::addTodo(const std::string& sessionId,
                                             const std::string& todoId,
                                             const std::string& title,
                                             const std::string& details,
                                             const std::string& owner)
{
    auto outcome = std::make_shared<TodoOutcome>();

    return submitOperation(
        [outcome, sessionId, todoId, title, details]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || todoId.empty() || title.empty())
            {
                failOperation(result, "a session identity, TODO identity and title are required");
                outcome->message = "a session identity, TODO identity and title are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            std::int64_t sequence = 0;

            if (!nextSequence(connection, sessionId, "session_todos", sequence, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            const std::string stamp = currentTimestamp();

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT OR IGNORE INTO session_todos (id, session_id, seq, title, status,"
                    "details, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    insert, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            insert.bindText(1, todoId);
            insert.bindText(2, sessionId);
            insert.bindInteger(3, sequence);
            insert.bindText(4, title);
            insert.bindText(5, "pending");
            insert.bindText(6, details);
            insert.bindText(7, stamp);
            insert.bindText(8, stamp);

            if (!insert.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->todo.id = todoId;
            outcome->todo.sessionId = sessionId;
            outcome->todo.seq = sequence;
            outcome->todo.title = title;
            outcome->todo.status = "pending";
            outcome->todo.details = details;
            outcome->todo.createdAt = stamp;
            outcome->todo.updatedAt = stamp;

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<TodoOutcome> SessionStore::updateTodoStatus(const std::string& sessionId,
                                                      const std::string& todoId,
                                                      const std::string& status,
                                                      const std::string& owner)
{
    auto outcome = std::make_shared<TodoOutcome>();

    return submitOperation(
        [outcome, sessionId, todoId, status]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement update;

            if (!connection.prepare(
                    "UPDATE session_todos SET status = ?, updated_at = ?"
                    " WHERE session_id = ? AND id = ?",
                    update, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            update.bindText(1, status);
            update.bindText(2, currentTimestamp());
            update.bindText(3, sessionId);
            update.bindText(4, todoId);

            if (!update.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (connection.changes() == 0)
            {
                failOperation(result, "no TODO named " + todoId + " exists in this session");
                outcome->message = "no TODO named " + todoId + " exists in this session";
                return;
            }

            // Read the updated record back so the report is authoritative.
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, session_id, seq, title, status, details, created_at, updated_at"
                    " FROM session_todos WHERE session_id = ? AND id = ?",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);
            statement.bindText(2, todoId);

            if (statement.step(error))
            {
                outcome->todo.id = statement.columnText(0);
                outcome->todo.sessionId = statement.columnText(1);
                outcome->todo.seq = statement.columnInteger(2);
                outcome->todo.title = statement.columnText(3);
                outcome->todo.status = statement.columnText(4);
                outcome->todo.details = statement.columnText(5);
                outcome->todo.createdAt = statement.columnText(6);
                outcome->todo.updatedAt = statement.columnText(7);
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<TodoListOutcome> SessionStore::listTodos(const std::string& sessionId,
                                                   const std::string& owner)
{
    auto outcome = std::make_shared<TodoListOutcome>();

    return submitOperation(
        [outcome, sessionId]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, session_id, seq, title, status, details, created_at, updated_at"
                    " FROM session_todos WHERE session_id = ? ORDER BY seq ASC",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);

            while (statement.step(error))
            {
                TodoRecord todo;

                todo.id = statement.columnText(0);
                todo.sessionId = statement.columnText(1);
                todo.seq = statement.columnInteger(2);
                todo.title = statement.columnText(3);
                todo.status = statement.columnText(4);
                todo.details = statement.columnText(5);
                todo.createdAt = statement.columnText(6);
                todo.updatedAt = statement.columnText(7);

                outcome->todos.push_back(std::move(todo));
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<ProjectionOutcome> SessionStore::recordContextProjection(const std::string& sessionId,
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
                                                                    const std::string& owner)
{
    auto outcome = std::make_shared<ProjectionOutcome>();

    return submitOperation(
        [outcome, sessionId, projectionId, kind, handoffId, budgetTokens, capacityTokens,
         reserveTokens, consumedTokens, tokenEstimated, itemCount, excludedCategoriesJson,
         constructionMs]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || projectionId.empty())
            {
                failOperation(result, "a session identity and projection identity are required");
                outcome->message = "a session identity and projection identity are required";
                return;
            }

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement revision;

            if (!connection.prepare(
                    "SELECT COALESCE(MAX(revision), 0) + 1 FROM context_projections"
                    " WHERE session_id = ?", revision, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            revision.bindText(1, sessionId);

            if (!revision.step(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            const std::int64_t nextRevision = revision.columnInteger(0);

            revision.reset();

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT OR IGNORE INTO context_projections (id, session_id, revision, kind,"
                    "budget_tokens, capacity_tokens, reserve_tokens, consumed_tokens,"
                    "token_estimated, item_count, excluded_categories, construction_ms,"
                    "handoff_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    insert, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            insert.bindText(1, projectionId);
            insert.bindText(2, sessionId);
            insert.bindInteger(3, nextRevision);
            insert.bindText(4, kind);
            insert.bindInteger(5, budgetTokens);
            insert.bindInteger(6, capacityTokens);
            insert.bindInteger(7, reserveTokens);
            insert.bindInteger(8, consumedTokens);
            insert.bindBoolean(9, tokenEstimated);
            insert.bindInteger(10, itemCount);
            insert.bindText(11, excludedCategoriesJson.empty() ? std::string("[]") : excludedCategoriesJson);
            insert.bindInteger(12, constructionMs);
            insert.bindText(13, handoffId);
            insert.bindText(14, currentTimestamp());

            if (!insert.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->projectionId = projectionId;
            outcome->revision = nextRevision;

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<ProjectionFetchOutcome> SessionStore::fetchLatestProjection(const std::string& sessionId,
                                                                      const std::string& kind,
                                                                      const std::string& owner)
{
    auto outcome = std::make_shared<ProjectionFetchOutcome>();

    return submitOperation(
        [outcome, sessionId, kind]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement statement;

            std::string sql =
                "SELECT id, session_id, revision, kind, budget_tokens, capacity_tokens,"
                "reserve_tokens, consumed_tokens, token_estimated, item_count,"
                "excluded_categories, construction_ms, handoff_id, created_at"
                " FROM context_projections WHERE session_id = ?";

            if (!kind.empty())
                sql += " AND kind = ?";

            sql += " ORDER BY revision DESC LIMIT 1";

            if (!connection.prepare(sql, statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);

            if (!kind.empty())
                statement.bindText(2, kind);

            if (statement.step(error))
            {
                outcome->found = true;
                outcome->projection.id = statement.columnText(0);
                outcome->projection.sessionId = statement.columnText(1);
                outcome->projection.revision = statement.columnInteger(2);
                outcome->projection.kind = statement.columnText(3);
                outcome->projection.budgetTokens = statement.columnInteger(4);
                outcome->projection.capacityTokens = statement.columnInteger(5);
                outcome->projection.reserveTokens = statement.columnInteger(6);
                outcome->projection.consumedTokens = statement.columnInteger(7);
                outcome->projection.tokenEstimated = statement.columnInteger(8) != 0;
                outcome->projection.itemCount = statement.columnInteger(9);
                outcome->projection.excludedCategories = statement.columnText(10);
                outcome->projection.constructionMs = statement.columnInteger(11);
                outcome->projection.handoffId = statement.columnText(12);
                outcome->projection.createdAt = statement.columnText(13);
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<HandoffOutcome> SessionStore::createHandoff(const std::string& sessionId,
                                                      const std::string& handoffId,
                                                      const std::string& report,
                                                      const std::string& provider,
                                                      const std::string& model,
                                                      const std::string& owner)
{
    auto outcome = std::make_shared<HandoffOutcome>();

    return submitOperation(
        [outcome, sessionId, handoffId, report, provider, model]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (sessionId.empty() || handoffId.empty())
            {
                failOperation(result, "a session identity and handoff identity are required");
                outcome->message = "a session identity and handoff identity are required";
                return;
            }

            sqlite::Statement existing;

            if (!connection.prepare("SELECT id, session_id, report, status, provider, model,"
                                   "context_id, created_at, activated_at FROM handoffs WHERE id = ?",
                                   existing, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            existing.bindText(1, handoffId);

            if (existing.step(error))
            {
                outcome->succeeded = true;
                outcome->created = false;
                outcome->handoff.id = existing.columnText(0);
                outcome->handoff.sessionId = existing.columnText(1);
                outcome->handoff.report = existing.columnText(2);
                outcome->handoff.status = existing.columnText(3);
                outcome->handoff.provider = existing.columnText(4);
                outcome->handoff.model = existing.columnText(5);
                outcome->handoff.contextId = existing.columnText(6);
                outcome->handoff.createdAt = existing.columnText(7);
                outcome->handoff.activatedAt = existing.columnText(8);
                result.succeeded = true;
                return;
            }

            existing.reset();

            const std::string stamp = currentTimestamp();

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement insert;

            if (!connection.prepare(
                    "INSERT INTO handoffs (id, session_id, report, status, provider, model,"
                    "context_id, created_at, activated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')",
                    insert, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            insert.bindText(1, handoffId);
            insert.bindText(2, sessionId);
            insert.bindText(3, report);
            insert.bindText(4, handoffPrepared);
            insert.bindText(5, provider);
            insert.bindText(6, model);
            insert.bindText(7, "");
            insert.bindText(8, stamp);

            if (!insert.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->created = true;
            outcome->handoff.id = handoffId;
            outcome->handoff.sessionId = sessionId;
            outcome->handoff.report = report;
            outcome->handoff.status = handoffPrepared;
            outcome->handoff.provider = provider;
            outcome->handoff.model = model;
            outcome->handoff.createdAt = stamp;

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<HandoffActivateOutcome> SessionStore::activateHandoff(const std::string& handoffId,
                                                                 const std::string& contextId,
                                                                 const std::string& owner)
{
    auto outcome = std::make_shared<HandoffActivateOutcome>();

    return submitOperation(
        [outcome, handoffId, contextId]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            sqlite::Transaction transaction(connection);

            if (!transaction.beginImmediate(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement lookup;

            if (!connection.prepare("SELECT session_id FROM handoffs WHERE id = ?", lookup, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            lookup.bindText(1, handoffId);

            std::string sessionId;

            if (!lookup.step(error))
            {
                failOperation(result, "no handoff named " + handoffId + " exists");
                outcome->message = "no handoff named " + handoffId + " exists";
                return;
            }

            sessionId = lookup.columnText(0);

            lookup.reset();

            // A previously activated handoff is superseded, never discarded:
            // its record remains authoritative history of handoff activity.
            sqlite::Statement supersede;

            if (!connection.prepare(
                    "UPDATE handoffs SET status = 'superseded'"
                    " WHERE session_id = ? AND status = 'activated' AND id != ?",
                    supersede, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            supersede.bindText(1, sessionId);
            supersede.bindText(2, handoffId);

            if (!supersede.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            sqlite::Statement update;

            if (!connection.prepare(
                    "UPDATE handoffs SET status = 'activated', activated_at = ?, context_id = ?"
                    " WHERE id = ?", update, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            update.bindText(1, currentTimestamp());
            update.bindText(2, contextId);
            update.bindText(3, handoffId);

            if (!update.run(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            if (!transaction.commit(error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            outcome->succeeded = true;
            outcome->activated = true;
            outcome->handoff.id = handoffId;
            outcome->handoff.sessionId = sessionId;
            outcome->handoff.status = handoffActivated;
            outcome->handoff.contextId = contextId;
            outcome->handoff.activatedAt = currentTimestamp();

            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<HandoffListOutcome> SessionStore::listHandoffs(const std::string& sessionId,
                                                          const std::string& owner)
{
    auto outcome = std::make_shared<HandoffListOutcome>();

    return submitOperation(
        [outcome, sessionId]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;
            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, session_id, report, status, provider, model, context_id,"
                    "created_at, activated_at FROM handoffs WHERE session_id = ?"
                    " ORDER BY created_at ASC",
                    statement, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            statement.bindText(1, sessionId);

            while (statement.step(error))
            {
                HandoffRecord handoff;

                handoff.id = statement.columnText(0);
                handoff.sessionId = statement.columnText(1);
                handoff.report = statement.columnText(2);
                handoff.status = statement.columnText(3);
                handoff.provider = statement.columnText(4);
                handoff.model = statement.columnText(5);
                handoff.contextId = statement.columnText(6);
                handoff.createdAt = statement.columnText(7);
                handoff.activatedAt = statement.columnText(8);

                outcome->handoffs.push_back(std::move(handoff));
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

Submitted<ContextSourceOutcome> SessionStore::fetchContextSource(const std::string& sessionId,
                                                                 std::int64_t recordLimit,
                                                                 const std::string& owner)
{
    auto outcome = std::make_shared<ContextSourceOutcome>();

    return submitOperation(
        [outcome, sessionId, recordLimit]
        (sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            sqlite::Statement records;

            std::string ordered =
                "SELECT id, session_id, seq, kind, role, request_id, parent_id,"
                "content, payload, recorded_at FROM session_records WHERE session_id = ?"
                " ORDER BY seq ASC";

            if (recordLimit > 0)
                ordered += " LIMIT ?";

            if (!connection.prepare(ordered, records, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            records.bindText(1, sessionId);

            if (recordLimit > 0)
                records.bindInteger(2, recordLimit);

            while (records.step(error))
            {
                SessionRecord record;

                record.id = records.columnText(0);
                record.sessionId = records.columnText(1);
                record.seq = records.columnInteger(2);
                record.kind = records.columnText(3);
                record.role = records.columnText(4);
                record.requestId = records.columnText(5);
                record.parentId = records.columnText(6);
                record.content = records.columnText(7);
                record.payload = records.columnText(8);
                record.recordedAt = records.columnText(9);

                outcome->records.push_back(std::move(record));
            }

            records.reset();

            sqlite::Statement todos;

            if (!connection.prepare(
                    "SELECT id, session_id, seq, title, status, details, created_at, updated_at"
                    " FROM session_todos WHERE session_id = ? ORDER BY seq ASC",
                    todos, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            todos.bindText(1, sessionId);

            while (todos.step(error))
            {
                TodoRecord todo;

                todo.id = todos.columnText(0);
                todo.sessionId = todos.columnText(1);
                todo.seq = todos.columnInteger(2);
                todo.title = todos.columnText(3);
                todo.status = todos.columnText(4);
                todo.details = todos.columnText(5);
                todo.createdAt = todos.columnText(6);
                todo.updatedAt = todos.columnText(7);

                outcome->todos.push_back(std::move(todo));
            }

            todos.reset();

            sqlite::Statement handoffs;

            if (!connection.prepare(
                    "SELECT id, session_id, report, status, provider, model, context_id,"
                    "created_at, activated_at FROM handoffs WHERE session_id = ?"
                    " ORDER BY created_at DESC LIMIT 1",
                    handoffs, error))
            {
                failOperation(result, error.describe());
                outcome->message = error.describe();
                return;
            }

            handoffs.bindText(1, sessionId);

            if (handoffs.step(error))
            {
                HandoffRecord handoff;

                handoff.id = handoffs.columnText(0);
                handoff.sessionId = handoffs.columnText(1);
                handoff.report = handoffs.columnText(2);
                handoff.status = handoffs.columnText(3);
                handoff.provider = handoffs.columnText(4);
                handoff.model = handoffs.columnText(5);
                handoff.contextId = handoffs.columnText(6);
                handoff.createdAt = handoffs.columnText(7);
                handoff.activatedAt = handoffs.columnText(8);

                outcome->handoffs.push_back(std::move(handoff));
            }

            outcome->succeeded = true;
            result.succeeded = true;
        },
        owner, outcome);
}

// ---------------------------------------------------------------------------
// SessionReadinessStore
// ---------------------------------------------------------------------------

void SessionReadinessStore::publishReady(const std::string& scopeName,
                                         std::shared_ptr<SessionStore> store)
{
    std::lock_guard<std::mutex> lock(mutex_);

    Entry& entry = entries_[scopeName];

    entry.readiness = SessionStoreReadiness::Ready;
    entry.store = std::move(store);
    entry.failureReason.clear();
}

void SessionReadinessStore::publishFailed(const std::string& scopeName, const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);

    Entry& entry = entries_[scopeName];

    entry.readiness = SessionStoreReadiness::Failed;
    entry.store.reset();
    entry.failureReason = reason;
}

void SessionReadinessStore::removeScope(const std::string& scopeName)
{
    std::lock_guard<std::mutex> lock(mutex_);

    entries_.erase(scopeName);
}

SessionStoreReadiness SessionReadinessStore::readiness(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(scopeName);

    return (found != entries_.end()) ? found->second.readiness : SessionStoreReadiness::NotReady;
}

std::shared_ptr<SessionStore> SessionReadinessStore::tryAcquire(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(scopeName);

    if (found == entries_.end() || found->second.readiness != SessionStoreReadiness::Ready)
        return std::shared_ptr<SessionStore>();

    return found->second.store;
}

std::string SessionReadinessStore::failureReason(const std::string& scopeName) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(scopeName);

    return (found != entries_.end()) ? found->second.failureReason : std::string();
}

// ---------------------------------------------------------------------------
// SessionSubsystem
//
// Initialize the additive session schema on an open connection. Transactional
// and idempotent; it never touches the database's schema version, which the
// existing versioned schema owns. Existing committed information is never
// rewritten or deleted by it.
//
bool initializeSessionSchema(sqlite::Connection& connection, std::string& message)
{
    sqlite::ErrorInfo error;

    sqlite::Transaction transaction(connection);

    if (!transaction.beginImmediate(error))
    {
        message = error.describe();
        return false;
    }

    const char* statements[] = {
        sessionsTableSql, sessionRecordsTableSql, sessionExecutionsTableSql,
        sessionTodosTableSql, sessionMetadataTableSql,
        contextProjectionsTableSql, handoffsTableSql,
        sessionRecordsParentIndexSql
    };

    for (const char* sql : statements)
    {
        if (!connection.execute(sql, error))
        {
            message = error.describe();
            return false;
        }
    }

    if (!transaction.commit(error))
    {
        message = error.describe();
        return false;
    }

    return true;
}

// ---------------------------------------------------------------------------

SessionSubsystem::SessionSubsystem(database::DatabaseReadinessStore& readinessStore,
                                   SessionReadinessStore& storeReadiness,
                                   std::string scopeName,
                                   notifications::ChangeDispatcher* changeNotifications)
    : StateMachine(sess::AWAIT_DATABASE),
      readinessStore_(readinessStore),
      storeReadiness_(storeReadiness),
      scopeName_(std::move(scopeName)),
      changeNotifications_(changeNotifications)
{
}

SessionSubsystem::~SessionSubsystem() = default;

std::string SessionSubsystem::implementationName() const
{
    return "session";
}

std::string SessionSubsystem::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case sess::AWAIT_DATABASE:
            return "session:AWAIT_DATABASE";

        case sess::INITIALIZE:
            return "session:INITIALIZE";

        case sess::AWAIT_INITIALIZATION:
            return "session:AWAIT_INITIALIZATION";

        case sess::READY:
            return "session:READY";

        case sess::FAILED:
            return "session:FAILED";

        case sess::SHUTDOWN:
            return "session:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

const std::string& SessionSubsystem::failureReason() const
{
    return failureReason_;
}

void SessionSubsystem::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            state = sess::AWAIT_DATABASE;
        }

        break;

        case sess::AWAIT_DATABASE:
        {
            // Observe database scope readiness locally. Check, return, check
            // again. No dependency manager and no sequenced startup await.
            const database::ScopeReadiness scopeReadiness =
                readinessStore_.scopeReadiness(scopeName_);

            if (scopeReadiness == database::ScopeReadiness::Failed)
            {
                failureReason_ = "database scope '" + scopeName_ + "' failed: " +
                                readinessStore_.failureReason(scopeName_);
                state = sess::FAILED;
            }
            else if (scopeReadiness == database::ScopeReadiness::Ready)
            {
                const std::shared_ptr<database::DatabaseScope> scope =
                    readinessStore_.tryAcquireScope(scopeName_);

                if (scope == nullptr)
                {
                    failureReason_ = "database scope '" + scopeName_ + "' is not acquirable";
                    state = sess::FAILED;
                }
                else
                {
                    store_ = std::make_shared<SessionStore>(scope, changeNotifications_);
                    state = sess::INITIALIZE;
                }
            }
            // NotReady: remain and return promptly.
        }

        break;

        case sess::INITIALIZE:
        {
            // Submit the additive idempotent schema initialization through the
            // existing scope boundary. Submission never blocks.
            initializationSubmitted_ = true;

            database::SubmissionFailure failure;

            const bool submitted = store_->scope()->submit(
                [](sqlite::Connection& connection, database::OperationResult& result)
                {
                    std::string message;

                    if (!initializeSessionSchema(connection, message))
                    {
                        result.succeeded = false;
                        result.message = message;
                        return;
                    }

                    result.succeeded = true;
                },
                initializationHandle_, failure, "session-schema");

            if (!submitted)
            {
                failureReason_ = "session schema submission refused: " + failure.describe();
                state = sess::FAILED;
            }
            else
                state = sess::AWAIT_INITIALIZATION;
        }

        break;

        case sess::AWAIT_INITIALIZATION:
        {
            // Observe the initialization completion. Return promptly while
            // waiting; the machine owns its own waiting.
            database::CompletedOperation record;

            if (!store_->scope()->takeCompletedFor("session-schema", record))
                return;

            if (record.status != database::OperationStatus::Succeeded)
            {
                failureReason_ = "session schema initialization failed: " + record.message;
                state = sess::FAILED;
                return;
            }

            storeReadiness_.publishReady(scopeName_, store_);

            state = sess::READY;
        }

        break;

        case sess::READY:
        {
            // Operational. External requests are applied at this opportunity
            // boundary by the common base.
        }

        break;

        case sess::FAILED:
        {
            storeReadiness_.publishFailed(scopeName_, failureReason_);

            state = system::FINISHED;
        }

        break;

        case system::SHUTDOWN:
        {
            storeReadiness_.removeScope(scopeName_);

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
// NowTracker
// ---------------------------------------------------------------------------

std::uint64_t NowTracker::nowMs() const
{
        return currentMillis();
}

namespace
{

SessionNow* findSession(std::vector<SessionNow>& sessions, const std::string& sessionId)
{
    for (SessionNow& session : sessions)
        if (session.sessionId == sessionId)
            return &session;

    SessionNow session;

    session.sessionId = sessionId;

    sessions.push_back(std::move(session));

    return &sessions.back();
}

NowRequest& findRequest(SessionNow& session, const std::string& requestId)
{
    for (NowRequest& request : session.requests)
        if (request.requestId == requestId)
                        return request;

    // Bounded tracking: the oldest terminal request is released when the
    // bound is reached. A running request is never silently dropped.
        while (session.requests.size() >= NowTracker::maximumTrackedRequests)
    {
        auto terminal = std::find_if(session.requests.begin(), session.requests.end(),
                                     [](const NowRequest& request) { return request.terminal; });

        if (terminal == session.requests.end())
            break;

        session.requests.erase(terminal);
    }

    NowRequest request;

    request.requestId = requestId;
    request.updatedAtMs = currentMillis();

    session.requests.push_back(std::move(request));

        return session.requests.back();
}

}

// Mission 12: the NOW activity observer. One occurrence per mutation, carrying
// identity and kind only, never activity contents. The consumer is enqueue-only
// and bounded, so this never waits for a consumer and never obstructs mutation.
void NowTracker::setActivityObserver(ActivityObserver observer)
{
    std::lock_guard<std::mutex> lock(mutex_);

    activityObserver_ = std::move(observer);
}

void NowTracker::publishOccurrence(const std::string& sessionId, const std::string& requestId,
                                   const std::string& kind) const
{
    // Invoked under the tracker's own mutex. The consumer enqueues into its own
    // bounded storage and returns promptly; production never waits for a
    // consumer and never obstructs an unrelated session's mutation.
    if (activityObserver_)
        activityObserver_(sessionId, requestId, kind);
}

void NowTracker::queueRequest(const std::string& sessionId, const std::string& requestId,
                              const std::string& provider, const std::string& model)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "queued");

    request.provider = provider;
    request.model = model;
    request.queued = true;
    request.submitted = false;
    request.terminal = false;
    request.outcome.clear();
    request.errorCode.clear();
    request.errorMessage.clear();
    request.errorExecuted = false;
    request.updatedAtMs = nowMs();
    request.updatedAtMs = nowMs();
    request.queuedAtMs = request.queuedAtMs == 0 ? nowMs() : request.queuedAtMs;
}

void NowTracker::beginRequest(const std::string& sessionId, const std::string& requestId,
                              const std::string& provider, const std::string& model)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "started");

    request.provider = provider;
    request.model = model;
    request.queued = true;
    request.submitted = true;
    request.terminal = false;
    request.outcome.clear();
    request.errorCode.clear();
    request.errorMessage.clear();
    request.errorExecuted = false;
    request.updatedAtMs = nowMs();
    request.updatedAtMs = nowMs();
    if (request.submittedAtMs == 0)
        request.submittedAtMs = nowMs();
}
void NowTracker::observeThinking(const std::string& sessionId, const std::string& requestId,
                                 const std::string& text)
{
    std::lock_guard<std::mutex> lock(mutex_);
    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "thinking");
    request.thinking += text;
    for (NowTimelineEntry& entry : request.timeline)
    {
        if (entry.id == requestId + ":thinking")
        {
            entry.content = request.thinking;
            request.updatedAtMs = nowMs();
            return;
        }
    }
    NowTimelineEntry entry;
    entry.id = requestId + ":thinking";
    entry.kind = recordThinking;
    entry.role = "assistant";
    entry.content = request.thinking;
    entry.origin.atMs = nowMs();
    entry.origin.seq = ++request.originSeqCounter;
    request.timeline.push_back(std::move(entry));
    request.updatedAtMs = nowMs();
    // The reasoning began to be generated when its first information was observed.
    if (request.thinkingStartedAtMs == 0)
        request.thinkingStartedAtMs = nowMs();
}
void NowTracker::observeContent(const std::string& sessionId, const std::string& requestId,
                                const std::string& text)
{
    std::lock_guard<std::mutex> lock(mutex_);
    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "content");
    request.content += text;
    for (NowTimelineEntry& entry : request.timeline)
    {
        if (entry.id == requestId + ":response")
        {
            entry.content = request.content;
            request.updatedAtMs = nowMs();
            return;
        }
    }
    NowTimelineEntry entry;
    entry.id = requestId + ":response";
    entry.kind = recordAssistantResponse;
    entry.role = "assistant";
    entry.content = request.content;
    entry.origin.atMs = nowMs();
    entry.origin.seq = ++request.originSeqCounter;
    request.timeline.push_back(std::move(entry));
    request.updatedAtMs = nowMs();
    // The response began to be generated when its first information was observed.
    if (request.contentStartedAtMs == 0)
        request.contentStartedAtMs = nowMs();
}
void NowTracker::observePrefill(const std::string& sessionId, const std::string& requestId,
                                const inference::ProviderProgress& progress)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "prefill");

    // Provider-reported progress is carried as reported; absence stays absence.
    request.prefillReported = progress.reported;
    request.prefillTotal = progress.total;
    request.prefillCache = progress.cache;
    request.prefillProcessed = progress.processed;
    request.prefillTimeMs = progress.timeMs;
    request.updatedAtMs = nowMs();
    // Prefill began when this progress was first reported for this request.
    if (request.prefillStartedAtMs == 0)
        request.prefillStartedAtMs = nowMs();
}

void NowTracker::toolStarted(const std::string& sessionId, const std::string& requestId,
                             std::int64_t index, const std::string& callId,
                             const std::string& functionName)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "tool-started");

    for (NowToolCall& call : request.toolCalls)
        if (call.index == index)
        {
            call.callId = callId;
            call.functionName = functionName;
            request.updatedAtMs = nowMs();
            return;
        }
    NowTimelineEntry timelineEntry;
    timelineEntry.id = requestId + ":tool:" + std::to_string(index);
    timelineEntry.kind = recordToolInvocation;
    timelineEntry.role = "assistant";
    timelineEntry.content = functionName;
    timelineEntry.origin.atMs = nowMs();
    timelineEntry.origin.seq = ++request.originSeqCounter;
    request.timeline.push_back(std::move(timelineEntry));

    // This call's generation began when it was first observed.
    NowToolCall call;

    call.index = index;
    call.callId = callId;
    call.functionName = functionName;
    call.startedAtMs = nowMs();

    request.toolCalls.push_back(std::move(call));
    request.updatedAtMs = nowMs();
}
void NowTracker::toolArguments(const std::string& sessionId, const std::string& requestId,
                               std::int64_t index, const std::string& text)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "tool-arguments");

    for (NowToolCall& call : request.toolCalls)
        if (call.index == index)
        {
            call.arguments += text;
            request.updatedAtMs = nowMs();
            return;
        }
}

void NowTracker::toolSettled(const std::string& sessionId, const std::string& requestId,
                             const inference::CanonicalToolCall& call)
{
    std::lock_guard<std::mutex> lock(mutex_);

    NowRequest& request = findRequest(*findSession(sessions_, sessionId), requestId);
    publishOccurrence(sessionId, requestId, "tool-settled");

    for (NowToolCall& tracked : request.toolCalls)
        if (tracked.index == call.index)
        {
            tracked.callId = call.callId;
            tracked.functionName = call.functionName;
            tracked.purpose = call.purpose;
            tracked.arguments = call.arguments.serialize();
            tracked.argumentsParsed = call.argumentsParsed;
            tracked.complete = call.complete;
            tracked.problem = call.problem;
            request.updatedAtMs = nowMs();
            return;
        }

    NowToolCall tracked;
    tracked.index = call.index;
    tracked.callId = call.callId;
    tracked.functionName = call.functionName;
    tracked.purpose = call.purpose;
    tracked.arguments = call.arguments.serialize();
    tracked.argumentsParsed = call.argumentsParsed;
    tracked.complete = call.complete;
    tracked.problem = call.problem;

    request.toolCalls.push_back(std::move(tracked));
    request.updatedAtMs = nowMs();
}

void NowTracker::toolResult(const std::string& sessionId, const std::string& callId,
                            const std::string& status, const std::string& content)
{
    std::lock_guard<std::mutex> lock(mutex_);
    SessionNow* session = findSession(sessions_, sessionId);
    if (session == nullptr)
        return;

    publishOccurrence(sessionId, callId, "tool-result");
    for (NowRequest& request : session->requests)
    {
        for (NowToolCall& call : request.toolCalls)
        {
            if (!callId.empty() && call.callId == callId)
            {
                call.resultStatus = status;
                call.resultContent = content;
                call.resultAtMs = nowMs();
                NowTimelineEntry timelineEntry;
                timelineEntry.id = call.callId + ":result";
                timelineEntry.kind = recordToolResult;
                timelineEntry.role = "tool";
                timelineEntry.content = content;
                timelineEntry.payload = status;
                timelineEntry.origin.atMs = nowMs();
                timelineEntry.origin.seq = ++request.originSeqCounter;
                request.timeline.push_back(std::move(timelineEntry));
                request.updatedAtMs = nowMs();
                return;
            }
        }
    }
}

void NowTracker::settleRequest(const std::string& sessionId, const std::string& requestId,
                               bool succeeded, const std::string& outcome)
{
    settleRequest(sessionId, requestId, succeeded, outcome, "", "", false);
}

void NowTracker::settleRequest(const std::string& sessionId, const std::string& requestId,
                               bool succeeded, const std::string& outcome,
                               const std::string& errorCode, const std::string& errorMessage,
                               bool errorExecuted)
{
    std::lock_guard<std::mutex> lock(mutex_);

    SessionNow* session = findSession(sessions_, sessionId);

    if (session == nullptr)
        return;

    publishOccurrence(sessionId, requestId, "settled");
    for (NowRequest& request : session->requests)
        if (request.requestId == requestId)
        {
            request.terminal = true;
            request.outcome = succeeded ? "succeeded" : outcome;
            request.errorCode = succeeded ? "" : errorCode;
            request.errorMessage = succeeded ? "" : errorMessage;
            request.errorExecuted = succeeded ? false : errorExecuted;
            request.updatedAtMs = nowMs();
            request.updatedAtMs = nowMs();
            request.settledAtMs = nowMs();
            return;
        }
}
void NowTracker::retireRequest(const std::string& sessionId, const std::string& requestId)
{
    std::lock_guard<std::mutex> lock(mutex_);
    SessionNow* session = findSession(sessions_, sessionId);
    if (session == nullptr)
        return;
    publishOccurrence(sessionId, requestId, "retired");
    for (auto it = session->requests.begin(); it != session->requests.end(); ++it)
        if (it->requestId == requestId)
        {
            session->requests.erase(it);
            return;
        }
}
std::optional<SessionNow> NowTracker::snapshot(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (const SessionNow& session : sessions_)
        if (session.sessionId == sessionId)
            return session;

    return std::nullopt;
}

std::vector<SessionNow> NowTracker::snapshots() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return sessions_;
}

std::size_t NowTracker::activeRequestCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::size_t count = 0;

    for (const SessionNow& session : sessions_)
        for (const NowRequest& request : session.requests)
            if (!request.terminal)
                ++count;

    return count;
}

}