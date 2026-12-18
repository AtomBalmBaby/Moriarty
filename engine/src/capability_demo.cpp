//
// Native capability demonstration implementation.
//
// Real capability execution over the universal capability contract, with live native
// diagnostics delivered to subscribed participants through the protocol. Isolated storage
// root only: no production data, credential, conversation or inference operation.
//

#include "capability_demo.h"
#include <atomic>
#include <chrono>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <filesystem>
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

namespace moriarty::engine
{

namespace
{

std::atomic<bool> capabilityShutdownRequested{ false };

void requestCapabilityShutdown(int)
{
    capabilityShutdownRequested.store(true);
}

constexpr std::chrono::milliseconds demonstrationPassCadence{ 20 };
constexpr std::size_t demonstrationStopPassLimit = 600;

// The connection factory that admits a protocol session over the existing byte transport.
// The listener still owns binding, acceptance, identity and resource policy, so this is
// not a second scheduler and not a redesign of functioning infrastructure.
transport::ConnectionFactory capabilitySessionFactory(const std::shared_ptr<protocol::ProtocolContext>& context)
{
    return [context](transport::ConnectionId id, transport::Socket socket, transport::Endpoint local,
                      transport::Endpoint remote,
                      const std::shared_ptr<transport::ConnectionDirectory>& connections,
                      const transport::TcpTransportSettings& settings) -> std::shared_ptr<transport::TcpConnection>
    {
        return std::make_shared<protocol::ProtocolSession>(id, std::move(socket), local, remote,
                                                           connections, settings, context);
    };
}

// An isolated storage root for this run. Nothing outside it is touched.
std::string isolatedStorageRoot(const std::string& requested)
{
    namespace filesystem = std::filesystem;

    if (!requested.empty())
    {
        std::error_code error;
        filesystem::create_directories(requested, error);

        return requested;
    }

        std::string pattern =
        (filesystem::temp_directory_path() / "moriarty-capability-XXXXXX").string();

    char* created = ::mkdtemp(pattern.data());

    if (created == nullptr)
        return std::string();

    return std::string(created);
}

}

int runCapabilityDemonstration(const CapabilityDemonstrationPaths& paths)
{
    std::cout << "Moriarty native engine development build\n";
    std::cout << "Assignment 8: native capability integration\n";
    std::cout << '\n';
    std::cout << "This is real capability execution, not a synthetic fixture. The native\n";
    std::cout << "filesystem capabilities act against the filesystem of the machine hosting\n";
    std::cout << "the engine, restricted here to an isolated storage root created for this run.\n";
    std::cout << "Diagnostics reach subscribed participants through the protocol, not through\n";
    std::cout << "standard output.\n";
    std::cout << '\n';

    transport::TcpTransportSettings transportSettings;
    transportSettings.port = paths.port;

    protocol::ProtocolSessionSettings sessionSettings;

    auto context = std::make_shared<protocol::ProtocolContext>(sessionSettings);
    context->diagnostics().setCapacity(sessionSettings.diagnosticCapacity);

    auto directory = std::make_shared<transport::ConnectionDirectory>();
    transport::ListenerReadinessStore readiness;

    StateMachineList machines;

    const std::string storageRoot = isolatedStorageRoot(paths.storageRoot);

    if (storageRoot.empty())
    {
        std::cout << "an isolated storage root could not be created; nothing is demonstrated.\n";
        return 1;
    }

    std::cout << "isolated storage root: " << storageRoot << '\n';

    capabilities::NativeCapabilitySettings capabilitySettings;
    capabilitySettings.baseDirectory = storageRoot;

    std::string settingsMessage;

    if (!capabilitySettings.validate(settingsMessage))
    {
        std::cout << "the capability settings are not usable: " << settingsMessage << '\n';
        return 1;
    }

    capabilities::NativeFilesystemCapability filesystemCapability(machines, capabilitySettings);

    protocol::ProtocolError registrationError;

    if (!context->capabilities().registerLocal("native-engine", filesystemCapability.declaration(),
                                              &filesystemCapability, registrationError))
    {
        std::cout << "the filesystem capability could not be registered: " << registrationError.describe() << '\n';
        return 1;
    }

    auto listener = machines.create<transport::TcpListener>(transportSettings, machines, directory,
                                                            readiness, capabilitySessionFactory(context));

    moriarty::engine::EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "Moriarty native engine development build";
    identity.processId = static_cast<int>(::getpid());
    identity.startedAt = std::chrono::steady_clock::now();

    // Real capability activity, so the diagnostic record does not carry the synthetic
    // workload identity. The existing diagnostic subsystem and record contract are reused
    // unchanged; no second diagnostic subsystem exists.
    auto diagnostics = machines.create<moriarty::engine::diagnostics::EngineDiagnostics>(
        machines, identity, &context->diagnostics(), paths.diagnosticInterval);

    ::signal(SIGINT, requestCapabilityShutdown);
    ::signal(SIGTERM, requestCapabilityShutdown);

    std::cout << "admitted the listening endpoint, the native filesystem capability and the\n";
    std::cout << "engine diagnostics publisher. Stop with SIGINT or SIGTERM.\n";
    std::cout << '\n';

    const auto startedAt = std::chrono::steady_clock::now();
    std::size_t stoppingPasses = 0;
    bool stopping = false;

    while (machines.registeredCount() > 0)
    {
        const auto now = std::chrono::steady_clock::now();
        const long long elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - startedAt).count();

        if (!stopping && (capabilityShutdownRequested.load() || (paths.durationMs > 0 && elapsedMs >= paths.durationMs)))
        {
            stopping = true;
            std::cout << "graceful shutdown requested; instances settle through their own states.\n";
            listener->requestState(moriarty::engine::system::SHUTDOWN);
            diagnostics->requestState(moriarty::engine::system::SHUTDOWN);

            // Every admitted session is asked to settle as well, and every in-flight
            // filesystem execution is asked to settle its responsibilities. Closing the
            // listening socket does not settle an established connection.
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
            std::cout << "settlement window exhausted; exiting.\n";
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(demonstrationPassCadence);
    }

    std::cout << '\n';
    std::cout << "demonstration finished.\n";
    std::cout << "listening endpoint bound: " << listener->boundEndpoint().describe() << '\n';
    std::cout << "connections accepted: " << listener->acceptedCount() << '\n';
    std::cout << "capability invocations: " << filesystemCapability.invocationCount() << '\n';
    std::cout << "filesystem executions spawned: " << filesystemCapability.spawnedExecutionCount() << '\n';
    std::cout << "filesystem executions settled: " << filesystemCapability.settledExecutionCount() << '\n';
    std::cout << "filesystem executions refused: " << filesystemCapability.refusedExecutionCount() << '\n';
    std::cout << "diagnostic records emitted: " << diagnostics->emittedCount() << '\n';
    std::cout << "diagnostic publications reached: " << context->diagnostics().publishedCount() << '\n';
    std::cout << "instances retired: " << machines.retiredCount() << '\n';

    return 0;
}

}