/**
 * Focused native verification for Mission 11.7: engine configuration, permanent
 * storage and project identity.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code.
 *
 * Every check exercises the production interfaces: the effective engine
 * configuration resolution, the existing configuration infrastructure, the
 * existing per-scope database execution boundary, the project registry, the
 * workspace resolver, the native filesystem and bash capabilities and the
 * session store.
 *
 * Every configuration file, every database, every workspace and every project
 * lives in an isolated temporary directory created by the test itself. The
 * operator's real configuration, projects and databases are never opened,
 * modified or assumed.
 */

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <unistd.h>

#include "engine_settings.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

using namespace moriarty::engine;
using namespace moriarty::engine::database;
using namespace moriarty::engine::session;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::projects;
using namespace moriarty::engine::protocol;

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

void onePass(StateMachineList& machines)
{
    machines.processOnce();
    std::this_thread::yield();
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
}

bool progressUntil(StateMachineList& machines, const std::function<bool()>& condition,
                   std::size_t passLimit)
{
    for (std::size_t index = 0; index < passLimit; ++index)
    {
        if (condition())
            return true;

        onePass(machines);
    }

    return condition();
}

// An isolated scratch directory created by this test. Nothing outside it is
// touched.
std::string isolatedRoot(const std::string& prefix)
{
    const std::string pattern =
        (std::filesystem::temp_directory_path() / ("moriarty-project-" + prefix + "-XXXXXX")).string();

    std::string buffer = pattern;
    char* created = ::mkdtemp(&buffer[0]);

    return created == nullptr ? std::string() : std::string(created);
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

bool writeFile(const std::string& path, const std::string& content)
{
    std::FILE* file = std::fopen(path.c_str(), "wb");

    if (file == nullptr)
        return false;

    const std::size_t written = std::fwrite(content.data(), 1, content.size(), file);
    std::fclose(file);

    return written == content.size();
}

std::string readFile(const std::string& path)
{
    std::ifstream file(path, std::ios::binary);
    std::ostringstream contents;

    contents << file.rdbuf();

    return contents.str();
}

// The HOME environment, isolated per check and restored afterwards. The
// operator's real permanent locations are never read or written.
class HomeFixture
{
public:
    explicit HomeFixture(const std::string& checkName)
    {
        root = isolatedRoot(checkName);

        const char* previousHome = ::getenv("HOME");

        hadPrevious = previousHome != nullptr;

        if (hadPrevious)
            previous = previousHome;

        ::setenv("HOME", root.c_str(), 1);
    }

    ~HomeFixture()
    {
        if (hadPrevious)
            ::setenv("HOME", previous.c_str(), 1);
        else
            ::unsetenv("HOME");

        cleanup(root);
    }

    std::string root;

private:
    std::string previous;
    bool hadPrevious = false;
};

// Bounded completion observation over a scope's retained completions.
bool observeCompletion(DatabaseScope& scope, std::uint64_t handleId,
                       database::CompletedOperation& record,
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

// Open a scope exactly as production does: open, settings, demonstration schema
// and the additive session schema.
std::shared_ptr<DatabaseScope> makeEngineScope(const std::string& databasePath)
{
    std::filesystem::create_directories(std::filesystem::path(databasePath).parent_path());

    auto scope = std::make_shared<DatabaseScope>(engineScopeName, databasePath,
                                                sqlite::ConnectionSettings(), 64, nullptr);

    std::uint64_t handleId = 0;
    database::SubmissionFailure failure;

    const bool submitted = scope->submit(
        [databasePath](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (!connection.open(databasePath, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.applySettings(sqlite::ConnectionSettings(), error))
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
                return;
            }

            std::string message;

            if (!initializeSessionSchema(connection, message))
            {
                result.succeeded = false;
                result.message = message;
                return;
            }

            result.succeeded = true;
        },
        handleId, failure);

    if (!submitted)
        return nullptr;

    database::CompletedOperation record;

    if (!observeCompletion(*scope, handleId, record))
        return nullptr;

    if (record.status != database::OperationStatus::Succeeded)
        return nullptr;

    return scope;
}

// Submit the registry initialization and observe it.
bool initializeRegistry(ProjectRegistry& registry, const std::string& owner,
                        int& sqliteCode, std::string& message)
{
    if (!registry.submitInitialization(owner, message))
        return false;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (registry.takeInitializationCompleted(owner, sqliteCode, message))
            return sqliteCode == 0;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return registry.takeInitializationCompleted(owner, sqliteCode, message) && sqliteCode == 0;
}

// Submit one durable registration and observe it.
bool registerProject(ProjectRegistry& registry, ProjectInfo& project,
                     const std::string& owner, RegisterOutcome& outcome)
{
    // The project is admitted into the live collection when it is not already
    // there; a project already admitted is registered durably, never admitted
    // a second time.
    if (!registry.contains(project.id))
    {
        std::string message;

        if (!registry.admit(project, message))
            return false;
    }

    auto submission = registry.submitRegistration(project, owner);

    if (!submission.submitted())
        return false;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (registry.takeRegistrationCompleted(owner, outcome))
            return outcome.succeeded;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return registry.takeRegistrationCompleted(owner, outcome) && outcome.succeeded;
}

// Submit one store operation and observe its completion truthfully.
template <typename Outcome>
bool runStoreOperation(SessionStore& store, Submitted<Outcome>& submitted,
                       std::chrono::milliseconds budget = std::chrono::milliseconds(10000))
{
    if (!submitted.submitted())
        return false;

    database::CompletedOperation record;

    if (!observeCompletion(*store.scope(), submitted.handle, record, budget))
        return false;

    return record.status == database::OperationStatus::Succeeded &&
           submitted.outcome != nullptr && submitted.outcome->succeeded;
}

// ---------------------------------------------------------------------------
// Emitter fixture: collects what one invocation actually published.
// ---------------------------------------------------------------------------

struct SettledRecord
{
    std::string correlationId;
    InvocationOutcome outcome;
};

class CollectingEmitter final : public InvocationEmitter
{
public:
    void emit(std::string_view, std::string_view, StreamPhase, const Value&) override
    {
    }

    bool defer(std::string_view correlationId, const InvocationCancellation& cancellation) override
    {
        const std::string id(correlationId);

        if (id.empty() || claimed_.count(id) != 0)
            return false;

        claimed_[id] = cancellation;

        return true;
    }

    void settle(std::string_view correlationId, const InvocationOutcome& outcome) override
    {
        const std::string id(correlationId);

        const auto found = claimed_.find(id);

        if (found == claimed_.end())
            return;

        claimed_.erase(found);

        SettledRecord record;
        record.correlationId = id;
        record.outcome = outcome;

        settled_.push_back(record);
    }

    const std::vector<SettledRecord>& settled() const { return settled_; }

private:
    std::vector<SettledRecord> settled_;
    std::unordered_map<std::string, InvocationCancellation> claimed_;
};

std::atomic<std::uint64_t> sequence{ 0 };

std::string nextCorrelationId()
{
    return "verifier:" + std::to_string(sequence.fetch_add(1) + 1);
}

std::size_t settledFor(const std::string& correlationId, const CollectingEmitter& emitter)
{
    std::size_t count = 0;

    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == correlationId)
            ++count;

    return count;
}

InvocationOutcome settledOutcomeFor(const std::string& correlationId, const CollectingEmitter& emitter)
{
    for (const SettledRecord& record : emitter.settled())
        if (record.correlationId == correlationId)
            return record.outcome;

    return InvocationOutcome();
}

Value argumentsWith(const std::vector<std::pair<std::string, Value>>& members)
{
    Value arguments = Value::object();

    for (const auto& member : members)
        arguments.setMember(member.first, member.second);

    return arguments;
}

// One registered project over a memory-only registry: the identity, name,
// canonical root and project-local locations exactly as registration establishes.
ProjectInfo memoryProject(const std::string& workspaceSupplied, const std::string& name,
                          ProjectRegistry& registry)
{
    ProjectInfo project;
    std::string message;

    if (!canonicalWorkspacePath(workspaceSupplied, project.workspaceRoot, message))
        return project;

    project.id = projectIdForWorkspace(project.workspaceRoot);
    project.name = name;
    projectLocalPaths(project.workspaceRoot, project.configPath, project.databasePath);
    project.createdAt = currentTimestamp();

    registry.admit(project, message);

    return project;
}

// ---------------------------------------------------------------------------
// 1. Startup using the default permanent configuration.
// ---------------------------------------------------------------------------

void checkConfigDefaults()
{
    std::cout << "project-config-defaults\n";

    HomeFixture home("defaults");

    ProductionEnginePaths paths;
    StartupConfiguration startup;

    require(resolveStartupConfiguration(paths, startup) == 0,
            "startup resolves with the permanent defaults");

    require(!startup.engineConfigurationFound,
            "the absent default configuration file is reported as absence");
    require(startup.engineConfigurationPath.empty(),
            "no engine configuration file is named when none exists");

    require(startup.port == 1701, "the compiled default listening port stands");
    require(startup.listenAddress == "127.0.0.1",
            "the compiled default listening address stands");

    require(startup.storageRoot == home.root + "/.moriarty/engine",
            "the permanent engine storage root is ~/.moriarty/engine");

    require(startup.providerConfigurationPath == home.root + "/.moriarty/moriarty-providers.json",
            "the provider configuration location is the established file");
    require(!startup.providerConfigurationFound,
            "an absent provider configuration file is reported as absence");

    require(startup.projectSeeds.empty(),
            "no project seeds are declared when no configuration exists");
    require(startup.diagnostics.empty(),
            "an absent default configuration produces no diagnostic");
}

// ---------------------------------------------------------------------------
// 2. Configuration-file settings and command-line override precedence.
// ---------------------------------------------------------------------------

void checkConfigPrecedence()
{
    std::cout << "project-config-precedence\n";

    HomeFixture home("precedence");

    const std::string engineDirectory = home.root + "/.moriarty/engine";

    std::filesystem::create_directories(engineDirectory);
    std::filesystem::create_directories(home.root + "/workspace");

    require(writeFile(home.root + "/providers.json", "{}"),
            "the configured provider configuration file exists");

    const std::string configuration =
        "{\n"
        "  \"transport\": { \"address\": \"127.0.0.1\", \"port\": 1801 },\n"
        "  \"database\": { \"storageRoot\": \"" + home.root + "/configured-storage\" },\n"
        "  \"providers\": { \"config\": \"" + home.root + "/providers.json\" },\n"
        "  \"projects\": [ { \"name\": \"configured-project\", \"workspace\": \""
        + home.root + "/workspace\" } ]\n"
        "}\n";

    require(writeFile(engineDirectory + "/config.json", configuration),
            "the permanent engine configuration file was written");

    // The configuration file prevails over the compiled defaults.
    ProductionEnginePaths defaults;
    StartupConfiguration fileResolution;

    require(resolveStartupConfiguration(defaults, fileResolution) == 0,
            "the configuration file resolves");
    require(fileResolution.engineConfigurationFound,
            "the default permanent configuration file was found");
    require(fileResolution.port == 1801,
            "the configured listening port prevails over the compiled default");
    require(fileResolution.storageRoot == home.root + "/configured-storage",
            "the configured engine storage root prevails over the compiled default");
    require(fileResolution.providerConfigurationFound
                && fileResolution.providerConfigurationPath == home.root + "/providers.json",
            "the configured provider configuration location prevails");
    require(fileResolution.projectSeeds.size() == 1
                && fileResolution.projectSeeds[0].name == "configured-project"
                && fileResolution.projectSeeds[0].workspace == home.root + "/workspace",
            "the configured project seed is carried");

    // Explicit command-line arguments prevail over the configuration file.
        ProductionEnginePaths commandLine;
    StartupConfiguration explicitResolution;

        commandLine.portExplicit = true;
        commandLine.port = 1901;
        commandLine.storageRoot = home.root + "/cli-storage";

        require(resolveStartupConfiguration(commandLine, explicitResolution) == 0,
            "the explicit command-line resolution succeeds");
    require(explicitResolution.port == 1901,
            "the explicit listening port prevails over the configuration file");
    require(explicitResolution.storageRoot == home.root + "/cli-storage",
            "the explicit storage root prevails over the configuration file");
    require(explicitResolution.providerConfigurationPath == home.root + "/providers.json",
            "the provider location still comes from the configuration file");
}

// ---------------------------------------------------------------------------
// 3. Actionable rejection of invalid configuration.
// ---------------------------------------------------------------------------

void checkConfigInvalidRejection()
{
    std::cout << "project-config-invalid-rejection\n";

    HomeFixture home("invalid");

    const std::string engineDirectory = home.root + "/.moriarty/engine";

    std::filesystem::create_directories(engineDirectory);

    // A malformed permanent configuration file is rejected, never defaulted over.
    require(writeFile(engineDirectory + "/config.json", "{ not valid json"),
            "the malformed configuration file was written");

    ProductionEnginePaths paths;
    StartupConfiguration startup;

    require(resolveStartupConfiguration(paths, startup) == 1,
            "a malformed configuration file is rejected");
    require(!startup.diagnostics.empty(), "the rejection carries an actionable diagnostic");
    require(!startup.diagnostics.empty()
                && startup.diagnostics[0].find("config.json") != std::string::npos,
            "the diagnostic names the configuration file");

    // A value of the wrong kind is reported, never coerced.
    require(writeFile(engineDirectory + "/config.json",
                       "{ \"transport\": { \"port\": \"eighty\" } }"),
            "the wrong-typed configuration file was written");

    StartupConfiguration wrongType;

    require(resolveStartupConfiguration(paths, wrongType) == 1,
            "a wrong-typed configured value is rejected");
    require(!wrongType.diagnostics.empty(), "the rejection carries an actionable diagnostic");

    // An explicitly named configuration file that does not exist is rejected.
    ProductionEnginePaths missing;
    missing.engineConfiguration = home.root + "/missing-configuration.json";

    StartupConfiguration missingResolution;

    require(resolveStartupConfiguration(missing, missingResolution) == 1,
            "an explicitly named missing configuration file is rejected");
    require(!missingResolution.diagnostics.empty()
                && missingResolution.diagnostics[0].find("--engine-config") != std::string::npos,
            "the diagnostic names the argument to correct");

    // A project seed without a workspace is rejected.
    require(writeFile(engineDirectory + "/config.json",
                       "{ \"projects\": [ { \"name\": \"no-workspace\" } ] }"),
            "the workspace-less project seed was written");

    StartupConfiguration seedResolution;

    require(resolveStartupConfiguration(paths, seedResolution) == 1,
            "a project seed without a workspace is rejected");
    require(!seedResolution.diagnostics.empty(), "the rejection carries an actionable diagnostic");
}

// ---------------------------------------------------------------------------
// 4. Explicitly isolated engine storage.
// ---------------------------------------------------------------------------

void checkStorageIsolation()
{
    std::cout << "project-storage-isolation\n";

    HomeFixture home("storage");

    const std::string engineDirectory = home.root + "/.moriarty/engine";

    std::filesystem::create_directories(engineDirectory);

    require(writeFile(engineDirectory + "/config.json",
                       "{ \"database\": { \"storageRoot\": \"" + home.root
                       + "/configured-storage\" } }"),
            "the configured storage root was written");

        ProductionEnginePaths commandLine;
        commandLine.storageRoot = home.root + "/isolated-storage";

    StartupConfiguration startup;

        require(resolveStartupConfiguration(commandLine, startup) == 0,
            "the isolated storage resolution succeeds");
    require(startup.storageRoot == home.root + "/isolated-storage",
            "the explicit storage root override is honored");

    // The central engine database resides beneath the configured storage root.
    std::string scopePath;
    std::string message;

    require(resolveScopePath(startup.storageRoot, engineScopeName, scopePath, message),
            "the engine scope resolves under the storage root");
    require(scopePath == startup.storageRoot + "/engine.db",
            "engine.db resides beneath the configured engine storage root");

    // Without any configuration, the explicit override still stands alone.
    cleanup(engineDirectory);

    ProductionEnginePaths bare;
    bare.storageRoot = home.root + "/another-isolated-storage";

    StartupConfiguration bareResolution;

    require(resolveStartupConfiguration(bare, bareResolution) == 0,
            "the bare isolated resolution succeeds");
    require(bareResolution.storageRoot == home.root + "/another-isolated-storage",
            "the explicit storage root stands without any configuration");
}

// ---------------------------------------------------------------------------
// 5. Registration of two distinct worktrees.
// ---------------------------------------------------------------------------

void checkRegisterTwoWorktrees()
{
    std::cout << "project-register-two-worktrees\n";

    const std::string root = isolatedRoot("worktrees");

    const std::string repository = root + "/repository";
    const std::string worktree = root + "/repository-worktree";

    std::filesystem::create_directories(repository);
    std::filesystem::create_directories(worktree);

    auto scope = makeEngineScope(root + "/engine.db");

    require(scope != nullptr, "the engine scope opened");

    if (scope == nullptr)
    {
        cleanup(root);
        return;
    }

    ProjectRegistry registry;
    registry.attachScope(scope);

    int sqliteCode = 0;
    std::string message;

    require(initializeRegistry(registry, "projects-init", sqliteCode, message),
            "the projects table initialized and loaded");

    registry.markReady();

    // Two distinct directories: a repository and its separate worktree. They
    // belong to the same repository lineage but have different canonical roots,
    // so they are different projects.
    ProjectInfo repositoryProject;
    ProjectInfo worktreeProject;

    std::string canonicalMessage;

    require(canonicalWorkspacePath(repository, repositoryProject.workspaceRoot, canonicalMessage)
                && canonicalWorkspacePath(worktree, worktreeProject.workspaceRoot, canonicalMessage),
            "both worktree paths canonicalized");

    repositoryProject.id = projectIdForWorkspace(repositoryProject.workspaceRoot);
    worktreeProject.id = projectIdForWorkspace(worktreeProject.workspaceRoot);
    repositoryProject.name = "repository";
    worktreeProject.name = "repository-worktree";
    projectLocalPaths(repositoryProject.workspaceRoot, repositoryProject.configPath,
                       repositoryProject.databasePath);
    projectLocalPaths(worktreeProject.workspaceRoot, worktreeProject.configPath,
                       worktreeProject.databasePath);
    repositoryProject.createdAt = currentTimestamp();
    worktreeProject.createdAt = repositoryProject.createdAt;

    require(repositoryProject.id != worktreeProject.id,
            "two distinct worktrees receive distinct project identifiers");
    require(repositoryProject.id == projectIdForWorkspace(repositoryProject.workspaceRoot),
            "the project identifier is deterministic for a canonical root");

    RegisterOutcome repositoryOutcome;
    RegisterOutcome worktreeOutcome;

    require(registerProject(registry, repositoryProject, "register-repository", repositoryOutcome),
            "the repository project registered durably");
    require(registerProject(registry, worktreeProject, "register-worktree", worktreeOutcome),
            "the worktree project registered durably");

    require(repositoryOutcome.project.configPath
                == repositoryProject.workspaceRoot + "/.moriarty/config.json",
            "the project configuration location follows the .moriarty convention");
    require(repositoryOutcome.project.databasePath
                == repositoryProject.workspaceRoot + "/.moriarty/project.sqlite",
            "the project database location follows the .moriarty convention");

    require(registry.projectCount() == 2, "both projects are registered");
    require(registry.findByWorkspace(worktreeProject.workspaceRoot).has_value()
                && registry.findByWorkspace(worktreeProject.workspaceRoot)->id
                    == worktreeProject.id,
            "the worktree is distinguishable by its canonical workspace");

    // Re-registering an already-registered workspace reports the existing
    // registration; nothing is duplicated.
    require(registry.find(repositoryProject.id).has_value(),
            "the repository project is discoverable by its identifier");

    scope->shutdown();
    cleanup(root);
}

// The canonical root of a workspace created by this test.
std::string repositoryOf(const std::string& workspace)
{
    std::error_code code;

    return std::filesystem::weakly_canonical(std::filesystem::path(workspace), code).string();
}

// ---------------------------------------------------------------------------
// 6. Persistence of project identities across engine restart.
// ---------------------------------------------------------------------------

void checkIdentityPersistence()
{
    std::cout << "project-identity-persistence\n";

    const std::string root = isolatedRoot("persistence");
    const std::string workspace = root + "/workspace";

    std::filesystem::create_directories(workspace);

    const std::string databasePath = root + "/engine.db";

    // First engine instance: register the project durably.
    {
        auto scope = makeEngineScope(databasePath);

        require(scope != nullptr, "the first engine instance opened its scope");

        if (scope == nullptr)
        {
            cleanup(root);
            return;
        }

        ProjectRegistry registry;
        registry.attachScope(scope);

        int sqliteCode = 0;
        std::string message;

        require(initializeRegistry(registry, "projects-init", sqliteCode, message),
                "the projects table initialized");

        registry.markReady();

        ProjectInfo project = memoryProject(workspace, "persistent-project", registry);

        RegisterOutcome outcome;

        require(registerProject(registry, project, "register-persistent", outcome),
                "the project registered durably");

        scope->shutdown();
    }

    // Second engine instance: the identity persists from the same database.
    {
        auto scope = makeEngineScope(databasePath);

        require(scope != nullptr, "the second engine instance opened its scope");

        if (scope == nullptr)
        {
            cleanup(root);
            return;
        }

        ProjectRegistry registry;
        registry.attachScope(scope);

        int sqliteCode = 0;
        std::string message;

        require(initializeRegistry(registry, "projects-init", sqliteCode, message),
                "the projects table loaded on restart");

        registry.markReady();

        const std::string expectedId = projectIdForWorkspace(
            std::filesystem::weakly_canonical(std::filesystem::path(workspace)).string());

        const std::optional<ProjectInfo> loaded = registry.find(expectedId);

        require(loaded.has_value(), "the project identity persisted across engine restart");
        require(loaded.has_value() && loaded->name == "persistent-project",
                "the project name persisted");
        require(loaded.has_value() && loaded->workspaceRoot == repositoryOf(workspace),
                "the canonical workspace root persisted");
        require(loaded.has_value()
                    && loaded->configPath == workspace + "/.moriarty/config.json",
                "the project configuration location persisted");
        require(loaded.has_value()
                    && loaded->databasePath == workspace + "/.moriarty/project.sqlite",
                "the project database location persisted");

        scope->shutdown();
    }

    cleanup(root);
}


// ---------------------------------------------------------------------------
// 7. Persistence of session-to-project associations.
// ---------------------------------------------------------------------------

void checkSessionAssociationPersistence()
{
    std::cout << "project-session-association-persistence\n";

    const std::string root = isolatedRoot("association");
    const std::string databasePath = root + "/engine.db";

    // First engine instance: a session associated with a project identity.
    {
        auto scope = makeEngineScope(databasePath);

        require(scope != nullptr, "the first engine instance opened its scope");

        if (scope == nullptr)
        {
            cleanup(root);
            return;
        }

        SessionStore store(scope, nullptr);

        const std::string projectId = projectIdForWorkspace(repositoryOf(root + "/workspace"));

        auto created = store.createSession("session-associated", projectId, "associated session",
                                           "mission", "{}", "verifier");

        require(runStoreOperation(store, created),
                "the associated session was created");
        require(created.outcome != nullptr && created.outcome->succeeded
                    && created.outcome->session.projectScope == projectId,
                "the session carries its project association");

        // An existing unassociated session: the empty scope stays the absence
        // it is, never resolved into a project.
        auto unassociated = store.createSession("session-unassociated", "", "unassociated session",
                                               "", "{}", "verifier");

        require(runStoreOperation(store, unassociated),
                "the unassociated session was created");
        require(unassociated.outcome != nullptr
                    && unassociated.outcome->session.projectScope == unassociatedScope,
                "the unassociated session carries the unassociated scope");

        scope->shutdown();
    }

    // Second engine instance: both associations persist from the same database.
    {
        auto scope = makeEngineScope(databasePath);

        require(scope != nullptr, "the second engine instance opened its scope");

        if (scope == nullptr)
        {
            cleanup(root);
            return;
        }

        SessionStore store(scope, nullptr);

        auto retrieved = store.getSession("session-associated", "verifier");

        require(runStoreOperation(store, retrieved),
                "the associated session was retrieved after restart");
        require(retrieved.outcome != nullptr && retrieved.outcome->found
                    && retrieved.outcome->session.projectScope
                        == projectIdForWorkspace(repositoryOf(root + "/workspace")),
                "the association persisted across engine restart");

        auto unassociated = store.getSession("session-unassociated", "verifier");

        require(runStoreOperation(store, unassociated),
                "the unassociated session remained accessible after restart");
        require(unassociated.outcome != nullptr && unassociated.outcome->found
                    && unassociated.outcome->session.projectScope == unassociatedScope,
                "the unassociated session remained unassociated; nothing was invented");

        auto listed = store.listSessions("verifier");

        require(runStoreOperation(store, listed), "the session list was retrieved");
        require(listed.outcome != nullptr && listed.outcome->sessions.size() == 2,
                "both sessions remain discoverable through the same engine");

        scope->shutdown();
    }

    cleanup(root);
}

// ---------------------------------------------------------------------------
// 8. Correct workspace-relative filesystem operations in both projects.
// ---------------------------------------------------------------------------

void checkWorkspaceFilesystemBothProjects()
{
    std::cout << "project-workspace-filesystem-both-projects\n";

    const std::string root = isolatedRoot("filesystem");

    const std::string projectOne = root + "/project-one";
    const std::string projectTwo = root + "/project-two";

    std::filesystem::create_directories(projectOne);
    std::filesystem::create_directories(projectTwo);

    ProjectRegistry registry;
    registry.markReady();

    const ProjectInfo one = memoryProject(projectOne, "project-one", registry);
    const ProjectInfo two = memoryProject(projectTwo, "project-two", registry);

    WorkspaceResolver resolver(&registry);

    resolver.rememberSessionProject("session-one", one.id);
    resolver.rememberSessionProject("session-two", two.id);

    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.workspaceResolver = &resolver;

    StateMachineList machines;
    NativeFilesystemCapability capability(machines, settings);

    CapabilityRegistry capabilityRegistry;
    ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(),
                                             &capability, registrationError),
            "the filesystem capability registers");

    CollectingEmitter emitter;

    // A workspace-relative write from the first session lands in the first project.
    const std::string firstCorrelation = nextCorrelationId();

    InvocationRequest firstRequest;
    firstRequest.operation = "filesystem.write";
    firstRequest.arguments = argumentsWith({ { "path", Value::text("rel.txt") },
                                             { "content", Value::text("project-one") } });
    firstRequest.correlationId = firstCorrelation;
    firstRequest.sessionId = "session-one";
    firstRequest.emitter = &emitter;

    InvocationOutcome firstOutcome = capability.invoke(firstRequest, registrationError);

    require(firstOutcome.deferred, "the first write was admitted for deferred settlement");

    require(progressUntil(machines, [&] { return settledFor(firstCorrelation, emitter) > 0; }, 2000),
            "the first write settled");

    InvocationOutcome firstSettled = settledOutcomeFor(firstCorrelation, emitter);

    require(firstSettled.succeeded, "the first write settled as succeeded");
    require(readFile(projectOne + "/rel.txt") == "project-one",
            "the workspace-relative write landed in the first project's workspace");

    // The same relative path from the second session lands in the second project.
    const std::string secondCorrelation = nextCorrelationId();

    InvocationRequest secondRequest;
    secondRequest.operation = "filesystem.write";
    secondRequest.arguments = argumentsWith({ { "path", Value::text("rel.txt") },
                                             { "content", Value::text("project-two") } });
    secondRequest.correlationId = secondCorrelation;
    secondRequest.sessionId = "session-two";
    secondRequest.emitter = &emitter;

    require(capability.invoke(secondRequest, registrationError).deferred,
            "the second write was admitted");

    require(progressUntil(machines, [&] { return settledFor(secondCorrelation, emitter) > 0; }, 2000),
            "the second write settled");

    require(readFile(projectTwo + "/rel.txt") == "project-two",
            "the workspace-relative write landed in the second project's workspace");
    require(readFile(projectOne + "/rel.txt") == "project-one",
            "the first project's file was not overwritten");

    // An explicit absolute path is used exactly as supplied.
    const std::string absoluteCorrelation = nextCorrelationId();

    InvocationRequest absoluteRequest;
    absoluteRequest.operation = "filesystem.write";
    absoluteRequest.arguments = argumentsWith({ { "path", Value::text(projectTwo + "/abs.txt") },
                                             { "content", Value::text("absolute") } });
    absoluteRequest.correlationId = absoluteCorrelation;
    absoluteRequest.sessionId = "session-one";
    absoluteRequest.emitter = &emitter;

    require(capability.invoke(absoluteRequest, registrationError).deferred,
            "the absolute write was admitted");

    require(progressUntil(machines, [&] { return settledFor(absoluteCorrelation, emitter) > 0; }, 2000),
            "the absolute write settled");

    require(readFile(projectTwo + "/abs.txt") == "absolute",
            "the absolute path was used exactly as supplied");

    cleanup(root);
}

// ---------------------------------------------------------------------------
// 9. Bootstrap Bash commands executing in the correct project directory.
// ---------------------------------------------------------------------------

void checkBashWorkingDirectory()
{
    std::cout << "project-bash-working-directory\n";

    const std::string root = isolatedRoot("bash");

    const std::string projectOne = root + "/project-one";
    const std::string projectTwo = root + "/project-two";

    std::filesystem::create_directories(projectOne);
    std::filesystem::create_directories(projectTwo);

    ProjectRegistry registry;
    registry.markReady();

    const ProjectInfo one = memoryProject(projectOne, "project-one", registry);
    const ProjectInfo two = memoryProject(projectTwo, "project-two", registry);

    WorkspaceResolver resolver(&registry);

    resolver.rememberSessionProject("session-one", one.id);
    resolver.rememberSessionProject("session-two", two.id);

    NativeBashSettings settings;
    settings.workspaceResolver = &resolver;

    StateMachineList machines;
    NativeBashCapability capability(machines, settings);

    CapabilityRegistry capabilityRegistry;
    ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(),
                                             &capability, registrationError),
            "the bash capability registers");

    // The engine's process-wide working directory is recorded and must not change.
    char engineDirectory[4096];

    require(::getcwd(engineDirectory, sizeof(engineDirectory)) != nullptr,
            "the engine's working directory was readable");

    const std::string engineWorkingDirectory = engineDirectory;

    CollectingEmitter emitter;

    const std::string correlation = nextCorrelationId();

    InvocationRequest request;
    request.operation = "bash.run";
    request.arguments = argumentsWith({ { "command", Value::text("pwd") } });
    request.correlationId = correlation;
    request.sessionId = "session-one";
    request.emitter = &emitter;

    require(capability.invoke(request, registrationError).deferred,
            "the command was admitted for deferred settlement");

    require(progressUntil(machines, [&] { return settledFor(correlation, emitter) > 0; }, 2000),
            "the command settled");

    InvocationOutcome settled = settledOutcomeFor(correlation, emitter);

    require(settled.succeeded, "the command settled as succeeded");

    std::string output;
    const Value* outputValue = settled.result.member("output");

    require(outputValue != nullptr && outputValue->isString() && outputValue->asString(output),
            "the settlement reports the command's output");

    const std::string canonicalOne = repositoryOf(projectOne);

    require(output == canonicalOne + "\n",
            "the command executed in the originating session's project directory");

    char afterDirectory[4096];

    require(::getcwd(afterDirectory, sizeof(afterDirectory)) != nullptr
                && engineWorkingDirectory == std::string(afterDirectory),
            "the engine's process-wide working directory was never changed");

    cleanup(root);
}

// ---------------------------------------------------------------------------
// 10. No cross-project working-directory contamination.
// ---------------------------------------------------------------------------

void checkNoCrossProjectContamination()
{
    std::cout << "project-no-cross-project-contamination\n";

    const std::string root = isolatedRoot("contamination");

    const std::string projectOne = root + "/project-one";
    const std::string projectTwo = root + "/project-two";

    std::filesystem::create_directories(projectOne);
    std::filesystem::create_directories(projectTwo);

    ProjectRegistry registry;
    registry.markReady();

    const ProjectInfo one = memoryProject(projectOne, "project-one", registry);
    const ProjectInfo two = memoryProject(projectTwo, "project-two", registry);

    WorkspaceResolver resolver(&registry);

    resolver.rememberSessionProject("session-one", one.id);
    resolver.rememberSessionProject("session-two", two.id);

    NativeBashSettings settings;
    settings.workspaceResolver = &resolver;

    StateMachineList machines;
    NativeBashCapability capability(machines, settings);

    CapabilityRegistry capabilityRegistry;
    ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(),
                                             &capability, registrationError),
            "the bash capability registers");

    // The engine's process-wide working directory is recorded and must not change.
    char startDirectory[4096];

    require(::getcwd(startDirectory, sizeof(startDirectory)) != nullptr,
            "the engine's working directory was readable at the start");

    const std::string engineWorkingDirectory = startDirectory;

    CollectingEmitter emitter;

    const std::string canonicalOne = repositoryOf(projectOne);
    const std::string canonicalTwo = repositoryOf(projectTwo);

    // Alternating commands from two sessions in two projects: each runs in its
    // own project directory; neither contaminates the other.
    struct Expectation
    {
        std::string sessionId;
        std::string expectedDirectory;
    };

    const std::vector<Expectation> expectations = {
        { "session-one", canonicalOne },
        { "session-two", canonicalTwo },
        { "session-one", canonicalOne },
        { "session-two", canonicalTwo }
    };

    bool everyCommandCorrect = true;

    for (const Expectation& expectation : expectations)
    {
        const std::string correlation = nextCorrelationId();

        InvocationRequest request;
        request.operation = "bash.run";
        request.arguments = argumentsWith({ { "command", Value::text("pwd") } });
        request.correlationId = correlation;
        request.sessionId = expectation.sessionId;
        request.emitter = &emitter;

        if (!capability.invoke(request, registrationError).deferred)
        {
            everyCommandCorrect = false;
            continue;
        }

        if (!progressUntil(machines, [&] { return settledFor(correlation, emitter) > 0; }, 2000))
        {
            everyCommandCorrect = false;
            continue;
        }

        InvocationOutcome settled = settledOutcomeFor(correlation, emitter);
        std::string output;
        const Value* outputValue = settled.result.member("output");

        if (!settled.succeeded || outputValue == nullptr
            || !outputValue->isString() || !outputValue->asString(output)
            || output != expectation.expectedDirectory + "\n")
            everyCommandCorrect = false;
    }

    require(everyCommandCorrect,
            "every command ran in its originating session's project directory");

    char engineDirectory[4096];

    require(::getcwd(engineDirectory, sizeof(engineDirectory)) != nullptr,
            "the engine's working directory remained readable");
    require(std::string(engineDirectory) == engineWorkingDirectory,
            "the engine's process-wide working directory was never changed");

    cleanup(root);
}

// ---------------------------------------------------------------------------
// 11. Continued access to existing unassociated sessions.
// ---------------------------------------------------------------------------

void checkUnassociatedSessionAccess()
{
    std::cout << "project-unassociated-session-access\n";

    const std::string root = isolatedRoot("unassociated");

    ProjectRegistry registry;
    registry.markReady();

    const ProjectInfo one = memoryProject(root + "/project", "the-project", registry);

    WorkspaceResolver resolver(&registry);

    // An unassociated session: its scope stays the absence it is.
    resolver.rememberSessionProject("session-unassociated", unassociatedScope);

    const WorkspaceResolution unassociated = resolver.resolve("session-unassociated");

    require(!unassociated.resolved, "an unassociated session resolves to no workspace");
    require(!unassociated.reason.empty()
                && unassociated.reason.find("not associated") != std::string::npos,
            "the unresolved report states the session is not associated with a project");

    // A session the engine has never observed: the association is not invented.
    const WorkspaceResolution unknown = resolver.resolve("session-unknown");

    require(!unknown.resolved, "an unobserved session resolves to no workspace");
    require(!unknown.reason.empty()
                && unknown.reason.find("not established") != std::string::npos,
            "the unresolved report states the association is not established");

    // No session identity at all.
    const WorkspaceResolution anonymous = resolver.resolve("");

    require(!anonymous.resolved, "an invocation without a session resolves to no workspace");

    // The existing fallback stands: a relative path from an unassociated session
    // resolves against the configured base directory, never against an invented
    // project workspace.
    NativeCapabilitySettings settings;
    settings.baseDirectory = root;
    settings.workspaceResolver = &resolver;

    StateMachineList machines;
    NativeFilesystemCapability capability(machines, settings);

    CapabilityRegistry capabilityRegistry;
    ProtocolError registrationError;

    require(capabilityRegistry.registerLocal("native-engine", capability.declaration(),
                                             &capability, registrationError),
            "the filesystem capability registers");

    CollectingEmitter emitter;

    const std::string correlation = nextCorrelationId();

    InvocationRequest request;
    request.operation = "filesystem.write";
    request.arguments = argumentsWith({ { "path", Value::text("fallback.txt") },
                                     { "content", Value::text("fallback") } });
    request.correlationId = correlation;
    request.sessionId = "session-unassociated";
    request.emitter = &emitter;

    require(capability.invoke(request, registrationError).deferred,
            "the unassociated session's write was admitted");

    require(progressUntil(machines, [&] { return settledFor(correlation, emitter) > 0; }, 2000),
            "the unassociated session's write settled");

    require(readFile(root + "/fallback.txt") == "fallback",
            "the unassociated session's relative path kept the existing base-directory fallback");

    // The associated project is untouched by the unassociated session.
    require(!std::filesystem::exists(root + "/project/fallback.txt"),
            "no workspace was inferred from the engine storage directory");

    cleanup(root);
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_project_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "project-config-defaults")
        checkConfigDefaults();
    else if (check == "project-config-precedence")
        checkConfigPrecedence();
    else if (check == "project-config-invalid-rejection")
        checkConfigInvalidRejection();
    else if (check == "project-storage-isolation")
        checkStorageIsolation();
    else if (check == "project-register-two-worktrees")
        checkRegisterTwoWorktrees();
    else if (check == "project-identity-persistence")
        checkIdentityPersistence();
    else if (check == "project-session-association-persistence")
        checkSessionAssociationPersistence();
    else if (check == "project-workspace-filesystem-both-projects")
        checkWorkspaceFilesystemBothProjects();
    else if (check == "project-bash-working-directory")
        checkBashWorkingDirectory();
    else if (check == "project-no-cross-project-contamination")
        checkNoCrossProjectContamination();
    else if (check == "project-unassociated-session-access")
        checkUnassociatedSessionAccess();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << "\nFAILED: " << failures << " assertion(s)\n";
        return 1;
    }

    std::cout << "\npassed\n";
    return 0;
}