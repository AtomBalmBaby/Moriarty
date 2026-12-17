/**
 * Focused native verification for the Assignment 4 SQLite infrastructure and
 * database scopes.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interfaces: the sqlite boundary, the database execution boundary, schema
 * initialization, the readiness store and the database subsystem state machine.
 *
 * All databases live in isolated scratch directories under the temporary
 * directory, one per process. No production database is opened, migrated,
 * modified or assumed. Deterministic fixtures and controlled contention are
 * preferred over timing-dependent assumptions; generous bounded windows are
 * used where real threads are involved.
 *
 * The progress fixture is a verification fixture, not a capability
 * implementation. It exists only to observe that unrelated progression is not
 * obstructed while database work is delayed.
 */

#include <chrono>
#include <filesystem>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include <unistd.h>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

#ifndef MORIARTY_ENGINE_FIXTURE_DIR
#define MORIARTY_ENGINE_FIXTURE_DIR "engine/tests/fixtures"
#endif

using namespace moriarty::engine;
using namespace moriarty::engine::configuration;
using namespace moriarty::engine::database;
using namespace moriarty::engine::sqlite;

namespace
{

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  OK: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

// Isolated scratch root for one check, per process.
std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-test-" + checkName + "-" + std::to_string(getpid());
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

std::string databasePath(const std::string& root, const std::string& name)
{
    std::filesystem::create_directories(root);
    return (std::filesystem::path(root) / (name + ".db")).string();
}

// Bounded completion observation over a scope's retained completions.
bool observeCompletion(DatabaseScope& scope, std::uint64_t handleId,
                       CompletedOperation& record,
                       std::chrono::milliseconds budget = std::chrono::milliseconds(10000))
{
    const auto deadline = std::chrono::steady_clock::now() + budget;

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (scope.takeCompleted(record) && record.id == handleId)
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return false;
}

// Open the scope's own connection through its boundary, exactly as the
// subsystem does in production: open, apply settings, initialize the schema.
bool initializeScopeConnection(DatabaseScope& scope, const std::string& path,
                               const ConnectionSettings& settings)
{
    std::uint64_t handleId = 0;
    SubmissionFailure failure;

    if (!scope.submit(
            [path, settings](Connection& connection, OperationResult& result)
            {
                ErrorInfo error;

                if (!connection.open(path, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!connection.applySettings(settings, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                SchemaOutcome outcome;
                if (!initializeSchema(connection, demonstrationSchemaVersion, outcome))
                {
                    result.succeeded = false;
                    result.message = outcome.message;
                }
            },
            handleId, failure))
        return false;

    CompletedOperation record;
    return observeCompletion(scope, handleId, record) && record.status == OperationStatus::Succeeded;
}

// A ready engine configuration naming an isolated storage root.
std::shared_ptr<Configuration> readyEngineConfiguration(const std::string& storageRoot)
{
    auto configuration = std::make_shared<Configuration>();
    LoadDiagnostic diagnostic;

    const std::string text =
        "{ \"database\": { \"storageRoot\": \"" + storageRoot +
        "\", \"journalMode\": \"wal\", \"synchronous\": \"full\", "
        "\"busyTimeoutMs\": 2000, \"foreignKeys\": true } }";

    if (!loadText(text, "test-engine-config", *configuration, diagnostic))
    {
        std::cout << "  FAIL: test engine configuration could not be loaded: "
                  << diagnostic.describe() << '\n';
        ++failures;
    }

    return configuration;
}

// Fill a configuration store to readiness with an isolated storage root.
void fillReadyStore(ConfigurationStore& store, const std::string& storageRoot)
{
    store.publishEngine(readyEngineConfiguration(storageRoot));
    store.publishSuccess();
}

void drivePasses(StateMachineList& machines, std::size_t passes)
{
    for (std::size_t pass = 0; pass < passes; ++pass)
    {
        machines.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
}

namespace fixture
{

// Implementation-specific state of the verification fixture.
enum State : StateValue
{
    COUNTING = 0x0100
};

//
// A verification fixture state machine. It is not a capability implementation.
// It receives ordinary execution opportunities and counts them, so a test can
// observe whether unrelated progression continues while database work is delayed.
//
class ProgressFixture final : public StateMachine
{
public:
    ProgressFixture()
        : StateMachine(fixture::COUNTING)
    {
    }

    std::string implementationName() const override
    {
        return "progress-fixture";
    }

    std::string describeState(StateValue) const override
    {
        return "COUNTING";
    }

    std::size_t opportunities() const
    {
        return opportunities_;
    }

protected:
    void execute() override
    {
        opportunities_++;
    }

private:
    std::size_t opportunities_ = 0;
};

}

namespace checks
{

void checkCreateAndReopen()
{
    const std::string root = scratchRoot("create-and-reopen");
    const std::string path = databasePath(root, "reopened");

    {
        Connection connection;
        ErrorInfo error;

        require(connection.open(path, error), "database opened at an explicit path");
        require(connection.isOpen(), "connection reports open");
        require(connection.path() == path, "connection reports its path");

        require(connection.execute("CREATE TABLE probe (value INTEGER NOT NULL)", error),
                "table created through parameterless execution");

        Statement statement;
        require(connection.prepare("INSERT INTO probe (value) VALUES (?)", statement, error),
                "statement prepared");
        statement.bindInteger(1, 7);
        require(statement.run(error), "insert executed");

        connection.close();
        require(!connection.isOpen(), "connection reports closed after close");
    }

    {
        Connection connection;
        ErrorInfo error;

        require(connection.open(path, error), "database reopened after close");

        Statement statement;
        require(connection.prepare("SELECT value FROM probe", statement, error),
                "query prepared after reopen");
        require(statement.step(error), "committed row readable after reopen");
        require(statement.columnInteger(0) == 7, "committed value recovered after reopen");

        connection.close();
    }

    cleanup(root);
}

void checkStatementLifecycle()
{
    const std::string root = scratchRoot("statement-lifecycle");
    const std::string path = databasePath(root, "statements");

    Connection connection;
    ErrorInfo error;
    require(connection.open(path, error), "connection opened");

    Statement statement;
    require(connection.prepare("SELECT ?", statement, error), "statement prepared");

    statement.bindInteger(1, 1);
    require(statement.step(error), "first execution stepped");
    require(statement.columnInteger(0) == 1, "first binding read");

    // Reset and rebind: the statement is reusable without re-preparing.
    statement.reset();
    statement.bindText(1, "reused");
    require(statement.step(error), "statement reusable after reset");
    require(statement.columnText(0) == "reused", "rebound text read");

    // Trailing content beyond one statement is refused.
    Statement trailing;
    require(!connection.prepare("SELECT 1; SELECT 2", trailing, error),
            "trailing content refused");
    require(!error.succeeded(), "trailing-content refusal carries a report");

    // Preparation on a closed connection is refused.
    Connection closed;
    Statement orphan;
    require(!closed.prepare("SELECT 1", orphan, error), "prepare on closed connection refused");

    connection.close();
    cleanup(root);
}

void checkParameterBindingAndResults()
{
    const std::string root = scratchRoot("binding");
    const std::string path = databasePath(root, "binding");

    Connection connection;
    ErrorInfo error;
    require(connection.open(path, error), "connection opened");

    require(connection.execute(
                "CREATE TABLE kinds (id INTEGER PRIMARY KEY, label TEXT NOT NULL, "
                "amount REAL NOT NULL, flag INTEGER NOT NULL, note TEXT, payload BLOB)", error),
            "kinds table created");

    Statement statement;
    require(connection.prepare(
                "INSERT INTO kinds (label, amount, flag, note, payload) VALUES (?, ?, ?, ?, ?)",
                statement, error),
            "insert prepared");

    statement.bindText(1, "typed-row");
    statement.bindDouble(2, 2.5);
    statement.bindBoolean(3, true);
    statement.bindNull(4);
    statement.bindBlob(5, "payload-bytes");
    require(statement.run(error), "typed insert executed");
    require(connection.changes() == 1, "changes reported");
    require(connection.lastInsertRowid() > 0, "rowid reported");

    statement.reset();
    require(connection.prepare("SELECT label, amount, flag, note, payload FROM kinds",
                               statement, error),
            "query prepared");
    require(statement.step(error), "row read");

    require(statement.columnText(0) == "typed-row", "text column read");
    require(statement.columnDouble(1) == 2.5, "double column read");
    require(statement.columnInteger(2) == 1, "boolean stored as integer");
    require(statement.columnIsNull(3), "null column recognized");
    require(statement.columnText(4) == "payload-bytes", "blob column read");
    require(statement.columnCount() == 5, "column count reported");
    require(!statement.step(error), "results end reported");

    connection.close();
    cleanup(root);
}

void checkTransactionCommitAndRollback()
{
    const std::string root = scratchRoot("transactions");
    const std::string path = databasePath(root, "transactions");

    Connection connection;
    ErrorInfo error;
    require(connection.open(path, error), "connection opened");
    require(connection.execute("CREATE TABLE tx (label TEXT NOT NULL)", error),
            "table created");

    auto countRows = [&]()
    {
        Statement statement;
        if (!connection.prepare("SELECT COUNT(*) FROM tx", statement, error))
            return std::int64_t(-1);
        if (!statement.step(error))
            return std::int64_t(-1);
        return statement.columnInteger(0);
    };

    {
        Transaction transaction(connection);
        require(transaction.beginImmediate(error), "write transaction begun");
        require(transaction.isOpen(), "transaction open");

        Statement statement;
        require(connection.prepare("INSERT INTO tx (label) VALUES (?)", statement, error),
                "insert prepared");
        statement.bindText(1, "committed");
        require(statement.run(error), "committed insert executed");

        require(transaction.commit(error), "transaction committed");
        require(transaction.committed(), "commit recognized");
        require(!transaction.isOpen(), "transaction closed after commit");
    }

    require(countRows() == 1, "committed row durable after transaction end");

    {
        Transaction transaction(connection);
        require(transaction.begin(error), "transaction begun");
        Statement statement;
        require(connection.prepare("INSERT INTO tx (label) VALUES (?)", statement, error),
                "insert prepared");
        statement.bindText(1, "rolled-back");
        require(statement.run(error), "rolled-back insert executed");
        require(transaction.rollback(error), "transaction rolled back");
    }

    require(countRows() == 1, "rolled-back row absent");

    // An abandoned transaction is rolled back by its destructor.
    {
        Transaction transaction(connection);
        require(transaction.begin(error), "abandoned transaction begun");
        Statement statement;
        require(connection.prepare("INSERT INTO tx (label) VALUES (?)", statement, error),
                "insert prepared");
        statement.bindText(1, "abandoned");
        require(statement.run(error), "abandoned insert executed");
        // Neither committed nor rolled back explicitly.
    }

    require(countRows() == 1, "abandoned transaction rolled back by destruction");

    connection.close();
    cleanup(root);
}

void checkErrorPropagation()
{
    const std::string root = scratchRoot("errors");
    const std::string path = databasePath(root, "errors");

    Connection connection;
    ErrorInfo error;
    require(connection.open(path, error), "connection opened");

    Statement statement;
    require(!connection.prepare("SELECT * FROM no_such_table", statement, error),
            "missing table refused at prepare");
    require(error.code != 0, "prepare failure carries a result code");
    require(!error.message.empty(), "prepare failure carries a diagnostic message");
    require(error.describe().find("SQLite error") != std::string::npos,
            "failure description names the SQLite error");

    require(!connection.execute("INSERT INTO no_such_table VALUES (1)", error),
            "missing table refused at execute");
    require(error.code != 0, "execute failure carries a result code");

    // A constraint violation is reported at step, with its code and message.
    require(connection.execute("CREATE TABLE unique_probe (label TEXT NOT NULL UNIQUE)", error),
            "unique table created");

    Statement insert;
    require(connection.prepare("INSERT INTO unique_probe (label) VALUES (?)", insert, error),
            "insert prepared");
    insert.bindText(1, "duplicate");
    require(insert.run(error), "first insert executed");

    insert.reset();
    insert.bindText(1, "duplicate");
    require(!insert.step(error), "duplicate insert refused at step");
    require(error.code != 0, "step failure carries a result code");
    require(!error.message.empty(), "step failure carries a diagnostic message");

    connection.close();
    cleanup(root);
}

void checkSchemaInitialization()
{
    const std::string root = scratchRoot("schema");
    const std::string path = databasePath(root, "schema");

    Connection connection;
    ErrorInfo error;
    require(connection.open(path, error), "connection opened");

    SchemaOutcome outcome;
    require(initializeSchema(connection, demonstrationSchemaVersion, outcome),
            "fresh schema initialized");
    require(outcome.observedVersion == 0, "observed version was 0 on a fresh database");
    require(outcome.succeeded(), "initialization reported success");

    Statement version;
    require(connection.prepare("PRAGMA user_version", version, error),
            "version read prepared");
    require(version.step(error), "version read stepped");
    require(version.columnInteger(0) == demonstrationSchemaVersion,
            "supported version stamped");


    // Committed information survives repeatable initialization.
    Statement insert;
    require(connection.prepare(
                "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                "VALUES (?, ?, ?, ?)", insert, error),
            "record insert prepared");
    insert.bindText(1, "engine");
    insert.bindText(2, "kept");
    insert.bindInteger(3, 5);
    insert.bindText(4, "1");
    require(insert.run(error), "record inserted");

    SchemaOutcome repeat;
    require(initializeSchema(connection, demonstrationSchemaVersion, repeat),
            "repeatable initialization succeeds");
    require(repeat.observedVersion == demonstrationSchemaVersion,
            "existing supported version observed");

    Statement count;
    require(connection.prepare(
                "SELECT COUNT(*) FROM demo_records WHERE label = ?", count, error),
            "count prepared");
    count.bindText(1, "kept");
    require(count.step(error), "count stepped");
    require(count.columnInteger(0) == 1, "committed information preserved by reinitialization");

    connection.close();
    cleanup(root);
}

void checkSchemaVersionRecognition()
{
    const std::string root = scratchRoot("schema-versions");

    // A newer schema version is recognized and refused.
    {
        const std::string path = databasePath(root, "newer");
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "newer-version connection opened");
        require(connection.execute("PRAGMA user_version = 2", error),
                "newer version stamped");

        SchemaOutcome outcome;
        require(!initializeSchema(connection, demonstrationSchemaVersion, outcome),
                "newer schema version refused");
        require(outcome.message.find("newer") != std::string::npos,
                "refusal names the newer-version condition");

        connection.close();
    }

    // An older schema version is recognized and refused; committed information
    // is preserved by the refusal.
    {
        const std::string path = databasePath(root, "older");
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "older-version connection opened");
        SchemaOutcome firstOutcome;
        require(initializeSchema(connection, 1, firstOutcome),
                "version-1 schema initialized");

        Statement insert;
        require(connection.prepare(
                    "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                    "VALUES (?, ?, ?, ?)", insert, error),
                "record insert prepared");
        insert.bindText(1, "engine");
        insert.bindText(2, "older-committed");
        insert.bindInteger(3, 3);
        insert.bindText(4, "1");
        require(insert.run(error), "record inserted");

        SchemaOutcome outcome;
        require(!initializeSchema(connection, 2, outcome),
                "older schema version refused against a newer supported version");
        require(outcome.message.find("older") != std::string::npos,
                "refusal names the older-version condition");
        require(outcome.observedVersion == 1, "observed version reported");

        Statement count;
        require(connection.prepare(
                    "SELECT COUNT(*) FROM demo_records WHERE label = ?", count, error),
                "count prepared");
        count.bindText(1, "older-committed");
        require(count.step(error), "count stepped");
        require(count.columnInteger(0) == 1,
                "committed information preserved by a refused migration");

        connection.close();
    }

    cleanup(root);
}

void checkSettingsFromConfiguration()
{
    // The sanitized fixture exercises the database section vocabulary.
    Configuration fixtureConfiguration;
    LoadDiagnostic diagnostic;
    require(loadFile(std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/engine.json",
                     fixtureConfiguration, diagnostic),
            "fixture engine configuration loaded");

    DatabaseSettings settings;
    std::string message;
    require(DatabaseSettings::loadFromConfiguration(fixtureConfiguration, settings, message),
            "settings loaded from the fixture");
    require(settings.storageRoot == std::string(DatabaseSettings::defaultStorageRoot),
            "absent storage root yields the defined default");
    require(settings.connection.journalMode == "wal", "journal mode read from configuration");
    require(settings.connection.synchronous == SynchronousLevel::Full,
            "synchronous level read from configuration");
    require(settings.connection.busyTimeoutMs == 5000, "busy timeout read from configuration");
    require(settings.connection.foreignKeys, "foreign keys read from configuration");

    // Wrong-typed and unintelligible values are reported, never coerced.
    Configuration wrongType;
    LoadDiagnostic wrongDiagnostic;
    loadText("{ \"database\": { \"busyTimeoutMs\": \"soon\" } }", "wrong-type",
             wrongType, wrongDiagnostic);

    DatabaseSettings wrongSettings;
    require(!DatabaseSettings::loadFromConfiguration(wrongType, wrongSettings, message),
            "wrong-typed busy timeout reported");
    require(message.find("database.busyTimeoutMs") != std::string::npos,
            "report names the configuration path");

    Configuration unknownSynchronous;
    LoadDiagnostic unknownDiagnostic;
    loadText("{ \"database\": { \"synchronous\": \"turbo\" } }", "unknown-synchronous",
             unknownSynchronous, unknownDiagnostic);

    DatabaseSettings unknownSettings;
    require(!DatabaseSettings::loadFromConfiguration(unknownSynchronous, unknownSettings, message),
            "unknown synchronous name reported");
    require(message.find("database.synchronous") != std::string::npos,
            "report names the configuration path");

    // An absent database section yields defined defaults.
    Configuration empty;
    LoadDiagnostic emptyDiagnostic;
    loadText("{ }", "empty", empty, emptyDiagnostic);

    DatabaseSettings defaults;
    require(DatabaseSettings::loadFromConfiguration(empty, defaults, message),
            "settings loaded with an absent database section");
    require(defaults.storageRoot == std::string(DatabaseSettings::defaultStorageRoot),
            "default storage root preserved");
    require(defaults.connection.journalMode == "wal", "default journal mode preserved");
    require(defaults.connection.synchronous == SynchronousLevel::Full,
            "default synchronous level preserved");
    require(defaults.connection.busyTimeoutMs == 5000, "default busy timeout preserved");
    require(defaults.connection.foreignKeys, "default foreign keys preserved");
}

void checkScopeResolutionIsolation()
{
    const std::string root = "/tmp/moriarty-native-engine-test-scopes";
    std::string path;
    std::string message;

    require(resolveScopePath(root, engineScopeName, path, message),
            "engine scope resolved");
    require(path == (std::filesystem::path(root) / "engine.db").string(),
            "engine scope occupies its own file");

    require(resolveScopePath(root, "project-alpha", path, message),
            "project-alpha scope resolved");
    const std::string alphaPath = path;

    require(resolveScopePath(root, "project-beta", path, message),
            "project-beta scope resolved");
    require(path != alphaPath, "independent project scopes occupy separate files");

    // A logical identity can never smuggle a path.
    require(!resolveScopePath(root, "a/b", path, message), "separator refused in scope name");
    require(!resolveScopePath(root, "", path, message), "empty scope name refused");
    require(!resolveScopePath(root, ".", path, message), "reserved name refused");
    require(!resolveScopePath(root, "..", path, message), "reserved name refused");
    require(!resolveScopePath("", engineScopeName, path, message), "empty storage root refused");
    require(!message.empty(), "refusals carry a report");
}

void checkConfigurationReadinessGating()
{
    // Configuration not ready: the subsystem waits and returns promptly.
    {
        ConfigurationStore store;
        DatabaseReadinessStore readiness;
        StateMachineList machines;

        auto subsystem = machines.create<DatabaseSubsystem>(
            store, readiness, std::vector<std::string>{ engineScopeName });

        drivePasses(machines, 10);

        require(subsystem->currentState() == db::AWAIT_CONFIGURATION,
                "subsystem waits while configuration is not ready");
        require(subsystem->describeState(subsystem->currentState()) == "database:AWAIT_CONFIGURATION",
                "waiting state is named through the implementation's own namespace");
        require(readiness.scopeReadiness(engineScopeName) == ScopeReadiness::NotReady,
                "no scope published while waiting");
    }

    // Configuration failed: the subsystem reports the failure and settles.
    {
        ConfigurationStore store;
        DatabaseReadinessStore readiness;
        StateMachineList machines;

        store.publishFailure("engine configuration missing");

        auto subsystem = machines.create<DatabaseSubsystem>(
            store, readiness, std::vector<std::string>{ engineScopeName });

        drivePasses(machines, 10);

        require(subsystem->currentState() == system::FINISHED,
                "failed subsystem settles to finished");
        require(subsystem->failureReason().find("configuration initialization failed")
                    != std::string::npos,
                "failure reason names the configuration failure");
        require(readiness.scopeReadiness(engineScopeName) == ScopeReadiness::Failed,
                "scope readiness published as failed");
        require(readiness.failureReason(engineScopeName).find("engine configuration missing")
                    != std::string::npos,
                "scope failure reason carries the configuration reason");
    }

    // Ready configuration vocabulary but no published engine configuration.
    {
        ConfigurationStore store;
        DatabaseReadinessStore readiness;
        StateMachineList machines;

        store.publishSuccess();

        auto subsystem = machines.create<DatabaseSubsystem>(
            store, readiness, std::vector<std::string>{ engineScopeName });

        drivePasses(machines, 10);

        require(subsystem->failureReason().find("engine configuration is not published")
                    != std::string::npos,
                "unpublished engine configuration reported");
    }
}

void checkSubsystemLifecycle()
{
    const std::string root = scratchRoot("subsystem-lifecycle");
    ConfigurationStore store;
    fillReadyStore(store, root);
    DatabaseReadinessStore readiness;
    StateMachineList machines;

    auto subsystem = machines.create<DatabaseSubsystem>(
        store, readiness,
        std::vector<std::string>{ engineScopeName, "project-alpha", "project-beta" });

    // Multi-state initialization to operational readiness.
    bool reachedReady = false;
    for (std::size_t pass = 0; pass < 400 && !reachedReady; ++pass)
    {
        machines.processOnce();
        reachedReady = subsystem->currentState() == db::READY ||
                      subsystem->currentState() == system::FINISHED;
        if (reachedReady && subsystem->currentState() != db::READY)
            break;
        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }

    require(reachedReady && subsystem->currentState() == db::READY,
            "subsystem reaches operational readiness");
    require(readiness.scopeReadiness(engineScopeName) == ScopeReadiness::Ready,
            "engine scope published ready");
    require(readiness.scopeReadiness("project-alpha") == ScopeReadiness::Ready,
            "project-alpha scope published ready");
    require(readiness.scopeReadiness("project-beta") == ScopeReadiness::Ready,
            "project-beta scope published ready");

    auto engineScope = readiness.tryAcquireScope(engineScopeName);
    require(engineScope != nullptr, "engine scope acquirable through the readiness contract");
    require(engineScope && engineScope->databasePath() ==
            (std::filesystem::path(root) / "engine.db").string(),
            "acquired scope occupies its resolved physical path");
    require(readiness.tryAcquireScope("no-such-scope") == nullptr,
            "an unavailable scope is reported as absence, never partially ready");

    // Reinitialization brings the machine up again.
    subsystem->requestState(system::REINITIALIZING);
    drivePasses(machines, 60);

    require(subsystem->currentState() == db::READY,
            "reinitialization reaches readiness again");
    require(readiness.tryAcquireScope(engineScopeName) != nullptr,
            "scopes reacquirable after reinitialization");

    // Graceful shutdown settles and releases resources before finishing.
    subsystem->requestState(system::SHUTDOWN);
    drivePasses(machines, 100);

    require(subsystem->currentState() == system::FINISHED,
            "shutdown reaches finished");
    require(readiness.publishedCount() == 0,
            "scope publications removed by graceful shutdown");

    cleanup(root);
}

void checkConcurrentSubmission()
{
    const std::string root = scratchRoot("concurrent-submission");
    const std::string path = databasePath(root, "concurrent");

    ConnectionSettings settings;
    DatabaseScope scope("engine", path, settings);

    // Initialize the scope through its own boundary, exactly as the
    // subsystem does in production.
    std::uint64_t initHandle = 0;
    SubmissionFailure failure;
    require(scope.submit(
                [path, settings](Connection& connection, OperationResult& result)
                {
                    ErrorInfo error;
                    if (!connection.open(path, error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }
                    if (!connection.applySettings(settings, error))
                    {
                        result.succeeded = false;
                        result.sqliteCode = error.code;
                        result.message = error.describe();
                        return;
                    }
                    SchemaOutcome outcome;
                    if (!initializeSchema(connection, demonstrationSchemaVersion, outcome))
                    {
                        result.succeeded = false;
                        result.message = outcome.message;
                    }
                },
                initHandle, failure),
            "initialization submitted through the scope boundary");

    CompletedOperation initRecord;
    require(observeCompletion(scope, initHandle, initRecord) &&
            initRecord.status == OperationStatus::Succeeded,
            "scope initialized: " + initRecord.message);

    // Submissions from another thread while the main thread also submits.
    std::vector<std::uint64_t> threadHandles;
    std::thread submitter([&]()
    {
        for (int index = 0; index < 20; ++index)
        {
            std::uint64_t handleId = 0;
            SubmissionFailure localFailure;
            if (scope.submit(
                    [index](Connection& connection, OperationResult& result)
                    {
                        Statement statement;
                        ErrorInfo error;
                        if (!connection.prepare(
                                "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                                " VALUES (?, ?, ?, ?)", statement, error))
                        {
                            result.succeeded = false;
                            result.message = error.describe();
                            return;
                        }
                        statement.bindText(1, "engine");
                        statement.bindText(2, "concurrent-" + std::to_string(index));
                        statement.bindInteger(3, index);
                        statement.bindText(4, "1");
                        if (!statement.run(error))
                        {
                            result.succeeded = false;
                            result.message = error.describe();
                        }
                    },
                    handleId, localFailure))
                threadHandles.push_back(handleId);
        }
    });

    std::uint64_t mainHandle = 0;
    require(scope.submit(
                [](Connection& connection, OperationResult& result)
                {
                    Statement statement;
                    ErrorInfo error;
                    if (!connection.prepare(
                            "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                            " VALUES (?, ?, ?, ?)", statement, error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                        return;
                    }
                    statement.bindText(1, "engine");
                    statement.bindText(2, "main-thread");
                    statement.bindInteger(3, 0);
                    statement.bindText(4, "1");
                    if (!statement.run(error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                    }
                },
                mainHandle, failure),
            "main-thread submission accepted");

    submitter.join();

    std::vector<std::uint64_t> handles = threadHandles;
    handles.push_back(mainHandle);

    // Completions are observed in the order the worker produced them, which
    // need not match submission order. Every completion is collected so none
    // is lost, and every submitted handle must appear.
    std::vector<std::uint64_t> completedIds;
    int failed = 0;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (completedIds.size() < handles.size() &&
           std::chrono::steady_clock::now() < deadline)
    {
        CompletedOperation record;
        if (scope.takeCompleted(record))
        {
            completedIds.push_back(record.id);
            if (record.status != OperationStatus::Succeeded)
                ++failed;
        }
        else
        {
            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
    }

    require(completedIds.size() == handles.size(),
            "every concurrently submitted operation completed");
    require(failed == 0, "no concurrently submitted operation failed");

    scope.shutdown();
    cleanup(root);
}

void checkWriteContention()
{
    const std::string root = scratchRoot("write-contention");
    const std::string path = databasePath(root, "contended");

    Connection holder;
    ErrorInfo error;
    require(holder.open(path, error), "holder connection opened");

    ConnectionSettings settings;
    settings.busyTimeoutMs = 0;
    require(holder.applySettings(settings, error), "holder settings applied");

    // The probe table is created before the write lock is taken, so the
    // contender can see and prepare against it.
    require(holder.execute("CREATE TABLE contention_probe (label TEXT NOT NULL)", error),
            "probe table created");

    Transaction held(holder);
    require(held.beginImmediate(error), "holder acquired the write lock");

    // A second connection with no busy timeout is refused immediately while
    // the holder keeps the write lock. This is controlled contention, not a
    // timing assumption.
    Connection contender;
    require(contender.open(path, error), "contender connection opened");
    ConnectionSettings noWait;
    noWait.busyTimeoutMs = 0;
    require(contender.applySettings(noWait, error), "contender settings applied");

    Statement contenderInsert;
    require(contender.prepare("INSERT INTO contention_probe (label) VALUES (?)",
                              contenderInsert, error),
            "contender insert prepared");
    contenderInsert.bindText(1, "blocked");
    require(!contenderInsert.step(error), "contender write refused while the lock is held");
    require(error.code != 0, "contention failure carries a result code");
    require(error.message.find("locked") != std::string::npos,
            "contention failure reports the locked database");

    // The holder commits; the contender then succeeds after the lock clears.
    require(holder.execute("INSERT INTO contention_probe (label) VALUES ('held')", error),
            "holder insert executed");
    require(held.commit(error), "holder transaction committed");

    contenderInsert.reset();
    contenderInsert.bindText(1, "after-commit");
    require(contenderInsert.run(error), "contender write succeeds once the lock clears");

    holder.close();
    contender.close();
    cleanup(root);
}

void checkIndependentProgress()
{
    const std::string root = scratchRoot("independent-progress");
    std::string path = databasePath(root, "independent");

    ConnectionSettings settings;
    DatabaseScope scope("engine", path, settings);

    // Initialize the scope's own connection through its boundary, exactly as
    // the subsystem does in production.
    require(initializeScopeConnection(scope, path, settings),
            "scope connection initialized before scope operations");

    std::uint64_t delayedHandle = 0;
    SubmissionFailure failure;
    require(scope.submit(
                [](Connection& connection, OperationResult& result)
                {
                    // Controlled delay on the scope's own worker thread.
                    std::this_thread::sleep_for(std::chrono::milliseconds(100));

                    Statement statement;
                    ErrorInfo error;
                    if (!connection.prepare(
                            "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                            " VALUES (?, ?, ?, ?)", statement, error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                        return;
                    }
                    statement.bindText(1, "engine");
                    statement.bindText(2, "delayed");
                    statement.bindInteger(3, 1);
                    statement.bindText(4, "1");
                    if (!statement.run(error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                    }
                },
                delayedHandle, failure),
            "delayed operation submitted");

    StateMachineList machines;
    auto fixture = machines.create<fixture::ProgressFixture>();

    // While the database operation is delayed, the unrelated state machine
    // keeps receiving its own opportunities on every pass.
    drivePasses(machines, 20);

    require(fixture->opportunities() >= 15,
            "unrelated state machine progressed during the delayed database operation");
    require(scope.pendingCount() >= 1 || scope.isActive() || scope.completedCount() >= 1,
            "the delayed operation is still owned by the scope boundary");

    CompletedOperation record;
    require(observeCompletion(scope, delayedHandle, record) &&
            record.status == OperationStatus::Succeeded,
            "the delayed operation completes on its own boundary");

    scope.shutdown();
    cleanup(root);
}

void checkBoundedSubmission()
{
    const std::string root = scratchRoot("bounded-submission");
    std::string path = databasePath(root, "bounded");

    {
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "initialization connection opened");
        SchemaOutcome outcome;
        require(initializeSchema(connection, demonstrationSchemaVersion, outcome),
                "schema initialized");
        connection.close();
    }

    ConnectionSettings settings;
    DatabaseScope scope("engine", path, settings, 2);

    std::uint64_t first = 0;
    std::uint64_t second = 0;
    std::uint64_t third = 0;
    SubmissionFailure failure;

    require(scope.submit([](Connection&, OperationResult&) {}, first, failure),
            "first submission accepted at the bound");
    require(scope.submit([](Connection&, OperationResult&) {}, second, failure),
            "second submission accepted at the bound");
    require(!scope.submit([](Connection&, OperationResult&) {}, third, failure),
            "submission beyond the bound is refused");
    require(failure.message.find("bound") != std::string::npos,
            "refusal names the submission bound");
    require(scope.pendingCount() == 2, "the queue stays bounded");

    scope.shutdown();
    cleanup(root);
}

void checkShutdownWithOutstandingWork()
{
    const std::string root = scratchRoot("shutdown-outstanding");
    std::string path = databasePath(root, "shutdown");

    ConnectionSettings settings;
    DatabaseScope scope("engine", path, settings);

    // Initialize the scope's own connection through its boundary.
    require(initializeScopeConnection(scope, path, settings),
            "scope connection initialized before outstanding work");

    std::uint64_t running = 0;
    std::vector<std::uint64_t> queued;
    SubmissionFailure failure;

    require(scope.submit(
                [](Connection& connection, OperationResult& result)
                {
                    std::this_thread::sleep_for(std::chrono::milliseconds(100));
                    Statement statement;
                    ErrorInfo error;
                    if (!connection.prepare(
                            "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                            " VALUES (?, ?, ?, ?)", statement, error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                        return;
                    }
                    statement.bindText(1, "engine");
                    statement.bindText(2, "running");
                    statement.bindInteger(3, 1);
                    statement.bindText(4, "1");
                    if (!statement.run(error))
                    {
                        result.succeeded = false;
                        result.message = error.describe();
                    }
                },
                running, failure),
            "running operation submitted");

    // Wait until the running operation is actually executing on the worker,
    // so shutdown settles it rather than cancelling it. This removes the race
    // between submission and pickup.
    for (std::size_t attempt = 0; attempt < 1000 && !scope.isActive(); ++attempt)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));

    require(scope.isActive(), "the running operation is executing on the scope worker");

    for (int index = 0; index < 3; ++index)
    {
        std::uint64_t handleId = 0;
        require(scope.submit([](Connection&, OperationResult&) {}, handleId, failure),
                "queued operation submitted");
        queued.push_back(handleId);
    }

    scope.shutdown();

    require(scope.isStopped(), "scope reports stopped after shutdown");
    require(scope.pendingCount() == 0, "no queued operations remain after shutdown");

    // The running operation completed; the queued ones are explicitly failed.
    CompletedOperation runningRecord;
    require(observeCompletion(scope, running, runningRecord) &&
            runningRecord.status == OperationStatus::Succeeded,
            "the running operation settled at shutdown");

    int cancelled = 0;
    CompletedOperation record;
    for (std::size_t attempt = 0; attempt < 100; ++attempt)
    {
        while (scope.takeCompleted(record))
        {
            if (record.status == OperationStatus::Cancelled &&
                record.message.find("cancelled during scope shutdown") != std::string::npos)
                ++cancelled;
        }
        if (cancelled == 3)
            break;
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(cancelled == 3, "queued operations are explicitly failed at shutdown, not dropped");

    // Resources released before finishing: the connection is closed and the
    // WAL journal file is removed on clean close.
    require(!std::filesystem::exists(path + "-wal"),
            "journal file released on clean connection close");

    cleanup(root);
}

void checkDurableRecovery()
{
    const std::string root = scratchRoot("durable-recovery");
    std::string path = databasePath(root, "recovery");

    ConnectionSettings settings;

    // First process phase: commit one row, roll back another, then close.
    {
        DatabaseScope scope("engine", path, settings);

        // Initialize the scope's own connection through its boundary.
        require(initializeScopeConnection(scope, path, settings),
                "scope connection initialized for the first phase");

        std::uint64_t committed = 0;
        std::uint64_t rolledBack = 0;
        SubmissionFailure failure;

        scope.submit(
            [](Connection& connection, OperationResult& result)
            {
                Transaction transaction(connection);
                ErrorInfo error;
                if (!transaction.begin(error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }
                Statement statement;
                if (!connection.prepare(
                        "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                        " VALUES (?, ?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }
                statement.bindText(1, "engine");
                statement.bindText(2, "durable");
                statement.bindInteger(3, 21);
                statement.bindText(4, "1");
                if (!statement.run(error) || !transaction.commit(error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                }
            },
            committed, failure);

        scope.submit(
            [](Connection& connection, OperationResult& result)
            {
                Transaction transaction(connection);
                ErrorInfo error;
                if (!transaction.begin(error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }
                Statement statement;
                if (!connection.prepare(
                        "INSERT INTO demo_records (scope_name, label, value, recorded_at)"
                        " VALUES (?, ?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }
                statement.bindText(1, "engine");
                statement.bindText(2, "transient");
                statement.bindInteger(3, 99);
                statement.bindText(4, "1");
                if (!statement.run(error) || !transaction.rollback(error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                }
            },
            rolledBack, failure);

        CompletedOperation record;
        require(observeCompletion(scope, committed, record) &&
                record.status == OperationStatus::Succeeded,
                "committed transaction completed");
        require(observeCompletion(scope, rolledBack, record) &&
                record.status == OperationStatus::Succeeded,
                "rolled-back transaction completed");

        scope.shutdown();
    }

    // Second phase: new connections over the same files recover committed
    // information and never see rolled-back information.
    {
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "recovery connection opened");

        Statement statement;
        require(connection.prepare(
                    "SELECT value FROM demo_records WHERE label = ?", statement, error),
                "recovery query prepared");
        statement.bindText(1, "durable");
        require(statement.step(error), "committed row recovered");
        require(statement.columnInteger(0) == 21, "committed value recovered intact");

        statement.reset();
        require(connection.prepare(
                    "SELECT COUNT(*) FROM demo_records WHERE label = ?", statement, error),
                "transient query prepared");
        statement.bindText(1, "transient");
        require(statement.step(error), "transient count stepped");
        require(statement.columnInteger(0) == 0,
                "rolled-back information is not presented as committed");

        connection.close();
    }

    cleanup(root);
}

void checkResourceCleanup()
{
    const std::string root = scratchRoot("resource-cleanup");
    std::string path = databasePath(root, "cleanup");

    // Connections and statements release deterministically through RAII.
    {
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "connection opened");

        // WAL must actually be active for the journal-release assertion
        // below to mean something.
        ConnectionSettings settings;
        require(connection.applySettings(settings, error), "WAL settings applied");

        require(connection.execute("CREATE TABLE cleanup_probe (value INTEGER)", error),
                "table created");

        Statement statement;
        require(connection.prepare("INSERT INTO cleanup_probe (value) VALUES (?)",
                                   statement, error),
                "statement prepared");
        statement.bindInteger(1, 1);
        require(statement.run(error), "insert executed");
    }

    // Clean close checkpoints and removes the WAL journal.
    require(!std::filesystem::exists(path + "-wal"),
            "WAL journal released after clean close");
    require(!std::filesystem::exists(path + "-shm"),
            "WAL shared-memory segment released after clean close");

    // Scope destruction without an explicit shutdown still joins its worker
    // and closes its connection.
    {
        Connection connection;
        ErrorInfo error;
        require(connection.open(path, error), "scope initialization connection opened");
        SchemaOutcome outcome;
        require(initializeSchema(connection, demonstrationSchemaVersion, outcome),
                "schema initialized for the scope");
        connection.close();
    }

    {
        ConnectionSettings settings;
        DatabaseScope scope("engine", path, settings);

        std::uint64_t handleId = 0;
        SubmissionFailure failure;
        require(scope.submit([](Connection&, OperationResult&) {}, handleId, failure),
                "operation submitted before destruction");

        // Destruction settles the scope.
    }

    require(!std::filesystem::exists(path + "-wal"),
            "journal released after scope destruction");

    // Shutdown is idempotent.
    {
        ConnectionSettings settings;
        DatabaseScope scope("engine", path, settings);
        scope.shutdown();
        scope.shutdown();
        require(scope.isStopped(), "shutdown is idempotent");
    }

    cleanup(root);
}

void checkDiagnosticVisibility()
{
    const std::string root = scratchRoot("diagnostic-visibility");
    ConfigurationStore store;
    fillReadyStore(store, root);
    DatabaseReadinessStore readiness;
    StateMachineList machines;

    auto subsystem = machines.create<DatabaseSubsystem>(
        store, readiness, std::vector<std::string>{ engineScopeName });

    drivePasses(machines, 40);

    // The database subsystem is observable through the existing diagnostic
    // snapshot contract without any database-specific modification of the
    // common state machine processor.
    bool observed = false;
    bool namedState = false;

    for (const auto& record : machines.diagnosticSnapshot())
    {
        if (record.implementation != "database")
            continue;

        observed = true;
        namedState = record.stateName.rfind("database:", 0) == 0;
    }

    require(observed, "database subsystem instance observable in the diagnostic snapshot");
    require(namedState, "state name resolved through the implementation's own namespace");
    require(subsystem->currentState() == db::READY,
            "database subsystem reached readiness through ordinary passes");

    // System states are named through the common base, never as unhandled.
    require(subsystem->describeState(system::SHUTDOWN) == "system:SHUTDOWN",
            "system states named through the common base");

    subsystem->requestState(system::SHUTDOWN);
    drivePasses(machines, 100);

    bool stillObserved = false;
    for (const auto& record : machines.diagnosticSnapshot())
        if (record.implementation == "database")
            stillObserved = true;

    require(!stillObserved, "retired database instance leaves the active snapshot");
    require(readiness.publishedCount() == 0, "readiness removed by graceful shutdown");

    cleanup(root);
}

}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_database_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "database infrastructure verification check: " << check << '\n';
    std::cout << "All databases are isolated under the temporary directory; no production\n";
    std::cout << "database is opened, migrated, modified or assumed.\n";
    std::cout << "The progress fixture is a verification fixture, not a capability.\n";

    if (check == "database-create-and-reopen")
        checks::checkCreateAndReopen();
    else if (check == "database-statement-lifecycle")
        checks::checkStatementLifecycle();
    else if (check == "database-parameter-binding-and-results")
        checks::checkParameterBindingAndResults();
    else if (check == "database-transaction-commit-and-rollback")
        checks::checkTransactionCommitAndRollback();
    else if (check == "database-error-propagation")
        checks::checkErrorPropagation();
    else if (check == "database-schema-initialization")
        checks::checkSchemaInitialization();
    else if (check == "database-schema-version-recognition")
        checks::checkSchemaVersionRecognition();
    else if (check == "database-settings-from-configuration")
        checks::checkSettingsFromConfiguration();
    else if (check == "database-scope-resolution-isolation")
        checks::checkScopeResolutionIsolation();
    else if (check == "database-configuration-readiness-gating")
        checks::checkConfigurationReadinessGating();
    else if (check == "database-subsystem-lifecycle")
        checks::checkSubsystemLifecycle();
    else if (check == "database-concurrent-submission")
        checks::checkConcurrentSubmission();
    else if (check == "database-write-contention")
        checks::checkWriteContention();
    else if (check == "database-independent-progress")
        checks::checkIndependentProgress();
    else if (check == "database-bounded-submission")
        checks::checkBoundedSubmission();
    else if (check == "database-shutdown-with-outstanding-work")
        checks::checkShutdownWithOutstandingWork();
    else if (check == "database-durable-recovery")
        checks::checkDurableRecovery();
    else if (check == "database-resource-cleanup")
        checks::checkResourceCleanup();
    else if (check == "database-diagnostic-visibility")
        checks::checkDiagnosticVisibility();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}