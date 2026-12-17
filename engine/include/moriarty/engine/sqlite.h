#ifndef MORIARTY_ENGINE_SQLITE_H
#define MORIARTY_ENGINE_SQLITE_H

//
// Native SQLite integration for the Moriarty engine.
//
// This is the engine's only place that discusses SQLite as a facility. It
// encapsulates the system SQLite C library through ordinary C++20 resource
// management (RAII):
//
//  - Connection:    one owned sqlite3 handle, opened and closed deterministically.
//  - Statement:     one owned prepared statement, finalized on destruction and
//                   reset/rebound for reuse.
//  - Binding:       parameter binding for the ordinary SQLite value kinds.
//  - Result consumption: row iteration and typed column retrieval.
//  - Transaction:   explicit BEGIN/COMMIT/ROLLBACK; an abandoned transaction is
//                   rolled back by its destructor.
//  - Error reporting: result codes plus SQLite's own diagnostic message.
//
// Parameterized SQL execution is supported directly through prepared statements
// and binding. There is deliberately no wrapper method per possible SQL
// operation, no ORM, no second embedded database and no general-purpose data
// abstraction framework. SQLite already provides a mature engine; this boundary
// makes its capabilities safe and convenient to use, not a reproduction of them.
//
// Durability defaults follow the semantics established by the existing
// TypeScript infrastructure (WAL, synchronous=FULL, busy timeout, foreign keys)
// without reproducing its synchronous connection model. WAL requires a local
// filesystem; a journal mode that SQLite does not grant is reported, never
// silently accepted.
//
// Governing requirements: Assignment 4 §§3, 6, specification §13.1,
// the native coding conventions.
//

#include <functional>
#include <cstdint>
#include <string>
#include <string_view>

namespace moriarty::engine::sqlite
{
// SQLite's own 64-bit integer type as it appears in SQLite's callback
// signatures. Declared here so this header never includes sqlite3.h and the C
// library types stay inside engine/src/sqlite.cpp. On every platform the engine
// targets, SQLite's sqlite3_int64 is a 64-bit signed integer of this type.
using SqliteRowId = long long;

// Defined below; forward-declared here so Connection can prepare statements.
class Statement;

// Defined below; forward-declared here so ChangeHooks can be installed on it.
class Connection;

// Library version reported by SQLite itself, e.g. "3.51.2". Retrieved at runtime.
// Library version reported by SQLite itself, e.g. "3.51.2". Retrieved at runtime.
std::string libraryVersion();

//
// One SQLite failure reading. Carries the SQLite result code and the library's
// own diagnostic message, so consumers report meaningful codes and context
// instead of collapsing every failure into one message.
//
struct ErrorInfo
{
    // The SQLite result code of the most recent error (SQLITE_ERROR,
    // SQLITE_BUSY, SQLITE_CONSTRAINT and so on).
    int code = 0;

    // SQLite's diagnostic message for the failure.
    std::string message;

    bool succeeded() const;
    std::string describe() const;
};

// The durability/synchronization level applied through PRAGMA synchronous.
enum class SynchronousLevel
{
    Off = 0,
    Normal = 1,
    Full = 2,
    Extra = 3
};

//
// Connection settings applied when a connection is opened.
//
// Defaults match the durability semantics already established for the
// TypeScript infrastructure: WAL journaling, synchronous=FULL (a committed
// transaction is fsynced before its write resolves), a bounded busy timeout and
// enforced foreign keys. None of these is weakened silently for performance.
//
struct ConnectionSettings
{
    // Journal mode requested at open. "wal" is the durable concurrency default;
    // it requires a local filesystem.
    std::string journalMode = "wal";

    // Synchronization level. Full is the durable default.
    SynchronousLevel synchronous = SynchronousLevel::Full;

    // Milliseconds SQLite waits on a locked database before reporting busy.
    int busyTimeoutMs = 5000;

    // Enforce foreign key constraints for this connection.
    bool foreignKeys = true;
};
// ---------------------------------------------------------------------------
// Change and transaction observation facilities SQLite itself provides.
// ---------------------------------------------------------------------------

// One row change indication, reported by SQLite's own update hook.
//
// This fires as rows change, while a transaction may still be open. A row-change
// indication therefore does NOT establish that the corresponding transaction
// committed successfully. Consumers of this indication must not treat it as
// committed information.
//
// It carries no database record contents: only the database (attached schema)
// name, the table name, the changed row identity and the kind of change.
//
// The operation code is SQLite's own: SQLITE_INSERT, SQLITE_UPDATE,
// SQLITE_DELETE. It is reported alongside the engine's own reading of it.
//
// The hook is invoked on the connection's own execution context. A handler must
// not block, must not perform work and must not call into any consumer.
//
struct RowChange
{
    enum class Operation
    {
        Insert,
        Update,
        Delete
    };

    // SQLite's own operation code for the change.
    int sqliteOperation = 0;

    Operation operation = Operation::Insert;

    // The attached database (schema) name the change belongs to.
    std::string database;

    // The table name.
    std::string table;

    // Identity of the changed row. Zero when SQLite reports no row identity.
    std::int64_t rowId = 0;

    // Human-readable rendering of SQLite's operation code.
    std::string describeOperation() const;
};

// Registration of the three hooks SQLite provides on one connection.
//
// What each hook reports, stated accurately:
//
//  - The update hook fires for every row change, immediately, while the
//    transaction may still be open. It is used only to stage the change; it is
//    not publication, and a row change does not establish that the transaction
//    committed.
//  - The commit hook fires when a commit is ATTEMPTED. It is not a post-commit
//    hook: SQLite documents that a callback returning a non-zero value converts
//    the commit into a rollback, and that after it returns zero the COMMIT is
//    still allowed to continue normally. Verified empirically: at hook time the
//    committed row is not yet visible to another connection. The hook is also
//    not invoked for a rollback, nor for a commit that fails. It therefore
//    indicates an attempted commitment and must not be treated as proof of
//    successful commitment.
//  - The rollback hook fires when a transaction is rolled back, including when
//    an abandoned transaction is rolled back by connection close. It is the point
//    at which staged changes are discarded. SQLite does not invoke it for a
//    ROLLBACK TO a savepoint, so a savepoint rollback is not distinguishable
//    through the hooks.
//
// Consequently publication must not happen from the commit hook. Successful
// transaction completion is established by the execution boundary instead, using
// SQLite's own autocommit state together with the reported operation outcome.
// These facilities mean SQLite's own transaction tracking is still not reproduced:
// the engine does not count transactions, maintain its own commit bookkeeping or
// infer commit success. It observes what SQLite reports and asks SQLite for its
// transaction state.
//
// Known limitation, stated honestly: a connection-local hook observes changes
// made through that connection. It cannot observe writes made directly by
// another connection or another process outside this boundary. Correctness does
// not depend on it, because every consumer discovers relevant outstanding
// information through ordinary database examination. Direct external SQL mutation
// is therefore not assumed to be observable.
//
// Threading: handlers are invoked on the connection's own execution context, and
// a connection is owned by exactly one execution context, so a handler needs no
// synchronization against the connection itself.
//
class ChangeHooks
{
public:
    using RowChangeHandler = std::function<void(const RowChange&)>;
    using CommitHandler = std::function<void()>;
    using RollbackHandler = std::function<void()>;

    ChangeHooks() = default;

    ChangeHooks(const ChangeHooks&) = delete;
    ChangeHooks& operator=(const ChangeHooks&) = delete;

    void setRowChangeHandler(RowChangeHandler handler);
    void setCommitHandler(CommitHandler handler);
    void setRollbackHandler(RollbackHandler handler);

    // Install the registered handlers on an open connection. Installing replaces
    // any previously installed handlers and is idempotent. A closed connection is
    // refused with a report rather than silently accepted.
    bool install(Connection& connection, ErrorInfo& error);

    // True when handlers are currently installed on an open connection.
    bool installed() const;

    // Mark the handlers as no longer installed. Called when the connection is
    // closed, because closing removes them; a reopened connection needs a new
    // installation.
    void markNotInstalled();

private:
    friend class Connection;

// The C trampolines SQLite calls. They are private static members because they
// touch the registered handlers and are installed on the raw handle by
// install(). They must never block, never perform work and never call into a
// consumer; they only hand the reported change to a registered handler.
static void rowTrampoline(void* context, int operation, const char* database,
                         const char* table, SqliteRowId rowid);
static int commitTrampoline(void* context);
static void rollbackTrampoline(void* context);

    RowChangeHandler rowChange_;
    CommitHandler commit_;
    RollbackHandler rollback_;
    bool installed_ = false;
};

//
// One owned SQLite connection.
//
// RAII: the handle is closed on destruction, and closing checkpoints the WAL,
// so resources are released deterministically. Move-only; not copyable.
//
// Threading: a connection is owned by one execution context. The database
// execution boundary (DatabaseScope) owns exactly one connection used only by
// that scope's worker thread, so writes on one connection are serialized by
// construction and unrelated scopes never contend through a shared lock.
//
class Connection
{
public:
    Connection() = default;
    ~Connection();

    Connection(const Connection&) = delete;
    Connection& operator=(const Connection&) = delete;

    Connection(Connection&& other) noexcept;
    Connection& operator=(Connection&& other) noexcept;

    // Open (creating if necessary) a database at an explicit path. The physical
    // path is supplied by the scope mechanism; a connection never resolves one
    // itself.
    bool open(const std::string& path, ErrorInfo& error);

    // Explicit close. Checkpoints the WAL. Idempotent; the destructor also
    // closes, so release is deterministic either way.
    void close();

    bool isOpen() const;
    const std::string& path() const;
    // Whether this connection is in SQLite's autocommit mode, that is, whether no
    // transaction is currently open on it.
    //
    // This is SQLite's own facility (sqlite3_get_autocommit), not reproduced
    // transaction tracking. Autocommit mode is disabled by a BEGIN statement and
    // re-enabled by a COMMIT or a ROLLBACK, so after a statement execution this
    // establishes whether an open transaction remains. SQLite also documents that
    // certain statement errors may cause the transaction to be rolled back
    // automatically, and that this function is the way to observe that outcome.
    //
    // It reports the connection's current state only. It is not a durability
    // guarantee and it says nothing about whether a commit succeeded.
    bool isAutoCommit() const;


    // Apply journal mode, synchronous level, busy timeout and foreign keys.
    // The journal mode SQLite actually grants is verified against the request:
    // a mode SQLite refuses (for example on a non-local filesystem) is reported,
    // never silently accepted.
    bool applySettings(const ConnectionSettings& settings, ErrorInfo& error);

    // Prepare one statement. Trailing non-whitespace content is refused so a
    // prepared statement always means exactly one statement.
    bool prepare(std::string_view sql, Statement& statement, ErrorInfo& error);

    // Execute SQL without parameters and without retained results (DDL,
    // PRAGMA statements without retrieval). Statements are finalized here.
    bool execute(std::string_view sql, ErrorInfo& error);

    // Number of rows modified by the most recent successful statement.
    int changes() const;

    // Rowid assigned by the most recent successful INSERT.
    std::int64_t lastInsertRowid() const;

    // The change and transaction hooks SQLite provides on this connection.
    ChangeHooks& changeHooks();

private:
    friend class ChangeHooks;
    friend class Statement;
    friend class Transaction;

    // The raw handle. Null until a successful open.
    void* handle_ = nullptr;
    std::string path_;

    // Owned by this connection. Its handlers are installed on the raw handle;
    // closing the connection removes them.
    ChangeHooks changeHooks_;
};

//
// One owned prepared statement bound to a connection.
//
// RAII: finalized on destruction. reset() clears bindings and restarts
// iteration so a statement is reusable without re-preparing. Move-only.
//
// Ordinary parameterized execution: bind by 1-based parameter index, step, and
// read columns. No per-operation wrapper methods exist.
//
class Statement
{
public:
    Statement() = default;
    ~Statement();

    Statement(const Statement&) = delete;
    Statement& operator=(const Statement&) = delete;

    Statement(Statement&& other) noexcept;
    Statement& operator=(Statement&& other) noexcept;

    // Restart iteration and clear all bindings.
    void reset();

    bool bindNull(int index, ErrorInfo& error);
    bool bindInteger(int index, std::int64_t value, ErrorInfo& error);
    bool bindDouble(int index, double value, ErrorInfo& error);
    bool bindBoolean(int index, bool value, ErrorInfo& error);
    bool bindText(int index, std::string_view value, ErrorInfo& error);
    bool bindBlob(int index, const std::string& value, ErrorInfo& error);

    // Convenience overloads: the same binding vocabulary without a
    // caller-supplied error object. They report success or failure; the
    // diagnostic context remains available through the three-argument form.
    bool bindNull(int index);
    bool bindInteger(int index, std::int64_t value);
    bool bindDouble(int index, double value);
    bool bindBoolean(int index, bool value);
    bool bindText(int index, std::string_view value);
    bool bindBlob(int index, const std::string& value);

    // Advance to the next row. Returns true when a row is available, false at
    // the end of results. A SQL failure is reported with its code and message.
    bool step(ErrorInfo& error);

    // Execute the statement through to completion. Returns true when it
    // completes without error. DML statements complete with no rows; a query
    // whose values are needed is consumed row by row with step() instead.
    bool run(ErrorInfo& error);

    int columnCount() const;
    bool columnIsNull(int index) const;
    std::string columnText(int index) const;
    std::int64_t columnInteger(int index) const;
    double columnDouble(int index) const;

    // The declared type name of a column value, for diagnostics.
    std::string columnTypeName(int index) const;

private:
    friend class Connection;

    void* statement_ = nullptr;
};

//
// One owned transaction on a connection.
//
// Explicit commit and rollback semantics:
//
//  - begin() opens the transaction; beginImmediate() acquires the write lock
//    early, which is the appropriate form for a write transaction.
//  - commit() ends it durably. A durability report belongs to the caller only
//    after commit() has succeeded; partial results are never presented as
//    committed information.
//  - rollback() abandons it explicitly.
//  - A transaction that was neither committed nor rolled back is rolled back by
//    its destructor. Abandoned work is never left half-applied.
//  - A failed commit leaves the transaction open and reports the failure; the
//    destructor then rolls it back.
//
class Transaction
{
public:
    explicit Transaction(Connection& connection);
    ~Transaction();

    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;

    bool begin(ErrorInfo& error);
    bool beginImmediate(ErrorInfo& error);
    bool commit(ErrorInfo& error);
    bool rollback(ErrorInfo& error);

    bool isOpen() const;
    bool committed() const;

private:
    Connection* connection_;
    bool open_ = false;
    bool committed_ = false;
};

}

#endif // MORIARTY_ENGINE_SQLITE_H