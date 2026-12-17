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

#include <cstdint>
#include <string>
#include <string_view>

namespace moriarty::engine::sqlite
{

// Defined below; forward-declared here so Connection can prepare statements.
class Statement;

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

private:
    friend class Statement;
    friend class Transaction;

    // The raw handle. Null until a successful open.
    void* handle_ = nullptr;
    std::string path_;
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