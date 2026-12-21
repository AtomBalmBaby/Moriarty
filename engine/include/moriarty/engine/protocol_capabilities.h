#ifndef MORIARTY_ENGINE_PROTOCOL_CAPABILITIES_H
#define MORIARTY_ENGINE_PROTOCOL_CAPABILITIES_H

//
// Universal capability registration, discovery and invocation.
//
// One registration is sufficient for every supported invocation interface. A
// declaration carries the semantics a model-facing adapter needs, and the same
// logical invocation infrastructure serves a local capability and a remotely
// registered one. A local invocation performs no TCP transmission and no JSON
// serialization: it calls the implementation directly.
//
// Capability implementations remain unaware of which invocation language
// originated a request. Argument validation, authorization, execution and result
// accounting are defined once here and are not duplicated per invocation
// language.
//
// Deliberately absent: any production model-facing adapter, any production tool
// migration, any scheduler, and any centralized procedural execution controller.
//

#include <cstddef>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include <functional>
#include "moriarty/engine/protocol.h"

namespace moriarty::engine::protocol
{

// ---------------------------------------------------------------------------
// One logical invocation request, its outcome and its incremental publication.
// ---------------------------------------------------------------------------

// A cancellation request for one deferred invocation. The capability supplies it, so
// cancellation reaches its own execution rather than any transport. A cancellation
// request establishes nothing about the outcome; settlement is reported.
//
using InvocationCancellation = std::function<void()>;

// The outcome of one invocation, in the common logical representation. Declared before
// the emitter so the emitter can settle one without any transport detail.
struct InvocationOutcome
{
    bool succeeded = false;

    // Result content for a successful invocation.
    Value result;
    std::string resultType;

    // Structured failure. States whether the operation was actually executed, so
    // a refusal is never mistaken for an absence of execution and a lost response
    // is never mistaken for either outcome.
    ProtocolError error;

    // True when the implementation claimed this correlation identity for deferred
    // settlement through the emitter. No terminal response is sent now: the settlement
    // arrives later from whatever execution context the capability's own work runs in.
    // A deferred invocation is not a refusal, and it is not evidence that anything
    // was executed either.
    bool deferred = false;
};

// Incremental publication and deferred settlement for one invocation, provided by
// the serving session. A capability emits and settles through this and never touches
// a transport, a codec, a socket or a scheduling opportunity. It carries no transport
// detail, so the same capability serves a local invocation and a remotely originated
// one identically.
class InvocationEmitter
{
public:
    virtual ~InvocationEmitter() = default;

    virtual void emit(std::string_view streamId, std::string_view topic, StreamPhase phase,
                      const Value& content) = 0;

    // Claim one correlation identity for deferred settlement, optionally with a
    // cancellation request that reaches this capability's own execution. Returns false
    // when the identity is already claimed or the bounded capacity is exhausted, so
    // the refusal is reported rather than accommodated.
    virtual bool defer(std::string_view correlationId, const InvocationCancellation& cancellation) = 0;

    // Settle one deferred invocation. Callable from any context: it enqueues the
    // correlated terminal response and returns promptly. It never blocks and never
    // calls a consumer synchronously.
    virtual void settle(std::string_view correlationId, const InvocationOutcome& outcome) = 0;
};

// The canonical logical invocation representation. It is independent of the syntax
// through which a model requests it: an adapter translates a model-facing expression
// into this, and an implementation receives only this.
struct InvocationRequest
{
    // Dotted hierarchical address, e.g. "demo.echo" or "demo.session.read".
    std::string operation;

    // Receiver discriminator for a receiver-dependent operation. Empty when the
    // operation is not receiver-dependent.
    std::string receiver;

    // Canonical arguments.
    Value arguments;

    // The correlation identity of this invocation, provided by the serving session.
    // A capability that cannot settle within one opportunity uses it to answer the
    // request that produced it later, so correlation is never extracted from text.
    std::string correlationId;

    // The development session this invocation originated from, provided by the
    // serving tool worker. Empty when the invocation did not originate from a
    // session. Capabilities that resolve a workspace use it through the project
    // association (Mission 11.7, §5); it is never inferred from anything else.
    std::string sessionId;

    // Provided by the serving session when incremental information is expected or the
    // invocation is settled later. Null for an invocation that has no emitter.
    InvocationEmitter* emitter = nullptr;
};

// ---------------------------------------------------------------------------
// The capability implementation contract.
// ---------------------------------------------------------------------------

// An ordinary capability implementation. It may be local C++, a bridged
// TypeScript capability observed remotely, an MCP capability or a hierarchical
// namespace. Nothing here requires resource semantics: `resources` may be empty.
class CapabilityImplementation
{
public:
    virtual ~CapabilityImplementation() = default;

    virtual const CapabilityDeclaration& declaration() const = 0;

    // One invocation. Bounded work: an implementation performs its own bounded
    // portion and returns. It is never called from a blocking network path. An
    // implementation whose work cannot be bounded within one opportunity claims the
    // correlation identity through `request.emitter->defer(...)`, returns an outcome
    // marked `deferred`, and settles the invocation later from its own execution.
    // The outcome returned in that case is not transmitted.
    virtual InvocationOutcome invoke(const InvocationRequest& request, ProtocolError& error) = 0;
};

// ---------------------------------------------------------------------------
// Shared argument validation.
// ---------------------------------------------------------------------------
//
// Validation is defined once, against the declaration, so an ordinary tool, a
// hierarchical resource operation and a remotely registered capability are all
// checked identically regardless of the invocation language that produced them.
//
bool validateArguments(const OperationDeclaration& operation, const Value& arguments, ProtocolError& error);

// One parameter declaration, checked against one argument value.
bool validateParameter(const ParameterDeclaration& parameter, const Value& arguments, ProtocolError& error);

// ---------------------------------------------------------------------------
// Registration, discovery and invocation.
// ---------------------------------------------------------------------------

// One remotely registered capability, attributable to the participant that
// registered it. Retirement of that participant removes them.
struct RemoteRegistration
{
    std::string participant;
    std::vector<CapabilityDeclaration> declarations;
};

//
// The common capability registry.
//
// It holds locally implemented capabilities and observations of remotely
// registered ones. Bounded by the configured capability maximum: registration
// beyond it is refused explicitly rather than accommodated. It performs no
// scheduling, owns no connection and never invokes anything across a network by
// itself; routing a remote invocation is the session's responsibility.
//
class CapabilityRegistry
{
public:
    explicit CapabilityRegistry(std::size_t maximumCapabilities = defaultMaximumRegisteredCapabilities);

    CapabilityRegistry(const CapabilityRegistry&) = delete;
    CapabilityRegistry& operator=(const CapabilityRegistry&) = delete;

    // Register a locally implemented capability under a participant identity.
    bool registerLocal(const std::string& participant, const CapabilityDeclaration& declaration,
                       CapabilityImplementation* implementation, ProtocolError& error);

    // Retire every capability one participant registered locally.
    std::size_t unregisterLocal(const std::string& participant);

    // Record capabilities a remote participant declares.
    bool registerRemote(const std::string& participant, const std::vector<CapabilityDeclaration>& declarations,
                        ProtocolError& error);

    // Retire the remote capabilities of one participant, on disconnection or an
    // explicit unregister. Returns the number retired.
    std::size_t retireRemote(const std::string& participant);

    // The complete catalog: local capabilities and remotely registered ones.
    std::vector<CapabilityDeclaration> catalog() const;

    // Whether one operation address is resolvable, and whether it is local.
    bool hasOperation(std::string_view operation, bool& local, ProtocolError& error) const;

    // Resolve a receiver-dependent operation's declaration.
    const OperationDeclaration* findOperation(std::string_view operation,
                                              ResourceDeclaration* resource,
                                              std::string* resourceName) const;

    // The participant that registered a remotely provided operation, or empty when no
    // remote participant provides it. Used to route an invocation to its owner.
    std::string participantForOperation(std::string_view operation) const;

    // Invoke a locally implemented capability directly, or route a remote
    // registration through the protocol router established by the engine.
    void setRemoteRouter(std::function<bool(const InvocationRequest&, InvocationOutcome&, ProtocolError&)> router);
    bool invoke(const InvocationRequest& request, InvocationOutcome& output, ProtocolError& error);

    std::size_t localCapabilityCount() const;
    std::size_t remoteCapabilityCount() const;
    std::size_t remoteParticipantCount() const;
    std::size_t refusedRegistrationCount() const;

    std::size_t maximumCapabilities() const;

private:
    struct LocalEntry
    {
        std::string participant;
        CapabilityDeclaration declaration;
        CapabilityImplementation* implementation = nullptr;
    };

    std::unordered_map<std::string, std::vector<LocalEntry>> localByParticipant_;
    std::unordered_map<std::string, RemoteRegistration> remoteByParticipant_;
    std::function<bool(const InvocationRequest&, InvocationOutcome&, ProtocolError&)> remoteRouter_;
    std::size_t maximumCapabilities_;
    std::size_t localCount_ = 0;
    std::size_t refusedRegistrationCount_ = 0;
};

}

#endif // MORIARTY_ENGINE_PROTOCOL_CAPABILITIES_H