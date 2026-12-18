//
// Demonstration capability implementation.
//
// Each operation performs bounded work and returns. None touches a filesystem, a shell,
// a database, an inference endpoint or any production state, and none discloses a
// credential. Every result is labelled synthetic so demonstration traffic remains
// distinguishable from production capability activity.
//

#include "protocol_demo.h"

#include <atomic>
#include <chrono>
#include <csignal>
#include <iostream>
#include <memory>
#include <string>
#include <thread>

#include <unistd.h>

#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"

namespace moriarty::engine::protocol
{

namespace
{

ParameterDeclaration parameter(std::string name, std::string type, std::string description, bool required)
{
    ParameterDeclaration declaration;
    declaration.name = std::move(name);
    declaration.type = std::move(type);
    declaration.description = std::move(description);
    declaration.required = required;
    return declaration;
}

OperationDeclaration operation(std::string name, std::string description, std::string resultType,
                               std::vector<ParameterDeclaration> parameters, bool streamed,
                               bool receiverDependent)
{
    OperationDeclaration declaration;
    declaration.name = std::move(name);
    declaration.description = std::move(description);
    declaration.resultType = std::move(resultType);
    declaration.parameters = std::move(parameters);
    declaration.streamed = streamed;
    declaration.receiverDependent = receiverDependent;
    return declaration;
}

}

const CapabilityDeclaration& DemonstrationCapability::declaration() const
{
    static const CapabilityDeclaration declared = [] {
        CapabilityDeclaration declaration;

        declaration.namespaceName = demonstrationNamespace;
        declaration.description =
            "SYNTHETIC verification capability: echoes text, reports a structured failure, emits a "
            "bounded stream and reads one hierarchical receiver. It performs no filesystem, shell, "
            "database or inference work and discloses no credential.";
        declaration.origin = "native-demonstration";

        declaration.operations.push_back(operation(
            "echo",
            "Echo the supplied text and report its length together with a wide identifier.",
            "demo_echo",
            {
                parameter("text", "string", "The text to echo. Unicode is preserved exactly.", true),
                parameter("wideId", "integer", "A wide numeric identifier. Only exactly representable values are accepted.", false)
            },
            false,
            false));

        declaration.operations.push_back(operation(
            "fail",
            "Report a structured failure with an explicit cause. It performs no work.",
            "demo_failure",
            {
                parameter("reason", "string", "The reason to report.", false)
            },
            false,
            false));

        declaration.operations.push_back(operation(
            "stream",
            "Begin a stream, emit the requested increments and settle it terminally.",
            "demo_stream",
            {
                parameter("chunks", "integer", "The number of increments to emit.", true),
                parameter("prefix", "string", "The prefix of each increment.", false)
            },
            true,
            false));

        ResourceDeclaration resource;
        resource.name = "session";
        resource.description = "A demonstration receiver instance identified by a selector.";
        resource.selectorParameter = "sessionId";

        resource.operations.push_back(operation(
            "read",
            "Read the payload held by one demonstration receiver.",
            "demo_session_read",
            {
                parameter("sessionId", "string", "The receiver discriminator.", true)
            },
            false,
            true));

        declaration.resources.push_back(resource);

        return declaration;
    }();

    return declared;
}

std::size_t DemonstrationCapability::echoCount() const
{
    return echoCount_;
}

std::size_t DemonstrationCapability::failureCount() const
{
    return failureCount_;
}

std::size_t DemonstrationCapability::streamCount() const
{
    return streamCount_;
}

std::size_t DemonstrationCapability::receiverCount() const
{
    return receiverCount_;
}

InvocationOutcome DemonstrationCapability::invoke(const InvocationRequest& request, ProtocolError& error)
{
    error = ProtocolError();

    InvocationOutcome outcome;

    // The operation is dispatched on its own name within the namespace, so one
    // registration serves every operation and no separate protocol path exists per
    // operation.
    const std::string suffix = request.operation.size() > std::string(demonstrationNamespace).size() + 1
                                ? request.operation.substr(std::string(demonstrationNamespace).size() + 1)
                                : std::string();

    if (suffix == "echo")
    {
        ++echoCount_;

        outcome.succeeded = true;
        outcome.resultType = "demo_echo";

        Value result = Value::object();

        std::string text;
        const Value* textArgument = request.arguments.member("text");

        if (textArgument != nullptr && textArgument->asString(text))
        {
            result.setMember("echoed", Value::text(text));
            result.setMember("length", Value::integer(static_cast<std::int64_t>(text.size())));
        }

        // A wide identifier is reported as text so it survives without precision loss.
        // This demonstrates the cross-language identifier rule rather than assuming it.
        const Value* wideId = request.arguments.member("wideId");

        if (wideId != nullptr && !wideId->isNull())
        {
            std::int64_t integer = 0;

            if (wideId->isInteger())
            {
                wideId->asInteger(integer);
                result.setMember("wideIdText", Value::text(std::to_string(integer)));
            }
            else if (wideId->isString())
            {
                std::string identifierText;
                wideId->asString(identifierText);
                result.setMember("wideIdText", Value::text(identifierText));
            }
        }

        result.setMember("synthetic", Value::boolean(true));

        outcome.result = result;

        return outcome;
    }

    if (suffix == "fail")
    {
        ++failureCount_;

        outcome.succeeded = false;

        error.failure = ProtocolFailure::InvalidArgument;
        error.message = "the demonstration failure capability refuses every invocation";

        std::string reason;
        const Value* reasonArgument = request.arguments.member("reason");

        if (reasonArgument != nullptr && reasonArgument->asString(reason) && !reason.empty())
            error.message += ": " + reason;

        // Nothing was executed, and that is stated rather than implied.
        error.executed = false;
        error.retryable = false;

        outcome.error = error;

        return outcome;
    }

    if (suffix == "stream")
    {
        ++streamCount_;

        outcome.succeeded = true;
        outcome.resultType = "demo_stream";

        std::int64_t chunks = 0;
        const Value* chunksArgument = request.arguments.member("chunks");

        if (chunksArgument != nullptr && chunksArgument->isInteger())
            chunksArgument->asInteger(chunks);

        std::string prefix = "increment";
        const Value* prefixArgument = request.arguments.member("prefix");

        if (prefixArgument != nullptr)
        {
            std::string supplied;
            if (prefixArgument->asString(supplied) && !supplied.empty())
                prefix = supplied;
        }

        // The stream identity associates incremental information with the originating
        // operation, so a consumer can attribute each increment to it. It is unique per
        // invocation, allocated monotonically by this capability.
        static std::uint64_t streamSequence = 0;
        const std::string streamId = "demo-stream-" + std::to_string(++streamSequence);

        if (request.emitter != nullptr)
            request.emitter->emit(streamId, "demo", StreamPhase::Begin, Value::null());

        for (std::int64_t index = 0; index < chunks; ++index)
        {
            if (request.emitter == nullptr)
                continue;

            Value chunk = Value::object();
            chunk.setMember("index", Value::integer(index));
            chunk.setMember("text", Value::text(prefix + " " + std::to_string(index)));
            chunk.setMember("synthetic", Value::boolean(true));

            request.emitter->emit(streamId, "demo", StreamPhase::Chunk, chunk);
        }

        // Stream completion is a terminal settlement. It is reported, not inferred.
        if (request.emitter != nullptr)
            request.emitter->emit(streamId, "demo", StreamPhase::End, Value::null());

        Value result = Value::object();
        result.setMember("streamId", Value::text(streamId));
        result.setMember("chunks", Value::integer(chunks));
        result.setMember("synthetic", Value::boolean(true));

        outcome.result = result;

        return outcome;
    }

    if (suffix == "session.read")
    {
        ++receiverCount_;

        outcome.succeeded = true;
        outcome.resultType = "demo_session_read";

        Value result = Value::object();
        result.setMember("receiver", Value::text(request.receiver));
        result.setMember("payload", Value::text("synthetic payload for " + request.receiver));
        result.setMember("synthetic", Value::boolean(true));

        outcome.result = result;

        return outcome;
    }

    error.failure = ProtocolFailure::UnknownOperation;
    error.message = "the demonstration capability does not provide " + request.operation;
    error.executed = false;
    error.retryable = false;

    outcome.succeeded = false;
    outcome.error = error;

    return outcome;
}

bool registerDemonstrationCapability(CapabilityRegistry& registry, const std::string& participant,
                                     DemonstrationCapability& capability, ProtocolError& error)
{
    return registry.registerLocal(participant, capability.declaration(), &capability, error);
}

namespace
{

std::atomic<bool> protocolShutdownRequested{ false };

void requestProtocolShutdown(int)
{
    protocolShutdownRequested.store(true);
}

constexpr std::chrono::milliseconds demonstrationPassCadence{ 50 };
constexpr std::size_t demonstrationStopPassLimit = 200;

// The connection factory that admits a protocol session over the existing byte transport.
// The listener still owns binding, acceptance, identity and resource policy, so this is
// not a second scheduler and not a redesign of functioning infrastructure.
transport::ConnectionFactory protocolSessionFactory(const std::shared_ptr<ProtocolContext>& context)
{
    return [context](transport::ConnectionId id, transport::Socket socket, transport::Endpoint local,
                      transport::Endpoint remote,
                      const std::shared_ptr<transport::ConnectionDirectory>& connections,
                      const transport::TcpTransportSettings& settings) -> std::shared_ptr<transport::TcpConnection>
    {
        return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                settings, context);
    };
}

}

int runProtocolDemonstration(const ProtocolDemonstrationPaths& paths)
{
    std::cout << "Moriarty native engine development build\n";
    std::cout << "Assignment 7: universal communication protocol demonstration\n";
    std::cout << '\n';
    std::cout << "SYNTHETIC DEMONSTRATION. The only exposed capability is the labelled demo\n";
    std::cout << "namespace. There is no filesystem, shell, database, inference or credential\n";
    std::cout << "access, and no production tool inventory is migrated.\n";
    std::cout << "Diagnostic records reach subscribed participants through the protocol,\n";
    std::cout << "not through standard output.\n";
    std::cout << '\n';

    transport::TcpTransportSettings transportSettings;
    transportSettings.port = paths.port;

    ProtocolSessionSettings sessionSettings;

    auto context = std::make_shared<ProtocolContext>(sessionSettings);
    context->diagnostics().setCapacity(sessionSettings.diagnosticCapacity);

    auto directory = std::make_shared<transport::ConnectionDirectory>();
    transport::ListenerReadinessStore readiness;

    StateMachineList machines;

    DemonstrationCapability capability;
    ProtocolError registrationError;

    if (!registerDemonstrationCapability(context->capabilities(), "native-engine", capability, registrationError))
    {
        std::cout << "the demonstration capability could not be registered: " << registrationError.describe() << '\n';
        return 1;
    }

    auto listener = machines.create<transport::TcpListener>(transportSettings, machines, directory,
                                        readiness, protocolSessionFactory(context));

    moriarty::engine::EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "Moriarty native engine development build";
    identity.processId = static_cast<int>(::getpid());
    identity.startedAt = std::chrono::steady_clock::now();
    identity.syntheticWorkload = true;

    // The diagnostic state machine publishes through the protocol hub, so records reach
    // subscribed participants over the connection. The existing diagnostic subsystem and
    // its record contract are reused unchanged; no second diagnostic subsystem exists.
    auto diagnostics = machines.create<moriarty::engine::diagnostics::EngineDiagnostics>(
        machines, identity, &context->diagnostics(), paths.diagnosticInterval);

    ::signal(SIGINT, requestProtocolShutdown);
    ::signal(SIGTERM, requestProtocolShutdown);

    std::cout << "SYNTHETIC: admitted the listening endpoint, the demonstration capability and\n";
    std::cout << "the engine diagnostics publisher. Stop with SIGINT or SIGTERM.\n";
    std::cout << '\n';

    const auto startedAt = std::chrono::steady_clock::now();
    std::size_t stoppingPasses = 0;
    bool stopping = false;

    while (machines.registeredCount() > 0)
    {
        const auto now = std::chrono::steady_clock::now();
        const long long elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - startedAt).count();

        if (!stopping && (protocolShutdownRequested.load() || (paths.durationMs > 0 && elapsedMs >= paths.durationMs)))
        {
            stopping = true;
            std::cout << "SYNTHETIC: graceful shutdown requested; instances settle.\n";
            listener->requestState(moriarty::engine::system::SHUTDOWN);
            diagnostics->requestState(moriarty::engine::system::SHUTDOWN);

            // Every admitted session is asked to settle as well. Closing the listening
            // socket does not settle an established connection, so without this the
            // registered collection would never empty and shutdown would burn its whole
            // window instead of settling. Each session settles its own resources and
            // retires its identity through its own states.
            for (const transport::ConnectionStatus& status : directory->statuses())
            {
                const std::shared_ptr<transport::TcpConnection> connection = directory->tryAcquire(status.id);

                if (connection)
                    connection->requestState(moriarty::engine::system::SHUTDOWN);
            }
        }

        machines.processOnce();

        if (stopping && ++stoppingPasses >= demonstrationStopPassLimit)
        {
            std::cout << "SYNTHETIC: settlement window exhausted; exiting.\n";
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassCadence);
    }

    std::cout << '\n';
    std::cout << "SYNTHETIC: demonstration finished.\n";
    std::cout << "SYNTHETIC: listening endpoint bound: " << listener->boundEndpoint().describe() << '\n';
    std::cout << "SYNTHETIC: connections accepted: " << listener->acceptedCount() << '\n';
    std::cout << "SYNTHETIC: diagnostic records emitted: " << diagnostics->emittedCount() << '\n';
    std::cout << "SYNTHETIC: diagnostic publications reached: " << context->diagnostics().publishedCount() << '\n';
    std::cout << "SYNTHETIC: malformed diagnostic records: " << context->diagnostics().malformedCount() << '\n';
    std::cout << "SYNTHETIC: instances retired: " << machines.retiredCount() << '\n';

    return 0;
}

}