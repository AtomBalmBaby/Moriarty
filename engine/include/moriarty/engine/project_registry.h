#ifndef MORIARTY_ENGINE_PROJECT_REGISTRY_H
#define MORIARTY_ENGINE_PROJECT_REGISTRY_H

//
// Project identity, permanent registration and workspace resolution
// (Mission 11.7, §3, §4 and §5).
//
// A project is an explicit, persistent engine-managed entity:
//
//  - A stable project identifier derived from its canonical workspace root.
//    Two separate Git worktrees have different canonical roots, so they are
//    different projects even when they belong to the same repository.
//  - A human-readable name.
//  - A canonical workspace root.
//  - A project configuration location: <workspace>/.moriarty/config.json.
//  - A project database location:    <workspace>/.moriarty/project.sqlite.
//
// The registry is the single authority for project identity. Its persisted
// form is the existing engine database (engine.db beneath the configured
// engine storage root) through the existing per-scope database execution
// boundary: one additive `projects` table on the existing SQLite
// infrastructure. No second database abstraction and no second configuration
// authority exists. Legacy project databases are never overwritten: the
// registry records the project-local locations and leaves any existing file
// untouched.
//
// Project identity never depends on the engine process's working directory,
// its listening port, or any connected VS Code instance.
//
// Session association: every newly created development session may be
// explicitly associated with a registered project through its persisted
// project scope. The association survives an engine restart and a browser
// reconnect because it is committed with the session. Existing unassociated
// sessions remain accessible without an invented association, and an existing
// session is never silently reassigned to another project.
//
// Workspace resolution: WorkspaceResolver is the one authoritative mechanism
// obtaining a session's workspace root from its project identity. Native
// filesystem and bootstrap Bash execution use it to resolve workspace-relative
// paths and command working directories. Absolute paths remain exactly as
// supplied; the engine's process-wide working directory is never changed.
//

#include <chrono>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "moriarty/engine/database.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

namespace moriarty::engine::projects
{

// The capability identity. Hierarchical, not a flat function name.
constexpr const char* projectNamespace = "projects";

// Reporting information only, shared vocabulary with the other native
// capabilities. Not part of the functional contract.
constexpr const char* projectHostingOrigin = "native-engine-c++";

// The established project-local convention.
constexpr const char* projectDirectoryMarker = ".moriarty";
constexpr const char* projectConfigFileName = "config.json";
constexpr const char* projectDatabaseFileName = "project.sqlite";

// The scope value an unassociated session carries. It is reported as absence
// of a project association, never resolved into one.
constexpr const char* unassociatedScope = "default";

// One registered project as the engine holds it.
struct ProjectInfo
{
    std::string id;
    std::string name;
    std::string workspaceRoot;
    std::string configPath;
    std::string databasePath;
    std::string createdAt;
};

// Canonicalize a supplied workspace path. The canonical root is the identity
// basis: symlinks resolve, so the same directory reached differently is one
// project, and different directories are different projects.
bool canonicalWorkspacePath(const std::string& supplied, std::string& canonical,
                            std::string& message);

// The stable project identifier for a canonical workspace root. Deterministic
// across restarts and engine versions; distinct canonical roots yield distinct
// identifiers.
std::string projectIdForWorkspace(const std::string& canonicalWorkspaceRoot);

// The project-local configuration and database locations under the
// established .moriarty convention.
void projectLocalPaths(const std::string& workspaceRoot, std::string& configPath,
                       std::string& databasePath);

// The current UTC timestamp in the engine's record vocabulary form.
std::string currentTimestamp();

// The outcome of one durable project registration.
struct RegisterOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;
    ProjectInfo project;
    bool alreadyExisted = false;
};

// One submitted durable registration. Submission never blocks; the outcome is
// filled on the scope's worker thread and observed by its submitter.
struct SubmittedRegistration
{
    std::uint64_t handle = 0;
    std::shared_ptr<RegisterOutcome> outcome;
    std::string failureMessage;

    bool submitted() const;
};

// ---------------------------------------------------------------------------
// The project registry: the single authority for project identity.
// ---------------------------------------------------------------------------
//
// The in-memory collection is the live authority; the engine database is its
// persisted form. Reads are synchronous and bounded; durable writes run on the
// scope's own worker thread and are observed, never called back.
//
class ProjectRegistry
{
public:
    ProjectRegistry() = default;

    ProjectRegistry(const ProjectRegistry&) = delete;
    ProjectRegistry& operator=(const ProjectRegistry&) = delete;

    // Lifecycle publication, exactly like the other readiness surfaces.
    bool isReady() const;
    void markReady();
    void publishFailure(const std::string& reason);
    const std::string& failureReason() const;

    // The scope whose execution boundary carries the durable registrations.
    // Fixed at establishment and read afterwards.
    void attachScope(const std::shared_ptr<database::DatabaseScope>& scope);
    database::DatabaseScope* scope() const;

    bool contains(const std::string& projectId) const;
    std::optional<ProjectInfo> find(const std::string& projectId) const;
    std::optional<ProjectInfo> findByWorkspace(const std::string& workspaceRoot) const;
    std::vector<ProjectInfo> list() const;
    std::size_t projectCount() const;

    // Admit one project into the live collection. Reports what is wrong rather
    // than accommodating a duplicate or a conflict. The caller owns the
    // identifier, name, paths and timestamp.
    bool admit(ProjectInfo& project, std::string& message);

    // Submit one durable registration through the existing scope boundary.
    SubmittedRegistration submitRegistration(const ProjectInfo& project,
                                             const std::string& owner);

    // Observe one registration completion addressed to its submitter. The
    // scan is bounded and never blocks.
    bool takeRegistrationCompleted(const std::string& owner, RegisterOutcome& outcome);

    // Outstanding durable registrations not yet observed.
    std::size_t pendingRegistrationCount() const;

    // Submit the additive projects table initialization and the persisted load
    // through the existing scope boundary. Reports why submission was refused.
    bool submitInitialization(const std::string& owner, std::string& message);

    // Observe the initialization completion.
    bool takeInitializationCompleted(const std::string& owner, int& sqliteCode,
                                     std::string& message);

    // The association preload is bounded; it never fabricates an association.
    static constexpr std::size_t sessionPreloadLimit = 4096;

private:
    mutable std::mutex mutex_;
    std::unordered_map<std::string, ProjectInfo> projects_;
    std::unordered_map<std::string, std::shared_ptr<RegisterOutcome>> registrations_;
    std::unordered_map<std::string, std::shared_ptr<std::pair<int, std::string>>> initializations_;
    bool ready_ = false;
    std::string failureReason_;
    std::shared_ptr<database::DatabaseScope> scope_;
};

// ---------------------------------------------------------------------------
// Workspace resolution: the one authoritative mechanism.
// ---------------------------------------------------------------------------

// The resolved workspace of one session, or the truthful report of why it is
// not resolved.
struct WorkspaceResolution
{
    bool resolved = false;

    std::string sessionId;

    // The project identifier the session's persisted scope names. Empty when
    // the session carries no association.
    std::string projectId;

    // The project's canonical workspace root. Meaningful only when resolved.
    std::string workspaceRoot;

    // The project's human-readable name. Meaningful only when resolved.
    std::string projectName;

    // Why the workspace is not resolved, in words a consumer can report.
    std::string reason;
};

class WorkspaceResolver
{
public:
    explicit WorkspaceResolver(const ProjectRegistry* registry);

    WorkspaceResolver(const WorkspaceResolver&) = delete;
    WorkspaceResolver& operator=(const WorkspaceResolver&) = delete;

    // Record one session's persisted project association. Fed by the session
    // capability when it creates or reads a session, and by the association
    // preload across an engine restart. An unassociated scope is recorded as
    // the absence it is, never resolved into a project.
    void rememberSessionProject(const std::string& sessionId,
                                const std::string& projectScope);

    // Feed a batch of associations observed from the durable session table.
    void rememberAssociations(const std::vector<std::pair<std::string, std::string>>& associations);

    // Resolve one session's workspace root through its project identity.
    WorkspaceResolution resolve(const std::string& sessionId) const;

    std::size_t rememberedCount() const;

private:
    const ProjectRegistry* registry_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, std::string> sessionProjects_;
};

// The outcome of the session-association preload.
struct AssociationPreloadOutcome
{
    bool succeeded = false;
    int sqliteCode = 0;
    std::string message;

    // Whether the sessions table did not exist yet: the association preload
    // waits for the session schema rather than reporting a failure.
    bool tableNotEstablished = false;

    std::vector<std::pair<std::string, std::string>> associations;
    bool truncated = false;
};

// Submit the session-association preload through the existing scope boundary.
bool submitAssociationPreload(const std::shared_ptr<database::DatabaseScope>& scope,
                              const std::string& owner);

// Observe the preload completion addressed to its submitter.
bool takePreloadCompleted(const std::shared_ptr<database::DatabaseScope>& scope,
                          const std::string& owner, AssociationPreloadOutcome& outcome);

// ---------------------------------------------------------------------------
// One durable project registration as an independent state machine.
// ---------------------------------------------------------------------------

class NativeProjectCapability;

namespace projectRegistration
{

enum State : StateValue
{
    // Submit the durable registration through the existing scope boundary.
    SUBMIT = 0x0100,

    // Observe its completion. Returns promptly while waiting.
    AWAIT = 0x0101,

    // Account for the known outcome, report it and release owned resources.
    SETTLE = 0x0102
};

}

class ProjectRegistrationExecution final : public StateMachine
{
public:
    ProjectRegistrationExecution(StateMachineList& machines,
                                 NativeProjectCapability* capabilityOwner,
                                 ProjectRegistry& registry,
                                 ProjectInfo project,
                                 std::string owner,
                                 std::string correlationId,
                                 protocol::InvocationEmitter* emitter,
                                 std::chrono::milliseconds timeout);

    ~ProjectRegistrationExecution() override;

    ProjectRegistrationExecution(const ProjectRegistrationExecution&) = delete;
    ProjectRegistrationExecution& operator=(const ProjectRegistrationExecution&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    bool settled() const;

protected:
    void execute() override;

private:
    StateMachineList& machines_;
    NativeProjectCapability* capabilityOwner_;
    ProjectRegistry& registry_;
    ProjectInfo project_;
    std::string owner_;
    std::string correlationId_;
    protocol::InvocationEmitter* emitter_;

    SubmittedRegistration submission_;
    std::string failureMessage_;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::milliseconds ownTimeout_{ 30000 };

    bool settled_ = false;
};

// ---------------------------------------------------------------------------
// The project registry subsystem: establishes the registry and the workspace
// resolution as ordinary independently registered state machines.
// ---------------------------------------------------------------------------

namespace projreg
{

enum State : StateValue
{
    // Observe the engine scope's readiness locally. No dependency manager.
    AWAIT_DATABASE = 0x0100,

    // Submit the additive projects table initialization and the persisted load.
    INITIALIZE = 0x0101,

    // Observe the initialization completion. Returns promptly while waiting.
    AWAIT_INITIALIZATION = 0x0102,

    // Register the configuration-declared project seeds and observe their
    // durable persistence.
    AWAIT_SEED_PERSISTENCE = 0x0103,

    // Operational. The registry is ready; the association preload is observed
    // and retried while the session schema is not yet established.
    READY = 0x0104,

    // Report the establishment failure and settle.
    FAILED = 0x0105,

    // Settle outstanding obligations, then finish.
    SHUTDOWN = 0x0106
};

}

class ProjectRegistrySubsystem final : public StateMachine
{
public:
    ProjectRegistrySubsystem(database::DatabaseReadinessStore& readinessStore,
                             ProjectRegistry& registry,
                             WorkspaceResolver& resolver,
                             std::vector<ProjectInfo> seeds);

    ~ProjectRegistrySubsystem() override;

    ProjectRegistrySubsystem(const ProjectRegistrySubsystem&) = delete;
    ProjectRegistrySubsystem& operator=(const ProjectRegistrySubsystem&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    const std::string& failureReason() const;

protected:
    void execute() override;

private:
    void submitSeedRegistrations();
    bool observeSeedCompletions();
    void attemptPreload();

    database::DatabaseReadinessStore& readinessStore_;
    ProjectRegistry& registry_;
    WorkspaceResolver& resolver_;

    std::vector<ProjectInfo> pendingSeeds_;
    std::vector<std::string> seedOwners_;
    std::shared_ptr<database::DatabaseScope> engineScope_;

    std::string preloadOwner_;
    bool preloadSubmitted_ = false;
    bool preloadComplete_ = false;
    std::size_t preloadAttempts_ = 0;
    std::size_t preloadPassesSinceAttempt_ = 0;

    std::string failureReason_;
};

// ---------------------------------------------------------------------------
// The native projects capability: registered projects through the existing
// universal capability contract.
// ---------------------------------------------------------------------------

struct ProjectCapabilitySettings
{
    // Bounded number of simultaneously running durable registrations.
    std::size_t maximumConcurrentRegistrations = 8;

    // The registration execution's own timeout.
    std::chrono::milliseconds operationTimeout{ 30000 };

    bool validate(std::string& message) const;
};

class NativeProjectCapability final : public protocol::CapabilityImplementation
{
public:
    NativeProjectCapability(StateMachineList& machines, ProjectRegistry& registry,
                            ProjectCapabilitySettings settings);

    ~NativeProjectCapability() override;

    NativeProjectCapability(const NativeProjectCapability&) = delete;
    NativeProjectCapability& operator=(const NativeProjectCapability&) = delete;

    const protocol::CapabilityDeclaration& declaration() const override;

    protocol::InvocationOutcome invoke(const protocol::InvocationRequest& request,
                                       protocol::ProtocolError& error) override;

    std::size_t invocationCount() const;
    std::size_t spawnedRegistrationCount() const;
    std::size_t settledRegistrationCount() const;
    std::size_t refusedInvocationCount() const;

    // Called by one of its own registrations when it settles.
    void recordRegistrationSettled();

private:
    StateMachineList& machines_;
    ProjectRegistry& registry_;
    ProjectCapabilitySettings settings_;

    std::size_t invocationCount_ = 0;
    std::size_t spawnedRegistrationCount_ = 0;
    std::size_t settledRegistrationCount_ = 0;
    std::size_t refusedInvocationCount_ = 0;
    std::size_t inFlight_ = 0;
};

}

#endif // MORIARTY_ENGINE_PROJECT_REGISTRY_H