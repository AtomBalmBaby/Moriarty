#include "database_demo.h"

#include <chrono>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "demo_state_machines.h"
#include "moriarty/engine/configuration.h"
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine
{

namespace
{

using database::DatabaseScope;
using database::CompletedOperation;
using database::DatabaseOperation;
using database::OperationResult;
using database::SubmissionFailure;
using database::OperationStatus;

constexpr std::size_t readinessPassLimit = 400;
constexpr std::size_t operationWaitAttempts = 2000;
constexpr std::chrono::milliseconds operationWaitPause{ 1 };
constexpr std::chrono::milliseconds demoPassPause{ 2 };

std::string recordedAtNow()
{
    const auto milliseconds = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    return std::to_string(milliseconds);
}

void fail(const std::string& message)
{
    std::cout << "database demo: " << message << '\n';
}

// Drive registered passes until the subsystem reaches READY, FAILED or the
// bound. Traces the subsystem's observed state sequence.
bool driveToReadiness(StateMachineList& machines, database::DatabaseSubsystem& subsystem,
                      std::string& previousState)
{
    for (std::size_t pass = 0; pass < readinessPassLimit; ++pass)
    {
        machines.processOnce();

        const auto current = subsystem.currentState();
        const std::string name = subsystem.describeState(current);

        if (name != previousState)
        {
            std::cout << "  pass " << pass << " | database subsystem: " << name << '\n';
            previousState = name;
        }

        if (current == database::db::READY || current == moriarty::engine::system::FINISHED)
            return current == database::db::READY;

        std::this_thread::yield();
        std::this_thread::sleep_for(demoPassPause);
    }

    return false;
}

// Observe one scope's completion for a given handle, bounded.
bool observeCompletion(DatabaseScope& scope, std::uint64_t handleId, CompletedOperation& record)
{
    for (std::size_t attempt = 0; attempt < operationWaitAttempts; ++attempt)
    {
        if (scope.takeCompleted(record) && record.id == handleId)
            return true;

        std::this_thread::yield();
        std::this_thread::sleep_for(operationWaitPause);
    }

    return false;
}

bool submitInsert(DatabaseScope& scope, const std::string& scopeLabel,
                  const std::string& label, std::int64_t value, std::uint64_t& handleId)
{
    SubmissionFailure failure;

    return scope.submit(
        [scopeLabel, label, value](sqlite::Connection& connection, OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            if (!connection.prepare(
                    "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                    "VALUES (?, ?, ?, ?)", statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            statement.bindText(1, scopeLabel);
            statement.bindText(2, label);
            statement.bindInteger(3, value);
            statement.bindText(4, recordedAtNow());

            if (!statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }
        },
        handleId, failure);
}

// Count rows whose label matches, retrieved through parameterized SQL.
bool submitCountByLabel(DatabaseScope& scope, const std::string& scopeLabel,
                        const std::string& label, std::int64_t& countOut,
                        std::uint64_t& handleId)
{
    SubmissionFailure failure;

    return scope.submit(
        [&countOut, scopeLabel, label](sqlite::Connection& connection, OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            if (!connection.prepare(
                    "SELECT COUNT(*) FROM demo_records WHERE scope_name = ? AND label = ?",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            statement.bindText(1, scopeLabel);
            statement.bindText(2, label);

            if (!statement.step(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            countOut = statement.columnInteger(0);
        },
        handleId, failure);
}

}

int runDatabaseDemonstration(const DatabaseDemoPaths& paths)
{
    std::cout << "Moriarty native engine development build\n";
    std::cout << "Assignment 4: SQLite infrastructure and database scopes\n";
    std::cout << '\n';
    std::cout << "This demonstration uses actual SQLite databases and actual native state\n";
    std::cout << "machine execution. All databases are isolated from production data under\n";
    std::cout << "an isolated storage root; the engine configuration read is a sanitized\n";
    std::cout << "fixture. No production TypeScript database is touched.\n";
    std::cout << '\n';

    std::cout << "SQLite library version: " << sqlite::libraryVersion() << '\n';

    // --- Configuration through the existing infrastructure -------------------
    configuration::ConfigurationStore configurationStore;

    const std::string configPath = paths.engineConfiguration.empty()
        ? std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/engine.json"
        : paths.engineConfiguration;

    auto engineConfiguration = std::make_shared<configuration::Configuration>();
    configuration::LoadDiagnostic diagnostic;

    if (!configuration::loadFile(configPath, *engineConfiguration, diagnostic))
    {
        fail("engine configuration could not be loaded: " + diagnostic.describe());
        return 1;
    }

    database::DatabaseSettings settings;
    std::string settingsMessage;

    if (!database::DatabaseSettings::loadFromConfiguration(*engineConfiguration, settings,
                                                           settingsMessage))
    {
        fail("database settings could not be loaded: " + settingsMessage);
        return 1;
    }

    configurationStore.publishEngine(engineConfiguration);
    configurationStore.publishSuccess();

    std::string storageRoot = paths.storageRoot;
    if (storageRoot.empty())
    {
        // The fixture names no storage root, so an isolated temporary root is
        // used. A named root or a configured database.storageRoot is honoured.
        storageRoot = (settings.storageRoot == database::DatabaseSettings::defaultStorageRoot)
            ? std::string("/tmp/moriarty-native-engine-database-demo")
            : settings.storageRoot;
    }

    std::cout << "configuration: loaded from " << configPath << '\n';
    std::cout << "storage root: " << storageRoot << '\n';
    std::cout << "connection settings: journal=" << settings.connection.journalMode
              << " synchronous="
              << (settings.connection.synchronous == sqlite::SynchronousLevel::Full ? "full"
                  : settings.connection.synchronous == sqlite::SynchronousLevel::Normal ? "normal"
                  : settings.connection.synchronous == sqlite::SynchronousLevel::Extra ? "extra"
                  : "off")
              << " busyTimeoutMs=" << settings.connection.busyTimeoutMs
              << " foreignKeys=" << (settings.connection.foreignKeys ? "on" : "off") << '\n';
    std::cout << '\n';

    // --- Step 1: initialization of independent database scopes ---------------
    StateMachineList machines;
    database::DatabaseReadinessStore readiness;

    auto subsystem = machines.create<database::DatabaseSubsystem>(
        configurationStore, readiness,
        std::vector<std::string>{ database::engineScopeName, "project-alpha", "project-beta" },
        DatabaseScope::defaultSubmissionCapacity, storageRoot);

    // An unrelated state machine that must continue receiving opportunities
    // while database work is delayed. Synthetic, and labelled as such.
    auto unrelated = machines.create<synthetic::Worker>(
        1, synthetic::WorkerIntent::WAIT_INDEFINITELY, &machines,
        std::chrono::milliseconds(60000), 0);

    std::cout << "--- 1. scope initialization ---\n";

    std::string previousState;
    if (!driveToReadiness(machines, *subsystem, previousState))
    {
        fail("database subsystem did not reach readiness; last state " +
             subsystem->describeState(subsystem->currentState()) +
             "; failure: " + subsystem->failureReason());
        return 1;
    }

    std::cout << "scopes published: engine, project-alpha, project-beta\n";

    auto engineScope = readiness.tryAcquireScope(database::engineScopeName);
    auto alphaScope = readiness.tryAcquireScope("project-alpha");
    auto betaScope = readiness.tryAcquireScope("project-beta");

    if (!engineScope || !alphaScope || !betaScope)
    {
        fail("a published scope could not be acquired");
        return 1;
    }

    std::cout << "engine scope database: " << engineScope->databasePath() << '\n';
    std::cout << "project-alpha scope database: " << alphaScope->databasePath() << '\n';
    std::cout << "project-beta scope database: " << betaScope->databasePath() << '\n';
    std::cout << '\n';

    // --- Steps 2 and 3: submission, completion, parameterized insertion ------
    std::cout << "--- 2/3. submission, completion and parameterized insertion ---\n";

    std::uint64_t handleId = 0;
    if (!submitInsert(*engineScope, database::engineScopeName, "demo-insert", 42, handleId))
    {
        fail("insertion submission refused");
        return 1;
    }

    CompletedOperation record;
    if (!observeCompletion(*engineScope, handleId, record))
    {
        fail("insertion completion was not observed");
        return 1;
    }

    std::cout << "operation " << handleId << " status: "
              << (record.status == OperationStatus::Succeeded ? "Succeeded" : "Failed")
              << " (" << record.message << ")\n";

    std::int64_t count = 0;
    SubmissionFailure failure;
    if (!engineScope->submit(
            [&count](sqlite::Connection& connection, OperationResult& result)
            {
                sqlite::Statement statement;
                sqlite::ErrorInfo error;

                if (!connection.prepare(
                        "SELECT label, value FROM demo_records WHERE label = ?",
                        statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                statement.bindText(1, "demo-insert");

                if (!statement.step(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                count = statement.columnInteger(1);
            },
            handleId, failure))
    {
        fail("retrieval submission refused");
        return 1;
    }

    if (!observeCompletion(*engineScope, handleId, record) ||
        record.status != OperationStatus::Succeeded)
    {
        fail("retrieval failed: " + record.message);
        return 1;
    }

    std::cout << "parameterized retrieval: demo-insert value = " << count << '\n';
    std::cout << '\n';

    // --- Step 4: transaction commit and rollback -----------------------------
    std::cout << "--- 4. transaction commit and rollback ---\n";

    if (!engineScope->submit(
            [](sqlite::Connection& connection, OperationResult& result)
            {
                sqlite::Transaction transaction(connection);
                sqlite::ErrorInfo error;

                if (!transaction.beginImmediate(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                sqlite::Statement statement;
                if (!connection.prepare(
                        "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                        "VALUES (?, ?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                statement.bindText(1, database::engineScopeName);
                statement.bindText(2, "committed-row");
                statement.bindInteger(3, 7);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!transaction.commit(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                }
            },
            handleId, failure))
    {
        fail("commit transaction submission refused");
        return 1;
    }

    if (!observeCompletion(*engineScope, handleId, record) ||
        record.status != OperationStatus::Succeeded)
    {
        fail("commit transaction failed: " + record.message);
        return 1;
    }

    std::cout << "commit transaction: committed\n";

    if (!engineScope->submit(
            [](sqlite::Connection& connection, OperationResult& result)
            {
                sqlite::Transaction transaction(connection);
                sqlite::ErrorInfo error;

                if (!transaction.begin(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                sqlite::Statement statement;
                if (!connection.prepare(
                        "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                        "VALUES (?, ?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                statement.bindText(1, database::engineScopeName);
                statement.bindText(2, "rolled-back-row");
                statement.bindInteger(3, 99);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!transaction.rollback(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                }
            },
            handleId, failure))
    {
        fail("rollback transaction submission refused");
        return 1;
    }

    if (!observeCompletion(*engineScope, handleId, record) ||
        record.status != OperationStatus::Succeeded)
    {
        fail("rollback transaction failed: " + record.message);
        return 1;
    }

    std::cout << "rollback transaction: rolled back\n";

    std::int64_t committedCount = 0;
    std::int64_t rolledBackCount = 0;

    auto countLabel = [&](DatabaseScope& scope, const std::string& label, std::int64_t& out)
    {
        std::int64_t value = 0;
        std::uint64_t id = 0;
        if (!submitCountByLabel(scope, scope.scopeName(), label, value, id))
            return false;
        if (!observeCompletion(scope, id, record) || record.status != OperationStatus::Succeeded)
            return false;
        out = value;
        return true;
    };

    if (!countLabel(*engineScope, "committed-row", committedCount) ||
        !countLabel(*engineScope, "rolled-back-row", rolledBackCount))
    {
        fail("verification counts could not be retrieved");
        return 1;
    }

    std::cout << "committed-row present: " << (committedCount >= 1 ? "yes" : "no") << '\n';
    std::cout << "rolled-back-row present: " << (rolledBackCount == 0 ? "no (rolled back)" : "YES") << '\n';
    std::cout << '\n';

    // --- Step 5: independent progress during a delayed operation -------------
    std::cout << "--- 5. independent progress during delayed database work ---\n";

    std::uint64_t delayedHandle = 0;
    if (!engineScope->submit(
            [](sqlite::Connection& connection, OperationResult& result)
            {
                // Controlled delay on the scope's own worker thread. It never
                // runs on the common processing context.
                std::this_thread::sleep_for(std::chrono::milliseconds(80));

                sqlite::Statement statement;
                sqlite::ErrorInfo error;

                if (!connection.prepare(
                        "INSERT INTO demo_records (scope_name, label, value, recorded_at) "
                        "VALUES (?, ?, ?, ?)", statement, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                statement.bindText(1, database::engineScopeName);
                statement.bindText(2, "delayed-row");
                statement.bindInteger(3, 5);
                statement.bindText(4, recordedAtNow());

                if (!statement.run(error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                }
            },
            delayedHandle, failure))
    {
        fail("delayed operation submission refused");
        return 1;
    }

    // While the engine scope's operation is delayed, an unrelated scope
    // completes its own operation and the unrelated state machine keeps
    // receiving its own opportunities.
    std::size_t unrelatedOpportunities = 0;
    std::uint64_t betaHandle = 0;

    if (!submitInsert(*betaScope, "project-beta", "beta-during-delay", 11, betaHandle))
    {
        fail("beta operation submission refused");
        return 1;
    }

    for (std::size_t pass = 0; pass < 40; ++pass)
    {
        const std::size_t opportunities = machines.processOnce();
        if (opportunities >= 2)
            ++unrelatedOpportunities;

        std::this_thread::yield();
        std::this_thread::sleep_for(demoPassPause);
    }

    CompletedOperation betaRecord;
    if (!observeCompletion(*betaScope, betaHandle, betaRecord) ||
        betaRecord.status != OperationStatus::Succeeded)
    {
        fail("the unrelated project scope did not complete during the delay");
        return 1;
    }

    std::cout << "unrelated state machine opportunities while engine work was delayed: "
              << unrelatedOpportunities << '\n';
    std::cout << "project-beta operation completed independently during the delay\n";

    if (!observeCompletion(*engineScope, delayedHandle, record) ||
        record.status != OperationStatus::Succeeded)
    {
        fail("the delayed engine operation did not complete");
        return 1;
    }

    std::cout << "delayed engine operation completed afterwards\n";
    std::cout << '\n';

    // --- Step 6: isolation between project scopes ----------------------------
    std::cout << "--- 6. project scope isolation ---\n";

    std::uint64_t alphaHandle = 0;
    if (!submitInsert(*alphaScope, "project-alpha", "alpha-only-row", 3, alphaHandle))
    {
        fail("alpha insertion submission refused");
        return 1;
    }

    if (!observeCompletion(*alphaScope, alphaHandle, record) ||
        record.status != OperationStatus::Succeeded)
    {
        fail("alpha insertion failed");
        return 1;
    }

    std::int64_t betaSeesAlpha = 0;
    std::int64_t alphaSeesAlpha = 0;

    if (!countLabel(*betaScope, "alpha-only-row", betaSeesAlpha) ||
        !countLabel(*alphaScope, "alpha-only-row", alphaSeesAlpha))
    {
        fail("isolation counts could not be retrieved");
        return 1;
    }

    std::cout << "project-alpha holds its row: " << (alphaSeesAlpha >= 1 ? "yes" : "no") << '\n';
    std::cout << "project-beta sees the alpha row: " << (betaSeesAlpha == 0 ? "no (isolated)" : "YES") << '\n';
    std::cout << '\n';

    // --- Step 7: graceful database shutdown ----------------------------------
    std::cout << "--- 7. graceful shutdown ---\n";

    subsystem->requestState(moriarty::engine::system::SHUTDOWN);

    std::size_t shutdownPasses = 0;
    while (machines.registeredCount() > 0 && shutdownPasses < readinessPassLimit)
    {
        machines.processOnce();
        ++shutdownPasses;
        std::this_thread::yield();
        std::this_thread::sleep_for(demoPassPause);
    }

    std::cout << "database subsystem final published state: "
              << subsystem->describeState(subsystem->currentState()) << '\n';
    std::cout << "readiness store published scopes after shutdown: "
              << readiness.publishedCount() << '\n';
    std::cout << "unrelated worker final published state: "
              << unrelated->describeState(unrelated->currentState()) << '\n';
    std::cout << '\n';

    // --- Step 8: recovery of committed information ---------------------------
    std::cout << "--- 8. recovery of committed information ---\n";

    // New connections over the same isolated files. Committed information is
    // recovered; rolled-back information is not. Running this demonstration a
    // second time in a new process additionally recovers this process's rows.
    database::DatabaseReadinessStore reopenedReadiness;
    auto reopened = machines.create<database::DatabaseSubsystem>(
        configurationStore, reopenedReadiness,
        std::vector<std::string>{ database::engineScopeName },
        DatabaseScope::defaultSubmissionCapacity, storageRoot);

    std::string reopenedState;
    if (!driveToReadiness(machines, *reopened, reopenedState))
    {
        fail("reopened subsystem did not reach readiness");
        return 1;
    }

    auto reopenedScope = reopenedReadiness.tryAcquireScope(database::engineScopeName);
    if (!reopenedScope)
    {
        fail("reopened scope could not be acquired");
        return 1;
    }

    std::int64_t recoveredCommitted = 0;
    std::int64_t recoveredRolledBack = 0;

    if (!countLabel(*reopenedScope, "committed-row", recoveredCommitted) ||
        !countLabel(*reopenedScope, "rolled-back-row", recoveredRolledBack))
    {
        fail("recovery counts could not be retrieved");
        return 1;
    }

    std::cout << "after reopening: committed-row recovered: "
              << (recoveredCommitted >= 1 ? "yes" : "no") << '\n';
    std::cout << "after reopening: rolled-back-row absent: "
              << (recoveredRolledBack == 0 ? "yes" : "no") << '\n';

    reopened->requestState(moriarty::engine::system::SHUTDOWN);
    while (machines.registeredCount() > 0 && shutdownPasses < readinessPassLimit)
    {
        machines.processOnce();
        ++shutdownPasses;
        std::this_thread::yield();
        std::this_thread::sleep_for(demoPassPause);
    }

    std::cout << '\n';
    std::cout << "Database demonstration complete.\n";
    std::cout << "Run this demonstration a second time to observe recovery of the\n";
    std::cout << "committed rows across an actual process restart.\n";

    return 0;
}

}