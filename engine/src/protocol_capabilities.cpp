//
// Capability registration, discovery and invocation implementation.
//
// Validation and accounting are defined once here and are not duplicated per
// invocation language. A local invocation calls its implementation directly.
//

#include "moriarty/engine/protocol_capabilities.h"
#include <algorithm>

#include "moriarty/engine/project_registry.h"
namespace moriarty::engine::protocol
{

namespace
{

// Mission 11.8 helpers: deterministic participant ordering and scope resolution
// over the single existing project registry. No second registry or routing
// mechanism exists.

std::string registeredProjectIdFor(const projects::ProjectRegistry* registry,
                                   const std::string& workspaceRoot)
{
    if (registry == nullptr || workspaceRoot.empty())
        return std::string();

    const auto project = registry->findByWorkspace(workspaceRoot);
    return project.has_value() ? project->id : std::string();
}

bool registrationProvides(const RemoteRegistration& registration, std::string_view operation)
{
    for (const CapabilityDeclaration& declaration : registration.declarations)
    {
        for (const OperationDeclaration& declared : declaration.operations)
            if (declaration.namespaceName + "." + declared.name == operation)
                return true;

        for (const ResourceDeclaration& resource : declaration.resources)
            for (const OperationDeclaration& declared : resource.operations)
                if (declaration.namespaceName + "." + resource.name + "." + declared.name == operation)
                    return true;
    }

    return false;
}

std::string scopeStateFor(const RemoteRegistration& registration,
                          const projects::ProjectRegistry* projectRegistry)
{
    if (registration.workspaceRoot.empty())
        return engineWideScope;

    return registeredProjectIdFor(projectRegistry, registration.workspaceRoot).empty()
               ? unregisteredWorkspaceScope
               : projectBoundScope;
}

}

CapabilityRegistry::CapabilityRegistry(std::size_t maximumCapabilities)
    : maximumCapabilities_(maximumCapabilities)
{
}

std::size_t CapabilityRegistry::maximumCapabilities() const
{
    return maximumCapabilities_;
}

bool validateParameter(const ParameterDeclaration& parameter, const Value& arguments, ProtocolError& error)
{
    const Value* supplied = arguments.member(parameter.name);

    if (supplied == nullptr || supplied->isNull())
    {
        if (parameter.required)
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "missing required parameter: " + parameter.name;
            error.executed = false;
            error.retryable = true;
            return false;
        }

        return true;
    }

    const std::string type = parameter.type;

    if (type == "string")
    {
        if (!supplied->isString())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be a string";
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }
    else if (type == "integer")
    {
        std::int64_t integer = 0;
        if (!supplied->isInteger() || !supplied->asInteger(integer))
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be an integer";
            error.executed = false;
            error.retryable = true;
            return false;
        }

        // A native 64-bit identifier must survive without precision loss, so a
        // value outside the exact range is refused rather than carried.
        if (!integerIsExactlyRepresentable(integer))
        {
            error.failure = ProtocolFailure::IntegerPrecision;
            error.message = "parameter " + parameter.name + " exceeds the exactly representable integer range";
            error.executed = false;
            error.retryable = false;
            return false;
        }
    }
    else if (type == "boolean")
    {
        if (!supplied->isBoolean())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be a boolean";
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }
    else if (type == "number")
    {
        if (!supplied->isNumber())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be a number";
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }
    else if (type == "array")
    {
        if (!supplied->isArray() && !supplied->isObject())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be an array or an object";
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }
    else if (type == "object")
    {
        if (!supplied->isObject())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be an object";
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }
    else
    {
        // An unknown declared type is reported rather than accepted.
        error.failure = ProtocolFailure::InvalidArgument;
        error.message = "parameter " + parameter.name + " has an unsupported declared type: " + type;
        error.executed = false;
        error.retryable = false;
        return false;
    }

    return true;
}

bool validateArguments(const OperationDeclaration& operation, const Value& arguments, ProtocolError& error)
{
    error = ProtocolError();

    if (!arguments.isObject())
    {
        error.failure = ProtocolFailure::InvalidArgument;
        error.message = "invocation arguments must be an object";
        error.executed = false;
        error.retryable = true;
        return false;
    }

    for (const ParameterDeclaration& parameter : operation.parameters)
        if (!validateParameter(parameter, arguments, error))
            return false;

    // An unregistered argument is reported rather than silently ignored, so an
    // invocation language cannot smuggle an unmapped value into execution.
    for (const std::string& key : arguments.keys())
    {
        bool declared = false;
        for (const ParameterDeclaration& parameter : operation.parameters)
            if (parameter.name == key)
            {
                declared = true;
                break;
            }

        if (!declared)
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "unknown argument " + key + " for " + operation.name;
            error.executed = false;
            error.retryable = true;
            return false;
        }
    }

    return true;
}

bool CapabilityRegistry::registerLocal(const std::string& participant, const CapabilityDeclaration& declaration,
                                       CapabilityImplementation* implementation, ProtocolError& error)
{
    error = ProtocolError();

    if (participant.empty())
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "a capability requires a participant identity";
        return false;
    }

    if (declaration.namespaceName.empty())
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "a capability requires a namespace";
        return false;
    }

    if (implementation == nullptr)
    {
        error.failure = ProtocolFailure::Internal;
        error.message = "a locally registered capability requires an implementation";
        return false;
    }

    // The explicit resource boundary. Registration beyond the configured maximum
    // is refused explicitly rather than accommodated.
    if (localCount_ >= maximumCapabilities_)
    {
        ++refusedRegistrationCount_;

        error.failure = ProtocolFailure::CapacityExhausted;
        error.message = "the capability registration maximum of " + std::to_string(maximumCapabilities_) +
                        " is exhausted";
        error.retryable = false;
        return false;
    }

    std::vector<LocalEntry>& entries = localByParticipant_[participant];

    for (LocalEntry& existing : entries)
        if (existing.declaration.namespaceName == declaration.namespaceName)
        {
            // Re-registration of the same namespace replaces the declaration and
            // its implementation, so a reconnected participant establishes its
            // current state rather than accumulating duplicates.
            existing.declaration = declaration;
            existing.implementation = implementation;
            return true;
        }

    LocalEntry entry;
    entry.participant = participant;
    entry.declaration = declaration;
    entry.implementation = implementation;

    entries.push_back(entry);
    ++localCount_;

    return true;
}

std::size_t CapabilityRegistry::unregisterLocal(const std::string& participant)
{
    const auto found = localByParticipant_.find(participant);
    if (found == localByParticipant_.end())
        return 0;

    const std::size_t removed = found->second.size();
    localCount_ -= removed;
    localByParticipant_.erase(found);

    return removed;
}

bool CapabilityRegistry::registerRemote(const std::string& participant,
                                        const std::vector<CapabilityDeclaration>& declarations,
                                        const std::string& workspaceRoot,
                                        ProtocolError& error)
{
    error = ProtocolError();

    if (participant.empty())
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "a remote registration requires a participant identity";
        return false;
    }

    if (declarations.empty())
    {
        error.failure = ProtocolFailure::InvalidMessage;
        error.message = "a remote registration requires at least one capability declaration";
        return false;
    }

    if (localCount_ + declarations.size() > maximumCapabilities_)
    {
        ++refusedRegistrationCount_;

        error.failure = ProtocolFailure::CapacityExhausted;
        error.message = "the capability registration maximum of " + std::to_string(maximumCapabilities_) +
                        " would be exceeded";
        error.retryable = false;
        return false;
    }

    // Mission 11.8: the declared workspace root is canonicalized through the
    // established mechanism. A root that cannot be canonicalized is reported
    // explicitly rather than accommodated, and identity is never inferred from
    // connection order, the listening port, the process working directory or
    // the display name. An empty root is the engine-wide scope and stays
    // absence.
    std::string canonicalWorkspace;
    std::string canonicalMessage;

    if (!workspaceRoot.empty())
    {
        if (!projects::canonicalWorkspacePath(workspaceRoot, canonicalWorkspace, canonicalMessage))
        {
            error.failure = ProtocolFailure::InvalidMessage;
            error.message = "the participant's declared workspace could not be resolved: " + canonicalMessage;
            error.executed = false;
            error.retryable = false;
            return false;
        }
    }

    RemoteRegistration registration;
    registration.participant = participant;
    registration.declarations = declarations;
    registration.workspaceRoot = canonicalWorkspace;

    // Re-registration replaces the previous declarations, so obsolete remote
    // registrations from an earlier disconnected participant are never
    // reintroduced. A reconnecting participant re-establishes its declared
    // scope for its established project without changing the associated
    // project.
    remoteByParticipant_[participant] = std::move(registration);

    return true;
}

std::size_t CapabilityRegistry::retireRemote(const std::string& participant)
{
    const auto found = remoteByParticipant_.find(participant);
    if (found == remoteByParticipant_.end())
        return 0;

    const std::size_t removed = found->second.declarations.size();
    remoteByParticipant_.erase(found);

    return removed;
}

std::vector<CapabilityDeclaration> CapabilityRegistry::catalog() const
{
    std::vector<CapabilityDeclaration> result;

    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& local : entry.second)
            result.push_back(local.declaration);

    for (const auto& entry : remoteByParticipant_)
        for (const CapabilityDeclaration& declaration : entry.second.declarations)
            result.push_back(declaration);

    return result;
}

bool CapabilityRegistry::hasOperation(std::string_view operation, bool& local, ProtocolError& error) const
{
    error = ProtocolError();
    local = false;

    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& candidate : entry.second)
        {
            for (const OperationDeclaration& declared : candidate.declaration.operations)
                if (candidate.declaration.namespaceName + "." + declared.name == operation)
                {
                    local = true;
                    return true;
                }

            for (const ResourceDeclaration& resource : candidate.declaration.resources)
                for (const OperationDeclaration& declared : resource.operations)
                    if (candidate.declaration.namespaceName + "." + resource.name + "." + declared.name == operation)
                    {
                        local = true;
                        return true;
                    }
        }

    for (const auto& entry : remoteByParticipant_)
        for (const CapabilityDeclaration& declaration : entry.second.declarations)
        {
            for (const OperationDeclaration& declared : declaration.operations)
                if (declaration.namespaceName + "." + declared.name == operation)
                    return true;

            for (const ResourceDeclaration& resource : declaration.resources)
                for (const OperationDeclaration& declared : resource.operations)
                    if (declaration.namespaceName + "." + resource.name + "." + declared.name == operation)
                        return true;
        }

    error.failure = ProtocolFailure::UnknownOperation;
    error.message = "no capability provides the operation " + std::string(operation);
    error.retryable = false;

    return false;
}

const OperationDeclaration* CapabilityRegistry::findOperation(std::string_view operation,
                                                              ResourceDeclaration* resource,
                                                              std::string* resourceName) const
{
    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& candidate : entry.second)
        {
            for (const OperationDeclaration& declared : candidate.declaration.operations)
                if (candidate.declaration.namespaceName + "." + declared.name == operation)
                    return &declared;

            for (const ResourceDeclaration& resourceDeclaration : candidate.declaration.resources)
                for (const OperationDeclaration& declared : resourceDeclaration.operations)
                    if (candidate.declaration.namespaceName + "." + resourceDeclaration.name + "." + declared.name == operation)
                    {
                        if (resource != nullptr)
                            *resource = resourceDeclaration;

                        if (resourceName != nullptr)
                            *resourceName = resourceDeclaration.name;

                        return &declared;
                    }
        }

    // Remotely registered operations are resolvable too, so the registry's
    // existing remote routing can invoke an extension-hosted capability. The
    // declaration is reported; the implementation lives in the owning participant.
    for (const auto& entry : remoteByParticipant_)
        for (const CapabilityDeclaration& declaration : entry.second.declarations)
        {
            for (const OperationDeclaration& declared : declaration.operations)
                if (declaration.namespaceName + "." + declared.name == operation)
                    return &declared;

            for (const ResourceDeclaration& resourceDeclaration : declaration.resources)
                for (const OperationDeclaration& declared : resourceDeclaration.operations)
                    if (declaration.namespaceName + "." + resourceDeclaration.name + "." + declared.name == operation)
                    {
                        if (resource != nullptr)
                            *resource = resourceDeclaration;

                        if (resourceName != nullptr)
                            *resourceName = resourceDeclaration.name;

                        return &declared;
                    }
        }

    return nullptr;
}

std::string CapabilityRegistry::participantForOperation(std::string_view operation) const
{
    // Deterministic selection: every provider is gathered and the
    // lexicographically first participant identity is chosen. Ambiguity is
    // never resolved by unordered container iteration.
    std::vector<std::string> candidates;

    for (const auto& entry : remoteByParticipant_)
        if (registrationProvides(entry.second, operation))
            candidates.push_back(entry.first);

    if (candidates.empty())
        return std::string();

    std::sort(candidates.begin(), candidates.end());

    return candidates.front();
}

void CapabilityRegistry::setRemoteRouter(
    std::function<bool(const InvocationRequest&, InvocationOutcome&, ProtocolError&)> router)
{
    remoteRouter_ = std::move(router);
}

bool CapabilityRegistry::invoke(const InvocationRequest& request, InvocationOutcome& output, ProtocolError& error)
{
    error = ProtocolError();
    output = InvocationOutcome();

    ResourceDeclaration resource;
    std::string resourceName;

    const OperationDeclaration* operation = findOperation(request.operation, &resource, &resourceName);

    if (operation == nullptr)
    {
        error.failure = ProtocolFailure::UnknownOperation;
        error.message = "no locally implemented capability provides " + request.operation;
        error.executed = false;
        error.retryable = false;
        return false;
    }

    CapabilityImplementation* implementation = nullptr;
    std::string originParticipant;

    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& candidate : entry.second)
        {
            for (const OperationDeclaration& declared : candidate.declaration.operations)
                if (candidate.declaration.namespaceName + "." + declared.name == request.operation)
                {
                    implementation = candidate.implementation;
                    originParticipant = entry.first;
                    break;
                }

            for (const ResourceDeclaration& resourceDeclaration : candidate.declaration.resources)
                for (const OperationDeclaration& declared : resourceDeclaration.operations)
                    if (candidate.declaration.namespaceName + "." + resourceDeclaration.name + "." + declared.name == request.operation)
                    {
                        implementation = candidate.implementation;
                        originParticipant = entry.first;
                        break;
                    }

            if (implementation != nullptr)
                break;
        }

    if (implementation == nullptr)
    {
        // Mission 11.8: the implementation is selected from the originating
        // session's established project identity. A project-bound operation is
        // never routed through an unrelated project merely because the correct
        // participant is unavailable; explicit unavailability is reported.
        const ParticipantSelection selection = selectParticipant(request.operation, request.sessionId);

        if (selection.participant.empty())
        {
            error.failure = selection.unavailableElsewhere
                                ? ProtocolFailure::ParticipantGone
                                : ProtocolFailure::UnknownOperation;
            error.message = selection.reason.empty()
                                ? "no capability provides " + request.operation
                                : selection.reason;
            error.executed = false;
            error.retryable = selection.unavailableElsewhere;
            return false;
        }

        if (!remoteRouter_)
        {
            error.failure = ProtocolFailure::Internal;
            error.message = "the resolved capability has no remote router";
            error.executed = false;
            return false;
        }

        if (!validateArguments(*operation, request.arguments, error))
            return false;

        if (operation->receiverDependent && request.receiver.empty())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "operation " + request.operation + " requires a receiver";
            error.executed = false;
            error.retryable = true;
            return false;
        }

        InvocationRequest routed = request;
        routed.targetParticipant = selection.participant;

        if (!remoteRouter_(routed, output, error))
            return false;

        // Execution provenance: the chosen participant and its established
        // project. A deferred routing settles from the participant's own
        // execution; the provenance is established here and never invented.
        output.executionOrigin = selection.participant;
        output.executionProject = selection.projectId;

        return true;
    }

    // Shared validation. It is applied identically for a local capability, a
    // hierarchical resource operation and any remotely registered capability.
    if (!validateArguments(*operation, request.arguments, error))
        return false;

    // A receiver-dependent operation cannot be invoked without its receiver.
    if (operation->receiverDependent && request.receiver.empty())
    {
        error.failure = ProtocolFailure::InvalidArgument;
        error.message = "operation " + request.operation + " requires a receiver";
        error.executed = false;
        error.retryable = true;
        return false;
    }

    const InvocationOutcome outcome = implementation->invoke(request, error);

    // The implementation reports its own settlement. Argument validation, this registry
    // and the caller all agree on what executed and what did not. A deferred invocation
    // is accepted rather than refused: its terminal response arrives later through the
    // emitter, correlated to the identity that produced it.
    output = outcome;

    // Mission 11.8 execution provenance: the native implementation ran under its
    // local participant identity, against the originating session's resolved
    // project when one is established. Absence stays absence.
    output.executionOrigin = originParticipant;

    if (workspaceResolver_ != nullptr && !request.sessionId.empty())
    {
        const projects::WorkspaceResolution resolution = workspaceResolver_->resolve(request.sessionId);

        if (resolution.resolved)
            output.executionProject = resolution.projectId;
    }

    return outcome.succeeded || outcome.deferred;
}

std::size_t CapabilityRegistry::localCapabilityCount() const
{
    return localCount_;
}

std::size_t CapabilityRegistry::remoteCapabilityCount() const
{
    std::size_t total = 0;

    for (const auto& entry : remoteByParticipant_)
        total += entry.second.declarations.size();

    return total;
}

std::size_t CapabilityRegistry::remoteParticipantCount() const
{
    return remoteByParticipant_.size();
}

std::size_t CapabilityRegistry::refusedRegistrationCount() const
{
    return refusedRegistrationCount_;
}

// ---------------------------------------------------------------------------
// Mission 11.8 project-aware selection, catalog and observations.
// ---------------------------------------------------------------------------

void CapabilityRegistry::setProjectAuthority(const projects::ProjectRegistry* registry)
{
    projectRegistry_ = registry;
}

void CapabilityRegistry::setWorkspaceResolver(const projects::WorkspaceResolver* resolver)
{
    workspaceResolver_ = resolver;
}

const projects::ProjectRegistry* CapabilityRegistry::projectAuthority() const
{
    return projectRegistry_;
}

const projects::WorkspaceResolver* CapabilityRegistry::workspaceResolver() const
{
    return workspaceResolver_;
}

std::vector<std::string> CapabilityRegistry::unregisteredWorkspaceParticipants() const
{
    std::vector<std::string> result;

    for (const auto& entry : remoteByParticipant_)
    {
        if (entry.second.workspaceRoot.empty())
            continue;

        if (registeredProjectIdFor(projectRegistry_, entry.second.workspaceRoot).empty())
            result.push_back(entry.first);
    }

    std::sort(result.begin(), result.end());

    return result;
}

std::vector<RemoteRegistration> CapabilityRegistry::remoteRegistrations() const
{
    std::vector<RemoteRegistration> result;

    for (const auto& entry : remoteByParticipant_)
        result.push_back(entry.second);

    std::sort(result.begin(), result.end(),
              [](const RemoteRegistration& left, const RemoteRegistration& right) {
                  return left.participant < right.participant;
              });

    return result;
}

std::vector<LocalRegistrationObservation> CapabilityRegistry::localRegistrations() const
{
    std::vector<LocalRegistrationObservation> result;
    std::vector<std::string> participants;

    for (const auto& entry : localByParticipant_)
        participants.push_back(entry.first);

    std::sort(participants.begin(), participants.end());

    for (const std::string& participant : participants)
    {
        LocalRegistrationObservation observation;
        observation.participant = participant;

        for (const LocalEntry& local : localByParticipant_.at(participant))
            observation.declarations.push_back(local.declaration);

        result.push_back(observation);
    }

    return result;
}

ParticipantSelection CapabilityRegistry::selectParticipant(std::string_view operation,
                                                            const std::string& sessionId) const
{
    ParticipantSelection selection;

    // Candidates in deterministic order: sorted participant identities, never
    // unordered container iteration.
    std::vector<std::string> candidates;

    for (const auto& entry : remoteByParticipant_)
        if (registrationProvides(entry.second, operation))
            candidates.push_back(entry.first);

    std::sort(candidates.begin(), candidates.end());

    // An invocation without a session carries no project context. The
    // deterministic first provider is chosen; nothing is inferred from it.
    if (sessionId.empty())
    {
        if (!candidates.empty())
        {
            const RemoteRegistration& registration = remoteByParticipant_.at(candidates.front());

            selection.participant = candidates.front();
            selection.projectId = registeredProjectIdFor(projectRegistry_, registration.workspaceRoot);
            selection.scopeState = scopeStateFor(registration, projectRegistry_);
        }
        else
            selection.reason = "no capability provides " + std::string(operation);

        return selection;
    }

    if (workspaceResolver_ == nullptr)
    {
        // The engine has not established workspace resolution: project-bound
        // selection is reported unavailable rather than invented. Engine-wide
        // remote capabilities remain eligible.
        for (const std::string& participant : candidates)
        {
            const RemoteRegistration& registration = remoteByParticipant_.at(participant);

            if (registration.workspaceRoot.empty())
            {
                selection.participant = participant;
                selection.scopeState = engineWideScope;
                return selection;
            }
        }

        selection.reason = "the engine has not established workspace resolution; the operation "
                          + std::string(operation) + " cannot be routed to a project-bound participant";
        selection.unavailableElsewhere = !candidates.empty();

        return selection;
    }

    const projects::WorkspaceResolution resolution = workspaceResolver_->resolve(sessionId);

    if (resolution.resolved)
    {
        for (const std::string& participant : candidates)
        {
            const RemoteRegistration& registration = remoteByParticipant_.at(participant);

            if (registration.workspaceRoot.empty())
                continue;

            if (registeredProjectIdFor(projectRegistry_, registration.workspaceRoot) == resolution.projectId)
            {
                selection.participant = participant;
                selection.projectId = resolution.projectId;
                selection.scopeState = projectBoundScope;
                return selection;
            }
        }

        // Engine-wide remote capabilities remain eligible for an associated
        // session: they are available independently of a particular application.
        for (const std::string& participant : candidates)
        {
            const RemoteRegistration& registration = remoteByParticipant_.at(participant);

            if (registration.workspaceRoot.empty())
            {
                selection.participant = participant;
                selection.scopeState = engineWideScope;
                return selection;
            }
        }

        // Explicit unavailability: never routed through an unrelated project.
        selection.unavailableElsewhere = !candidates.empty();
        selection.reason = selection.unavailableElsewhere
            ? "the operation " + std::string(operation) + " is provided only by participants of other projects; it is not routed through an unrelated project"
            : "no capability provides " + std::string(operation);

        return selection;
    }

    if (!resolution.projectId.empty())
    {
        // A project-associated session whose workspace cannot be resolved fails
        // explicitly. The engine's process working directory is never a fallback.
        selection.reason = resolution.reason.empty()
            ? "the session's project workspace cannot be resolved"
            : resolution.reason;
        selection.unavailableElsewhere = !candidates.empty();

        return selection;
    }

    // An unassociated legacy session: engine-wide capabilities only; no arbitrary
    // remote project association is acquired.
    for (const std::string& participant : candidates)
    {
        const RemoteRegistration& registration = remoteByParticipant_.at(participant);

        if (registration.workspaceRoot.empty())
        {
            selection.participant = participant;
            selection.scopeState = engineWideScope;
            return selection;
        }
    }

    selection.unavailableElsewhere = !candidates.empty();
    selection.reason = selection.unavailableElsewhere
        ? "the operation " + std::string(operation) + " is project-bound; an unassociated session may use engine-wide capabilities only"
        : "no capability provides " + std::string(operation);

    return selection;
}

bool CapabilityRegistry::hasOperationForSession(std::string_view operation, const std::string& sessionId,
                                               bool& local, ProtocolError& error) const
{
    error = ProtocolError();
    local = false;

    // Locally implemented capabilities are engine-wide and always available.
    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& candidate : entry.second)
        {
            for (const OperationDeclaration& declared : candidate.declaration.operations)
                if (candidate.declaration.namespaceName + "." + declared.name == operation)
                {
                    local = true;
                    return true;
                }

            for (const ResourceDeclaration& resource : candidate.declaration.resources)
                for (const OperationDeclaration& declared : resource.operations)
                    if (candidate.declaration.namespaceName + "." + resource.name + "." + declared.name == operation)
                    {
                        local = true;
                        return true;
                    }
        }

    const ParticipantSelection selection = selectParticipant(operation, sessionId);

    if (!selection.participant.empty())
        return true;

    if (selection.unavailableElsewhere)
    {
        error.failure = ProtocolFailure::ParticipantGone;
        error.message = selection.reason;
        error.executed = false;
        error.retryable = true;
        return false;
    }

    error.failure = ProtocolFailure::UnknownOperation;
    error.message = selection.reason.empty()
                        ? "no capability provides the operation " + std::string(operation)
                        : selection.reason;
    error.retryable = false;

    return false;
}

std::vector<CapabilityDeclaration> CapabilityRegistry::catalogFor(const std::string& sessionId) const
{
    // The session's established project identity, resolved through the one
    // authoritative mechanism. Absence stays absence.
    std::string sessionProjectId;
    bool sessionResolved = false;

    if (workspaceResolver_ != nullptr && !sessionId.empty())
    {
        const projects::WorkspaceResolution resolution = workspaceResolver_->resolve(sessionId);
        sessionResolved = resolution.resolved;
        sessionProjectId = resolution.projectId;
    }

    // Eligible remote registrations, deterministically ordered by participant
    // identity. An unregistered declared workspace belongs to no catalog and
    // is reported explicitly through unregisteredWorkspaceParticipants().
    std::vector<std::pair<std::string, const RemoteRegistration*>> eligible;

    for (const auto& entry : remoteByParticipant_)
    {
        const RemoteRegistration& registration = entry.second;

        if (registration.workspaceRoot.empty())
        {
            eligible.emplace_back(entry.first, &registration);
            continue;
        }

        const std::string projectId = registeredProjectIdFor(projectRegistry_, registration.workspaceRoot);

        if (projectId.empty())
            continue;

        if (sessionResolved && projectId == sessionProjectId)
            eligible.emplace_back(entry.first, &registration);
    }

    std::sort(eligible.begin(), eligible.end(),
              [](const std::pair<std::string, const RemoteRegistration*>& left,
                 const std::pair<std::string, const RemoteRegistration*>& right) {
                  return left.first < right.first;
              });

    // Addresses where an eligible remote declaration explicitly requires a
    // project-bound participant. Those addresses take precedence over the
    // native implementation; everything else prefers native, so no duplicate
    // model-facing function name exists and incompatible semantics are never
    // silently substituted.
    std::unordered_map<std::string, bool> participantRequiredAddresses;

    for (const auto& entry : eligible)
        for (const CapabilityDeclaration& declaration : entry.second->declarations)
            if (declaration.participantRequired)
                for (const OperationDeclaration& declared : declaration.operations)
                    participantRequiredAddresses[declaration.namespaceName + "." + declared.name] = true;

    std::vector<CapabilityDeclaration> result;
    std::unordered_map<std::string, bool> nativeAddresses;

    // Engine-wide native capabilities, deterministically ordered by participant.
    std::vector<std::string> nativeParticipants;

    for (const auto& entry : localByParticipant_)
        nativeParticipants.push_back(entry.first);

    std::sort(nativeParticipants.begin(), nativeParticipants.end());

    for (const std::string& participant : nativeParticipants)
    {
        for (const LocalEntry& local : localByParticipant_.at(participant))
        {
            CapabilityDeclaration declaration = local.declaration;

            std::vector<OperationDeclaration> keptOperations;

            for (const OperationDeclaration& declared : declaration.operations)
            {
                const std::string address = declaration.namespaceName + "." + declared.name;
                const auto found = participantRequiredAddresses.find(address);

                if (found != participantRequiredAddresses.end() && found->second)
                    continue;

                keptOperations.push_back(declared);
            }

            declaration.operations = keptOperations;

            std::vector<ResourceDeclaration> keptResources;

            for (const ResourceDeclaration& resource : declaration.resources)
            {
                ResourceDeclaration kept = resource;
                std::vector<OperationDeclaration> keptResourceOperations;

                for (const OperationDeclaration& declared : resource.operations)
                {
                    const std::string address =
                        declaration.namespaceName + "." + resource.name + "." + declared.name;
                    const auto found = participantRequiredAddresses.find(address);

                    if (found != participantRequiredAddresses.end() && found->second)
                        continue;

                    keptResourceOperations.push_back(declared);
                }

                if (!keptResourceOperations.empty())
                {
                    kept.operations = keptResourceOperations;
                    keptResources.push_back(kept);
                }
            }

            declaration.resources = keptResources;

            if (declaration.operations.empty() && declaration.resources.empty())
                continue;

            for (const OperationDeclaration& declared : declaration.operations)
                nativeAddresses[declaration.namespaceName + "." + declared.name] = true;

            for (const ResourceDeclaration& resource : declaration.resources)
                for (const OperationDeclaration& declared : resource.operations)
                    nativeAddresses[declaration.namespaceName + "." + resource.name + "." + declared.name] = true;

            result.push_back(declaration);
        }
    }

    // Eligible remote capabilities, deterministically ordered.
    for (const auto& entry : eligible)
    {
        for (const CapabilityDeclaration& source : entry.second->declarations)
        {
            CapabilityDeclaration declaration = source;

            std::vector<OperationDeclaration> keptOperations;

            for (const OperationDeclaration& declared : declaration.operations)
            {
                const std::string address = declaration.namespaceName + "." + declared.name;

                if (!source.participantRequired && nativeAddresses.count(address) != 0)
                    // The native implementation is preferred for this address.
                    continue;

                keptOperations.push_back(declared);
            }

            declaration.operations = keptOperations;

            std::vector<ResourceDeclaration> keptResources;

            for (const ResourceDeclaration& resource : declaration.resources)
            {
                ResourceDeclaration kept = resource;
                std::vector<OperationDeclaration> keptResourceOperations;

                for (const OperationDeclaration& declared : resource.operations)
                {
                    const std::string address =
                        declaration.namespaceName + "." + resource.name + "." + declared.name;

                    if (!source.participantRequired && nativeAddresses.count(address) != 0)
                        continue;

                    keptResourceOperations.push_back(declared);
                }

                if (!keptResourceOperations.empty())
                {
                    kept.operations = keptResourceOperations;
                    keptResources.push_back(kept);
                }
            }

            declaration.resources = keptResources;

            if (declaration.operations.empty() && declaration.resources.empty())
                continue;

            result.push_back(declaration);
        }
    }

    // Deterministic catalog order: namespace identity, then declaration order.
    std::sort(result.begin(), result.end(),
              [](const CapabilityDeclaration& left, const CapabilityDeclaration& right) {
                  return left.namespaceName < right.namespaceName;
              });

    return result;
}

}