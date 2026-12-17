#include "moriarty/engine/sqlite.h"

#include <sqlite3.h>

#include <utility>

namespace moriarty::engine::sqlite
{

namespace
{

// The raw C handles. sqlite3 is a C library; these casts are the only place
// the C interface is discussed, kept inside this translation unit.
sqlite3* rawHandle(void* handle)
{
    return static_cast<sqlite3*>(handle);
}

sqlite3_stmt* rawStatement(void* statement)
{
    return static_cast<sqlite3_stmt*>(statement);
}

// Read the result code of the most recent error. The system SQLite library
// reports the primary result code (SQLITE_ERROR, SQLITE_BUSY, SQLITE_CONSTRAINT
// and so on). The extended-code interface was probed on this library and does
// not yield an extended code, so the primary code is reported honestly.
int resultCode(sqlite3* handle)
{
    return sqlite3_errcode(handle);
}

// Build an ErrorInfo from the connection's current failure state.
ErrorInfo errorFrom(sqlite3* handle)
{
    ErrorInfo error;
    if (handle != nullptr)
    {
        error.code = resultCode(handle);
        const char* message = sqlite3_errmsg(handle);
        error.message = (message != nullptr) ? message : "unknown SQLite error";
    }
    return error;
}

ErrorInfo errorFromStatement(sqlite3_stmt* statement)
{
    sqlite3* handle = sqlite3_db_handle(statement);
    return errorFrom(handle);
}

// Apply a PRAGMA that returns nothing and report failure accurately.
bool applyPragma(sqlite3* handle, const std::string& pragma, ErrorInfo& error)
{
    char* errorMessage = nullptr;
    const int result = sqlite3_exec(handle, pragma.c_str(), nullptr, nullptr, &errorMessage);

    if (result != SQLITE_OK)
    {
        error.code = resultCode(handle);
        error.message = (errorMessage != nullptr) ? errorMessage : sqlite3_errmsg(handle);
        sqlite3_free(errorMessage);
        return false;
    }

    return true;
}

}

bool ErrorInfo::succeeded() const
{
    return code == 0 && message.empty();
}

std::string ErrorInfo::describe() const
{
    if (succeeded())
        return "no error";

    return "SQLite error " + std::to_string(code) + ": " + message;
}

std::string libraryVersion()
{
    return sqlite3_libversion();
}

// ---------------------------------------------------------------------------
// Change and transaction hooks
// ---------------------------------------------------------------------------

std::string RowChange::describeOperation() const
{
    if (operation == Operation::Insert)
        return "insert";

    if (operation == Operation::Update)
        return "update";

    if (operation == Operation::Delete)
        return "delete";

    return "unrecognized";
}

// SQLite's own C callbacks. They hand the reported change to a registered
// handler on the connection's own execution context. They never block, never
// perform work and never call into a consumer.
void ChangeHooks::rowTrampoline(void* context, int operation, const char* database,
                                const char* table, SqliteRowId rowid)
{
    ChangeHooks* hooks = static_cast<ChangeHooks*>(context);

    if (hooks == nullptr || !hooks->rowChange_)
        return;

    RowChange change;
    change.sqliteOperation = operation;
    change.database = (database != nullptr) ? database : std::string();
    change.table = (table != nullptr) ? table : std::string();
    change.rowId = static_cast<std::int64_t>(rowid);

    if (operation == SQLITE_INSERT)
        change.operation = RowChange::Operation::Insert;
    else if (operation == SQLITE_UPDATE)
        change.operation = RowChange::Operation::Update;
    else if (operation == SQLITE_DELETE)
        change.operation = RowChange::Operation::Delete;
    else
        // An operation code this boundary does not recognize is not reported.
        return;

    hooks->rowChange_(change);
}

int ChangeHooks::commitTrampoline(void* context)
{
    ChangeHooks* hooks = static_cast<ChangeHooks*>(context);

    if (hooks != nullptr && hooks->commit_)
        hooks->commit_();

    // Always zero. The notification facility never converts a commit into a
    // rollback, so publishing an indication can never make a transaction fail.
    return 0;
}

void ChangeHooks::rollbackTrampoline(void* context)
{
    ChangeHooks* hooks = static_cast<ChangeHooks*>(context);

    if (hooks != nullptr && hooks->rollback_)
        hooks->rollback_();
}


void ChangeHooks::setRowChangeHandler(RowChangeHandler handler)
{
    rowChange_ = std::move(handler);
}

void ChangeHooks::setCommitHandler(CommitHandler handler)
{
    commit_ = std::move(handler);
}

void ChangeHooks::setRollbackHandler(RollbackHandler handler)
{
    rollback_ = std::move(handler);
}

bool ChangeHooks::install(Connection& connection, ErrorInfo& error)
{
    if (connection.handle_ == nullptr)
    {
        error.code = 0;
        error.message = "change hooks cannot be installed on a closed connection";
        return false;
    }

    sqlite3* handle = rawHandle(connection.handle_);

    // Installing replaces any previously installed handlers. A handler that is
    // not registered leaves the corresponding hook absent.
    if (rowChange_)
        sqlite3_update_hook(handle, &rowTrampoline, this);
    else
        sqlite3_update_hook(handle, nullptr, nullptr);

    if (commit_)
        sqlite3_commit_hook(handle, &commitTrampoline, this);
    else
        sqlite3_commit_hook(handle, nullptr, nullptr);

    if (rollback_)
        sqlite3_rollback_hook(handle, &rollbackTrampoline, this);
    else
        sqlite3_rollback_hook(handle, nullptr, nullptr);

    installed_ = true;
    return true;
}

bool ChangeHooks::installed() const
{
    return installed_;
}

void ChangeHooks::markNotInstalled()
{
    installed_ = false;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

Connection::~Connection()
{
    close();
}

Connection::Connection(Connection&& other) noexcept
    : handle_(other.handle_), path_(std::move(other.path_))
{
    other.handle_ = nullptr;
}

Connection& Connection::operator=(Connection&& other) noexcept
{
    if (this != &other)
    {
        close();
        handle_ = other.handle_;
        path_ = std::move(other.path_);
        other.handle_ = nullptr;
    }
    return *this;
}

bool Connection::open(const std::string& path, ErrorInfo& error)
{
    close();

    sqlite3* handle = nullptr;
    const int result = sqlite3_open_v2(
        path.c_str(), &handle,
        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nullptr);

    if (result != SQLITE_OK)
    {
        error = errorFrom(handle);
        if (error.code == 0)
            error.code = result;
        if (handle != nullptr)
            sqlite3_close_v2(handle);
        return false;
    }

    handle_ = handle;
    path_ = path;
    return true;
}

void Connection::close()
{
    if (handle_ != nullptr)
    {
        // close_v2 is safe even with outstanding statements; it closes when the
        // last statement reference is released, so nothing leaks here.
        sqlite3_close_v2(rawHandle(handle_));
        handle_ = nullptr;
    }

    // Closing removes the hooks SQLite held for this connection, so a
    // reopened connection requires a new installation.
    changeHooks_.markNotInstalled();
}

bool Connection::isOpen() const
{
    return handle_ != nullptr;
}

// SQLite's own autocommit state. A closed connection is reported as being in
// autocommit mode, because no transaction can be open on it.
bool Connection::isAutoCommit() const
{
    if (handle_ == nullptr)
        return true;

    return sqlite3_get_autocommit(rawHandle(handle_)) != 0;
}

const std::string& Connection::path() const
{
    return path_;
}

// The change and transaction hooks owned by this connection.
ChangeHooks& Connection::changeHooks()
{
    return changeHooks_;
}

bool Connection::applySettings(const ConnectionSettings& settings, ErrorInfo& error)
{
    if (handle_ == nullptr)
    {
        error.code = 0;
        error.message = "settings applied to a closed connection";
        return false;
    }

    sqlite3_busy_timeout(rawHandle(handle_), settings.busyTimeoutMs);

    if (!applyPragma(rawHandle(handle_),
                     std::string("PRAGMA foreign_keys = ") + (settings.foreignKeys ? "ON" : "OFF"), error))
        return false;

    if (!applyPragma(rawHandle(handle_),
                     "PRAGMA synchronous = " + std::to_string(static_cast<int>(settings.synchronous)),
                     error))
        return false;

    // Journal mode: request it and verify what SQLite actually granted. A mode
    // the platform refuses (for example WAL on a non-local filesystem) is
    // reported rather than silently accepted.
    {
        sqlite3_stmt* statement = nullptr;
        const std::string query = "PRAGMA journal_mode = " + settings.journalMode;
        const int result = sqlite3_prepare_v2(rawHandle(handle_), query.c_str(), -1,
                                             &statement, nullptr);
        if (result != SQLITE_OK)
        {
            error = errorFrom(rawHandle(handle_));
            if (statement != nullptr)
                sqlite3_finalize(statement);
            return false;
        }

        std::string granted;
        if (sqlite3_step(statement) == SQLITE_ROW)
        {
            const unsigned char* text = sqlite3_column_text(statement, 0);
            if (text != nullptr)
                granted = reinterpret_cast<const char*>(text);
        }
        sqlite3_finalize(statement);

        if (granted != settings.journalMode)
        {
            error.code = 0;
            error.message = "SQLite granted journal mode '" + granted +
                            "' where '" + settings.journalMode + "' was requested";
            return false;
        }
    }

    return true;
}

bool Connection::prepare(std::string_view sql, Statement& statement, ErrorInfo& error)
{
    if (handle_ == nullptr)
    {
        error.code = 0;
        error.message = "prepared on a closed connection";
        return false;
    }

    // Release any statement the target already owns before taking ownership.
    if (statement.statement_ != nullptr)
    {
        sqlite3_finalize(static_cast<sqlite3_stmt*>(statement.statement_));
        statement.statement_ = nullptr;
    }

    sqlite3_stmt* prepared = nullptr;
    const char* trailing = nullptr;
    const int result = sqlite3_prepare_v2(rawHandle(handle_), sql.data(),
                                          static_cast<int>(sql.size()), &prepared, &trailing);

    if (result != SQLITE_OK)
    {
        error = errorFrom(rawHandle(handle_));
        if (prepared != nullptr)
            sqlite3_finalize(prepared);
        return false;
    }

    // One prepared statement means exactly one statement. Trailing content
    // beyond whitespace is refused rather than silently ignored.
    while (trailing != nullptr && *trailing != '\0' &&
           (*trailing == ' ' || *trailing == '\t' || *trailing == '\n' || *trailing == '\r'))
        ++trailing;

    if (trailing != nullptr && *trailing != '\0')
    {
        error.code = 0;
        error.message = "prepared SQL contains trailing content beyond one statement";
        sqlite3_finalize(prepared);
        return false;
    }

    statement.statement_ = prepared;
    return true;
}

bool Connection::execute(std::string_view sql, ErrorInfo& error)
{
    if (handle_ == nullptr)
    {
        error.code = 0;
        error.message = "executed on a closed connection";
        return false;
    }

    char* errorMessage = nullptr;
    const int result = sqlite3_exec(rawHandle(handle_), sql.data(), nullptr, nullptr, &errorMessage);

    if (result != SQLITE_OK)
    {
        error.code = resultCode(rawHandle(handle_));
        error.message = (errorMessage != nullptr) ? errorMessage : sqlite3_errmsg(rawHandle(handle_));
        sqlite3_free(errorMessage);
        return false;
    }

    return true;
}

int Connection::changes() const
{
    if (handle_ == nullptr)
        return 0;
    return sqlite3_changes(rawHandle(handle_));
}

std::int64_t Connection::lastInsertRowid() const
{
    if (handle_ == nullptr)
        return 0;
    return static_cast<std::int64_t>(sqlite3_last_insert_rowid(rawHandle(handle_)));
}

// ---------------------------------------------------------------------------
// Statement
// ---------------------------------------------------------------------------

Statement::~Statement()
{
    // Finalize, not merely reset: an unfinalized statement would keep the
    // connection alive under sqlite3_close_v2 and leak its resources.
    if (statement_ != nullptr)
    {
        sqlite3_finalize(static_cast<sqlite3_stmt*>(statement_));
        statement_ = nullptr;
    }
}

Statement::Statement(Statement&& other) noexcept
    : statement_(other.statement_)
{
    other.statement_ = nullptr;
}

Statement& Statement::operator=(Statement&& other) noexcept
{
    if (this != &other)
    {
        reset();
        statement_ = other.statement_;
        other.statement_ = nullptr;
    }
    return *this;
}

void Statement::reset()
{
    if (statement_ != nullptr)
    {
        sqlite3_reset(rawStatement(statement_));
        sqlite3_clear_bindings(rawStatement(statement_));
    }
}

namespace
{

bool bindChecked(int result, sqlite3_stmt* statement, ErrorInfo& error)
{
    if (result != SQLITE_OK)
    {
        error = errorFromStatement(statement);
        return false;
    }
    return true;
}

}

bool Statement::bindNull(int index, ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "bound on a released statement";
        return false;
    }
    return bindChecked(sqlite3_bind_null(rawStatement(statement_), index),
                       rawStatement(statement_), error);
}

bool Statement::bindInteger(int index, std::int64_t value, ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "bound on a released statement";
        return false;
    }
    return bindChecked(sqlite3_bind_int64(rawStatement(statement_), index, value),
                       rawStatement(statement_), error);
}

bool Statement::bindDouble(int index, double value, ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "bound on a released statement";
        return false;
    }
    return bindChecked(sqlite3_bind_double(rawStatement(statement_), index, value),
                       rawStatement(statement_), error);
}

bool Statement::bindBoolean(int index, bool value, ErrorInfo& error)
{
    return bindInteger(index, value ? 1 : 0, error);
}

bool Statement::bindText(int index, std::string_view value, ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "bound on a released statement";
        return false;
    }
    return bindChecked(sqlite3_bind_text(rawStatement(statement_), index,
                                         value.data(), static_cast<int>(value.size()),
                                         SQLITE_TRANSIENT),
                       rawStatement(statement_), error);
}

bool Statement::bindBlob(int index, const std::string& value, ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "bound on a released statement";
        return false;
    }
    return bindChecked(sqlite3_bind_blob(rawStatement(statement_), index,
                                         value.data(), static_cast<int>(value.size()),
                                         SQLITE_TRANSIENT),
                       rawStatement(statement_), error);
}

// Convenience overloads: same vocabulary, reported by success/failure only.
bool Statement::bindNull(int index)
{
    ErrorInfo error;
    return bindNull(index, error);
}

bool Statement::bindInteger(int index, std::int64_t value)
{
    ErrorInfo error;
    return bindInteger(index, value, error);
}

bool Statement::bindDouble(int index, double value)
{
    ErrorInfo error;
    return bindDouble(index, value, error);
}

bool Statement::bindBoolean(int index, bool value)
{
    ErrorInfo error;
    return bindBoolean(index, value, error);
}

bool Statement::bindText(int index, std::string_view value)
{
    ErrorInfo error;
    return bindText(index, value, error);
}

bool Statement::bindBlob(int index, const std::string& value)
{
    ErrorInfo error;
    return bindBlob(index, value, error);
}

bool Statement::step(ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "stepped on a released statement";
        return false;
    }

    const int result = sqlite3_step(rawStatement(statement_));

    switch (result)
    {
        case SQLITE_ROW:
            return true;

        case SQLITE_DONE:
            return false;

        default:
            error = errorFromStatement(rawStatement(statement_));
            return false;
    }
}

bool Statement::run(ErrorInfo& error)
{
    if (statement_ == nullptr)
    {
        error.code = 0;
        error.message = "executed on a released statement";
        return false;
    }

    for (;;)
    {
        const int result = sqlite3_step(rawStatement(statement_));

        if (result == SQLITE_ROW)
            continue;

        if (result == SQLITE_DONE)
            return true;

        error = errorFromStatement(rawStatement(statement_));
        return false;
    }
}

int Statement::columnCount() const
{
    if (statement_ == nullptr)
        return 0;
    return sqlite3_column_count(rawStatement(statement_));
}

bool Statement::columnIsNull(int index) const
{
    if (statement_ == nullptr)
        return true;
    return sqlite3_column_type(rawStatement(statement_), index) == SQLITE_NULL;
}

std::string Statement::columnText(int index) const
{
    if (statement_ == nullptr)
        return std::string();

    const unsigned char* text = sqlite3_column_text(rawStatement(statement_), index);
    if (text == nullptr)
        return std::string();

    return std::string(reinterpret_cast<const char*>(text),
                       static_cast<std::size_t>(sqlite3_column_bytes(rawStatement(statement_), index)));
}

std::int64_t Statement::columnInteger(int index) const
{
    if (statement_ == nullptr)
        return 0;
    return static_cast<std::int64_t>(sqlite3_column_int64(rawStatement(statement_), index));
}

double Statement::columnDouble(int index) const
{
    if (statement_ == nullptr)
        return 0.0;
    return sqlite3_column_double(rawStatement(statement_), index);
}

std::string Statement::columnTypeName(int index) const
{
    if (statement_ == nullptr)
        return std::string();

    const char* name = sqlite3_column_decltype(rawStatement(statement_), index);
    return (name != nullptr) ? name : std::string();
}

// ---------------------------------------------------------------------------
// Transaction
// ---------------------------------------------------------------------------

Transaction::Transaction(Connection& connection)
    : connection_(&connection)
{
}

Transaction::~Transaction()
{
    // An abandoned transaction is rolled back. Half-applied work is never left
    // behind, and no destructor throws.
    if (open_ && connection_ != nullptr && connection_->isOpen())
        sqlite3_exec(rawHandle(connection_->handle_), "ROLLBACK", nullptr, nullptr, nullptr);
}

bool Transaction::begin(ErrorInfo& error)
{
    if (!connection_->execute("BEGIN", error))
        return false;

    open_ = true;
    return true;
}

bool Transaction::beginImmediate(ErrorInfo& error)
{
    if (!connection_->execute("BEGIN IMMEDIATE", error))
        return false;

    open_ = true;
    return true;
}

bool Transaction::commit(ErrorInfo& error)
{
    if (!open_)
    {
        error.code = 0;
        error.message = "commit attempted on a transaction that was never begun";
        return false;
    }

    if (!connection_->execute("COMMIT", error))
    {
        // The commit failed. The transaction may still be open; the destructor
        // rolls it back. The failure is reported so partial results are never
        // presented as committed information.
        return false;
    }

    open_ = false;
    committed_ = true;
    return true;
}

bool Transaction::rollback(ErrorInfo& error)
{
    if (!open_)
    {
        error.code = 0;
        error.message = "rollback attempted on a transaction that is not open";
        return false;
    }

    if (!connection_->execute("ROLLBACK", error))
        return false;

    open_ = false;
    return true;
}

bool Transaction::isOpen() const
{
    return open_;
}

bool Transaction::committed() const
{
    return committed_;
}

}