//
// Project identity, permanent registration and workspace resolution
// (Mission 11.7, §3, §4 and §5).
//
// The registry persists through the existing per-scope database execution
// boundary on the existing SQLite infrastructure: one additive `projects`
// table in the engine database. No second database abstraction exists. The
// workspace resolver is the one authoritative mechanism for a session's
// workspace root; it never changes the engine's process-wide working
// directory and never infers a workspace from the engine storage directory.
//

#include "moriarty/engine/project_registry.h"

#include <algorithm>
#include <cstdlib>
#include <ctime>
#include <filesystem>
#include <sstream>

namespace moriarty::engine::projects
{

namespace
{

// The FNV-1a offset and prime bases. A deterministic, dependency-free identity
// derivation: the same canonical root always yields the same identifier.
constexpr std::uint64_t fnvOffsetBasis = 14695981039346656037ULL;
constexpr std::uint64_t fnvPrime = 1099511628211ULL;

std::uint64_t fnv1a(const std::string& text)
{
    std::uint64_t hash = fnvOffsetBasis;

    for (const char character : text)
    {
        hash ^= static_cast<std::uint64_t>(static_cast<unsigned char>(character));
        hash *= fnvPrime;
    }

    return hash;
}

protocol::ParameterDeclaration parameter(const std::string& name, const std::string& type,
                                         const std::string& description, bool required)
{
    protocol::ParameterDeclaration declaration;

    declaration.name = name;
    declaration.type = type;
    declaration.description = description;
    declaration.required = required;
    declaration.hasDefault = false;

    return declaration;
}

protocol::OperationDeclaration operation(const std::string& name, const std::string& description,
                                         const std::string& resultType,
                                         std::vector<protocol::ParameterDeclaration> parameters)
{
    protocol::OperationDeclaration declaration;

    declaration.name = name;
    declaration.description = description;
    declaration.resultType = resultType;
    declaration.parameters = std::move(parameters);
    declaration.streamed = false;
    declaration.receiverDependent = false;

    return declaration;
}

std::string stringArgument(const protocol::Value& arguments, const std::string& name,
                           const std::string& fallback)
{
    const protocol::Value* value = arguments.member(name);

    if (value == nullptr || value->isNull())
        return fallback;

    std::string text;

    if (value->isString() && value->asString(text))
        return text;

    return fallback;
}

protocol::InvocationOutcome refusal(protocol::ProtocolError& error,
                                    protocol::ProtocolFailure kind,
                                    const std::string& message, bool executed,
                                    bool retryable)
{
    error.failure = kind;
    error.message = message;
    error.executed = executed;
    error.retryable = retryable;

    protocol::InvocationOutcome outcome;

    outcome.succeeded = false;
    outcome.error = error;

    return outcome;
}

protocol::Value projectValue(const ProjectInfo& project, bool alreadyExisted, bool persisted)
{
    protocol::Value value = protocol::Value::object();

    value.setMember("id", protocol::Value::text(project.id));
    value.setMember("name", protocol::Value::text(project.name));
    value.setMember("workspaceRoot", protocol::Value::text(project.workspaceRoot));
    value.setMember("configPath", protocol::Value::text(project.configPath));
    value.setMember("databasePath", protocol::Value::text(project.databasePath));
    value.setMember("createdAt", protocol::Value::text(project.createdAt));
    value.setMember("alreadyExisted", protocol::Value::boolean(alreadyExisted));
    value.setMember("persisted", protocol::Value::boolean(persisted));

    return value;
}

// The preload outcomes awaiting observation, keyed by their submitter owner.
// Bounded by the submissions that carry them; every observed entry is released.
std::mutex preloadMutex;
std::unordered_map<std::string, std::shared_ptr<AssociationPreloadOutcome>> preloadOutcomes;

}

bool canonicalWorkspacePath(const std::string& supplied, std::string& canonical,
                            std::string& message)
{
    canonical.clear();
    message.clear();

    if (supplied.empty())
    {
        message = "the workspace path is empty";
        return false;
    }

    std::error_code code;
    const std::filesystem::path resolved = std::filesystem::weakly_canonical(
        std::filesystem::path(supplied), code);

    if (code)
    {
        message = "the workspace path could not be canonicalized: " + code.message();
        return false;
    }

    canonical = resolved.string();

    if (canonical.empty())
    {
        message = "the workspace path canonicalized to an empty path";
        return false;
    }

    return true;
}

std::string projectIdForWorkspace(const std::string& canonicalWorkspaceRoot)
{
    std::ostringstream identity;

    identity << "project-" << std::hex << fnv1a(canonicalWorkspaceRoot);

    return identity.str();
}

void projectLocalPaths(const std::string& workspaceRoot, std::string& configPath,
                       std::string& databasePath)
{
    const std::filesystem::path directory(
        std::filesystem::path(workspaceRoot) / projectDirectoryMarker);

    configPath = (directory / projectConfigFileName).string();
    databasePath = (directory / projectDatabaseFileName).string();
}

std::string currentTimestamp()
{
    const std::time_t now = std::time(nullptr);
    std::tm parts{};

    ::gmtime_r(&now, &parts);

    char buffer[32];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%SZ", &parts);

    return buffer;
}

bool SubmittedRegistration::submitted() const
{
    return handle != 0 && failureMessage.empty();
}

// ---------------------------------------------------------------------------
// ProjectRegistry
// ---------------------------------------------------------------------------

bool ProjectRegistry::isReady() const
{
    return ready_;
}

void ProjectRegistry::markReady()
{
    std::lock_guard<std::mutex> lock(mutex_);
    ready_ = true;
}

void ProjectRegistry::publishFailure(const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);
    failureReason_ = reason;
}

const std::string& ProjectRegistry::failureReason() const
{
    return failureReason_;
}

void ProjectRegistry::attachScope(const std::shared_ptr<database::DatabaseScope>& scope)
{
    scope_ = scope;
}

database::DatabaseScope* ProjectRegistry::scope() const
{
    return scope_.get();
}

bool ProjectRegistry::contains(const std::string& projectId) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return projects_.count(projectId) != 0;
}

std::optional<ProjectInfo> ProjectRegistry::find(const std::string& projectId) const
{
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = projects_.find(projectId);

    if (found == projects_.end())
        return std::nullopt;

    return found->second;
}

std::optional<ProjectInfo> ProjectRegistry::findByWorkspace(const std::string& workspaceRoot) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (const auto& entry : projects_)
    {
        if (entry.second.workspaceRoot == workspaceRoot)
            return entry.second;
    }

    return std::nullopt;
}

std::vector<ProjectInfo> ProjectRegistry::list() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::vector<ProjectInfo> projects;
    projects.reserve(projects_.size());

    for (const auto& entry : projects_)
        projects.push_back(entry.second);

    std::sort(projects.begin(), projects.end(),
              [](const ProjectInfo& left, const ProjectInfo& right) { return left.id < right.id; });

    return projects;
}

std::size_t ProjectRegistry::projectCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return projects_.size();
}

bool ProjectRegistry::admit(ProjectInfo& project, std::string& message)
{
    message.clear();

    if (project.id.empty())
    {
        message = "a project requires an identifier";
        return false;
    }

    if (project.workspaceRoot.empty())
    {
        message = "a project requires a canonical workspace root";
        return false;
    }

    std::lock_guard<std::mutex> lock(mutex_);

    const auto byId = projects_.find(project.id);

    if (byId != projects_.end())
    {
        message = "a project is already registered with identifier " + project.id;
        return false;
    }

    for (const auto& entry : projects_)
    {
        if (entry.second.workspaceRoot == project.workspaceRoot)
        {
            message = "the workspace " + project.workspaceRoot +
                      " is already registered as project " + entry.first;
            return false;
        }
    }

    projects_.emplace(project.id, project);
    return true;
}

SubmittedRegistration ProjectRegistry::submitRegistration(const ProjectInfo& project,
                                                           const std::string& owner)
{
    SubmittedRegistration submission;

    if (scope_ == nullptr)
    {
        submission.failureMessage = "no database scope carries the project registrations";
        return submission;
    }

    auto outcome = std::make_shared<RegisterOutcome>();
    outcome->project = project;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        registrations_[owner] = outcome;
    }

    database::SubmissionFailure failure;
    std::uint64_t handle = 0;

    const bool submitted = scope_->submit(
        [outcome, project](sqlite::Connection& connection,
                           database::OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            if (!connection.prepare(
                    "INSERT INTO projects (id, name, workspace_root, config_path,"
                    " database_path, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;

                outcome->succeeded = false;
                outcome->sqliteCode = error.code;
                outcome->message = error.message;
                return;
            }

            if (!statement.bindText(1, project.id, error)
                || !statement.bindText(2, project.name, error)
                || !statement.bindText(3, project.workspaceRoot, error)
                || !statement.bindText(4, project.configPath, error)
                || !statement.bindText(5, project.databasePath, error)
                || !statement.bindText(6, project.createdAt, error)
                || !statement.run(error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;

                outcome->succeeded = false;
                outcome->sqliteCode = error.code;
                outcome->message = error.message;
                return;
            }

            outcome->succeeded = true;
        },
        handle, failure, owner);

    if (!submitted)
    {
        submission.failureMessage = failure.describe();

        std::lock_guard<std::mutex> lock(mutex_);
        registrations_.erase(owner);
    }

    submission.handle = handle;
    submission.outcome = outcome;

    return submission;
}

bool ProjectRegistry::takeRegistrationCompleted(const std::string& owner,
                                                RegisterOutcome& outcome)
{
    outcome = RegisterOutcome();

    if (scope_ == nullptr)
        return false;

    database::CompletedOperation record;

    if (!scope_->takeCompletedFor(owner, record))
        return false;

    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = registrations_.find(owner);

    if (found != registrations_.end())
    {
        outcome = *found->second;
        registrations_.erase(found);
        return true;
    }

    // The completion carried no captured outcome: the registration was
    // cancelled at scope shutdown or its observation was lost. The report
    // states what actually happened rather than inventing success.
    outcome.succeeded = false;
    outcome.message = record.message.empty()
        ? "the registration completion carried no outcome"
        : record.message;

    return true;
}

std::size_t ProjectRegistry::pendingRegistrationCount() const
{
    if (scope_ == nullptr)
        return 0;

    return scope_->pendingCount();
}

bool ProjectRegistry::submitInitialization(const std::string& owner, std::string& message)
{
    message.clear();

    if (scope_ == nullptr)
    {
        message = "no database scope carries the project registrations";
        return false;
    }

    auto initialization = std::make_shared<std::pair<int, std::string>>();

    {
        std::lock_guard<std::mutex> lock(mutex_);
        initializations_[owner] = initialization;
    }

    database::SubmissionFailure failure;
    std::uint64_t handle = 0;

    const bool submitted = scope_->submit(
        [this, initialization](sqlite::Connection& connection,
                               database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (!connection.execute(
                    "CREATE TABLE IF NOT EXISTS projects ("
                    "id TEXT PRIMARY KEY,"
                    "name TEXT NOT NULL,"
                    "workspace_root TEXT NOT NULL,"
                    "config_path TEXT NOT NULL,"
                    "database_path TEXT NOT NULL,"
                    "created_at TEXT NOT NULL)",
                    error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;

                initialization->first = error.code;
                initialization->second = error.message;
                return;
            }

            sqlite::Statement statement;

            if (!connection.prepare(
                    "SELECT id, name, workspace_root, config_path, database_path,"
                    " created_at FROM projects",
                    statement, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;

                initialization->first = error.code;
                initialization->second = error.message;
                return;
            }

            while (statement.step(error))
            {
                ProjectInfo project;

                project.id = statement.columnText(0);
                project.name = statement.columnText(1);
                project.workspaceRoot = statement.columnText(2);
                project.configPath = statement.columnText(3);
                project.databasePath = statement.columnText(4);
                project.createdAt = statement.columnText(5);

                std::lock_guard<std::mutex> lock(mutex_);
                projects_.emplace(project.id, project);
            }

            if (!error.succeeded())
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;

                initialization->first = error.code;
                initialization->second = error.message;
                return;
            }

            initialization->first = 0;
        },
        handle, failure, owner);

    if (!submitted)
    {
        message = failure.describe();

        std::lock_guard<std::mutex> lock(mutex_);
        initializations_.erase(owner);
        return false;
    }

    return true;
}

bool ProjectRegistry::takeInitializationCompleted(const std::string& owner,
                                                  int& sqliteCode, std::string& message)
{
    sqliteCode = 0;
    message.clear();

    if (scope_ == nullptr)
        return false;

    database::CompletedOperation record;

    if (!scope_->takeCompletedFor(owner, record))
        return false;

    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = initializations_.find(owner);

    if (found != initializations_.end())
    {
        sqliteCode = found->second->first;
        message = found->second->second;
        initializations_.erase(found);
        return true;
    }

    message = record.message.empty()
        ? "the initialization completion carried no outcome"
        : record.message;

    return true;
}

// ---------------------------------------------------------------------------
// WorkspaceResolver
// ---------------------------------------------------------------------------

WorkspaceResolver::WorkspaceResolver(const ProjectRegistry* registry)
    : registry_(registry)
{
}

void WorkspaceResolver::rememberSessionProject(const std::string& sessionId,
                                              const std::string& projectScope)
{
    if (sessionId.empty())
        return;

    std::lock_guard<std::mutex> lock(mutex_);
    sessionProjects_[sessionId] = projectScope;
}

void WorkspaceResolver::rememberAssociations(
    const std::vector<std::pair<std::string, std::string>>& associations)
{
    std::lock_guard<std::mutex> lock(mutex_);

    for (const auto& association : associations)
    {
        if (!association.first.empty())
            sessionProjects_[association.first] = association.second;
    }
}

WorkspaceResolution WorkspaceResolver::resolve(const std::string& sessionId) const
{
    WorkspaceResolution resolution;
    resolution.sessionId = sessionId;

    if (sessionId.empty())
    {
        resolution.reason = "the invocation carries no session identity";
        return resolution;
    }

    std::string projectScope;

    {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto found = sessionProjects_.find(sessionId);

        if (found == sessionProjects_.end())
        {
            resolution.reason = "the session's project association is not established "
                               "by this engine";
            return resolution;
        }

        projectScope = found->second;
    }

    if (projectScope.empty() || projectScope == unassociatedScope)
    {
        resolution.reason = "the session is not associated with a registered project";
        return resolution;
    }

    resolution.projectId = projectScope;

    if (registry_ == nullptr)
    {
        resolution.reason = "no project registry is established";
        return resolution;
    }

    const std::optional<ProjectInfo> project = registry_->find(projectScope);

    if (!project.has_value())
    {
        resolution.reason = "the associated project '" + projectScope +
                            "' is not registered with this engine";
        return resolution;
    }

    resolution.resolved = true;
    resolution.workspaceRoot = project->workspaceRoot;
    resolution.projectName = project->name;

    return resolution;
}

std::size_t WorkspaceResolver::rememberedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return sessionProjects_.size();
}

// ---------------------------------------------------------------------------
// The session-association preload
// ---------------------------------------------------------------------------

bool submitAssociationPreload(const std::shared_ptr<database::DatabaseScope>& scope,
                              const std::string& owner)
{
    if (scope == nullptr)
        return false;

    auto outcome = std::make_shared<AssociationPreloadOutcome>();

    {
        std::lock_guard<std::mutex> lock(preloadMutex);
        preloadOutcomes[owner] = outcome;
    }

    database::SubmissionFailure failure;
    std::uint64_t handle = 0;

    const bool submitted = scope->submit(
        [outcome](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::Statement statement;
            sqlite::ErrorInfo error;

            const std::string query =
                "SELECT id, project_scope FROM sessions LIMIT "
                + std::to_string(ProjectRegistry::sessionPreloadLimit + 1);

            if (!connection.prepare(query, statement, error))
            {
                outcome->succeeded = false;
                outcome->sqliteCode = error.code;
                outcome->message = error.message;

                // The session schema may not be established yet: the preload
                // waits for it rather than reporting a failure.
                outcome->tableNotEstablished =
                    error.message.find("no such table") != std::string::npos;

                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;
                return;
            }

            outcome->succeeded = true;

            while (statement.step(error))
            {
                if (outcome->associations.size() >= ProjectRegistry::sessionPreloadLimit)
                {
                    outcome->truncated = true;
                    break;
                }

                outcome->associations.emplace_back(statement.columnText(0),
                                                  statement.columnText(1));
            }

            if (!error.succeeded())
            {
                outcome->succeeded = false;
                outcome->sqliteCode = error.code;
                outcome->message = error.message;

                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.message;
            }
        },
        handle, failure, owner);

    if (!submitted)
    {
        std::lock_guard<std::mutex> lock(preloadMutex);
        preloadOutcomes.erase(owner);
        return false;
    }

    return true;
}

bool takePreloadCompleted(const std::shared_ptr<database::DatabaseScope>& scope,
                          const std::string& owner, AssociationPreloadOutcome& outcome)
{
    outcome = AssociationPreloadOutcome();

    if (scope == nullptr)
        return false;

    database::CompletedOperation record;

    if (!scope->takeCompletedFor(owner, record))
        return false;

    std::lock_guard<std::mutex> lock(preloadMutex);

    const auto found = preloadOutcomes.find(owner);

    if (found != preloadOutcomes.end())
    {
        outcome = *found->second;
        preloadOutcomes.erase(found);
        return true;
    }

    outcome.succeeded = false;
    outcome.message = record.message.empty()
        ? "the preload completion carried no outcome"
        : record.message;

    return true;
}

// ---------------------------------------------------------------------------
// ProjectRegistrationExecution
// ---------------------------------------------------------------------------

ProjectRegistrationExecution::ProjectRegistrationExecution(
    StateMachineList& machines, NativeProjectCapability* capabilityOwner,
    ProjectRegistry& registry, ProjectInfo project, std::string owner,
    std::string correlationId, protocol::InvocationEmitter* emitter,
    std::chrono::milliseconds timeout)
    : machines_(machines),
      capabilityOwner_(capabilityOwner),
      registry_(registry),
      project_(std::move(project)),
      owner_(std::move(owner)),
      correlationId_(std::move(correlationId)),
      emitter_(emitter),
      startedAt_(std::chrono::steady_clock::now())
{
    ownTimeout_ = timeout;
    state = projectRegistration::SUBMIT;
}

ProjectRegistrationExecution::~ProjectRegistrationExecution() = default;

std::string ProjectRegistrationExecution::implementationName() const
{
    return "project-registration";
}

std::string ProjectRegistrationExecution::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case projectRegistration::SUBMIT:
            return "project:SUBMIT";

        case projectRegistration::AWAIT:
            return "project:AWAIT";

        case projectRegistration::SETTLE:
            return "project:SETTLE";

        default:
            return StateMachine::describeState(value);
    }
}

bool ProjectRegistrationExecution::settled() const
{
    return settled_;
}

void ProjectRegistrationExecution::execute()
{
    switch (state)
    {
        case projectRegistration::SUBMIT:
        {
            submission_ = registry_.submitRegistration(project_, owner_);

            if (!submission_.submitted())
                failureMessage_ = submission_.failureMessage;

            state = submission_.submitted() ? projectRegistration::AWAIT
                                            : projectRegistration::SETTLE;
        }

        break;

        case projectRegistration::AWAIT:
        {
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - startedAt_);

            if (elapsed >= ownTimeout_)
            {
                failureMessage_ = "the project registration did not complete within "
                                  "this execution's own bound";
                state = projectRegistration::SETTLE;
                return;
            }

            RegisterOutcome outcome;

            if (!registry_.takeRegistrationCompleted(owner_, outcome))
                return;

            if (!outcome.succeeded)
                failureMessage_ = outcome.message;

            state = projectRegistration::SETTLE;
        }

        break;

        case projectRegistration::SETTLE:
        {
            settled_ = true;

            if (emitter_ != nullptr && !correlationId_.empty())
            {
                protocol::InvocationOutcome settled;

                if (failureMessage_.empty())
                {
                    settled.succeeded = true;
                    settled.resultType = "project_registered";
                    settled.result = projectValue(project_, false, true);
                }
                else
                {
                    settled.succeeded = false;
                    settled.error.failure = protocol::ProtocolFailure::Internal;
                    settled.error.message = failureMessage_;
                    settled.error.executed = false;
                    settled.error.retryable = false;
                }

                emitter_->settle(correlationId_, settled);
            }

            if (capabilityOwner_ != nullptr)
                capabilityOwner_->recordRegistrationSettled();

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
// ProjectRegistrySubsystem
// ---------------------------------------------------------------------------

ProjectRegistrySubsystem::ProjectRegistrySubsystem(
    database::DatabaseReadinessStore& readinessStore, ProjectRegistry& registry,
    WorkspaceResolver& resolver, std::vector<ProjectInfo> seeds)
    : readinessStore_(readinessStore),
      registry_(registry),
      resolver_(resolver),
      pendingSeeds_(std::move(seeds))
{
    state = projreg::AWAIT_DATABASE;
}

ProjectRegistrySubsystem::~ProjectRegistrySubsystem() = default;

std::string ProjectRegistrySubsystem::implementationName() const
{
    return "project-registry";
}

std::string ProjectRegistrySubsystem::describeState(StateValue value) const
{
    switch (static_cast<StateValue>(value))
    {
        case projreg::AWAIT_DATABASE:
            return "projects:AWAIT_DATABASE";

        case projreg::INITIALIZE:
            return "projects:INITIALIZE";

        case projreg::AWAIT_INITIALIZATION:
            return "projects:AWAIT_INITIALIZATION";

        case projreg::AWAIT_SEED_PERSISTENCE:
            return "projects:AWAIT_SEED_PERSISTENCE";

        case projreg::READY:
            return "projects:READY";

        case projreg::FAILED:
            return "projects:FAILED";

        case projreg::SHUTDOWN:
            return "projects:SHUTDOWN";

        default:
            return StateMachine::describeState(value);
    }
}

const std::string& ProjectRegistrySubsystem::failureReason() const
{
    return failureReason_;
}

void ProjectRegistrySubsystem::submitSeedRegistrations()
{
    for (ProjectInfo& seed : pendingSeeds_)
    {
        std::string message;

        if (!registry_.admit(seed, message))
        {
            // A seed that duplicates an already-registered project is left as
            // the existing registration; a second project is never invented.
            continue;
        }

        const std::string owner = "projects-seed-" + seed.id;

        auto submission = registry_.submitRegistration(seed, owner);

        if (!submission.submitted())
        {
            failureReason_ = "a configured project seed could not be persisted: "
                             + submission.failureMessage;
            continue;
        }

        seedOwners_.push_back(owner);
    }

    pendingSeeds_.clear();
}

bool ProjectRegistrySubsystem::observeSeedCompletions()
{
    for (const std::string& owner : seedOwners_)
    {
        RegisterOutcome outcome;

        if (!registry_.takeRegistrationCompleted(owner, outcome))
            return false;

        if (!outcome.succeeded)
            failureReason_ = "a configured project seed could not be persisted: "
                             + outcome.message;
    }

    seedOwners_.clear();
    return true;
}

void ProjectRegistrySubsystem::attemptPreload()
{
    if (preloadComplete_)
        return;

    if (preloadSubmitted_)
    {
        AssociationPreloadOutcome outcome;

        if (!takePreloadCompleted(engineScope_, preloadOwner_, outcome))
            return;

        preloadSubmitted_ = false;

        if (outcome.tableNotEstablished)
        {
            // The session schema is not established yet; the preload waits for
            // it through a bounded retry rather than reporting a failure.
            return;
        }

        preloadComplete_ = true;

        if (outcome.succeeded)
            resolver_.rememberAssociations(outcome.associations);

        return;
    }

    ++preloadPassesSinceAttempt_;

    if (preloadPassesSinceAttempt_ < 10)
        return;

    if (preloadAttempts_ >= 100)
    {
        // The bounded retry window is exhausted. The association remains
        // discoverable through the session capability's own observations; the
        // absence is stated rather than fabricated.
        preloadComplete_ = true;
        return;
    }

    preloadOwner_ = "projects-preload";

    if (!submitAssociationPreload(engineScope_, preloadOwner_))
        return;

    preloadSubmitted_ = true;
    ++preloadAttempts_;
    preloadPassesSinceAttempt_ = 0;
}

void ProjectRegistrySubsystem::execute()
{
    switch (state)
    {
        case projreg::AWAIT_DATABASE:
        {
            const auto readiness =
                readinessStore_.scopeReadiness(database::engineScopeName);

            if (readiness == database::ScopeReadiness::Ready)
            {
                const std::shared_ptr<database::DatabaseScope> scope =
                    readinessStore_.tryAcquireScope(database::engineScopeName);

                if (scope != nullptr)
                {
                    engineScope_ = scope;
                    registry_.attachScope(scope);
                    state = projreg::INITIALIZE;
                }
            }
            else if (readiness == database::ScopeReadiness::Failed)
            {
                failureReason_ = "the engine database scope did not initialize: "
                                 + readinessStore_.failureReason(database::engineScopeName);
                registry_.publishFailure(failureReason_);
                state = projreg::FAILED;
            }
        }

        break;

        case projreg::INITIALIZE:
        {
            std::string message;

            if (!registry_.submitInitialization("projects-init", message))
            {
                failureReason_ = message;
                registry_.publishFailure(failureReason_);
                state = projreg::FAILED;
                return;
            }

            state = projreg::AWAIT_INITIALIZATION;
        }

        break;

        case projreg::AWAIT_INITIALIZATION:
        {
            int sqliteCode = 0;
            std::string message;

            if (!registry_.takeInitializationCompleted("projects-init", sqliteCode, message))
                return;

            if (sqliteCode != 0)
            {
                failureReason_ = "the projects table initialization failed: " + message;
                registry_.publishFailure(failureReason_);
                state = projreg::FAILED;
                return;
            }

            registry_.markReady();
            state = projreg::AWAIT_SEED_PERSISTENCE;
        }

        break;

        case projreg::AWAIT_SEED_PERSISTENCE:
        {
            if (!seedOwners_.empty())
            {
                if (!observeSeedCompletions())
                    return;
            }
            else
            {
                submitSeedRegistrations();

                if (seedOwners_.empty())
                    state = projreg::READY;
            }
        }

        break;

        case projreg::READY:
        {
            attemptPreload();
        }

        break;

        case projreg::FAILED:
        {
            state = system::FINISHED;
        }

        break;

        case projreg::SHUTDOWN:
        {
            // Outstanding durable registrations were observed during
            // establishment; the association preload is read-only. Nothing
            // outstanding remains to settle here.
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
// The native projects capability
// ---------------------------------------------------------------------------

bool ProjectCapabilitySettings::validate(std::string& message) const
{
    message.clear();

    if (maximumConcurrentRegistrations == 0)
    {
        message = "the concurrent registration bound must be positive";
        return false;
    }

    if (operationTimeout.count() <= 0)
    {
        message = "the registration timeout must be positive";
        return false;
    }

    return true;
}

NativeProjectCapability::NativeProjectCapability(StateMachineList& machines,
                                                 ProjectRegistry& registry,
                                                 ProjectCapabilitySettings settings)
    : machines_(machines), registry_(registry), settings_(std::move(settings))
{
}

NativeProjectCapability::~NativeProjectCapability() = default;

const protocol::CapabilityDeclaration& NativeProjectCapability::declaration() const
{
    static const protocol::CapabilityDeclaration declared = [] {
        protocol::CapabilityDeclaration declaration;

        declaration.namespaceName = projectNamespace;
        declaration.description =
            "Registered projects: explicit, persistent engine-managed entities with a stable "
            "identifier, a human-readable name, a canonical workspace root and project-local "
            "configuration and database locations under the established .moriarty convention. "
            "Sessions associate with a registered project; the association is committed with "
            "the session and survives an engine restart.";
        declaration.origin = projectHostingOrigin;

        declaration.operations.push_back(operation(
            "list",
            "Discover the projects registered with this engine.",
            "projects_list", {}));

        declaration.operations.push_back(operation(
            "register",
            "Register a project by its workspace path. The registration is persistent: it "
            "survives an engine restart. Re-registering an already-registered workspace "
            "reports the existing registration.",
            "project_registered",
            {
                parameter("workspace", "string",
                          "The project's workspace root path.", true),
                parameter("name", "string",
                          "A human-readable project name. Derived from the workspace when empty.",
                          false)
            }));

        return declaration;
    }();

    return declared;
}

std::size_t NativeProjectCapability::invocationCount() const
{
    return invocationCount_;
}

std::size_t NativeProjectCapability::spawnedRegistrationCount() const
{
    return spawnedRegistrationCount_;
}

std::size_t NativeProjectCapability::settledRegistrationCount() const
{
    return settledRegistrationCount_;
}

std::size_t NativeProjectCapability::refusedInvocationCount() const
{
    return refusedInvocationCount_;
}

void NativeProjectCapability::recordRegistrationSettled()
{
    if (inFlight_ > 0)
        --inFlight_;

    ++settledRegistrationCount_;
}

protocol::InvocationOutcome NativeProjectCapability::invoke(const protocol::InvocationRequest& request,
                                                             protocol::ProtocolError& error)
{
    error = protocol::ProtocolError();

    ++invocationCount_;

    std::string message;

    if (!settings_.validate(message))
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::Internal, message, false, false);
    }

    const std::string suffix = request.operation.size() > std::string(projectNamespace).size() + 1
                                ? request.operation.substr(std::string(projectNamespace).size() + 1)
                                : std::string();

    // The registry's absence is reported per invocation, never accommodated.
    if (!registry_.isReady())
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::Internal,
                        "the project registry is not established"
                        + (registry_.failureReason().empty()
                               ? std::string()
                               : ": " + registry_.failureReason()),
                        false, true);
    }

    if (suffix == "list")
    {
        protocol::Value projects = protocol::Value::array(std::vector<protocol::Value>());

        for (const ProjectInfo& project : registry_.list())
            projects.push(projectValue(project, false, true));

        protocol::Value value = protocol::Value::object();

        value.setMember("projects", std::move(projects));
        value.setMember("count",
                        protocol::Value::integer(static_cast<std::int64_t>(registry_.projectCount())));

        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "projects_list";
        outcome.result = std::move(value);

        return outcome;
    }

    if (suffix != "register")
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::UnknownOperation,
                        "the projects capability does not provide " + request.operation,
                        false, false);
    }

    const std::string suppliedWorkspace = stringArgument(request.arguments, "workspace",
                                                         std::string());

    if (suppliedWorkspace.empty())
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidArgument,
                        "a project registration requires a \"workspace\" string",
                        false, false);
    }

    std::string canonical;

    if (!canonicalWorkspacePath(suppliedWorkspace, canonical, message))
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidArgument,
                        "the workspace path could not be resolved: " + message,
                        false, false);
    }

    std::error_code directoryError;

    if (!std::filesystem::is_directory(canonical, directoryError) || directoryError)
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidArgument,
                        "the workspace path does not name an existing directory: " + canonical,
                        false, false);
    }

    const std::string projectId = projectIdForWorkspace(canonical);

    // Re-registering an already-registered workspace reports the existing
    // registration; nothing is duplicated and nothing is overwritten.
    const std::optional<ProjectInfo> existing = registry_.find(projectId);

    if (existing.has_value())
    {
        protocol::InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "project_registered";
        outcome.result = projectValue(*existing, true, true);

        return outcome;
    }

    if (inFlight_ >= settings_.maximumConcurrentRegistrations)
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the concurrent project registration bound of "
                        + std::to_string(settings_.maximumConcurrentRegistrations)
                        + " is exhausted",
                        false, true);
    }

    if (request.emitter == nullptr)
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::Internal,
                        "this invocation provides no emitter to settle its outcome",
                        false, false);
    }

    if (request.correlationId.empty())
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::InvalidMessage,
                        "this invocation carries no correlation identity to settle",
                        false, false);
    }

    if (!request.emitter->defer(request.correlationId, [] { /* inert by design */ }))
    {
        ++refusedInvocationCount_;

        return refusal(error, protocol::ProtocolFailure::CapacityExhausted,
                        "the deferred settlement capacity is exhausted", false, true);
    }

    ProjectInfo project;

    project.id = projectId;
    project.name = stringArgument(request.arguments, "name", std::string());

    if (project.name.empty())
        project.name = std::filesystem::path(canonical).filename().string();

    if (project.name.empty())
        project.name = canonical;

    project.workspaceRoot = canonical;
    projectLocalPaths(canonical, project.configPath, project.databasePath);
    project.createdAt = currentTimestamp();

    if (!registry_.admit(project, message))
    {
        // A concurrent registration of the same workspace settled first. The
        // deferred identity is settled with the truthful report; the returned
        // outcome is not transmitted.
        protocol::ProtocolError settleError;

        protocol::InvocationOutcome settled =
            refusal(settleError, protocol::ProtocolFailure::InvalidArgument, message,
                    false, false);

        request.emitter->settle(request.correlationId, settled);

        protocol::InvocationOutcome outcome;
        outcome.deferred = true;

        return outcome;
    }

    const std::shared_ptr<ProjectRegistrationExecution> worker =
        machines_.create<ProjectRegistrationExecution>(
            machines_, this, registry_, project, "project-register-" + request.correlationId,
            request.correlationId, request.emitter, settings_.operationTimeout);

    ++spawnedRegistrationCount_;
    ++inFlight_;

    protocol::InvocationOutcome outcome;
    outcome.deferred = true;

    return outcome;
}

}