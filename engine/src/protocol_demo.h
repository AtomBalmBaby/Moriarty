#ifndef MORIARTY_PROTOCOL_DEMO_H
#define MORIARTY_PROTOCOL_DEMO_H

//
// Demonstration capability for the Assignment 7 communication architecture.
//
// This is a minimal, clearly identified verification capability. It exists to prove the
// common communication contract, not to migrate the production tool inventory. It is one
// hierarchical namespace holding ordinary operations and one resource with a
// receiver-dependent operation, so namespace, operation, resource and receiver semantics
// are all describable without flattening anything into a function name.
//
// Explicitly absent, so demonstration traffic cannot grant anything unintended:
//
//  - No filesystem access.
//  - No shell or command execution.
//  - No database access or mutation.
//  - No inference operation or provider communication.
//  - No credential, secret or production configuration disclosure.
//  - No production conversation, evidence or managed execution state.
//
// The same logical invocation infrastructure serves every operation here locally and
// remotely. There is no separate protocol path per demonstration operation.

#include <chrono>
#include <string>

#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"

namespace moriarty::engine::protocol
{

// The demonstration namespace. Hierarchical, not a flat function name.
constexpr const char* demonstrationNamespace = "demo";

// One demonstration capability: three ordinary operations and one resource with a
// receiver-dependent operation. It performs bounded work and returns.
class DemonstrationCapability final : public CapabilityImplementation
{
public:
    const CapabilityDeclaration& declaration() const override;

    InvocationOutcome invoke(const InvocationRequest& request, ProtocolError& error) override;

    // Accounting for verification only. Counts, never contents.
    std::size_t echoCount() const;
    std::size_t failureCount() const;
    std::size_t streamCount() const;
    std::size_t receiverCount() const;

private:
    std::size_t echoCount_ = 0;
    std::size_t failureCount_ = 0;
    std::size_t streamCount_ = 0;
    std::size_t receiverCount_ = 0;
};

// Register the demonstration capability under one participant identity, reporting an
// explicit failure when the bounded registration capacity is exhausted.
bool registerDemonstrationCapability(CapabilityRegistry& registry, const std::string& participant,
                                     DemonstrationCapability& capability, ProtocolError& error);
// ---------------------------------------------------------------------------
// Sustained protocol demonstration.
// ---------------------------------------------------------------------------
//
// The engine runs in a sustained demonstration mode: it binds a listening endpoint,
// admits protocol sessions, serves the demonstration capability and publishes live
// native state machine diagnostics to subscribed participants through the protocol.
//
// It exposes no production capability, no filesystem access, no shell, no database
// mutation, no inference operation and no credential. Disconnecting a participant does
// not terminate the engine, and the engine operates correctly while no participant is
// connected.
//
// Diagnostic delivery is through the protocol, not standard output: the extension's TCP
// mode does not depend on stdout as a hidden fallback.
struct ProtocolDemonstrationPaths
{
    // The listening port. Zero requests an operating-system-assigned ephemeral port.
    std::int32_t port = 0;

    // Graceful stop after this many milliseconds. Zero runs until signalled.
    long long durationMs = 0;

    // Observation interval for the diagnostic state machine.
    std::chrono::milliseconds diagnosticInterval{ 250 };
};

// Run the sustained demonstration and return its exit code.
int runProtocolDemonstration(const ProtocolDemonstrationPaths& paths);
}

#endif // MORIARTY_PROTOCOL_DEMO_H