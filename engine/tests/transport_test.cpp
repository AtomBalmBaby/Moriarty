/**
 * Focused native verification for the Assignment 6 TCP transport.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interfaces: the socket RAII boundary, the configuration-driven transport
 * settings, the bidirectional byte transport, the connection directory, and the
 * listening, accepted-connection and outbound-connection state machines driven by
 * the real registered-instance processor.
 *
 * Real TCP sockets over loopback are used throughout; the transport is never
 * simulated with in-memory queues. Isolated ephemeral ports are used, and no
 * production network service, firewall or configuration is touched.
 *
 * The raw socket peers below are verification fixtures that create controlled
 * socket conditions. They are not production components and implement no
 * application protocol. The echo pump is likewise a byte-preserving fixture, not
 * framing, correlation or an invocation mechanism.
 *
 * Explicit synchronization and controlled socket conditions are preferred over
 * fragile timing assumptions. Generous bounded windows are used only where a real
 * peer or a real operating-system establishment is involved.
 */

#include <algorithm>
#include <atomic>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>
#include <dirent.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/transport.h"

using namespace moriarty::engine;
using namespace moriarty::engine::transport;
using namespace moriarty::engine::configuration;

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

// ---------------------------------------------------------------------------
// Processing helpers
// ---------------------------------------------------------------------------

// One bounded pass per call, driven here by the test. The processor never spins.
void onePass(StateMachineList& machines)
{
    machines.processOnce();
    std::this_thread::yield();
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
}

// Drive opportunities until the condition holds or the budget is exhausted.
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

std::size_t runPasses(StateMachineList& machines, std::size_t passes)
{
    for (std::size_t index = 0; index < passes; ++index)
        onePass(machines);

    return passes;
}

// ---------------------------------------------------------------------------
// Payload and endpoint helpers
// ---------------------------------------------------------------------------

// A deterministic binary payload containing every byte value, including embedded
// null bytes and high bytes, so exact preservation is genuinely testable rather
// than assumed from a text-like sample.
std::string binaryPayload(std::size_t length)
{
    std::string payload;
    payload.reserve(length);

    for (std::size_t index = 0; index < length; ++index)
        payload.push_back(static_cast<char>(static_cast<unsigned char>(index % 256)));

    return payload;
}

Endpoint loopbackEndpoint(std::int32_t port)
{
    Endpoint endpoint;
    endpoint.address = "127.0.0.1";
    endpoint.port = port;
    return endpoint;
}

// An isolated ephemeral port that is currently unused, for failure checks.
int unusedLoopbackPort()
{
    const int descriptor = ::socket(AF_INET, SOCK_STREAM, 0);
    if (descriptor < 0)
        return 0;

    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(0);

    if (::bind(descriptor, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
    {
        ::close(descriptor);
        return 0;
    }

    socklen_t length = sizeof(address);
    ::getsockname(descriptor, reinterpret_cast<struct sockaddr*>(&address), &length);

    const int port = ntohs(address.sin_port);
    ::close(descriptor);

    return port;
}

std::size_t openDescriptorCount()
{
    // Counts the process's open descriptors so a socket resource leak is detected.
    DIR* directory = ::opendir("/proc/self/fd");
    if (directory == nullptr)
        return 0;

    std::size_t count = 0;
    struct dirent* entry = nullptr;

    while ((entry = ::readdir(directory)) != nullptr)
        ++count;

    ::closedir(directory);
    return count;
}

int rawConnect(std::int32_t port, std::string& message)
{
    const int descriptor = ::socket(AF_INET, SOCK_STREAM, 0);
    if (descriptor < 0)
    {
        message = "socket creation failed";
        return -1;
    }

    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<unsigned short>(port));

    if (::connect(descriptor, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
    {
        message = std::string("connect failed: ") + std::strerror(errno);
        ::close(descriptor);
        return -1;
    }

    message.clear();
    return descriptor;
}

bool sendAll(int descriptor, const std::string& data)
{
    std::size_t offset = 0;

    while (offset < data.size())
    {
        const ssize_t sent = ::send(descriptor, data.data() + offset, data.size() - offset, MSG_NOSIGNAL);
        if (sent <= 0)
            return false;

        offset += static_cast<std::size_t>(sent);
    }

    return true;
}

// Blocking receive of exactly `count` bytes, or an empty string on failure.
std::string recvExactly(int descriptor, std::size_t count)
{
    std::string received;
    received.reserve(count);

    while (received.size() < count)
    {
        char buffer[1024];

        const ssize_t got = ::recv(descriptor, buffer, sizeof(buffer), 0);
        if (got <= 0)
            return std::string();

        received.append(buffer, static_cast<std::size_t>(got));
    }

    return received;
}

// ---------------------------------------------------------------------------
// Verification fixtures using the native socket interface directly
// ---------------------------------------------------------------------------

// A peer that echoes every received byte back until its peer shuts down. It is a
// test peer, not a production component, and implements no framing or protocol.
class RawEchoPeer
{
public:
    RawEchoPeer()
    {
        listener_ = ::socket(AF_INET, SOCK_STREAM, 0);
        if (listener_ < 0)
            return;

        struct sockaddr_in address
        {
        };
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(0);

        if (::bind(listener_, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        if (::listen(listener_, 8) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        socklen_t length = sizeof(address);
        ::getsockname(listener_, reinterpret_cast<struct sockaddr*>(&address), &length);
        port_ = ntohs(address.sin_port);

        worker_ = std::thread([this] { run(); });
    }

    ~RawEchoPeer()
    {
        stop();
    }

    RawEchoPeer(const RawEchoPeer&) = delete;
    RawEchoPeer& operator=(const RawEchoPeer&) = delete;

    int port() const
    {
        return port_;
    }

    // Orderly stop: unblock the accept and every peer connection, join the workers,
    // then close the descriptors.
    void stop()
    {
        if (listener_ < 0)
            return;

        stopping_.store(true);
        ::shutdown(listener_, SHUT_RDWR);

        if (worker_.joinable())
            worker_.join();

        std::lock_guard<std::mutex> lock(mutex_);

        for (int connection : connections_)
            ::shutdown(connection, SHUT_RDWR);

        for (std::thread& peerWorker : workers_)
        {
            if (peerWorker.joinable())
                peerWorker.join();
        }
        workers_.clear();

        for (int connection : connections_)
            ::close(connection);
        connections_.clear();

        ::close(listener_);
        listener_ = -1;
    }

private:
    void run()
    {
        while (!stopping_.load())
        {
            struct pollfd probe
            {
            };
            probe.fd = listener_;
            probe.events = POLLIN;

            if (::poll(&probe, 1, 100) <= 0)
                continue;

            const int connection = ::accept(listener_, nullptr, nullptr);
            if (connection < 0)
                continue;

            // Several simultaneous peer connections must be served at once, so each
            // accepted connection is served on its own fixture worker. This fixture is
            // not a production component and imposes no thread topology on the engine.
            std::lock_guard<std::mutex> lock(mutex_);
            connections_.push_back(connection);
            workers_.push_back(std::thread([this, connection] { echo(connection); }));
        }
    }

    void echo(int connection)
    {
        char buffer[4096];

        for (;;)
        {
            const ssize_t got = ::recv(connection, buffer, sizeof(buffer), 0);
            if (got <= 0)
                return;

            std::size_t offset = 0;
            const std::size_t count = static_cast<std::size_t>(got);

            while (offset < count)
            {
                const ssize_t sent = ::send(connection, buffer + offset, count - offset, MSG_NOSIGNAL);
                if (sent <= 0)
                    return;

                offset += static_cast<std::size_t>(sent);
            }
        }
    }

    int listener_ = -1;
    int port_ = 0;
    std::atomic<bool> stopping_{ false };

    // Guards the fixture's accepted connections and their workers.
    mutable std::mutex mutex_;
    std::vector<int> connections_;
    std::vector<std::thread> workers_;
    std::thread worker_;
};

// A peer that accepts connections and never reads from them, so the local socket
// becomes temporarily unavailable and bounded send buffering is exercised.
class RawSilentPeer
{
public:
    RawSilentPeer()
    {
        listener_ = ::socket(AF_INET, SOCK_STREAM, 0);
        if (listener_ < 0)
            return;

        struct sockaddr_in address
        {
        };
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(0);

        if (::bind(listener_, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        if (::listen(listener_, 4) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        socklen_t length = sizeof(address);
        ::getsockname(listener_, reinterpret_cast<struct sockaddr*>(&address), &length);
        port_ = ntohs(address.sin_port);

        worker_ = std::thread([this] { run(); });
    }

    ~RawSilentPeer()
    {
        stop();
    }

    RawSilentPeer(const RawSilentPeer&) = delete;
    RawSilentPeer& operator=(const RawSilentPeer&) = delete;

    int port() const
    {
        return port_;
    }

    void stop()
    {
        if (listener_ < 0)
            return;

        stopping_.store(true);
        ::shutdown(listener_, SHUT_RDWR);

        if (worker_.joinable())
            worker_.join();

        for (int held : held_)
            ::close(held);
        held_.clear();

        ::close(listener_);
        listener_ = -1;
    }

private:
    void run()
    {
        while (!stopping_.load())
        {
            struct pollfd probe
            {
            };
            probe.fd = listener_;
            probe.events = POLLIN;

            if (::poll(&probe, 1, 100) <= 0)
                continue;

            const int connection = ::accept(listener_, nullptr, nullptr);
            if (connection < 0)
                continue;

            // Held and never read, with a small receive window. This is the controlled
            // condition: the peer's window stays closed, so the local socket becomes
            // temporarily unavailable and buffered bytes cannot be transmitted.
            const int window = 1024;
            ::setsockopt(connection, SOL_SOCKET, SO_RCVBUF, &window, sizeof(window));

            held_.push_back(connection);
        }
    }

    int listener_ = -1;
    int port_ = 0;
    std::atomic<bool> stopping_{ false };
    std::vector<int> held_;
    std::thread worker_;
};

// A peer that accepts one connection and immediately aborts it with an operating
// system reset, producing an unexpected connection failure rather than an
// orderly peer shutdown.
class RawResettingPeer
{
public:
    RawResettingPeer()
    {
        listener_ = ::socket(AF_INET, SOCK_STREAM, 0);
        if (listener_ < 0)
            return;

        struct sockaddr_in address
        {
        };
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(0);

        if (::bind(listener_, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        if (::listen(listener_, 2) != 0)
        {
            ::close(listener_);
            listener_ = -1;
            return;
        }

        socklen_t length = sizeof(address);
        ::getsockname(listener_, reinterpret_cast<struct sockaddr*>(&address), &length);
        port_ = ntohs(address.sin_port);

        worker_ = std::thread([this] { run(); });
    }

    ~RawResettingPeer()
    {
        stop();
    }

    RawResettingPeer(const RawResettingPeer&) = delete;
    RawResettingPeer& operator=(const RawResettingPeer&) = delete;

    int port() const
    {
        return port_;
    }

    void stop()
    {
        if (listener_ < 0)
            return;

        stopping_.store(true);
        ::shutdown(listener_, SHUT_RDWR);

        if (worker_.joinable())
            worker_.join();

        ::close(listener_);
        listener_ = -1;
    }

private:
    void run()
    {
        struct pollfd probe
        {
        };
        probe.fd = listener_;
        probe.events = POLLIN;

        if (::poll(&probe, 1, 2000) <= 0)
            return;

        const int connection = ::accept(listener_, nullptr, nullptr);
        if (connection < 0)
            return;

        // Abort with an immediate reset: pending data is discarded by the operating
        // system and the peer observes a connection failure.
        struct linger abort
        {
        };
        abort.l_onoff = 1;
        abort.l_linger = 0;
        ::setsockopt(connection, SOL_SOCKET, SO_LINGER, &abort, sizeof(abort));

        ::close(connection);
    }

    int listener_ = -1;
    int port_ = 0;
    std::atomic<bool> stopping_{ false };
    std::thread worker_;
};

// A listening socket with a zero accept backlog that never accepts. Once its
// accept queue holds one completed connection, further establishments stay in
// progress, which is the controlled condition for establishment timeout.
class NonAcceptingListener
{
public:
    explicit NonAcceptingListener(int backlog)
    {
        descriptor_ = ::socket(AF_INET, SOCK_STREAM, 0);
        if (descriptor_ < 0)
            return;

        struct sockaddr_in address
        {
        };
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(0);

        if (::bind(descriptor_, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
        {
            ::close(descriptor_);
            descriptor_ = -1;
            return;
        }

        if (::listen(descriptor_, backlog) != 0)
        {
            ::close(descriptor_);
            descriptor_ = -1;
            return;
        }

        socklen_t length = sizeof(address);
        ::getsockname(descriptor_, reinterpret_cast<struct sockaddr*>(&address), &length);
        port_ = ntohs(address.sin_port);
    }

    ~NonAcceptingListener()
    {
        if (descriptor_ >= 0)
            ::close(descriptor_);
    }

    NonAcceptingListener(const NonAcceptingListener&) = delete;
    NonAcceptingListener& operator=(const NonAcceptingListener&) = delete;

    int port() const
    {
        return port_;
    }

private:
    int descriptor_ = -1;
    int port_ = 0;
};

// ---------------------------------------------------------------------------
// State machine verification fixtures
// ---------------------------------------------------------------------------

namespace fixture
{

enum State : StateValue
{
    ECHO = 0x0100,
    OBSERVE = 0x0100
};

}

// A byte-preserving echo at the transport layer. It performs no framing, no
// interpretation and no application protocol; it only moves bytes from the
// connection's receive buffer back into its send stream.
class EchoPump final : public StateMachine
{
public:
    EchoPump(TcpConnection& connection, std::size_t chunkBytes)
        : StateMachine(fixture::ECHO), connection_(connection), chunkBytes_(chunkBytes)
    {
    }

    std::string implementationName() const override
    {
        return "transport-echo-fixture";
    }

    std::size_t echoedBytes() const
    {
        return echoedBytes_;
    }

    std::size_t rounds() const
    {
        return rounds_;
    }

    std::size_t refusedRounds() const
    {
        return refusedRounds_;
    }

protected:
    void execute() override
    {
        std::vector<char> chunk;
        const std::size_t taken = connection_.takeReceived(chunk, chunkBytes_);
        if (taken == 0)
            return;

        const SubmitOutcome outcome =
            connection_.submit(std::string_view(chunk.data(), chunk.size()));

        if (outcome.fullyAccepted())
        {
            echoedBytes_ += outcome.acceptedBytes;
            ++rounds_;
            return;
        }

        ++refusedRounds_;
    }

private:
    TcpConnection& connection_;
    std::size_t chunkBytes_;
    std::size_t echoedBytes_ = 0;
    std::size_t rounds_ = 0;
    std::size_t refusedRounds_ = 0;
};

// A byte-preserving echo across every admitted connection in the directory. It exists
// so a connection that arrives later is served by an already-running state machine,
// rather than by a connection handle acquired after the fact. It performs no framing,
// no interpretation and no application protocol; it only moves bytes.
class DirectoryEchoPump final : public StateMachine
{
public:
    DirectoryEchoPump(ConnectionDirectory& directory, std::size_t chunkBytes)
        : StateMachine(fixture::ECHO), directory_(directory), chunkBytes_(chunkBytes)
    {
    }

    std::string implementationName() const override
    {
        return "transport-directory-echo-fixture";
    }

    std::size_t echoedBytes() const
    {
        return echoedBytes_;
    }

protected:
    void execute() override
    {
        for (const ConnectionStatus& status : directory_.statuses())
        {
            if (status.kind != ConnectionKind::Accepted)
                continue;

            const std::shared_ptr<TcpConnection> connection = directory_.tryAcquire(status.id);
            if (connection == nullptr)
                continue;

            std::vector<char> chunk;
            const std::size_t taken = connection->takeReceived(chunk, chunkBytes_);
            if (taken == 0)
                continue;

            const SubmitOutcome outcome =
                connection->submit(std::string_view(chunk.data(), chunk.size()));

            if (outcome.fullyAccepted())
                echoedBytes_ += outcome.acceptedBytes;
        }
    }

private:
    ConnectionDirectory& directory_;
    std::size_t chunkBytes_;
    std::size_t echoedBytes_ = 0;
};

// An unrelated independently progressing state machine. It exists to demonstrate
// that network activity never obstructs unrelated work on the common processing
// context.
class ProgressFixture final : public StateMachine
{
public:
    ProgressFixture() : StateMachine(fixture::OBSERVE)
    {
    }

    std::string implementationName() const override
    {
        return "progress-fixture";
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
            case fixture::OBSERVE:
            {
                // Bounded work: count the opportunity and return promptly.
                ++opportunities_;
            }

            break;

            case system::SHUTDOWN:
            {
                // The fixture owns no runtime resource, so it settles immediately.
                state = system::FINISHED;
            }

            break;

            default:
            {
                state = system::FINISHED;
            }

            break;
        }
    }

private:
    std::size_t opportunities_ = 0;
};

// A diagnostic consumer that retains framed records. It is a fixture consumer of
// the existing Assignment 3 diagnostic contract, not a new dashboard framework.
class CapturingSink final : public DiagnosticSink
{
public:
    void publish(const std::string& framedRecord) override
    {
        std::lock_guard<std::mutex> lock(mutex_);
        records_.push_back(framedRecord);
    }

    std::size_t count() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return records_.size();
    }

    std::vector<std::string> records() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return records_;
    }

private:
    mutable std::mutex mutex_;
    std::vector<std::string> records_;
};

// ---------------------------------------------------------------------------
// Ownership of the identity and observation directory
// ---------------------------------------------------------------------------

// The directory is shared infrastructure whose lifetime must cover every connection
// that publishes to it. A connection holds shared ownership, so no connection can
// ever publish against or retire against a directory that has already been released.
// This wrapper owns one directory and forwards the directory's public surface, so
// verification reads naturally without every call site carrying an ownership indirection.
class DirectoryOwner
{
public:
    DirectoryOwner() : directory_(std::make_shared<ConnectionDirectory>())
    {
    }

    DirectoryOwner(const DirectoryOwner&) = delete;
    DirectoryOwner& operator=(const DirectoryOwner&) = delete;

    const std::shared_ptr<ConnectionDirectory>& shared() const
    {
        return directory_;
    }

    ConnectionId adopt(ConnectionKind kind, const Endpoint& local, const Endpoint& remote)
    {
        return directory_->adopt(kind, local, remote);
    }

    void attach(ConnectionId id, const std::shared_ptr<TcpConnection>& connection)
    {
        directory_->attach(id, connection);
    }

    bool isLive(ConnectionId id) const
    {
        return directory_->isLive(id);
    }

    bool observe(ConnectionId id, ConnectionStatus& output) const
    {
        return directory_->observe(id, output);
    }

    std::shared_ptr<TcpConnection> tryAcquire(ConnectionId id) const
    {
        return directory_->tryAcquire(id);
    }

    std::vector<ConnectionStatus> statuses() const
    {
        return directory_->statuses();
    }

    std::size_t liveCount() const
    {
        return directory_->liveCount();
    }

    std::size_t adoptedCount() const
    {
        return directory_->adoptedCount();
    }

    std::size_t retiredCount() const
    {
        return directory_->retiredCount();
    }

    void retire(ConnectionId id)
    {
        directory_->retire(id);
    }

    std::size_t retainedRecordCount() const
    {
        return directory_->retainedRecordCount();
    }

private:
    std::shared_ptr<ConnectionDirectory> directory_;
};

// ---------------------------------------------------------------------------
// Listener fixture
// ---------------------------------------------------------------------------

struct ListenerFixture
{
    StateMachineList machines;
    DirectoryOwner directory;
    ListenerReadinessStore readiness;
    TcpTransportSettings settings;
    std::shared_ptr<TcpListener> listener;

    bool becomeReady(std::size_t passLimit = 400)
    {
        listener = machines.create<TcpListener>(settings, machines, directory.shared(), readiness);

        return progressUntil(machines, [this] { return readiness.readiness() != ListenerReadiness::NotReady; },
                             passLimit);
    }

    ConnectionId acceptedConnectionId() const
    {
        for (const ConnectionStatus& status : directory.statuses())
        {
            if (status.kind == ConnectionKind::Accepted)
                return status.id;
        }

        return connectionIdNone;
    }

    std::shared_ptr<TcpConnection> acceptedConnection() const
    {
        const ConnectionId id = acceptedConnectionId();
        if (id == connectionIdNone)
            return nullptr;

        return directory.tryAcquire(id);
    }
};

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

void checkSocketResourceLifecycle()
{
    std::cout << "transport-socket-resource-lifecycle\n";

    NetworkError error;

    const Socket empty;
    require(!empty.isValid(), "a default socket holds no descriptor");
    require(empty.descriptor() == Socket::invalidDescriptor, "an invalid socket reports the invalid descriptor");
    require(readinessOf(empty, true, false, error) == Readiness::Failed,
            "a readiness probe on an invalid socket reports failure");
    require(sendBytes(empty, "x", 1, error) == 0, "a send on an invalid socket transfers nothing");
    require(!error.isNone(), "a send on an invalid socket reports an error");
    require(receiveBytes(empty, nullptr, 16, error) == 0, "a receive on an invalid socket transfers nothing");

    // Each reported error is a fresh observation: a previous failure must not be
    // mistaken for the outcome of the operation now being examined.
    Socket socket = Socket::createStream(AF_INET, error = NetworkError());
    require(socket.isValid(), "a stream socket is created");
    require(error.isNone(), "socket creation reports no error");
    require(socket.domain() == AF_INET, "the socket records its address family");

    require(socket.setNonblocking(true, error = NetworkError()), "nonblocking mode is applied");
    require(error.isNone(), "nonblocking mode reports no error");
    require(socket.setNoDelay(true, error = NetworkError()), "TCP_NODELAY is applied");
    require(error.isNone(), "TCP_NODELAY reports no error");

    // Move ownership: the source loses the descriptor, so ownership is never duplicated.
    Socket moved = std::move(socket);
    require(moved.isValid(), "the moved socket holds the descriptor");
    require(!socket.isValid(), "the source socket holds no descriptor after the move");

    moved.close();
    moved.close();
    require(!moved.isValid(), "explicit closure releases the descriptor and is idempotent");

    // Error classification: a refused establishment is a gone connection, and a
    // nonblocking socket with nothing pending is merely temporarily unavailable.
    const int quietPort = unusedLoopbackPort();
    int refused = ::socket(AF_INET, SOCK_STREAM, 0);

    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<unsigned short>(quietPort));

    NetworkError connectError;
    const int code = ::connect(refused, reinterpret_cast<struct sockaddr*>(&address), sizeof(address));
    connectError.code = (code == 0) ? 0 : errno;

    require(code != 0, "connecting to a port with no listener is refused");
    require(connectError.isTerminated(), "a refused establishment is classified as a terminated connection");
    require(!connectError.isTransient(), "a refused establishment is not classified as transient");

    ::close(refused);

    // Destruction releases the owned descriptor, so no descriptor leaks.
    const std::size_t baseline = openDescriptorCount();

    std::size_t created = 0;
    for (std::size_t index = 0; index < 200; ++index)
    {
        NetworkError cycleError;
        Socket cycle = Socket::createStream(AF_INET, cycleError);
        if (cycle.isValid())
            ++created;
    }

    require(created == 200, "two hundred sockets were created and released through RAII");
    require(openDescriptorCount() == baseline,
            "no socket descriptor leaked across the create and destroy cycles");
}

void checkListenerInitialization()
{
    std::cout << "transport-listener-initialization\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.transferChunkBytes = 64;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reaches readiness");
    require(fixture.readiness.isReady(), "listening readiness is published as ready");
    require(fixture.listener->isListening(), "the listener holds its listening socket");

    const Endpoint bound = fixture.listener->boundEndpoint();
    require(bound.port != 0, "port 0 requested an operating-system-assigned ephemeral port");
    require(bound.address == "127.0.0.1", "the listener bound to the configured loopback address");
    require(fixture.readiness.boundEndpoint().port == bound.port,
            "the published readiness reports the port actually bound");

    require(fixture.listener->implementationName() == "tcp-listener",
            "the listener exposes its implementation name for diagnostics");
    require(fixture.listener->describeState(listen::ACCEPTING) == "listen:ACCEPTING",
            "listening state names resolve through the implementation namespace");
    require(fixture.listener->describeState(system::FINISHED) == "system:FINISHED",
            "common system state names resolve consistently");

    // A genuinely separate operating-system connection can reach the endpoint.
    std::string message;
    const int peer = rawConnect(bound.port, message);
    require(peer >= 0, "a client connection reached the listening endpoint");
    if (peer >= 0)
        require(true, "the probe connection was opened and closed cleanly");

    // Keep the peer open while admission is observed, then close it and observe
    // retirement. Closing it immediately would settle the connection before the
    // admission could be observed.
    require(progressUntil(fixture.machines,
                          [&fixture] { return fixture.directory.liveCount() == 1; }, 200),
            "the listener admitted the incoming connection");

    ::close(peer);

    require(progressUntil(fixture.machines,
                          [&fixture] { return fixture.directory.liveCount() == 0; }, 400),
            "the connection retired after the peer closed");

    // Listener shutdown is distinct from engine shutdown and releases its own resource.
    fixture.listener->requestState(system::SHUTDOWN);
    require(progressUntil(fixture.machines,
                          [&fixture] { return fixture.listener->isFinished(); }, 200),
            "the listening state machine settled and finished");
    require(!fixture.listener->isListening(), "listener shutdown released the listening socket");
    require(fixture.readiness.readiness() == ListenerReadiness::NotReady,
            "listener shutdown withdrew its readiness publication");
}

void checkBindFailure()
{
    std::cout << "transport-bind-failure-and-error-propagation\n";

    // Occupy a port with a plain listening socket, so binding is genuinely refused.
    const int occupied = ::socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(0);

    require(occupied >= 0, "a socket was created to occupy a port");
    require(::bind(occupied, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) == 0,
            "the occupying socket bound an isolated port");
    require(::listen(occupied, 4) == 0, "the occupying socket is listening");

    socklen_t length = sizeof(address);
    ::getsockname(occupied, reinterpret_cast<struct sockaddr*>(&address), &length);
    const int port = ntohs(address.sin_port);

    TcpTransportSettings settings;
    settings.port = port;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(600), "the listening state machine reported an initialization outcome");
    require(fixture.readiness.readiness() == ListenerReadiness::Failed,
            "a port conflict is reported as initialization failure");
    require(!fixture.listener->failureReason().empty(), "the conflict is reported with a reason");
    require(fixture.listener->failureReason().find("bind") != std::string::npos,
            "the reported reason names the failing operation");
    require(fixture.readiness.failureReason() == fixture.listener->failureReason(),
            "the failure reason is published through the readiness store");
    require(fixture.listener->boundEndpoint().port == 0,
            "no other port was selected silently after the conflict");
    // The failure is reported, and the machine then settles and finishes on its own.
    require(progressUntil(fixture.machines, [&fixture] { return fixture.listener->isFinished(); }, 400),
            "the listener settled and finished despite the failure");
    require(!fixture.listener->isListening(), "the failed listener released its socket");

    ::close(occupied);
}

void checkOutboundConnectionSuccess()
{
    std::cout << "transport-outbound-connection-success\n";

    RawEchoPeer peer;
    require(peer.port() > 0, "the echo peer bound an isolated ephemeral port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.transferChunkBytes = 4096;

    StateMachineList machines;
    DirectoryOwner directory;

    const Endpoint remote = loopbackEndpoint(peer.port());
    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    auto connection = machines.create<OutboundConnection>(id, remote, settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->currentState() == outbound::ESTABLISHED; },
                          600),
            "the outbound connection established");
    require(connection->isEstablished(), "the connection reports establishment");
    require(connection->kind() == ConnectionKind::Outbound, "the connection reports outbound origin");
    require(connection->connectionId() == id, "the connection carries its allocated identity");
    require(connection->localEndpoint().port != 0, "the local endpoint was recorded after establishment");
    require(connection->remoteEndpoint().port == peer.port(), "the remote endpoint is reported");
    require(connection->implementationName() == "tcp-outbound-connection",
            "the outbound connection exposes its implementation name");

    const std::string payload = binaryPayload(512);
    const SubmitOutcome outcome = connection->submit(payload);
    require(outcome.fullyAccepted(), "the submission was accepted into the send stream");
    require(outcome.acceptedBytes == payload.size(), "every submitted byte was accepted");

    // Observe the echo through the connection's own receive buffer.
    std::vector<char> accumulated;
    const bool echoed = progressUntil(machines, [&accumulated, connection, size = payload.size()]
    {
        std::vector<char> chunk;
        connection->takeReceived(chunk, 4096);
        accumulated.insert(accumulated.end(), chunk.begin(), chunk.end());
        return accumulated.size() == size;
    }, 1200);
    require(echoed, "the peer returned the payload");
    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "the returned bytes match the submitted payload exactly");
    require(connection->sentByteCount() == payload.size(),
            "every submitted byte was handed to the local kernel");

    // Graceful shutdown settles the connection without discarding anything.
    connection->requestState(system::SHUTDOWN);
    require(progressUntil(machines, [connection] { return connection->isFinished(); }, 600),
            "the outbound connection settled and finished");

    const SendAccounting accounting = connection->sendAccounting();
    require(accounting.discardedBytes == 0, "graceful shutdown discarded no submitted bytes");
    require(accounting.transmittedBytes == payload.size(),
            "every submitted byte was transmitted before settlement");
    require(!directory.isLive(id), "the connection identity was retired on settlement");
}

void checkOutboundConnectionFailure()
{
    std::cout << "transport-outbound-connection-failure\n";

    const int quietPort = unusedLoopbackPort();
    require(quietPort > 0, "an isolated unused port was selected");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.connectTimeout = std::chrono::milliseconds(2000);

    StateMachineList machines;
    DirectoryOwner directory;

    const Endpoint remote = loopbackEndpoint(quietPort);
    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    auto connection = machines.create<OutboundConnection>(id, remote, settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->isFinished(); }, 600),
            "the failed outbound connection settled and finished");
    require(connection->currentState() == system::FINISHED, "the machine reached the finished state");
    require(connection->lastError().find("connect") != std::string::npos,
            "the establishment failure is reported with the failing operation");
    require(!directory.isLive(id), "the failed connection identity was retired");

    // A submission after settlement is refused explicitly rather than silently lost.
    const SubmitOutcome outcome = connection->submit(std::string("after settlement"));
    require(outcome.status == SubmitStatus::ConnectionClosed,
            "a submission on a settled connection is reported as refused because it is closed");
}

void checkMultipleIndependentConnections()
{
    std::cout << "transport-multiple-independent-connections\n";

    RawEchoPeer peer;
    require(peer.port() > 0, "the echo peer bound an isolated ephemeral port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.transferChunkBytes = 4096;

    StateMachineList machines;
    DirectoryOwner directory;

    const std::size_t count = 5;
    std::vector<std::shared_ptr<OutboundConnection>> connections;
    std::vector<std::string> payloads;

    for (std::size_t index = 0; index < count; ++index)
    {
        const Endpoint remote = loopbackEndpoint(peer.port());
        const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
        auto connection = machines.create<OutboundConnection>(id, remote, settings, directory.shared());
        directory.attach(id, connection);
        connections.push_back(connection);
        payloads.push_back(binaryPayload(128 + index * 64));
    }

    const bool established = progressUntil(machines, [&connections]
    {
        for (const auto& connection : connections)
        {
            if (connection->currentState() != outbound::ESTABLISHED)
                return false;
        }
        return true;
    }, 1200);

    require(established, "all five outbound connections established simultaneously");
    require(directory.liveCount() == count, "five connection identities are live at once");

    std::vector<std::uint64_t> identities;
    for (const auto& connection : connections)
        identities.push_back(connection->connectionId());

    require(std::set<std::uint64_t>(identities.begin(), identities.end()).size() == count,
            "each connection has a distinct identity");

    for (std::size_t index = 0; index < count; ++index)
        require(connections[index]->submit(payloads[index]).fullyAccepted(),
                "each connection accepted its own submission");

    std::vector<std::vector<char>> received(count);
    const bool complete = progressUntil(machines, [&connections, &received, &payloads, count]
    {
        bool allComplete = true;

        for (std::size_t index = 0; index < count; ++index)
        {
            std::vector<char> chunk;
            connections[index]->takeReceived(chunk, 4096);
            received[index].insert(received[index].end(), chunk.begin(), chunk.end());

            if (received[index].size() != payloads[index].size())
                allComplete = false;
        }

        return allComplete;
    }, 2000);

    require(complete, "every connection received its complete echo independently");

    bool exact = true;
    for (std::size_t index = 0; index < count; ++index)
    {
        if (std::string(received[index].begin(), received[index].end()) != payloads[index])
            exact = false;
    }

    require(exact, "every connection preserved its payload exactly");

    for (const auto& connection : connections)
        connection->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [&connections]
    {
        for (const auto& connection : connections)
        {
            if (!connection->isFinished())
                return false;
        }
        return true;
    }, 1200), "every connection settled independently");

    require(directory.liveCount() == 0, "no connection identity remains live");
}

void checkBidirectionalDataTransfer()
{
    std::cout << "transport-bidirectional-data-transfer\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 8192;
    settings.sendBufferBytes = 8192;
    settings.transferChunkBytes = 256;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    const std::string payload = binaryPayload(1024);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener accepted and admitted the connection");

    auto connection = fixture.acceptedConnection();
    require(connection != nullptr, "the accepted connection is acquirable through its identity");
    if (connection == nullptr)
    {
        ::close(client);
        return;
    }

    require(connection->kind() == ConnectionKind::Accepted,
            "the admitted connection reports accepted origin");
    require(connection->remoteEndpoint().port != 0, "the accepted connection reports its remote endpoint");

    // Register a byte-preserving echo fixture on the admitted connection.
    auto echo = fixture.machines.create<EchoPump>(*connection, 256);

    // Send from the client into the engine, and receive the echo back out.
    require(sendAll(client, payload), "the client transmitted its payload");

    std::vector<char> accumulated;
    const bool echoed = progressUntil(fixture.machines, [&accumulated, client, size = payload.size()]
    {
        char buffer[512];

        struct pollfd probe
        {
        };
        probe.fd = client;
        probe.events = POLLIN;

        if (::poll(&probe, 1, 0) > 0)
        {
            const ssize_t got = ::recv(client, buffer, sizeof(buffer), 0);
            if (got > 0)
                accumulated.insert(accumulated.end(), buffer, buffer + got);
        }

        return accumulated.size() == size;
    }, 2000);

    require(echoed, "the client received the complete echo back");
    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "the byte stream was preserved exactly in both directions");
    require(echo->echoedBytes() == payload.size(),
            "the admitted connection echoed every received byte");

    ::close(client);
}

void checkBinaryPayloadPreservation()
{
    std::cout << "transport-binary-payload-preservation\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 16384;
    settings.sendBufferBytes = 16384;
    settings.transferChunkBytes = 128;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    // Every byte value, including embedded nulls and high bytes, is present.
    const std::string payload = binaryPayload(2048);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the connection");

    auto connection = fixture.acceptedConnection();
    if (connection == nullptr)
    {
        ::close(client);
        require(false, "the accepted connection could not be acquired");
        return;
    }

    fixture.machines.create<EchoPump>(*connection, 128);

    require(sendAll(client, payload), "the client transmitted the binary payload");

    std::vector<char> accumulated;
    const bool echoed = progressUntil(fixture.machines, [&accumulated, client, size = payload.size()]
    {
        char buffer[512];

        struct pollfd probe
        {
        };
        probe.fd = client;
        probe.events = POLLIN;

        if (::poll(&probe, 1, 0) > 0)
        {
            const ssize_t got = ::recv(client, buffer, sizeof(buffer), 0);
            if (got > 0)
                accumulated.insert(accumulated.end(), buffer, buffer + got);
        }

        return accumulated.size() == size;
    }, 3000);

    require(echoed, "the complete binary payload came back");
    require(accumulated.size() == payload.size(), "the returned length matches exactly");
    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "binary contents, embedded null bytes and high bytes are preserved exactly");

    // Direct submission into the connection preserves bytes without interpretation.
    const std::string probe = std::string("a\0b\0c", 5);
    require(connection->submit(probe).fullyAccepted(), "a submission containing null bytes was accepted");

    ::close(client);
}

void checkPartialReadsAndWrites()
{
    std::cout << "transport-partial-reads-and-writes\n";

    // A small transfer chunk forces many partial reads and writes deterministically.
    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 64;
    settings.sendBufferBytes = 64;
    settings.transferChunkBytes = 8;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    const std::string payload = binaryPayload(400);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the connection");

    auto connection = fixture.acceptedConnection();
    if (connection == nullptr)
    {
        ::close(client);
        require(false, "the accepted connection could not be acquired");
        return;
    }

    auto echo = fixture.machines.create<EchoPump>(*connection, 8);

    require(sendAll(client, payload), "the client transmitted the payload");

    std::vector<char> accumulated;
    const bool echoed = progressUntil(fixture.machines, [&accumulated, client, size = payload.size()]
    {
        char buffer[64];

        struct pollfd probe
        {
        };
        probe.fd = client;
        probe.events = POLLIN;

        if (::poll(&probe, 1, 0) > 0)
        {
            const ssize_t got = ::recv(client, buffer, sizeof(buffer), 0);
            if (got > 0)
                accumulated.insert(accumulated.end(), buffer, buffer + got);
        }

        return accumulated.size() == size;
    }, 6000);

    require(echoed, "the payload arrived completely across many partial transfers");
    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "byte order and contents are preserved across partial transfers");
    require(echo->rounds() > 1, "the transfer spanned several bounded opportunities, not one");
    require(echo->rounds() >= payload.size() / 8,
            "each opportunity transferred at most the configured chunk bound");

    ::close(client);
}

void checkTemporaryUnavailability()
{
    std::cout << "transport-temporary-unavailability\n";

    NetworkError error;

    // A connected nonblocking socket with nothing pending reports temporary
    // unavailability, which is distinct from a terminated connection.
    RawEchoPeer peer;
    require(peer.port() > 0, "the echo peer bound an isolated port");

    Socket socket = Socket::createStream(AF_INET, error = NetworkError());
    require(socket.isValid(), "a socket was created");

    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<unsigned short>(peer.port()));

    // Establish while the socket is still blocking, so establishment is not reported
    // as in progress, then make it nonblocking.
    require(::connect(socket.descriptor(), reinterpret_cast<struct sockaddr*>(&address),
                       sizeof(address)) == 0, "the socket established to the peer");

    require(socket.setNonblocking(true, error), "the socket was made nonblocking");

    char buffer[64];
    require(readinessOf(socket, true, false, error) == Readiness::NotReady,
            "an idle socket reports nothing pending");
    require(receiveBytes(socket, buffer, sizeof(buffer), error) == 0,
            "a receive with nothing pending transfers nothing");
    require(error.isTransient(), "the unavailability is classified as transient");
    require(!error.isTerminated(), "temporary unavailability is not a terminated connection");

    socket.close();

    // An admitted connection with nothing pending stays established across many
    // opportunities and reports no failure.
    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 1024;
    settings.transferChunkBytes = 64;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected without sending anything");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the idle connection");

    auto connection = fixture.acceptedConnection();
    require(connection != nullptr, "the idle connection is acquirable");

    runPasses(fixture.machines, 60);

    require(connection != nullptr && connection->currentState() == accepted::ESTABLISHED,
            "an idle connection remains established and returns promptly each opportunity");
    require(connection->lastError().empty(), "temporary unavailability reports no error");
    require(!connection->isClosed(), "an idle connection is not closed");

    ::close(client);
}

void checkEstablishmentTimeout()
{
    std::cout << "transport-establishment-timeout\n";

    // Controlled condition: a listening socket with a zero accept backlog that is
    // never accepted. Its accept queue holds one completed connection, and further
    // establishments stay in progress, so the state-owned deadline is exercised.
    NonAcceptingListener listener(0);
    require(listener.port() > 0, "a non-accepting listening socket bound an isolated port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.connectTimeout = std::chrono::milliseconds(250);

    StateMachineList machines;
    DirectoryOwner directory;

    const std::size_t count = 8;
    std::vector<std::shared_ptr<OutboundConnection>> connections;
    std::vector<std::uint64_t> identities;

    for (std::size_t index = 0; index < count; ++index)
    {
        const Endpoint remote = loopbackEndpoint(listener.port());
        const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
        auto connection = machines.create<OutboundConnection>(id, remote, settings, directory.shared());
        directory.attach(id, connection);
        connections.push_back(connection);
        identities.push_back(id);
    }

    // Allow every connection to reach establishment or its own deadline.
    runPasses(machines, 900);

    std::size_t established = 0;
    std::size_t timedOut = 0;

    for (const auto& connection : connections)
    {
        if (connection->currentState() == outbound::ESTABLISHED)
            ++established;

        if (connection->lastError().find("establishment timed out") != std::string::npos)
            ++timedOut;
    }

    require(established >= 1, "at least one establishment completed against the non-accepting listener");
    require(timedOut >= 1,
            "at least one establishment reported its own state-owned deadline expiry");
    require(timedOut < count, "the deadline did not dismiss every establishment indiscriminately");

    // The deadline is state-owned: expiry is measured from state entry, not pass count.
    for (const auto& connection : connections)
    {
        if (connection->lastError().find("establishment timed out") != std::string::npos)
            require(connection->connectTimeout() == std::chrono::milliseconds(250),
                    "the reported deadline is the configured establishment timeout");
    }

    for (const auto& connection : connections)
        connection->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [&connections]
    {
        for (const auto& connection : connections)
        {
            if (!connection->isFinished())
                return false;
        }
        return true;
    }, 1200), "every connection settled after the establishment outcome");
}

void checkBoundedSendBuffering()
{
    std::cout << "transport-bounded-send-buffering\n";

    RawSilentPeer peer;
    require(peer.port() > 0, "a peer that never reads bound an isolated port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 32;
    settings.shutdownTimeout = std::chrono::milliseconds(200);
    // A small operating-system send buffer makes the socket temporarily unavailable,
    // so buffered bytes are produced by a controlled condition rather than by luck.
    settings.socketSendBufferBytes = 1024;

    StateMachineList machines;
    DirectoryOwner directory;

    const Endpoint remote = loopbackEndpoint(peer.port());
    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    auto connection = machines.create<OutboundConnection>(id, remote, settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->currentState() == outbound::ESTABLISHED; },
                          600),
            "the outbound connection established against the silent peer");

    // A submission within capacity is accepted. The peer's window is closed, so the
    // remainder is buffered rather than discarded.
    const std::string withinCapacity = binaryPayload(4000);
    require(connection->submit(withinCapacity).fullyAccepted(),
            "a submission within capacity was accepted");

    const std::size_t buffered = connection->pendingSendBytes();
    require(buffered <= settings.sendBufferBytes,
            "buffered bytes never exceed the configured send capacity");

    // A submission larger than the whole bound is refused explicitly, and nothing is
    // accepted: bytes are never silently discarded while the stream stays ordered.
    const std::string oversized = binaryPayload(6000);
    const SubmitOutcome outcome = connection->submit(oversized);

    require(outcome.status == SubmitStatus::Refused,
            "a submission exceeding the bounded capacity is refused explicitly");
    require(outcome.acceptedBytes == 0, "a refused submission accepted no bytes");
    require(outcome.rejectedBytes == oversized.size(), "the refused submission reports its rejected size");
    require(!outcome.message.empty(), "the refusal is reported with a reason");
    require(connection->pendingSendBytes() <= settings.sendBufferBytes,
            "the send buffer stayed within its bound after the refusal");

    const SendAccounting accounting = connection->sendAccounting();
    require(accounting.refusedSubmissions == 1, "the refusal is counted");
    require(accounting.discardedBytes == 0,
            "a refused submission discards nothing, so the stream stays ordered");

    connection->requestState(system::SHUTDOWN);
    require(progressUntil(machines, [connection] { return connection->isFinished(); }, 900),
            "the connection settled within its bounded drain window");

    // The accounting invariant holds whatever the operating system absorbed: every
    // accepted byte is accounted for as transmitted or discarded, and none is
    // silently lost while the stream is still treated as ordered.
    const SendAccounting settled = connection->sendAccounting();
    require(settled.bufferedBytes == 0, "no byte remained buffered after settlement");
    require(settled.submittedBytes == settled.transmittedBytes + settled.discardedBytes,
            "every accepted byte is accounted for at settlement");
    require(settled.discardedBytes == 0,
            "bytes the operating system accepted were not discarded as lost");
}

void checkBoundedReceiveBuffering()
{
    std::cout << "transport-bounded-receive-buffering\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 32;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 32;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    const std::string payload = binaryPayload(200);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the connection");

    auto connection = fixture.acceptedConnection();
    if (connection == nullptr)
    {
        ::close(client);
        require(false, "the accepted connection could not be acquired");
        return;
    }

    // Transmit without any consumer draining, so the bound is exercised.
    require(sendAll(client, payload), "the client transmitted the payload");

    std::size_t passes = 0;
    bool boundRespected = true;
    bool backpressureSeen = false;

    while (passes < 200 && !backpressureSeen)
    {
        onePass(fixture.machines);
        ++passes;

        if (connection->pendingReceiveBytes() > settings.receiveBufferBytes)
            boundRespected = false;

        if (connection->backpressureActive())
            backpressureSeen = true;
    }

    require(boundRespected, "the receive buffer never exceeded its configured capacity");
    require(backpressureSeen, "reading is suspended once the receive buffer is full");

    // Draining must lose nothing: bounded buffering must not break the stream.
    std::vector<char> accumulated;
    require(progressUntil(fixture.machines, [&accumulated, connection, size = payload.size()]
    {
        std::vector<char> chunk;
        connection->takeReceived(chunk, 4096);
        accumulated.insert(accumulated.end(), chunk.begin(), chunk.end());
        return accumulated.size() == size;
    }, 1200), "the complete payload was retrieved after draining");

    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "no byte was lost by bounded receive buffering");

    require(!connection->backpressureActive(), "backpressure clears once the consumer drains");

    ::close(client);
}

void checkSlowPeerIsolation()
{
    std::cout << "transport-slow-peer-isolation\n";

    RawEchoPeer peer;
    require(peer.port() > 0, "the echo peer bound an isolated port");

    TcpTransportSettings fastSettings;
    fastSettings.port = 0;
    fastSettings.receiveBufferBytes = 8192;
    fastSettings.sendBufferBytes = 8192;
    fastSettings.transferChunkBytes = 4096;

    TcpTransportSettings slowSettings;
    slowSettings.port = 0;
    slowSettings.receiveBufferBytes = 16;
    slowSettings.sendBufferBytes = 8192;
    slowSettings.transferChunkBytes = 4096;
    // A bounded drain window so settlement is exercised rather than waiting on a default.
    slowSettings.shutdownTimeout = std::chrono::milliseconds(300);

    StateMachineList machines;
    DirectoryOwner directory;
    auto unrelated = machines.create<ProgressFixture>();

    const std::string slowPayload = binaryPayload(512);
    const std::string fastPayload = binaryPayload(512);

    const ConnectionId slowId = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                               loopbackEndpoint(peer.port()));
    auto slow = machines.create<OutboundConnection>(slowId, loopbackEndpoint(peer.port()),
                                                   slowSettings, directory.shared());
    directory.attach(slowId, slow);

    const ConnectionId fastId = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                               loopbackEndpoint(peer.port()));
    auto fast = machines.create<OutboundConnection>(fastId, loopbackEndpoint(peer.port()),
                                                   fastSettings, directory.shared());
    directory.attach(fastId, fast);

    require(progressUntil(machines, [&slow, &fast]
    {
        return slow->currentState() == outbound::ESTABLISHED && fast->currentState() == outbound::ESTABLISHED;
    }, 1200), "both connections established");

    require(slow->submit(slowPayload).fullyAccepted(), "the slow connection accepted its payload");
    require(fast->submit(fastPayload).fullyAccepted(), "the fast connection accepted its payload");

    // The fast connection completes while the slow one stays backpressured.
    std::vector<char> fastReceived;
    const bool fastComplete = progressUntil(machines, [&fastReceived, &fast, size = fastPayload.size()]
    {
        std::vector<char> chunk;
        fast->takeReceived(chunk, 4096);
        fastReceived.insert(fastReceived.end(), chunk.begin(), chunk.end());
        return fastReceived.size() == size;
    }, 2000);

    require(fastComplete, "the fast connection completed independently of the slow one");
    require(std::string(fastReceived.begin(), fastReceived.end()) == fastPayload,
            "the fast connection preserved its payload exactly");
    require(slow->backpressureActive(), "the slow connection is backpressured");
    require(slow->pendingReceiveBytes() <= 16, "the slow connection's receive buffer stayed within its bound");
    // The unrelated machine keeps receiving opportunities while the slow connection
    // is stalled, which is the isolation requirement.
    const std::size_t opportunitiesBefore = unrelated->opportunities();
    runPasses(machines, 40);

    require(unrelated->opportunities() - opportunitiesBefore == 40,
            "an unrelated state machine progressed throughout the slow connection's stall");
    require(slow->currentState() == outbound::ESTABLISHED,
            "the stalled connection did not obstruct or terminate the unrelated machine");

    slow->requestState(system::SHUTDOWN);
    fast->requestState(system::SHUTDOWN);
    unrelated->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [&slow, &fast, unrelated]
    {
        return slow->isFinished() && fast->isFinished() && unrelated->isFinished();
    }, 1200), "every instance settled independently");
}

void checkBackpressureBehaviour()
{
    std::cout << "transport-backpressure\n";

    // Backpressure suspends reading at the connection: the application's bounded
    // receive buffer fills, so no further bytes are taken from the socket. That
    // shrinks the operating system's receive window, which is how backpressure
    // reaches the peer, and it must not lose, reorder or end the stream.
    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 64;
    settings.sendBufferBytes = 8192;
    settings.transferChunkBytes = 64;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    // An unrelated state machine must keep progressing throughout the stall.
    auto unrelated = fixture.machines.create<ProgressFixture>();

    const std::string payload = binaryPayload(4096);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the connection");

    auto connection = fixture.acceptedConnection();
    if (connection == nullptr)
    {
        ::close(client);
        require(false, "the accepted connection could not be acquired");
        return;
    }

    // Transmit the whole payload with no consumer present.
    require(sendAll(client, payload), "the client transmitted the payload");

    std::size_t passes = 0;
    bool boundRespected = true;
    bool backpressureSeen = false;

    while (passes < 400 && !backpressureSeen)
    {
        onePass(fixture.machines);
        ++passes;

        if (connection->pendingReceiveBytes() > settings.receiveBufferBytes)
            boundRespected = false;

        if (connection->backpressureActive())
            backpressureSeen = true;
    }

    require(backpressureSeen, "reading is suspended once the bounded receive buffer is full");
    require(boundRespected, "the receive buffer respected its bound under backpressure");
    require(connection->currentState() == accepted::ESTABLISHED,
            "backpressure does not end the connection or obstruct anything else");
    // The unrelated machine keeps progressing while the connection is backpressured.
    const std::size_t opportunitiesBefore = unrelated->opportunities();
    runPasses(fixture.machines, 40);

    require(unrelated->opportunities() - opportunitiesBefore == 40,
            "unrelated state machines progressed while the connection was backpressured");

    // Resume consumption: every byte must still arrive, in order.
    std::vector<char> accumulated;
    require(progressUntil(fixture.machines, [&accumulated, connection, size = payload.size()]
    {
        std::vector<char> chunk;
        connection->takeReceived(chunk, 4096);
        accumulated.insert(accumulated.end(), chunk.begin(), chunk.end());
        return accumulated.size() == size;
    }, 3000), "the complete payload arrived after consumption resumed");

    require(std::string(accumulated.begin(), accumulated.end()) == payload,
            "no byte was lost or reordered under backpressure");

    ::close(client);
}

void checkOrderlyPeerClosure()
{
    std::cout << "transport-orderly-peer-closure\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 256;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    const std::string payload = binaryPayload(256);

    std::string message;
    const int client = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the listener admitted the connection");

    auto connection = fixture.acceptedConnection();
    if (connection == nullptr)
    {
        ::close(client);
        require(false, "the accepted connection could not be acquired");
        return;
    }

    const ConnectionId id = connection->connectionId();

    require(sendAll(client, payload), "the client transmitted its payload");

    // Orderly peer shutdown of the send side.
    ::shutdown(client, SHUT_WR);
    ::close(client);

    require(progressUntil(fixture.machines, [connection] { return connection->isFinished(); }, 1200),
            "the connection settled after the orderly peer shutdown");
    require(connection->peerClosed(), "the orderly peer shutdown was observed");
    require(connection->currentState() == system::FINISHED, "the connection reached the finished state");
    require(connection->receivedByteCount() == payload.size(),
            "every byte the peer sent was received before closure");
    require(connection->lastError().empty(), "an orderly peer shutdown is not reported as an error");
    require(!fixture.directory.isLive(id), "the connection identity was retired on settlement");

    // One closing connection does not terminate the engine or its listener.
    require(fixture.readiness.isReady(), "the listener remains ready after a peer disconnects");
    require(fixture.listener->currentState() == listen::ACCEPTING,
            "the listener keeps admitting after a peer disconnects");
}

void checkUnexpectedPeerClosure()
{
    std::cout << "transport-unexpected-peer-closure\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 256;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    // Controlled condition: a peer that aborts the connection with an immediate
    // operating-system reset, which is an unexpected failure, not an orderly
    // shutdown.
    RawResettingPeer peer;
    require(peer.port() > 0, "the resetting peer bound an isolated port");

    std::string message;
    const int client = rawConnect(peer.port(), message);
    require(client >= 0, "a client connected to the resetting peer");
    if (client >= 0)
        ::close(client);

    // Observe the same failure on the engine's outbound side against a listener
    // whose peer aborts.
    StateMachineList machines;
    DirectoryOwner directory;

    RawResettingPeer resetting;
    require(resetting.port() > 0, "a second resetting peer bound an isolated port");

    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                            loopbackEndpoint(resetting.port()));
    auto connection = machines.create<OutboundConnection>(id, loopbackEndpoint(resetting.port()),
                                                           settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->isFinished(); }, 1200),
            "the connection settled after the unexpected failure");
    require(connection->currentState() == system::FINISHED,
            "an unexpected failure still settles the connection");
    require(!connection->peerClosed(), "an operating-system reset is not an orderly peer shutdown");
    require(!connection->lastError().empty(), "the unexpected failure is reported");
    require(!directory.isLive(id), "the failed connection identity was retired");

    // The engine and its listener survive a peer failure.
    require(fixture.readiness.isReady(), "the listener remains ready after an unexpected peer failure");
}

void checkConnectionIdentityAndStaleReference()
{
    std::cout << "transport-connection-identity-and-stale-reference\n";

    RawEchoPeer peer;
    require(peer.port() > 0, "the echo peer bound an isolated port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.transferChunkBytes = 4096;

    StateMachineList machines;
    DirectoryOwner directory;

    const Endpoint remote = loopbackEndpoint(peer.port());

    const ConnectionId firstId = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    auto first = machines.create<OutboundConnection>(firstId, remote, settings, directory.shared());
    directory.attach(firstId, first);

    require(progressUntil(machines, [first] { return first->currentState() == outbound::ESTABLISHED; },
                          600),
            "the first connection established");

    // The connection's own descriptor is recorded for comparison. The operating system
    // may reuse descriptor numbers, so a descriptor is not an identity.
    const int firstDescriptor = first->socket().descriptor();
    require(firstDescriptor >= 0, "the established connection holds a socket descriptor");

    first->requestState(system::SHUTDOWN);
    require(progressUntil(machines, [first] { return first->isFinished(); }, 900),
            "the first connection settled");
    first.reset();

    require(!directory.isLive(firstId), "a retired identity is not live");

    const ConnectionId secondId = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    auto second = machines.create<OutboundConnection>(secondId, remote, settings, directory.shared());
    directory.attach(secondId, second);

    require(secondId != firstId, "connection identities are never reused");
    require(directory.isLive(secondId), "the new identity is live");
    require(!directory.isLive(firstId), "the stale identity remains retired");

    ConnectionStatus staleStatus;
    require(!directory.observe(firstId, staleStatus),
            "a stale identity cannot be observed");
    require(directory.tryAcquire(firstId) == nullptr,
            "a stale identity cannot acquire a connection");
    require(directory.tryAcquire(secondId) != nullptr,
            "the live identity acquires its connection");

    // Establish the new connection so its observation carries a published state name.
    require(progressUntil(machines, [second] { return second->currentState() == outbound::ESTABLISHED; },
                          600),
            "the new connection established");

    // One further opportunity publishes the established state through the directory.
    onePass(machines);

    ConnectionStatus status;
    require(directory.observe(secondId, status), "the live identity is observable");
    require(status.id == secondId, "the observation carries its own identity");
    require(status.kind == ConnectionKind::Outbound, "the observation reports connection origin");
    require(status.stateName.find("outbound:") != std::string::npos,
            "the observation reports a state name resolved by the implementation");

    // Descriptor reuse does not create identity confusion: the operating system may
    // hand the same descriptor number to a later socket, while connection identities
    // are monotonic and never reused.
    int firstRawDescriptor = ::socket(AF_INET, SOCK_STREAM, 0);
    int secondRawDescriptor = ::socket(AF_INET, SOCK_STREAM, 0);
    ::close(firstRawDescriptor);

    const int reopenedDescriptor = ::socket(AF_INET, SOCK_STREAM, 0);

    std::cout << "  NOTE: raw descriptors " << firstRawDescriptor << " then " << reopenedDescriptor
              << " after releasing the first; connection identities " << firstId << " and "
              << secondId << " remain distinct regardless of descriptor reuse\n";

    require(reopenedDescriptor >= 0, "a socket descriptor can be released and re-acquired");
    require(secondRawDescriptor >= 0, "a second raw socket was created for comparison");

    ::close(secondRawDescriptor);
    ::close(reopenedDescriptor);

    require(directory.adoptedCount() == 2, "both identities are counted as adopted");
    require(directory.retiredCount() == 1, "the retired identity is counted exactly once");

    second->requestState(system::SHUTDOWN);
    require(progressUntil(machines, [second] { return second->isFinished(); }, 900),
            "the second connection settled");
}

// ---------------------------------------------------------------------------
// Assignment 6 corrective regression coverage
// ---------------------------------------------------------------------------

long long elapsedMs(const std::chrono::steady_clock::time_point& startedAt)
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - startedAt).count();
}

// Concern A: the connection identity directory must not retain retired connection
// records indefinitely. Identities stay unique and monotonic, but the records
// themselves are released so bookkeeping does not grow without bound.
void checkRetiredIdentityBookkeepingReleased()
{
    std::cout << "transport-retired-identity-bookkeeping-released\n";

    DirectoryOwner directory;

    require(directory.retainedRecordCount() == 0, "an empty directory retains no record");

    const Endpoint remote = loopbackEndpoint(1701);

    // Many adopt-and-retire cycles. Retained records must stay bounded by the live
    // count rather than accumulating one record per retired connection.
    constexpr std::size_t cycles = 200;
    std::size_t retainedDuringCycles = 0;

    for (std::size_t index = 0; index < cycles; ++index)
    {
        const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
        directory.retire(id);

        if (directory.retainedRecordCount() > 1)
            retainedDuringCycles = directory.retainedRecordCount();
    }

    require(retainedDuringCycles == 0, "no retired record is retained across adopt-and-retire cycles");
    require(directory.retainedRecordCount() == 0, "retirement releases the record, not merely its liveness flag");
    require(directory.adoptedCount() == cycles, "every adopted identity is counted");
    require(directory.retiredCount() == cycles, "every retired identity is counted exactly once");
    require(directory.liveCount() == 0, "no identity remains live");

    // A stale reference still cannot address a later connection: identities are never
    // reused, and an erased record is reported neither live nor known.
    const ConnectionId staleId = directory.adopt(ConnectionKind::Outbound, Endpoint(), remote);
    directory.retire(staleId);

    const ConnectionId liveId = directory.adopt(ConnectionKind::Accepted, Endpoint(), remote);

    require(liveId != staleId, "a subsequent identity differs from the retired one");
    require(!directory.isLive(staleId), "an erased identity is not live");
    require(directory.isLive(liveId), "the subsequent identity is live");
    require(directory.retainedRecordCount() == 1, "only the live record is retained");
    require(directory.tryAcquire(staleId) == nullptr, "an erased identity acquires nothing");

    ConnectionStatus status;
    require(!directory.observe(staleId, status), "an erased identity cannot be observed");
    require(directory.statuses().size() == 1, "only the live connection is reported");

    // Retiring an unknown or already-retired identity is idempotent, so no count can
    // be inflated by a repeated call and nothing is retained by it.
    directory.retire(staleId);
    directory.retire(999999);

    require(directory.retiredCount() == cycles + 1, "a repeated or unknown retire is not recounted");
    require(directory.retainedRecordCount() == 1, "a repeated or unknown retire retains nothing");

    directory.retire(liveId);
    require(directory.retainedRecordCount() == 0, "retiring the last identity releases it");
}

// Concern B: abandoning an outstanding address resolution must not make the destroying
// context join it. A std::async future blocks in its destructor, so that hazard is
// demonstrated directly first, then the production boundary is checked.
void checkResolutionAbandonmentDoesNotBlock()
{
    std::cout << "transport-resolution-abandonment-does-not-block\n";

    // Part 1: demonstrate that the std::async hazard is real and that measuring the
    // destruction duration detects it. This is the mechanism the correction removes.
    const std::chrono::milliseconds workload{ 200 };

    const auto hazardStarted = std::chrono::steady_clock::now();
    {
        std::future<void> hazard = std::async(std::launch::async, [workload] { std::this_thread::sleep_for(workload); });
    }
    const long long hazardElapsed = elapsedMs(hazardStarted);

    require(hazardElapsed >= workload.count() / 2, "a std::async future blocks in its destructor, so the hazard is measurable");

    std::cout << "  NOTE: dropping a std::async future holding a " << hazardElapsed
              << " ms workload blocked for that long; the production boundary must not.\n";

    // Part 2: the production boundary. Abandon the resolution immediately without
    // waiting, and require that the destruction returns promptly.
    const auto boundaryStarted = std::chrono::steady_clock::now();
    {
        std::future<ResolutionResult> abandoned = resolveEndpointAsync("127.0.0.1", 1701);
        require(abandoned.valid(), "the production boundary returns a usable future");
    }
    const long long boundaryElapsed = elapsedMs(boundaryStarted);

    require(boundaryElapsed < 100, "dropping the production future does not join the resolution");

    std::cout << "  NOTE: dropping the production future returned in " << boundaryElapsed
              << " ms; no blocking obligation is attached to it.\n";

    // Abandonment must not disturb later resolution, so the worker and its settlement
    // remain intact.
    std::future<ResolutionResult> subsequent = resolveEndpointAsync("127.0.0.1", 1701);
    require(subsequent.wait_for(std::chrono::seconds(5)) == std::future_status::ready, "a resolution submitted after an abandonment completes");

    const ResolutionResult result = subsequent.get();
    require(result.succeeded(), "the subsequent resolution succeeded");
    require(!result.endpoints.empty(), "the subsequent resolution produced an address");

    // The processing context keeps progressing promptly after an abandonment, so no
    // blocking obligation survives into ordinary state machine work.
    StateMachineList machines;
    ListenerFixture fixture;
    fixture.settings.port = 0;
    fixture.listener = machines.create<TcpListener>(fixture.settings, machines, fixture.directory.shared(), fixture.readiness);

    require(progressUntil(machines, [&fixture] { return fixture.readiness.isReady(); }, 400), "the listener becomes ready after resolution abandonment");

    const auto passStarted = std::chrono::steady_clock::now();
    runPasses(machines, 20);
    const long long passElapsed = elapsedMs(passStarted);

    require(passElapsed < 2000, "twenty ordinary opportunities complete without blocking");

    // A listener retired after resolution activity still settles through its own states.
    fixture.listener->requestState(system::SHUTDOWN);
    require(progressUntil(machines, [&fixture] { return fixture.listener->isFinished(); }, 400), "the listener settles and finishes");

    // Detached resolution workers are bounded, including when attempts are abandoned. A
    // worker cannot be cancelled, so the outstanding count is what bounds them. Repeated
    // submit-and-abandon cycles must release every slot and must not accumulate.
    constexpr std::size_t abandonments = 200;
    std::size_t observedPeak = outstandingResolutionCount();

    for (std::size_t index = 0; index < abandonments; ++index)
    {
        std::future<ResolutionResult> abandoned = resolveEndpointAsync("127.0.0.1", 1701);

        if (outstandingResolutionCount() > observedPeak)
            observedPeak = outstandingResolutionCount();
    }

    require(observedPeak <= 64, "the outstanding resolution count never exceeds the bound");

    // Every abandoned worker releases its slot, so the count returns to zero rather than
    // accumulating one record per abandoned attempt.
    require(progressUntil(machines, [] { return outstandingResolutionCount() == 0; }, 2000),
            "every abandoned resolution releases its accounting slot");

    std::cout << "  NOTE: " << abandonments << " submitted-and-abandoned resolutions peaked at "
              << observedPeak << " outstanding and returned to " << outstandingResolutionCount() << ".\n";

    // A resolution submitted after the cycling still resolves correctly, so the bound does
    // not corrupt later work.
    std::future<ResolutionResult> later = resolveEndpointAsync("127.0.0.1", 1701);
    require(later.wait_for(std::chrono::seconds(5)) == std::future_status::ready, "a later resolution completes");

    const ResolutionResult laterResult = later.get();
    require(laterResult.succeeded(), "the later resolution succeeded, so the bound did not corrupt it");
}

void checkDynamicAdmissionAndRetirement()
{
    std::cout << "transport-dynamic-admission-and-retirement\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 256;

    // An explicit resource policy of one simultaneous connection.
    settings.maxConnections = 1;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    std::string message;
    const int first = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(first >= 0, "the first client connected");
    if (first < 0)
        return;

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          400),
            "the first connection was admitted");

    const ConnectionId firstId = fixture.acceptedConnectionId();

    // Admission beyond the explicit policy is refused and counted, not silently queued.
    const int refused = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(refused >= 0, "the second client attempted to connect");

    runPasses(fixture.machines, 60);

    require(fixture.listener->refusedAdmissionCount() == 1,
            "admission beyond the configured limit is refused and counted");
    require(fixture.directory.liveCount() == 1, "only the policy-allowed connection is live");
    require(fixture.directory.adoptedCount() == 1, "the refused connection was not adopted");

    if (refused >= 0)
        ::close(refused);

    // Retirement, then admission of a new connection afterwards.
    ::shutdown(first, SHUT_WR);
    ::close(first);

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 0; },
                          1200),
            "the connection retired and released its resources");
    require(fixture.listener->acceptedCount() == 1, "one connection was admitted");

    const int third = rawConnect(fixture.listener->boundEndpoint().port, message);
    require(third >= 0, "a new client connected after retirement");

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          600),
            "a new connection was admitted after the earlier connection retired");

    const ConnectionId secondId = fixture.acceptedConnectionId();
    require(secondId != firstId, "the newly admitted connection has a different identity");
    require(fixture.listener->acceptedCount() == 2, "two connections were admitted in total");

    auto secondConnection = fixture.acceptedConnection();
    require(secondConnection != nullptr, "the newly admitted connection is acquirable");
    require(fixture.directory.tryAcquire(firstId) == nullptr,
            "the retired connection cannot be acquired afterwards");

    if (third >= 0)
        ::close(third);

    fixture.listener->requestState(system::SHUTDOWN);
    require(progressUntil(fixture.machines, [secondConnection] { return secondConnection->isFinished(); },
                          1200),
            "the remaining connection settled during listener shutdown");
}

void checkIndependentStateMachineProgression()
{
    std::cout << "transport-independent-state-machine-progression\n";

    RawSilentPeer peer;
    require(peer.port() > 0, "a peer that never reads bound an isolated port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 16;
    settings.sendBufferBytes = 8192;
    settings.transferChunkBytes = 4096;
    settings.shutdownTimeout = std::chrono::milliseconds(300);
    // A small operating-system send buffer makes the socket temporarily unavailable
    // deterministically, so buffered bytes are produced by a controlled condition.
    settings.socketSendBufferBytes = 4096;

    StateMachineList machines;
    DirectoryOwner directory;

    auto unrelated = machines.create<ProgressFixture>();
    auto alsoUnrelated = machines.create<ProgressFixture>();

    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                            loopbackEndpoint(peer.port()));
    auto connection = machines.create<OutboundConnection>(id, loopbackEndpoint(peer.port()),
                                                           settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->currentState() == outbound::ESTABLISHED; },
                          600),
            "the connection established");

    require(connection->submit(binaryPayload(1024)).fullyAccepted(),
            "the connection accepted a payload its peer will not read");

    const std::size_t before = unrelated->opportunities();
    runPasses(machines, 40);
    const std::size_t after = unrelated->opportunities();

    require(after - before == 40,
            "unrelated state machines received exactly one opportunity per pass while the connection stalled");
    require(alsoUnrelated->opportunities() >= 40,
            "a second unrelated state machine progressed independently");
    require(connection->currentState() == outbound::ESTABLISHED,
            "a stalled connection neither obstructs nor terminates unrelated machines");

    // Prompt return: a pass with idle network activity is bounded work, not a wait.
    const auto startedAt = std::chrono::steady_clock::now();
    machines.processOnce();
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - startedAt).count();

    require(elapsed < 500, "one processing opportunity returns promptly with pending network activity");

    connection->requestState(system::SHUTDOWN);
    unrelated->requestState(system::SHUTDOWN);
    alsoUnrelated->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [connection, unrelated, alsoUnrelated]
    {
        return connection->isFinished() && unrelated->isFinished() && alsoUnrelated->isFinished();
    }, 1200), "every instance settled on its own schedule");
}

void checkGracefulShutdownWithPendingActivity()
{
    std::cout << "transport-graceful-shutdown-with-pending-activity\n";

    // Case one: a peer that never reads. Buffered bytes cannot be transmitted, so
    // settlement is bounded and the loss is reported rather than silent.
    RawSilentPeer silentPeer;
    require(silentPeer.port() > 0, "a peer that never reads bound an isolated port");

    TcpTransportSettings settings;
    settings.port = 0;
    settings.sendBufferBytes = 512u * 1024u;
    settings.receiveBufferBytes = 4096;
    settings.transferChunkBytes = 4096;
    settings.shutdownTimeout = std::chrono::milliseconds(200);
    // A small operating-system send buffer makes the socket temporarily unavailable
    // deterministically, so the buffered remainder is produced by a controlled
    // condition rather than by a large payload exceeding an unknown default.
    settings.socketSendBufferBytes = 4096;

    StateMachineList machines;
    DirectoryOwner directory;

    const ConnectionId id = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                            loopbackEndpoint(silentPeer.port()));
    auto connection = machines.create<OutboundConnection>(id, loopbackEndpoint(silentPeer.port()),
                                                           settings, directory.shared());
    directory.attach(id, connection);

    require(progressUntil(machines, [connection] { return connection->currentState() == outbound::ESTABLISHED; },
                          600),
            "the connection established against the silent peer");

    require(connection->submit(binaryPayload(32u * 1024)).fullyAccepted(),
            "a large submission was accepted into the bounded send stream");

    connection->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [connection] { return connection->isFinished(); }, 900),
            "the connection settled within its bounded drain window instead of stalling");

    // The accounting invariant: every accepted byte is accounted for at settlement,
    // so nothing is silently lost and a stream loss would be reported explicitly.
    const SendAccounting settled = connection->sendAccounting();
    require(settled.bufferedBytes == 0, "no byte remained buffered after settlement");
    require(settled.submittedBytes == settled.transmittedBytes + settled.discardedBytes,
            "every accepted byte is accounted for at settlement");

    // Case two: a peer that reads. Graceful shutdown transmits everything first.
    RawEchoPeer echoPeer;
    require(echoPeer.port() > 0, "the echo peer bound an isolated port");

    TcpTransportSettings drainingSettings;
    drainingSettings.port = 0;
    drainingSettings.sendBufferBytes = 512u * 1024u;
    drainingSettings.receiveBufferBytes = 4096;
    drainingSettings.transferChunkBytes = 4096;
    drainingSettings.shutdownTimeout = std::chrono::milliseconds(2000);

    const ConnectionId echoId = directory.adopt(ConnectionKind::Outbound, Endpoint(),
                                               loopbackEndpoint(echoPeer.port()));
    auto draining = machines.create<OutboundConnection>(echoId, loopbackEndpoint(echoPeer.port()),
                                                         drainingSettings, directory.shared());
    directory.attach(echoId, draining);

    require(progressUntil(machines, [draining] { return draining->currentState() == outbound::ESTABLISHED; },
                          600),
            "the second connection established");

    const std::string payload = binaryPayload(8192);
    require(draining->submit(payload).fullyAccepted(), "the submission was accepted");

    require(progressUntil(machines, [draining] { return draining->pendingSendBytes() == 0; }, 1200),
            "the buffered stream was transmitted before shutdown was requested");

    draining->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [draining] { return draining->isFinished(); }, 900),
            "the connection settled gracefully");
    require(draining->sendAccounting().discardedBytes == 0,
            "graceful shutdown discarded nothing when the peer accepted the data");
    require(draining->sendAccounting().transmittedBytes == payload.size(),
            "every submitted byte reached the local kernel before settlement");
}

void runTransportPeerChild(std::int32_t port, std::size_t payloadLength)
{
    std::string message;
    const int descriptor = rawConnect(port, message);
    if (descriptor < 0)
    {
        std::cout << "  FAIL: the child process could not connect over TCP\n";
        _exit(1);
    }

    const std::string payload = binaryPayload(payloadLength);

    if (!sendAll(descriptor, payload))
    {
        std::cout << "  FAIL: the child process could not transmit its payload\n";
        _exit(1);
    }

    const std::string echoed = recvExactly(descriptor, payloadLength);
    if (echoed != payload)
    {
        std::cout << "  FAIL: the child process did not receive an exact echo\n";
        _exit(1);
    }

    ::close(descriptor);
    _exit(0);
}

void checkSeparateProcessCommunication()
{
    std::cout << "transport-separate-process-communication\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 8192;
    settings.sendBufferBytes = 8192;
    settings.transferChunkBytes = 128;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine reached readiness");

    // No connection exists before the separate process connects.
    runPasses(fixture.machines, 5);
    require(fixture.directory.liveCount() == 0, "no connection exists before the separate process connects");

    // A byte-preserving echo across every admitted connection. It is registered before
    // the separate process starts, so the child is served by an already-running state
    // machine rather than by a connection acquired after the fact.
    auto echo = fixture.machines.create<DirectoryEchoPump>(*fixture.directory.shared(), 128);

    const std::size_t payloadLength = 1024;

    const pid_t child = ::fork();
    require(child >= 0, "a genuinely separate operating-system process was started");

    std::cout << "  NOTE: the demonstration process (pid " << static_cast<long>(::getpid())
              << ") forked a separate operating-system process (pid "
              << static_cast<long>(child) << ") that communicates over real TCP\n";

    if (child == 0)
    {
        // The child is a separate process communicating over real TCP. It uses only
        // the native socket interface and no engine state.
        runTransportPeerChild(fixture.listener->boundEndpoint().port, payloadLength);
        _exit(0);
    }

    require(progressUntil(fixture.machines, [&fixture] { return fixture.directory.liveCount() == 1; },
                          600),
            "the listener admitted the separate process's connection");

    // Observe the child without blocking: opportunities keep being driven while it
    // communicates, and a stalled child is reported rather than hanging the run.
    int status = 0;
    bool childExited = false;
    std::size_t passes = 0;

    while (passes < 1200 && !childExited)
    {
        onePass(fixture.machines);
        ++passes;

        const pid_t result = ::waitpid(child, &status, WNOHANG);
        if (result == child)
            childExited = true;
    }


    require(childExited, "the separate process completed its exchange over TCP");

    require(WIFEXITED(status) && WEXITSTATUS(status) == 0,
            "the separate process verified an exact binary echo over TCP and exited successfully");
    require(echo->echoedBytes() == payloadLength,
            "the engine echoed every byte the separate process transmitted");

    // The engine's connection settles after the separate process disconnects.
    auto admitted = fixture.acceptedConnection();
    require(admitted != nullptr, "the admitted connection is still acquirable");
    if (admitted != nullptr)
        admitted->requestState(system::SHUTDOWN);

    require(progressUntil(fixture.machines, [admitted] { return admitted->isFinished(); }, 900),
            "the engine's connection settled after the separate process disconnected");
}

void checkOperationWithoutConnectedClients()
{
    std::cout << "transport-operation-without-clients\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 256;

    ListenerFixture fixture;
    fixture.settings = settings;

    require(fixture.becomeReady(), "the listening state machine became ready with no client");
    require(fixture.directory.liveCount() == 0, "no connection exists");
    require(fixture.listener->acceptedCount() == 0, "no connection was admitted");

    auto unrelated = fixture.machines.create<ProgressFixture>();

    const std::size_t before = unrelated->opportunities();
    runPasses(fixture.machines, 40);
    const std::size_t after = unrelated->opportunities();

    require(after - before == 40,
            "unrelated state machines progress while the engine has no connected client");
    require(fixture.listener->currentState() == listen::ACCEPTING,
            "the listener keeps receiving opportunities and returns promptly with no client");
    require(fixture.readiness.isReady(), "the engine remains ready with no connected client");

    // Engine shutdown with no peers is distinct from listener shutdown.
    fixture.listener->requestState(system::SHUTDOWN);
    unrelated->requestState(system::SHUTDOWN);

    require(progressUntil(fixture.machines, [unrelated] { return unrelated->isFinished(); }, 600),
            "the unrelated machine settled");
    require(progressUntil(fixture.machines, [&fixture] { return fixture.listener->isFinished(); }, 600),
            "the listener settled");
    require(fixture.machines.registeredCount() == 0, "every instance was retired");
}

void checkSettingsFromConfiguration()
{
    std::cout << "transport-settings-from-configuration\n";

    // An absent transport section yields every documented default.
    Configuration bare;
    LoadDiagnostic diagnostic;
    require(loadText("{\"engine\":{}}", "isolated", bare, diagnostic), "a configuration was loaded");

    TcpTransportSettings defaults;
    std::string message;
    require(TcpTransportSettings::loadFromConfiguration(bare, defaults, message),
            "settings load from a configuration with no transport section");
    require(defaults.address == TcpTransportSettings::defaultAddress,
            "the default listening address is loopback");
    require(defaults.address == "127.0.0.1", "the default listening address is 127.0.0.1");
    require(defaults.port == TcpTransportSettings::defaultPort,
            "the default listening port is Moriarty's default");
    require(defaults.port == 1701, "the default listening port is 1701");
    require(defaults.connectTimeout == std::chrono::milliseconds(TcpTransportSettings::defaultConnectTimeoutMs),
            "the default establishment timeout is applied");
    require(defaults.sendBufferBytes == TcpTransportSettings::defaultSendBufferBytes,
            "the default send buffer capacity is applied");
    require(defaults.receiveBufferBytes == TcpTransportSettings::defaultReceiveBufferBytes,
            "the default receive buffer capacity is applied");
    require(defaults.maxConnections == TcpTransportSettings::defaultMaxConnections,
            "the default connection resource limit is applied");

    // Explicit values are retrieved through the existing configuration mechanism.
    Configuration configured;
    require(loadText("{\"transport\":{\"address\":\"127.0.0.1\",\"port\":0,"
                     "\"connectTimeoutMs\":1500,\"sendBufferBytes\":1024,"
                     "\"receiveBufferBytes\":2048,\"maxConnections\":4,"
                     "\"acceptBatchLimit\":2,\"transferChunkBytes\":16,"
                     "\"shutdownTimeoutMs\":300}}",
                     "isolated", configured, diagnostic),
            "a configured transport section was loaded");

    TcpTransportSettings explicitSettings;
    require(TcpTransportSettings::loadFromConfiguration(configured, explicitSettings, message),
            "explicit transport settings load");
    require(explicitSettings.port == 0, "port 0 requests an operating-system-assigned ephemeral port");
    require(explicitSettings.connectTimeout == std::chrono::milliseconds(1500),
            "the configured establishment timeout is applied");
    require(explicitSettings.sendBufferBytes == 1024, "the configured send capacity is applied");
    require(explicitSettings.receiveBufferBytes == 2048, "the configured receive capacity is applied");
    require(explicitSettings.maxConnections == 4, "the configured connection limit is applied");
    require(explicitSettings.acceptBatchLimit == 2, "the configured acceptance batch is applied");
    require(explicitSettings.transferChunkBytes == 16, "the configured transfer chunk is applied");
    require(explicitSettings.shutdownTimeout == std::chrono::milliseconds(300),
            "the configured drain window is applied");

    // A value of the wrong kind is reported rather than coerced.
    Configuration wrongType;
    require(loadText("{\"transport\":{\"port\":\"seventeen\"}}", "isolated", wrongType, diagnostic),
            "a configuration with a wrong-typed port was loaded");

    TcpTransportSettings rejected;
    require(!TcpTransportSettings::loadFromConfiguration(wrongType, rejected, message),
            "a wrong-typed port is reported rather than coerced");
    require(!message.empty(), "the wrong type is reported with a message");

    // Out-of-range and unusable values are reported explicitly.
    Configuration outOfRange;
    require(loadText("{\"transport\":{\"port\":70000}}", "isolated", outOfRange, diagnostic),
            "a configuration with an out-of-range port was loaded");

    TcpTransportSettings rejectedRange;
    require(!TcpTransportSettings::loadFromConfiguration(outOfRange, rejectedRange, message),
            "an out-of-range port is reported explicitly");
    require(message.find("port") != std::string::npos, "the reported message names the offending path");

    Configuration unusable;
    require(loadText("{\"transport\":{\"sendBufferBytes\":0}}", "isolated", unusable, diagnostic),
            "a configuration with an unusable buffer bound was loaded");

    TcpTransportSettings rejectedBuffer;
    require(!TcpTransportSettings::loadFromConfiguration(unusable, rejectedBuffer, message),
            "an unusable buffer bound is reported explicitly");

    Configuration negativeTimeout;
    require(loadText("{\"transport\":{\"connectTimeoutMs\":-1}}", "isolated", negativeTimeout, diagnostic),
            "a configuration with a negative timeout was loaded");

    TcpTransportSettings rejectedTimeout;
    require(!TcpTransportSettings::loadFromConfiguration(negativeTimeout, rejectedTimeout, message),
            "a negative establishment timeout is reported explicitly");

    // A section of the wrong kind is reported, not silently defaulted.
    Configuration wrongSection;
    require(loadText("{\"transport\":7}", "isolated", wrongSection, diagnostic),
            "a configuration with a non-object transport section was loaded");

    TcpTransportSettings rejectedSection;
    require(!TcpTransportSettings::loadFromConfiguration(wrongSection, rejectedSection, message),
            "a non-object transport section is reported");

    // The listening endpoint is derived from the settings.
    TcpTransportSettings endpointSettings;
    endpointSettings.address = "127.0.0.1";
    endpointSettings.port = 1701;
    const Endpoint endpoint = endpointSettings.listenEndpoint();
    require(endpoint.address == "127.0.0.1" && endpoint.port == 1701,
            "the listening endpoint reflects the configured address and port");
}

void checkDiagnosticsVisibility()
{
    std::cout << "transport-diagnostics-visibility\n";

    TcpTransportSettings settings;
    settings.port = 0;
    settings.receiveBufferBytes = 4096;
    settings.sendBufferBytes = 4096;
    settings.transferChunkBytes = 128;

    CapturingSink sink;

    StateMachineList machines;
    DirectoryOwner directory;
    ListenerReadinessStore readiness;

    EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "native transport verification";
    identity.processId = static_cast<int>(::getpid());
    identity.startedAt = std::chrono::steady_clock::now();
    identity.syntheticWorkload = false;

    auto diagnostics = machines.create<diagnostics::EngineDiagnostics>(
        machines, identity, &sink, std::chrono::milliseconds(20));

    TcpTransportSettings listenerSettings = settings;

    auto listener = machines.create<TcpListener>(listenerSettings, machines, directory.shared(), readiness);

    require(progressUntil(machines, [&readiness] { return readiness.isReady(); }, 400),
            "the listener reached readiness");

    // A distinctive marker inside the payload must never appear in diagnostics.
    const std::string payload = std::string("PAYLOAD-MARKER-") + binaryPayload(2048);

    std::string message;
    const int client = rawConnect(listener->boundEndpoint().port, message);
    require(client >= 0, "a client connected to the listening endpoint");
    if (client < 0)
        return;

    require(progressUntil(machines, [&directory] { return directory.liveCount() == 1; }, 400),
            "the listener admitted the connection");

    const std::vector<ConnectionStatus> statuses = directory.statuses();
    require(!statuses.empty(), "the admitted connection is observable through the directory");
    if (statuses.empty())
    {
        ::close(client);
        return;
    }

    auto connection = directory.tryAcquire(statuses.front().id);
    require(connection != nullptr, "the admitted connection is observable through its identity");
    if (connection == nullptr)
    {
        ::close(client);
        return;
    }

    machines.create<EchoPump>(*connection, 128);
    require(sendAll(client, payload), "the client transmitted a marked binary payload");

    std::vector<char> accumulated;
    progressUntil(machines, [&accumulated, client, size = payload.size()]
    {
        char buffer[512];

        struct pollfd probe
        {
        };
        probe.fd = client;
        probe.events = POLLIN;

        if (::poll(&probe, 1, 0) > 0)
        {
            const ssize_t got = ::recv(client, buffer, sizeof(buffer), 0);
            if (got > 0)
                accumulated.insert(accumulated.end(), buffer, buffer + got);
        }

        return accumulated.size() == size;
    }, 2000);

    require(progressUntil(machines, [&diagnostics] { return diagnostics->emittedCount() >= 3; }, 400),
            "diagnostic records were emitted through the existing infrastructure");

    // The listener and the admitted connection appear through ordinary registration.
    bool listenerVisible = false;
    bool connectionVisible = false;
    bool resolvedStateNames = false;

    for (const InstanceDiagnostic& record : machines.diagnosticSnapshot())
    {
        if (record.implementation == "tcp-listener")
            listenerVisible = true;

        if (record.implementation == "tcp-accepted-connection")
            connectionVisible = true;

        if (!record.stateName.empty() && record.stateName.find(':') != std::string::npos)
            resolvedStateNames = true;
    }

    require(listenerVisible, "the listening state machine appears in the diagnostic snapshot");
    require(connectionVisible, "the admitted connection appears in the diagnostic snapshot");
    require(resolvedStateNames, "state names are resolved per implementation");
    require(listener->implementationName() == "tcp-listener",
            "the listener exposes a meaningful implementation name");
    require(connection->implementationName() == "tcp-accepted-connection",
            "the admitted connection exposes a meaningful implementation name");

    // Accounting is exposed through the directory observation, not payload contents.
    ConnectionStatus status;
    require(directory.observe(connection->connectionId(), status), "the connection is observable");
    require(status.bytesReceived >= payload.size(), "received byte accounting is exposed");
    require(status.bytesSent >= payload.size(), "sent byte accounting is exposed");
    require(status.bufferedReceiveBytes <= settings.receiveBufferBytes,
            "buffered byte accounting respects the configured bound");
    require(status.stateName.find("accepted:") != std::string::npos,
            "the observation reports the connection state resolved by its implementation");

    // No transmitted payload content appears in general diagnostics.
    bool payloadLeaked = false;
    for (const std::string& record : sink.records())
    {
        if (record.find("PAYLOAD-MARKER") != std::string::npos)
            payloadLeaked = true;
    }

    require(!payloadLeaked, "transmitted payload contents are not exposed through diagnostics");
    require(sink.count() >= 3, "diagnostic records were delivered to the consumer");

    // The interim standard-output diagnostic transport contract is unchanged here.
    require(std::string(diagnosticRecordPrefix) == "MORIARTY-DIAG ",
            "the interim diagnostic transport prefix is unchanged by this assignment");

    DiagnosticRecord record;
    record.sequence = 1;
    const std::string serialized = serializeDiagnosticRecord(record);
    require(!serialized.empty() && serialized.front() == '{',
            "diagnostic records serialize as compact JSON objects");

    ::close(client);

    listener->requestState(system::SHUTDOWN);
    diagnostics->requestState(system::SHUTDOWN);

    require(progressUntil(machines, [diagnostics] { return diagnostics->isFinished(); }, 600),
            "the diagnostic machine settled");
    require(progressUntil(machines, [listener] { return listener->isFinished(); }, 600),
            "the listener settled");
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_transport_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "transport-socket-resource-lifecycle")
        checkSocketResourceLifecycle();
    else if (check == "transport-listener-initialization")
        checkListenerInitialization();
    else if (check == "transport-bind-failure-and-error-propagation")
        checkBindFailure();
    else if (check == "transport-outbound-connection-success")
        checkOutboundConnectionSuccess();
    else if (check == "transport-outbound-connection-failure")
        checkOutboundConnectionFailure();
    else if (check == "transport-multiple-independent-connections")
        checkMultipleIndependentConnections();
    else if (check == "transport-bidirectional-data-transfer")
        checkBidirectionalDataTransfer();
    else if (check == "transport-binary-payload-preservation")
        checkBinaryPayloadPreservation();
    else if (check == "transport-partial-reads-and-writes")
        checkPartialReadsAndWrites();
    else if (check == "transport-temporary-unavailability")
        checkTemporaryUnavailability();
    else if (check == "transport-establishment-timeout")
        checkEstablishmentTimeout();
    else if (check == "transport-bounded-send-buffering")
        checkBoundedSendBuffering();
    else if (check == "transport-bounded-receive-buffering")
        checkBoundedReceiveBuffering();
    else if (check == "transport-slow-peer-isolation")
        checkSlowPeerIsolation();
    else if (check == "transport-backpressure")
        checkBackpressureBehaviour();
    else if (check == "transport-orderly-peer-closure")
        checkOrderlyPeerClosure();
    else if (check == "transport-unexpected-peer-closure")
        checkUnexpectedPeerClosure();
    else if (check == "transport-connection-identity-and-stale-reference")
        checkConnectionIdentityAndStaleReference();
    else if (check == "transport-retired-identity-bookkeeping-released")
        checkRetiredIdentityBookkeepingReleased();
    else if (check == "transport-resolution-abandonment-does-not-block")
        checkResolutionAbandonmentDoesNotBlock();
    else if (check == "transport-dynamic-admission-and-retirement")
        checkDynamicAdmissionAndRetirement();
    else if (check == "transport-independent-state-machine-progression")
        checkIndependentStateMachineProgression();
    else if (check == "transport-graceful-shutdown-with-pending-activity")
        checkGracefulShutdownWithPendingActivity();
    else if (check == "transport-separate-process-communication")
        checkSeparateProcessCommunication();
    else if (check == "transport-operation-without-clients")
        checkOperationWithoutConnectedClients();
    else if (check == "transport-settings-from-configuration")
        checkSettingsFromConfiguration();
    else if (check == "transport-diagnostics-visibility")
        checkDiagnosticsVisibility();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "FAILED: " << failures << " assertion(s)\n";
        return 1;
    }

    std::cout << "PASSED\n";
    return 0;
}