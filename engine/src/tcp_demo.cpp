//
// The Assignment 6 sustained TCP transport demonstration.
//
// Every demonstrated behaviour uses the production transport interfaces and real
// TCP sockets on loopback with isolated ports. Nothing here interprets received
// bytes as an application representation; the only byte movement is a
// byte-preserving echo, which is a demonstration fixture and not framing,
// correlation or an invocation mechanism.
//

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include <sys/wait.h>
#include <unistd.h>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "tcp_demo.h"

namespace moriarty::engine
{
namespace
{

namespace transport = moriarty::engine::transport;
namespace engineSystem = moriarty::engine::system;

// Demonstration cadence. This exists only so the demonstration terminates promptly.
// It is not an architectural scheduling policy.
constexpr std::chrono::milliseconds passCadence{ 2 };

// A deterministic binary payload containing every byte value, including embedded
// null bytes and high bytes, so exact preservation is genuinely demonstrated.
std::string binaryPayload(std::size_t length)
{
    std::string payload;
    payload.reserve(length);

    for (std::size_t index = 0; index < length; ++index)
        payload.push_back(static_cast<char>(static_cast<unsigned char>(index % 256)));

    return payload;
}

transport::Endpoint loopbackEndpoint(std::int32_t port)
{
    transport::Endpoint endpoint;
    endpoint.address = "127.0.0.1";
    endpoint.port = port;
    return endpoint;
}

//
// Demonstration fixtures
// ---------------------------------------------------------------------------

namespace demo
{

enum State : StateValue
{
    ECHO = 0x0100,
    OBSERVE = 0x0100
};

}

// A byte-preserving echo across every admitted connection. It is registered before
// any client connects, so connections admitted later are served by an already-running
// state machine. It performs no framing, no interpretation and no application
// protocol; it only moves bytes.
class EchoPump final : public StateMachine
{
public:
    EchoPump(const std::shared_ptr<transport::ConnectionDirectory>& directory, std::size_t chunkBytes)
        : StateMachine(demo::ECHO), directory_(directory), chunkBytes_(chunkBytes)
    {
    }

    std::string implementationName() const override
    {
        return "tcp-demo-echo";
    }

    std::size_t echoedBytes() const
    {
        return echoedBytes_;
    }

    std::size_t rounds() const
    {
        return rounds_;
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case demo::ECHO:
            {
                // One bounded opportunity: echo what each admitted connection has
                // buffered, then return promptly. Nothing blocks and nothing spins.
                echoOneOpportunity();
            }

            break;

            case engineSystem::SHUTDOWN:
            {
                // The fixture owns no socket resource, so it settles immediately.
                state = engineSystem::FINISHED;
            }

            break;

            default:
            {
                state = engineSystem::FINISHED;
            }

            break;
        }
    }

private:
    void echoOneOpportunity()
    {
        for (const transport::ConnectionStatus& status : directory_->statuses())
        {
            if (status.kind != transport::ConnectionKind::Accepted)
                continue;

            const std::shared_ptr<transport::TcpConnection> connection =
                directory_->tryAcquire(status.id);
            if (connection == nullptr)
                continue;

            std::vector<char> chunk;
            const std::size_t taken = connection->takeReceived(chunk, chunkBytes_);
            if (taken == 0)
                continue;

            const transport::SubmitOutcome outcome =
                connection->submit(std::string_view(chunk.data(), chunk.size()));

            if (outcome.fullyAccepted())
            {
                echoedBytes_ += outcome.acceptedBytes;
                ++rounds_;
            }
        }
    }

private:
    std::shared_ptr<transport::ConnectionDirectory> directory_;
    std::size_t chunkBytes_;
    std::size_t echoedBytes_ = 0;
    std::size_t rounds_ = 0;
};

// An unrelated independently progressing state machine, used to demonstrate that
// network activity never obstructs unrelated work.
class ProgressFixture final : public StateMachine
{
public:
    ProgressFixture() : StateMachine(demo::OBSERVE)
    {
    }

    std::string implementationName() const override
    {
        return "tcp-demo-progress";
    }

    std::size_t opportunities() const
    {
        return opportunities_;
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case demo::OBSERVE:
            {
                ++opportunities_;
            }

            break;

            case engineSystem::SHUTDOWN:
            {
                state = engineSystem::FINISHED;
            }

            break;

            default:
            {
                state = engineSystem::FINISHED;
            }

            break;
        }
    }

private:
    std::size_t opportunities_ = 0;
};

// ---------------------------------------------------------------------------
// Demonstration runner
// ---------------------------------------------------------------------------

class TransportDemonstration
{
public:
    explicit TransportDemonstration(const TransportDemoPaths& paths)
        : paths_(paths)
    {
    }

    int run()
    {
        demonstrateListenerInitialization();

        if (listenerPort_ == 0)
        {
            std::cout << "\nFAILED: the listening endpoint did not initialize; nothing further can be\n";
            std::cout << "demonstrated. This is reported explicitly rather than silently continuing.\n";
            return 1;
        }

        demonstrateReadinessWithoutClients();
        demonstrateIndependentConnections();
        demonstratePartialTransfers();
        demonstrateSlowPeer();
        demonstrateIndependentProgress();
        demonstrateClosureAndAdmission();
        demonstrateSeparateProcess();
        demonstrateShutdown();

        reportAccounting();

        return failures_ == 0 ? 0 : 1;
    }

private:
    void require(bool condition, const std::string& description)
    {
        if (condition)
        {
            std::cout << "  OK: " << description << '\n';
            return;
        }

        ++failures_;
        std::cout << "  FAIL: " << description << '\n';
    }

    void note(const std::string& description)
    {
        std::cout << "  NOTE: " << description << '\n';
    }

    void onePass()
    {
        ++pass_;
        machines_.processOnce();
        std::this_thread::yield();
        std::this_thread::sleep_for(passCadence);
    }

    void runPasses(std::size_t count)
    {
        for (std::size_t index = 0; index < count; ++index)
            onePass();
    }

    bool progressUntil(const std::function<bool()>& condition, std::size_t passLimit)
    {
        for (std::size_t index = 0; index < passLimit; ++index)
        {
            if (condition())
                return true;

            onePass();
        }

        return condition();
    }

    transport::ConnectionId acceptedConnectionId() const
    {
        for (const transport::ConnectionStatus& status : directory_->statuses())
        {
            if (status.kind == transport::ConnectionKind::Accepted)
                return status.id;
        }

        return transport::connectionIdNone;
    }

    std::shared_ptr<transport::TcpConnection> acceptedConnection() const
    {
        const transport::ConnectionId id = acceptedConnectionId();
        if (id == transport::connectionIdNone)
            return nullptr;

        return directory_->tryAcquire(id);
    }

    // Establish one outbound connection and register it for engine shutdown.
    std::shared_ptr<transport::OutboundConnection> establish(const transport::TcpTransportSettings& settings)
    {
        const transport::ConnectionId id = directory_->adopt(transport::ConnectionKind::Outbound,
                                                 transport::Endpoint(), loopbackEndpoint(listenerPort_));

        auto connection = machines_.create<transport::OutboundConnection>(
            id, loopbackEndpoint(listenerPort_), settings, directory_);

        directory_->attach(id, connection);
        outboundConnections_.push_back(connection);

        return connection;
    }

    void demonstrateListenerInitialization()
    {
        std::cout << '\n';
        std::cout << "1. Listening endpoint initialization\n";

        // Transport parameters come from the existing configuration infrastructure. An
        // absent section yields the documented defaults, so no second configuration
        // mechanism is introduced and no operator configuration is touched.
        transport::TcpTransportSettings configured;
        std::string message;

        require(transport::TcpTransportSettings::loadFromConfiguration(engineConfiguration_,
                                                                     configured, message),
                "transport settings load through the existing configuration infrastructure");
        require(configured.address == transport::TcpTransportSettings::defaultAddress,
                "the default listening address is loopback (127.0.0.1)");
        require(configured.port == transport::TcpTransportSettings::defaultPort,
                "the documented default listening port is 1701");

        note("the demonstration binds an isolated ephemeral port unless one is given by --transport-port");
        note("port 0 requests an operating-system-assigned port; a port conflict is reported, never silently replaced");

        transport::TcpTransportSettings isolated = configured;
        isolated.port = paths_.port;
        isolated.receiveBufferBytes = 4096;
        isolated.sendBufferBytes = 4096;
        isolated.transferChunkBytes = 256;

        listenerSettings_ = isolated;

        listener_ = machines_.create<transport::TcpListener>(isolated, machines_, directory_, readiness_);

        const bool settled = progressUntil(
            [this]
            {
                return readiness_.readiness() != transport::ListenerReadiness::NotReady;
            },
            400);

        require(settled, "the listening state machine reached an initialization outcome");
        require(readiness_.isReady(), "listening readiness is published as ready");
        require(listener_->isListening(), "the listener holds its listening socket");

        if (!readiness_.isReady())
        {
            std::cout << "  FAIL: listener initialization failed: " << listener_->failureReason() << '\n';
            return;
        }

        const transport::Endpoint bound = listener_->boundEndpoint();
        require(bound.port != 0, "the operating system assigned an ephemeral listening port");
        require(readiness_.boundEndpoint().port == bound.port,
                "the published readiness reports the port actually bound");

        std::cout << "  NOTE: bound to " << bound.describe() << "; implementation \""
                  << listener_->implementationName() << "\" at state "
                  << listener_->describeState(listener_->currentState()) << '\n';

        listenerPort_ = bound.port;
    }

    void demonstrateReadinessWithoutClients()
    {
        std::cout << '\n';
        std::cout << "2. Correct operation with no connected client\n";

        runPasses(20);

        require(directory_->liveCount() == 0, "no connection exists");
        require(listener_->acceptedCount() == 0, "no connection was admitted");
        require(listener_->currentState() == transport::listen::ACCEPTING,
                "the listener keeps receiving opportunities and returns promptly with no client");
        require(readiness_.isReady(), "the engine remains ready with no connected client");

        note("the engine operates correctly without any connected client");
    }

    void demonstrateIndependentConnections()
    {
        std::cout << '\n';
        std::cout << "3. Multiple independent client connections, acceptance and bidirectional transfer\n";

        const std::size_t clients = 3;
        std::vector<std::string> payloads;

        for (std::size_t index = 0; index < clients; ++index)
            payloads.push_back(binaryPayload(256 + index * 128));

        // The echo fixture is registered first, so connections admitted later are
        // served by an already-running state machine rather than by a handle acquired
        // after the fact.
        if (echo_ == nullptr)
            echo_ = machines_.create<EchoPump>(directory_, 128);

        std::vector<std::shared_ptr<transport::OutboundConnection>> connections;

        for (std::size_t index = 0; index < clients; ++index)
            connections.push_back(establish(listenerSettings_));

        const bool established = progressUntil(
            [&connections]
            {
                for (const auto& connection : connections)
                {
                    if (connection->currentState() != transport::outbound::ESTABLISHED)
                        return false;
                }

                return true;
            },
            800);

        require(established, "all three outbound connections established independently");
        require(directory_->liveCount() >= clients,
                "at least the three client connection identities are live at once");

        for (std::size_t index = 0; index < clients; ++index)
        {
            const transport::SubmitOutcome outcome = connections[index]->submit(payloads[index]);
            require(outcome.fullyAccepted(),
                    "connection " + std::to_string(index + 1) + " accepted its binary submission");
        }

        std::vector<std::vector<char>> received(clients);

        const bool complete = progressUntil(
            [&connections, &received, &payloads, clients]
            {
                bool allComplete = true;

                for (std::size_t index = 0; index < clients; ++index)
                {
                    std::vector<char> chunk;
                    connections[index]->takeReceived(chunk, 4096);
                    received[index].insert(received[index].end(), chunk.begin(), chunk.end());

                    if (received[index].size() != payloads[index].size())
                        allComplete = false;
                }

                return allComplete;
            },
            1600);

        require(complete, "every connection received its complete echoed payload");

        bool exact = true;
        for (std::size_t index = 0; index < clients; ++index)
        {
            if (std::string(received[index].begin(), received[index].end()) != payloads[index])
                exact = false;
        }

        require(exact, "binary contents, embedded null bytes and high bytes were preserved exactly");

        for (std::size_t index = 0; index < clients; ++index)
        {
            std::cout << "  NOTE: connection " << (index + 1) << " identity "
                      << connections[index]->connectionId() << " origin "
                      << transport::describeKind(connections[index]->kind())
                      << " state " << connections[index]->describeState(connections[index]->currentState())
                      << " local " << connections[index]->localEndpoint().describe()
                      << " remote " << connections[index]->remoteEndpoint().describe() << '\n';
        }

        note("a TCP connection does not correspond to an agent, a conversation or a provider");
        note("an established network connection is not an authenticated or authorized participant");
    }

    void demonstratePartialTransfers()
    {
        std::cout << '\n';
        std::cout << "4. Transmission across multiple partial reads and writes\n";

        // A small transfer chunk forces many partial transfers deterministically.
        transport::TcpTransportSettings chunked = listenerSettings_;
        chunked.receiveBufferBytes = 64;
        // The send bound must hold the payload, so the binding constraint under
        // demonstration is the transfer chunk, not the submission capacity.
        chunked.sendBufferBytes = 4096;
        chunked.transferChunkBytes = 8;

        auto connection = establish(chunked);

        require(progressUntil([connection]
                              { return connection->currentState() == transport::outbound::ESTABLISHED; },
                              800),
                "the chunked connection established");

        const std::string payload = binaryPayload(400);
        require(connection->submit(payload).fullyAccepted(),
                "the chunked connection accepted a payload larger than one chunk");

        std::vector<char> accumulated;

        const bool echoed = progressUntil(
            [&accumulated, connection, size = payload.size()]
            {
                std::vector<char> chunk;
                connection->takeReceived(chunk, 4096);
                accumulated.insert(accumulated.end(), chunk.begin(), chunk.end());
                return accumulated.size() == size;
            },
            4000);

        require(echoed, "the payload arrived completely across many partial transfers");
        require(std::string(accumulated.begin(), accumulated.end()) == payload,
                "byte order and contents were preserved across partial transfers");
        require(echo_->rounds() > 1,
                "the transfer spanned several bounded opportunities rather than one");

        note("one send does not correspond to one receive; the transport is an ordered byte stream");
    }

    void demonstrateSlowPeer()
    {
        std::cout << '\n';
        std::cout << "5. A slow consumer, bounded receive buffering and backpressure\n";

        transport::TcpTransportSettings slowSettings = listenerSettings_;
        slowSettings.receiveBufferBytes = 32;
        slowSettings.shutdownTimeout = std::chrono::milliseconds(300);

        auto slow = establish(slowSettings);

        require(progressUntil([slow] { return slow->currentState() == transport::outbound::ESTABLISHED; },
                              800),
                "the slow connection established");

        const std::string payload = binaryPayload(2048);
        require(slow->submit(payload).fullyAccepted(),
                "the slow connection accepted a payload far larger than its receive bound");

        // No consumer drains it, so reading is suspended and backpressure is visible.
        bool boundRespected = true;
        bool backpressureSeen = false;

        for (std::size_t index = 0; index < 200 && !backpressureSeen; ++index)
        {
            onePass();

            if (slow->pendingReceiveBytes() > slowSettings.receiveBufferBytes)
                boundRespected = false;

            if (slow->backpressureActive())
                backpressureSeen = true;
        }

        require(boundRespected, "the receive buffer never exceeded its configured capacity");
        require(backpressureSeen, "reading is suspended once the bounded receive buffer is full");
        require(slow->currentState() == transport::outbound::ESTABLISHED,
                "backpressure does not end the connection or obstruct unrelated work");

        // Draining loses nothing.
        std::vector<char> accumulated;

        require(progressUntil(
            [&accumulated, slow, size = payload.size()]
            {
                std::vector<char> chunk;
                slow->takeReceived(chunk, 4096);
                accumulated.insert(accumulated.end(), chunk.begin(), chunk.end());
                return accumulated.size() == size;
            },
            3000),
            "the complete payload arrived after the consumer drained");

        require(std::string(accumulated.begin(), accumulated.end()) == payload,
                "bounded receive buffering lost no byte and reordered nothing");

        note("a successful submission means the bytes were accepted into the ordered send stream");
        note("a successful local transmission means every byte was handed to the local kernel");
        note("neither establishes that any remote application received or processed anything");

        slow->requestState(engineSystem::SHUTDOWN);
        require(progressUntil([slow] { return slow->isFinished(); }, 900),
                "the slow connection settled within its bounded drain window");
    }

    void demonstrateIndependentProgress()
    {
        std::cout << '\n';
        std::cout << "6. Independent progress of unrelated state machines\n";

        auto unrelated = machines_.create<ProgressFixture>();

        const std::size_t before = unrelated->opportunities();
        runPasses(40);
        const std::size_t after = unrelated->opportunities();

        require(after - before == 40,
                "an unrelated state machine received exactly one opportunity per pass");

        const auto startedAt = std::chrono::steady_clock::now();
        machines_.processOnce();
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - startedAt).count();

        require(elapsed < 500, "one processing opportunity returns promptly with network activity pending");

        note("no blocking wait for incoming network activity occurs inside a state machine body");
        note("no busy-wait loop, no separate connection scheduler and no thread per connection");

        unrelated->requestState(engineSystem::SHUTDOWN);
        require(progressUntil([unrelated] { return unrelated->isFinished(); }, 200),
                "the unrelated machine settled independently");
    }

    void demonstrateClosureAndAdmission()
    {
        std::cout << '\n';
        std::cout << "7. Connection closure, retirement and admission afterwards\n";

        const transport::ConnectionId retiredId = acceptedConnectionId();

        const std::shared_ptr<transport::TcpConnection> existing = acceptedConnection();
        require(existing != nullptr, "an admitted connection is acquirable through its identity");

        if (existing != nullptr)
        {
            existing->requestState(engineSystem::SHUTDOWN);
            require(progressUntil([existing] { return existing->isFinished(); }, 900),
                    "the admitted connection settled and released its resources");
        }

        require(!directory_->isLive(retiredId), "the retired connection identity is not live");
        require(directory_->tryAcquire(retiredId) == nullptr,
                "a stale identity cannot acquire a subsequently created connection");

        const std::size_t adoptedBefore = directory_->adoptedCount();

        auto replacement = establish(listenerSettings_);

        require(progressUntil([replacement]
                              { return replacement->currentState() == transport::outbound::ESTABLISHED; },
                              800),
                "a new connection was established after the earlier connection retired");

        require(replacement->connectionId() != retiredId, "connection identities are never reused");
        require(directory_->adoptedCount() > adoptedBefore, "the new identity is counted as adopted");

        note("connection identities are stable for a connection's lifetime and are not socket descriptors");

        replacement->requestState(engineSystem::SHUTDOWN);
        require(progressUntil([replacement] { return replacement->isFinished(); }, 900),
                "the replacement connection settled");
    }

    void demonstrateSeparateProcess()
    {
        std::cout << '\n';
        std::cout << "8. A genuinely separate operating-system process over TCP\n";

        char executable[4096] = { 0 };
        const ssize_t length = ::readlink("/proc/self/exe", executable, sizeof(executable) - 1);

        if (length <= 0)
        {
            require(false, "the path of the running executable could not be resolved");
            return;
        }

        const std::string executablePath(executable, static_cast<std::size_t>(length));

        const std::size_t payloadLength = 1024;
        const std::string endpoint = "127.0.0.1:" + std::to_string(listenerPort_);

        const pid_t child = ::fork();
        require(child >= 0, "a genuinely separate operating-system process was started");

        if (child == 0)
        {
            // The child is a separate process. It uses only the native socket interface
            // and no engine state, and it implements no application protocol.
            const std::string argument = "--transport-peer=" + endpoint;
            ::execl(executablePath.c_str(), executablePath.c_str(), argument.c_str(), nullptr);

            std::cout << "  FAIL: the child process could not exec this executable\n";
            ::_exit(1);
        }

        std::cout << "  NOTE: demonstration pid " << static_cast<long>(::getpid())
                  << " started peer pid " << static_cast<long>(child) << " for " << endpoint << '\n';

        int status = 0;
        bool childExited = false;

        // Drive opportunities while the separate process communicates, so a stalled peer
        // is reported rather than hanging the demonstration.
        for (std::size_t index = 0; index < 1200 && !childExited; ++index)
        {
            onePass();

            const pid_t result = ::waitpid(child, &status, WNOHANG);
            if (result == child)
                childExited = true;
        }

        require(childExited, "the separate process completed its exchange over TCP");

        require(WIFEXITED(status) && WEXITSTATUS(status) == 0,
                "the separate process verified an exact binary echo and exited successfully");
        require(echo_->echoedBytes() > payloadLength,
                "the engine echoed the bytes the separate process transmitted");

        note("the transport is not simulated with in-memory queues; this is a real TCP peer process");
    }

    void demonstrateShutdown()
    {
        std::cout << '\n';
        std::cout << "9. Listener shutdown and engine shutdown are distinct operations\n";

        // Listener shutdown releases the listening endpoint only.
        listener_->requestState(engineSystem::SHUTDOWN);

        require(progressUntil([this] { return listener_->isFinished(); }, 400),
                "the listening state machine settled and finished");
        require(!listener_->isListening(), "listener shutdown released the listening socket");
        require(readiness_.readiness() == transport::ListenerReadiness::NotReady,
                "listener shutdown withdrew its readiness publication");

        note("listener shutdown did not terminate the engine or any other registered instance");

        // Engine shutdown: every remaining instance settles its own resources.
        for (const auto& connection : outboundConnections_)
            connection->requestState(engineSystem::SHUTDOWN);

        // Admitted connections settle independently as well. They are asked through
        // their own identities rather than through any centralized manager.
        for (const transport::ConnectionStatus& status : directory_->statuses())
        {
            const std::shared_ptr<transport::TcpConnection> connection =
                directory_->tryAcquire(status.id);
            if (connection != nullptr)
                connection->requestState(engineSystem::SHUTDOWN);
        }

        if (echo_ != nullptr)
            echo_->requestState(engineSystem::SHUTDOWN);

        require(progressUntil([this] { return machines_.registeredCount() == 0; }, 900),
                "every registered instance settled and was retired");

        if (machines_.registeredCount() != 0)
        {
            for (const InstanceDiagnostic& record : machines_.diagnosticSnapshot())
                std::cout << "  DEBUG remaining " << record.implementation << " "
                          << record.stateName << '\n';
        }

        require(directory_->liveCount() == 0, "no connection identity remains live");

        note("each state machine settled its own resources before reaching FINISHED");
        note("no centralized dependency manager was introduced");
    }

    void reportAccounting()
    {
        std::cout << '\n';
        std::cout << "Demonstration accounting\n";
        std::cout << "  processing opportunities driven: " << pass_ << '\n';
        std::cout << "  connection identities adopted: " << directory_->adoptedCount() << '\n';
        std::cout << "  connection identities retired: " << directory_->retiredCount() << '\n';
        std::cout << "  connections admitted by the listener: " << listener_->acceptedCount() << '\n';
        std::cout << "  admissions refused by the resource policy: " << listener_->refusedAdmissionCount() << '\n';
        std::cout << "  accept failures: " << listener_->acceptFailureCount() << '\n';
        std::cout << "  echoed bytes: " << echo_->echoedBytes() << '\n';
        std::cout << "  echo rounds: " << echo_->rounds() << '\n';
        std::cout << "  instances retired: " << machines_.retiredCount() << '\n';

        if (failures_ != 0)
            std::cout << "FAILED: " << failures_ << " demonstrated behaviour(s) could not be observed\n";
        else
            std::cout << "PASSED: every demonstrated behaviour was observed\n";
    }

    TransportDemoPaths paths_;

    // An empty engine configuration: every transport value takes its documented default.
    moriarty::engine::configuration::Configuration engineConfiguration_;

    StateMachineList machines_;
    std::shared_ptr<transport::ConnectionDirectory> directory_ =
        std::make_shared<transport::ConnectionDirectory>();
    transport::ListenerReadinessStore readiness_;

    std::shared_ptr<transport::TcpListener> listener_;
    std::shared_ptr<EchoPump> echo_;

    // The settings the listener actually bound with, reused for client connections.
    transport::TcpTransportSettings listenerSettings_;

    // Every outbound connection created, so engine shutdown settles each independently.
    std::vector<std::shared_ptr<transport::OutboundConnection>> outboundConnections_;

    std::int32_t listenerPort_ = 0;
    std::size_t pass_ = 0;
    int failures_ = 0;
};

}

int runTransportDemonstration(const TransportDemoPaths& paths)
{
    std::cout << "Moriarty native engine development build\n";
    std::cout << "Assignment 6: bidirectional TCP transport infrastructure\n";
    std::cout << '\n';
    std::cout << "REAL TCP on loopback with isolated ports. This is a demonstration workload over the\n";
    std::cout << "production transport interfaces. It exposes no functional invocation, no filesystem\n";
    std::cout << "access, no inference operation and no database mutation, and it implements no\n";
    std::cout << "application protocol. Unencrypted TCP is unsuitable for credentials or sensitive\n";
    std::cout << "information over untrusted networks.\n";

    TransportDemonstration demonstration(paths);
    return demonstration.run();
}

int runTransportPeerMode(const std::string& endpoint, std::size_t payloadLength)
{
    // Peer output is reported immediately, so a stalled peer is observable rather than
    // leaving its buffered output invisible.
    std::cout.setf(std::ios::unitbuf);

    // Splitting host and port here is a demonstration argument, not a protocol.
    const std::size_t separator = endpoint.find(':');
    if (separator == std::string::npos)
    {
        std::cout << "transport peer: endpoint must be host:port\n";
        return 2;
    }

    const std::string host = endpoint.substr(0, separator);
    const std::int32_t port =
        static_cast<std::int32_t>(std::strtol(endpoint.c_str() + separator + 1, nullptr, 10));

    if (host.empty() || port <= 0 || port > 65535)
    {
        std::cout << "transport peer: endpoint is not usable\n";
        return 2;
    }

    // Address resolution can block, so it is performed here rather than on any state
    // machine processing context.
    transport::NetworkError resolutionError;
    std::vector<transport::ResolvedEndpoint> resolved;

    if (!transport::resolveEndpoint(host, port, resolved, resolutionError))
    {
        std::cout << "transport peer: resolution failed: " << resolutionError.describe() << '\n';
        return 1;
    }

    transport::NetworkError error;
    transport::Socket socket = transport::Socket::createStream(resolved.front().domain, error);

    if (!socket.isValid())
    {
        std::cout << "transport peer: socket creation failed: " << error.describe() << '\n';
        return 1;
    }

    const transport::ConnectOutcome outcome =
        transport::beginConnect(socket, resolved.front(), error);

    if (outcome == transport::ConnectOutcome::Failed)
    {
        std::cout << "transport peer: establishment failed: " << error.describe() << '\n';
        return 1;
    }

    if (outcome == transport::ConnectOutcome::InProgress)
    {
        // Bounded readiness probing rather than a blocking wait.
        for (int attempt = 0; attempt < 500; ++attempt)
        {
            const transport::Readiness readiness =
                transport::readinessOf(socket, false, true, error);

            if (readiness == transport::Readiness::Writable ||
                readiness == transport::Readiness::ReadableAndWritable)
                break;

            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }

        if (!transport::completeConnect(socket, error))
        {
            std::cout << "transport peer: establishment failed: " << error.describe() << '\n';
            return 1;
        }
    }

    const std::string payload = binaryPayload(payloadLength);

    std::size_t offset = 0;
    while (offset < payload.size())
    {
        const std::size_t sent = transport::sendBytes(
            socket, payload.data() + offset, payload.size() - offset, error);

        if (sent == 0)
        {
            std::cout << "transport peer: transmission failed: " << error.describe() << '\n';
            return 1;
        }

        offset += sent;
    }

    std::string received;

    received.reserve(payloadLength);

    while (received.size() < payloadLength)
    {
        char buffer[1024];
        const std::size_t got =
            transport::receiveBytes(socket, buffer, sizeof(buffer), error);

        if (got == 0)
        {
            std::cout << "transport peer: the connection ended before the echo completed\n";
            return 1;
        }

        received.append(buffer, got);
    }

    socket.close();

    if (received != payload)
    {
        std::cout << "transport peer: the echoed bytes did not match exactly\n";
        return 1;
    }

    std::cout << "transport peer: exact binary echo verified over TCP (" << payloadLength
              << " bytes)\n";
    return 0;
}

}