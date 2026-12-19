//
// Capability registration, discovery and invocation implementation.
//
// Validation and accounting are defined once here and are not duplicated per
// invocation language. A local invocation calls its implementation directly.
//

#include "moriarty/engine/protocol_capabilities.h"

namespace moriarty::engine::protocol
{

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
        if (!supplied->isArray())
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "parameter " + parameter.name + " must be an array";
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

    RemoteRegistration registration;
    registration.participant = participant;
    registration.declarations = declarations;

    // Re-registration replaces the previous declarations, so obsolete remote
    // registrations from an earlier disconnected participant are never reintroduced.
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
    for (const auto& entry : remoteByParticipant_)
        for (const CapabilityDeclaration& declaration : entry.second.declarations)
        {
            for (const OperationDeclaration& declared : declaration.operations)
                if (declaration.namespaceName + "." + declared.name == operation)
                    return entry.first;

            for (const ResourceDeclaration& resource : declaration.resources)
                for (const OperationDeclaration& declared : resource.operations)
                    if (declaration.namespaceName + "." + resource.name + "." + declared.name == operation)
                        return entry.first;
        }

    return std::string();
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

    for (const auto& entry : localByParticipant_)
        for (const LocalEntry& candidate : entry.second)
        {
            for (const OperationDeclaration& declared : candidate.declaration.operations)
                if (candidate.declaration.namespaceName + "." + declared.name == request.operation)
                {
                    implementation = candidate.implementation;
                    break;
                }

            for (const ResourceDeclaration& resourceDeclaration : candidate.declaration.resources)
                for (const OperationDeclaration& declared : resourceDeclaration.operations)
                    if (candidate.declaration.namespaceName + "." + resourceDeclaration.name + "." + declared.name == request.operation)
                    {
                        implementation = candidate.implementation;
                        break;
                    }

            if (implementation != nullptr)
                break;
        }

    if (implementation == nullptr)
    {
        if (!participantForOperation(request.operation).empty() && remoteRouter_)
        {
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
            return remoteRouter_(request, output, error);
        }
        error.failure = ProtocolFailure::Internal;
        error.message = "the resolved capability has no implementation";
        error.executed = false;
        return false;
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

}