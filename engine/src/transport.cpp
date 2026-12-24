//
// Native socket boundary implementation over the POSIX socket interface.
//
// Platform-specific details are confined to this file. The header names no
// POSIX socket type, so a future platform implementation can replace this file
// without changing any consumer and without introducing a speculative
// portability framework.
//

#include <cerrno>
#include <cstring>
#include <fcntl.h>

#include <arpa/inet.h>
#include <future>
#include <memory>
#include <thread>
#include <netdb.h>
#include <poll.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>

#include "moriarty/engine/transport.h"

namespace moriarty::engine::transport
{
namespace
{

NetworkError errorFrom(int code, const std::string& operation)
{
    NetworkError error;
    error.code = code;
    error.message = operation + " failed: " + std::strerror(code) + " (errno " + std::to_string(code) + ")";
    return error;
}

// Render the port numerically for reporting. Byte order is converted so the
// reported port is the ordinary host-order port, not the wire-order value.
std::int32_t numericPort(const struct sockaddr* address, socklen_t length)
{
    if (address == nullptr || length < static_cast<socklen_t>(sizeof(std::uint16_t)))
        return 0;

    if (address->sa_family == AF_INET && length >= static_cast<socklen_t>(sizeof(struct sockaddr_in)))
        return static_cast<std::int32_t>(ntohs(reinterpret_cast<const struct sockaddr_in*>(address)->sin_port));

    if (address->sa_family == AF_INET6 && length >= static_cast<socklen_t>(sizeof(struct sockaddr_in6)))
        return static_cast<std::int32_t>(ntohs(reinterpret_cast<const struct sockaddr_in6*>(address)->sin6_port));

    return 0;
}
// Render one address numerically for reporting. Falls back to the supplied host
// text when the operating system cannot render it, so reporting never fails.
std::string numericAddress(const struct sockaddr* address, socklen_t length)
{
    char buffer[NI_MAXHOST] = { 0 };

    const int code = ::getnameinfo(address, length, buffer, sizeof(buffer), nullptr, 0, NI_NUMERICHOST);
    if (code != 0)
        return std::string();

    return std::string(buffer);
}

const struct sockaddr* addressOf(const ResolvedEndpoint& endpoint)
{
    if (endpoint.storage.empty())
        return nullptr;

    return reinterpret_cast<const struct sockaddr*>(endpoint.storage.data());
}

}

bool NetworkError::isNone() const
{
    return code == 0;
}

bool NetworkError::isTransient() const
{
    // Temporary unavailability and an interrupted system call. On Linux
    // EWOULDBLOCK and EAGAIN are the same value; both are named so the
    // classification does not depend on that coincidence.
    return code == EAGAIN || code == EWOULDBLOCK || code == EINTR ||
           code == EINPROGRESS || code == EALREADY;
}

bool NetworkError::isTerminated() const
{
    return code == EPIPE || code == ECONNRESET || code == ECONNABORTED ||
           code == ENOTCONN || code == ESHUTDOWN || code == EBADF || code == ENOTSOCK ||
           code == ECONNREFUSED;
}

bool NetworkError::isInProgress() const
{
    return code == EINPROGRESS || code == EALREADY;
}

std::string NetworkError::describe() const
{
    if (isNone())
        return "no error";

    return message;
}

bool Endpoint::isEphemeralPort() const
{
    return port == 0;
}

std::string Endpoint::describe() const
{
    return address + ":" + std::to_string(port);
}

bool ResolvedEndpoint::valid() const
{
    return domain != 0 && length != 0 && !storage.empty() && length <= storage.size();
}

std::string ResolvedEndpoint::describe() const
{
    return endpoint.describe();
}

bool ResolutionResult::succeeded() const
{
    return error.isNone() && !endpoints.empty();
}

bool resolveEndpoint(std::string_view host, std::int32_t port,
                     std::vector<ResolvedEndpoint>& output, NetworkError& error)
{
    struct addrinfo hints
    {
    };

    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_NUMERICSERV;

    const std::string hostText(host);
    const std::string portText = std::to_string(port);

    struct addrinfo* results = nullptr;

    const int code = ::getaddrinfo(hostText.c_str(), portText.c_str(), &hints, &results);
    if (code != 0)
    {
        error = errorFrom(code, "address resolution");
        return false;
    }

    for (struct addrinfo* current = results; current != nullptr; current = current->ai_next)
    {
        if (current->ai_addr == nullptr || current->ai_addrlen == 0)
            continue;

        ResolvedEndpoint resolved;
        resolved.length = current->ai_addrlen;
        resolved.storage.assign(reinterpret_cast<const unsigned char*>(current->ai_addr),
                                reinterpret_cast<const unsigned char*>(current->ai_addr) + current->ai_addrlen);
        resolved.domain = current->ai_family;

        const std::string rendered = numericAddress(current->ai_addr, current->ai_addrlen);
        resolved.endpoint.address = rendered.empty() ? hostText : rendered;
        resolved.endpoint.port = port;

        output.push_back(resolved);
    }

    ::freeaddrinfo(results);

    if (output.empty())
    {
        error.code = EAI_NONAME;
        error.message = "address resolution produced no usable address";
        return false;
    }

    return true;
}
// ---------------------------------------------------------------------------
// Bounded accounting of outstanding address-resolution workers.
// ---------------------------------------------------------------------------
//
// A detached worker cannot be cancelled, so an abandoned attempt still runs to
// completion. The count is what bounds them: submission beyond the bound is reported
// explicitly rather than accommodated, and every worker releases its slot when it
// settles, whether or not its consumer is still reading. An abandoned attempt therefore
// releases its slot too, so repeated submit-and-abandon cycles cannot accumulate.
// This is accounting, not a scheduler: it arbitrates no resource and never blocks.

constexpr std::size_t maximumResolutionWorkers = 64;

std::mutex resolutionMutex;
std::size_t inFlightResolutions = 0;

std::size_t outstandingResolutionCount()
{
    std::lock_guard<std::mutex> lock(resolutionMutex);
    return inFlightResolutions;
}

std::future<ResolutionResult> resolveEndpointAsync(std::string_view host, std::int32_t port)
{
    // The host text is copied so the resolution never references a view whose
    // backing storage may not outlive the call.
    const std::string hostText(host);

    // The resolution is arranged on its own execution context and settles a promise,
    // not a std::async task. A std::async future blocks in its destructor until its task
    // finishes, so any context that drops such a future joins the resolution. A submitting
    // state machine is retired on the common processing context, and shutdown,
    // retirement, an establishment timeout and reinitialization can all discard an
    // outstanding future, which would make the common processing context block while
    // waiting for address resolution.

    // A promise's future carries no such obligation: dropping it releases nothing, blocks
    // nowhere and leaves the worker free to settle into a promise the shared reference
    // keeps alive.
    const auto settlement = std::make_shared<std::promise<ResolutionResult>>();
    std::future<ResolutionResult> future = settlement->get_future();

    // The explicit resource boundary. Beyond the bound the submission is refused and
    // reported, and the refusal is delivered as an ordinary settled result so no consumer
    // has to distinguish it from a resolution that failed.
    {
        std::lock_guard<std::mutex> lock(resolutionMutex);

        if (inFlightResolutions >= maximumResolutionWorkers)
        {
            ResolutionResult refused;
            refused.error.code = EAGAIN;
            refused.error.message = "the outstanding address-resolution bound of " +
                                    std::to_string(maximumResolutionWorkers) + " is exhausted";

            settlement->set_value(std::move(refused));
            return future;
        }

        ++inFlightResolutions;
    }

    std::thread([settlement, hostText, port]()
    {
        ResolutionResult result;
        resolveEndpoint(hostText, port, result.endpoints, result.error);

        try
        {
            settlement->set_value(std::move(result));
        }
        catch (const std::future_error&)
        {
            // The promise was released before the resolution settled. Nothing is
            // waiting on it, so the settlement is dropped without blocking.
        }

        // The accounting slot is released here, so an abandoned attempt releases it as
        // well. Nothing waits for this release and no context is obstructed.
        std::lock_guard<std::mutex> lock(resolutionMutex);

        if (inFlightResolutions > 0)
            --inFlightResolutions;
    }).detach();

    return future;
}

Socket::Socket(int descriptor) noexcept
    : descriptor_(descriptor), domain_(0)
{
}

Socket::~Socket()
{
    close();
}

Socket::Socket(Socket&& other) noexcept
    : descriptor_(other.descriptor_), domain_(other.domain_)
{
    other.descriptor_ = invalidDescriptor;
    other.domain_ = 0;
}

Socket& Socket::operator=(Socket&& other) noexcept
{
    if (this != &other)
    {
        close();
        descriptor_ = other.descriptor_;
        domain_ = other.domain_;

        other.descriptor_ = invalidDescriptor;
        other.domain_ = 0;
    }

    return *this;
}

int Socket::descriptor() const noexcept
{
    return descriptor_;
}

bool Socket::isValid() const noexcept
{
    return descriptor_ != invalidDescriptor;
}

int Socket::domain() const noexcept
{
    return domain_;
}

void Socket::close()
{
    if (descriptor_ == invalidDescriptor)
        return;

    ::close(descriptor_);
    descriptor_ = invalidDescriptor;
    domain_ = 0;
}

Socket Socket::createStream(int domain, NetworkError& error)
{
    // Close-on-exec: the engine's sockets — including its listening socket —
    // never survive into a spawned command, so an orphaned descendant cannot
    // hold or answer on an engine resource after the engine exited.
    const int descriptor = ::socket(domain, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (descriptor < 0)
    {
        error = errorFrom(errno, "socket creation");
        return Socket();
    }

    Socket socket(descriptor);
    socket.domain_ = domain;
    return socket;
}

bool Socket::setNonblocking(bool nonblocking, NetworkError& error)
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "nonblocking request: the socket holds no descriptor";
        return false;
    }

    const int flags = ::fcntl(descriptor_, F_GETFL, 0);
    if (flags < 0)
    {
        error = errorFrom(errno, "reading socket flags");
        return false;
    }

    const int updated = nonblocking ? (flags | O_NONBLOCK) : (flags & ~O_NONBLOCK);
    if (::fcntl(descriptor_, F_SETFL, updated) != 0)
    {
        error = errorFrom(errno, "setting nonblocking mode");
        return false;
    }

    return true;
}

bool Socket::setNoDelay(bool enabled, NetworkError& error)
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "TCP_NODELAY request: the socket holds no descriptor";
        return false;
    }

    const int value = enabled ? 1 : 0;
    if (::setsockopt(descriptor_, IPPROTO_TCP, TCP_NODELAY, &value, sizeof(value)) != 0)
    {
        error = errorFrom(errno, "setting TCP_NODELAY");
        return false;
    }

    return true;
}

bool Socket::setReuseAddress(bool enabled, NetworkError& error)
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "SO_REUSEADDR request: the socket holds no descriptor";
        return false;
    }

    const int value = enabled ? 1 : 0;
    if (::setsockopt(descriptor_, SOL_SOCKET, SO_REUSEADDR, &value, sizeof(value)) != 0)
    {
        error = errorFrom(errno, "setting SO_REUSEADDR");
        return false;
    }

    return true;

}

// Bound the operating-system send buffer. Zero leaves the operating system default.
bool Socket::setSendBufferBytes(std::size_t bytes, NetworkError& error)
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "SO_SNDBUF request: the socket holds no descriptor";
        return false;
    }

    if (bytes == 0)
        return true;

    const int value = static_cast<int>(bytes);
    if (::setsockopt(descriptor_, SOL_SOCKET, SO_SNDBUF, &value, sizeof(value)) != 0)
    {
        error = errorFrom(errno, "setting SO_SNDBUF");
        return false;
    }

    return true;
}

// Bound the operating-system receive buffer. Zero leaves the operating system default.
bool Socket::setReceiveBufferBytes(std::size_t bytes, NetworkError& error)
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "SO_RCVBUF request: the socket holds no descriptor";
        return false;
    }

    if (bytes == 0)
        return true;

    const int value = static_cast<int>(bytes);
    if (::setsockopt(descriptor_, SOL_SOCKET, SO_RCVBUF, &value, sizeof(value)) != 0)
    {
        error = errorFrom(errno, "setting SO_RCVBUF");
        return false;
    }

    return true;
}

bool Socket::localEndpoint(Endpoint& output, NetworkError& error) const
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "local endpoint: the socket holds no descriptor";
        return false;
    }

    struct sockaddr_storage storage
    {
    };
    socklen_t length = sizeof(storage);

    if (::getsockname(descriptor_, reinterpret_cast<struct sockaddr*>(&storage), &length) != 0)
    {
        error = errorFrom(errno, "reading the local endpoint");
        return false;
    }

    output.address = numericAddress(reinterpret_cast<struct sockaddr*>(&storage), length);
    output.port = numericPort(reinterpret_cast<struct sockaddr*>(&storage), length);

    return true;
}

bool Socket::remoteEndpoint(Endpoint& output, NetworkError& error) const
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "remote endpoint: the socket holds no descriptor";
        return false;
    }

    struct sockaddr_storage storage
    {
    };
    socklen_t length = sizeof(storage);

    if (::getpeername(descriptor_, reinterpret_cast<struct sockaddr*>(&storage), &length) != 0)
    {
        error = errorFrom(errno, "reading the remote endpoint");
        return false;
    }

    output.address = numericAddress(reinterpret_cast<struct sockaddr*>(&storage), length);
    output.port = numericPort(reinterpret_cast<struct sockaddr*>(&storage), length);

    return true;
}

bool Socket::socketError(NetworkError& error) const
{
    if (!isValid())
    {
        error.code = EBADF;
        error.message = "socket error: the socket holds no descriptor";
        return false;
    }

    int value = 0;
    socklen_t length = sizeof(value);

    if (::getsockopt(descriptor_, SOL_SOCKET, SO_ERROR, &value, &length) != 0)
    {
        error = errorFrom(errno, "reading the socket error");
        return false;
    }

    if (value == 0)
        return true;

    error = errorFrom(value, "connection establishment");
    return false;
}

bool bindAndListen(Socket& socket, const ResolvedEndpoint& endpoint, int backlog,
                    NetworkError& error)
{
    if (!socket.isValid())
    {
        error.code = EBADF;
        error.message = "bind: the socket holds no descriptor";
        return false;
    }

    const struct sockaddr* address = addressOf(endpoint);
    if (address == nullptr || !endpoint.valid())
    {
        error.code = EINVAL;
        error.message = "bind: the endpoint holds no usable address";
        return false;
    }

    if (::bind(socket.descriptor(), address, static_cast<socklen_t>(endpoint.length)) != 0)
    {
        error = errorFrom(errno, "bind");
        return false;
    }

    if (::listen(socket.descriptor(), backlog) != 0)
    {
        error = errorFrom(errno, "listen");
        return false;
    }

    return true;
}

AcceptOutcome acceptConnection(Socket& listener, Socket& accepted, Endpoint& remote,
                               NetworkError& error)
{
    if (!listener.isValid())
    {
        error.code = EBADF;
        error.message = "accept: the listener holds no descriptor";
        return AcceptOutcome::Failed;
    }

    const int descriptor = ::accept(listener.descriptor(), nullptr, nullptr);
    if (descriptor < 0)
    {
        error = errorFrom(errno, "accept");

        // EAGAIN/EWOULDBLOCK means no connection is pending, which is not a
        // failure: the listener stays valid and remains usable.
        if (error.isTransient())
            return AcceptOutcome::NonePending;

        return AcceptOutcome::Failed;
    }

    accepted = Socket(descriptor);

    NetworkError endpointError;
    // The remote endpoint belongs to the accepted connection, not to the listener.
    if (!accepted.remoteEndpoint(remote, endpointError))
    {
        // The connection exists but its remote endpoint cannot be reported. The
        // connection is still valid; reporting is incomplete rather than fatal.
        remote.address.clear();
        remote.port = 0;
    }

    return AcceptOutcome::Accepted;
}

ConnectOutcome beginConnect(Socket& socket, const ResolvedEndpoint& endpoint, NetworkError& error)
{
    if (!socket.isValid())
    {
        error.code = EBADF;
        error.message = "connect: the socket holds no descriptor";
        return ConnectOutcome::Failed;
    }

    const struct sockaddr* address = addressOf(endpoint);
    if (address == nullptr || !endpoint.valid())
    {
        error.code = EINVAL;
        error.message = "connect: the endpoint holds no usable address";
        return ConnectOutcome::Failed;
    }

    const int code = ::connect(socket.descriptor(), address, static_cast<socklen_t>(endpoint.length));
    if (code == 0)
        return ConnectOutcome::Established;

    error = errorFrom(errno, "connect");

    // EINPROGRESS on a nonblocking socket means establishment is underway. The
    // socket is polled for writability and its outstanding error is then reported.
    if (error.isInProgress())
        return ConnectOutcome::InProgress;

    return ConnectOutcome::Failed;
}

bool completeConnect(Socket& socket, NetworkError& error)
{
    if (!socket.socketError(error))
        return false;

    return error.isNone();
}

std::size_t sendBytes(const Socket& socket, const char* data, std::size_t length,
                      NetworkError& error)
{
    error = NetworkError();

    if (!socket.isValid() || length == 0)
    {
        if (!socket.isValid())
        {
            error.code = EBADF;
            error.message = "send: the socket holds no descriptor";
        }
        return 0;
    }

    const ssize_t sent = ::send(socket.descriptor(), data, length, MSG_NOSIGNAL);
    if (sent < 0)
    {
        error = errorFrom(errno, "send");
        return 0;
    }

    return static_cast<std::size_t>(sent);
}

std::size_t receiveBytes(const Socket& socket, char* buffer, std::size_t capacity,
                         NetworkError& error)
{
    error = NetworkError();

    if (!socket.isValid() || capacity == 0 || buffer == nullptr)
    {
        if (!socket.isValid())
        {
            error.code = EBADF;
            error.message = "receive: the socket holds no descriptor";
        }
        return 0;
    }

    const ssize_t received = ::recv(socket.descriptor(), buffer, capacity, 0);
    if (received < 0)
    {
        error = errorFrom(errno, "receive");
        return 0;
    }

    return static_cast<std::size_t>(received);
}

bool shutdownWrite(Socket& socket, NetworkError& error)
{
    if (!socket.isValid())
    {
        error.code = EBADF;
        error.message = "shutdown: the socket holds no descriptor";
        return false;
    }

    if (::shutdown(socket.descriptor(), SHUT_WR) != 0)
    {
        error = errorFrom(errno, "shutdown");
        return false;
    }

    return true;
}

Readiness readinessOf(const Socket& socket, bool wantRead, bool wantWrite, NetworkError& error)
{
    error = NetworkError();

    if (!socket.isValid())
    {
        error.code = EBADF;
        error.message = "readiness: the socket holds no descriptor";
        return Readiness::Failed;
    }

    struct pollfd probe
    {
    };
    probe.fd = socket.descriptor();
    probe.events = 0;

    if (wantRead)
        probe.events |= POLLIN;
    if (wantWrite)
        probe.events |= POLLOUT;

    // A zero timeout: the probe reports what is ready now and returns. It never
    // blocks, so it never obstructs the common processing context.
    const int result = ::poll(&probe, 1, 0);
    if (result < 0)
    {
        error = errorFrom(errno, "readiness probe");
        return Readiness::Failed;
    }

    const short readable = (probe.revents & POLLIN) != 0;
    const short writable = (probe.revents & POLLOUT) != 0;

    // POLLERR, POLLHUP and POLLNVAL mean the socket is no longer usable.
    const short broken = (probe.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0;
    if (broken && !readable && !writable)
        return Readiness::Failed;

    if (readable && writable)
        return Readiness::ReadableAndWritable;
    if (readable)
        return Readiness::Readable;
    if (writable)
        return Readiness::Writable;

    return Readiness::NotReady;
}

}