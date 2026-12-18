#ifndef MORIARTY_ENGINE_TRANSPORT_H
#define MORIARTY_ENGINE_TRANSPORT_H

//
// Native socket boundary for the Moriarty native engine (Assignment 6).
//
// The operating system already provides TCP. This boundary wraps the native
// socket interface and nothing else. It is not a networking framework, not an
// application protocol, not a message representation, not an invocation
// mechanism and not an agentic execution architecture. TCP is the transport;
// those later layers belong to the communications assignment.
//
// What is established here:
//
//  - Socket: an RAII boundary around one native socket descriptor. It owns the
//    descriptor and closes it on destruction, so no socket can outlive its owner
//    or be leaked on an error path.
//  - Endpoint and ResolvedEndpoint: an address plus a port, and one resolved
//    address suitable for bind() or connect(). Resolved bytes are held
//    opaquely, so no platform-specific socket structure appears in this header
//    and a future platform implementation can replace this boundary without
//    changing any consumer.
//  - Meaningful network error reporting: an error carries the operating-system
//    code together with a human description, and classifies the ordinary TCP
//    conditions (temporary unavailability, establishment in progress, and a
//    terminated connection). A consumer therefore reports accurately instead of
//    collapsing every failure into one message.
//  - Nonblocking transfer: send and receive perform exactly one operating-system
//    call each. A partial transfer is reported as a partial count. One send does
//    not correspond to one receive, and no assumption of message boundaries is
//    made anywhere.
//  - Operating-system readiness: a zero-timeout readiness probe. It never blocks,
//    so no potentially blocking wait is ever performed on the common processing
//    context and no busy-wait loop is required.
//  - Address resolution arranged outside the common processing context. Resolution
//    can block, so the resolution entry point intended for engine use is the
//    asynchronous one.
//
// Deliberately absent: message framing, JSON network encoding, correlation,
// invocation semantics, application-level acknowledgement, capability discovery,
// TLS and authentication. No requirement in this assignment needs them, so no
// large networking framework is introduced.
//
// Governing requirements: Assignment 6 §§4, 6, specification §12.1, §19.7,
// the native coding conventions.
//

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <future>
#include <string>
#include <string_view>
#include <vector>

namespace moriarty::engine::transport
{

//
// Meaningful network error reporting.
//
// The code is the operating-system errno of the failed call and the message names
// the operation that failed together with the operating-system description. The
// classifications below are the ordinary TCP conditions a consumer must
// distinguish: a call that may simply be retried, and a connection that is gone.
//
struct NetworkError
{
    int code = 0;
    std::string message;

    // Nothing failed.
    bool isNone() const;

    // Temporary unavailability or an interrupted system call: the operation may
    // be retried and nothing about the connection is thereby lost.
    bool isTransient() const;

    // The connection or socket is gone. Ordering cannot be preserved any longer,
    // so continued operation as a valid stream is not possible.
    bool isTerminated() const;

    // Establishment is still in progress on a nonblocking connect.
    bool isInProgress() const;

    // One-line description for diagnostics and reporting.
    std::string describe() const;
};

//
// One network endpoint: an address and a port.
//
// Port 0 requests an operating-system-assigned ephemeral port. It is reported
// explicitly as ephemeral rather than silently replaced by another port, and the
// port actually assigned is reported after binding.
//
struct Endpoint
{
    std::string address;
    std::int32_t port = 0;

    bool isEphemeralPort() const;

    // Bounded rendering used by diagnostics and reporting.
    std::string describe() const;
};

//
// One resolved address suitable for bind() or connect().
//
// The address bytes are held opaquely as ordinary bytes, so this header names no
// platform-specific socket structure. The domain is retained because a stream
// socket must be created for the family it will be used with.
//
struct ResolvedEndpoint
{
    Endpoint endpoint;

    // The address family this endpoint must be used with. Zero when unset.
    int domain = 0;

    std::vector<unsigned char> storage;
    std::size_t length = 0;

    bool valid() const;

    std::string describe() const;
};

// The outcome of one address resolution attempt.
struct ResolutionResult
{
    std::vector<ResolvedEndpoint> endpoints;
    NetworkError error;

    bool succeeded() const;
};

// Resolve an address synchronously.
//
// Resolution can block. It must therefore not be called on the common state
// machine processing context; the state machines use resolveEndpointAsync(). It
// remains available for contexts that legitimately block, such as tests.
bool resolveEndpoint(std::string_view host, std::int32_t port,
                     std::vector<ResolvedEndpoint>& output, NetworkError& error);

// Resolve an address on its own execution context so the blocking part never
// obstructs the common processing context (invariants A3, A16, A18).
//
// The returned future is consumed by the submitting state machine through its own
// waiting states. It is never awaited inside a state body.
//
// Destruction guarantee: the returned future does not block when it is dropped.
// Resolution work is arranged on its own execution context and settles a promise,
// so shutdown, retirement, an establishment timeout and reinitialization can all
// discard an outstanding resolution without the destroying context joining it.
// A std::async future would instead block in its destructor, and retirement runs
// on the common processing context, so that blocking would obstruct unrelated
// state machines. Consumers may therefore abandon a resolution freely.
//
// nothing, performs no cancellation and implies nothing about any connection.
//
// Detached resolution workers are bounded. A worker cannot be cancelled, so an abandoned
// attempt still runs to completion, and the outstanding count is what bounds them.
// Submission beyond the bound is reported explicitly rather than accommodated, delivered
// as an ordinary settled result so no consumer must distinguish it from a resolution that
// failed. Every worker releases its accounting slot when it settles, so an abandoned
// attempt releases its slot too and repeated submit-and-abandon cycles cannot accumulate.
std::future<ResolutionResult> resolveEndpointAsync(std::string_view host, std::int32_t port);

// How many address-resolution workers are outstanding. Observable accounting only; it
// arbitrates no resource and never blocks.
std::size_t outstandingResolutionCount();

//
// RAII ownership of one native socket descriptor.
//
// An invalid Socket holds no descriptor and is safe to use: every operation on it
// fails and reports rather than crashing. Move-only, so ownership transfers
// explicitly and never duplicates.
//
class Socket
{
public:
    static constexpr int invalidDescriptor = -1;

    // Holds no descriptor.
    Socket() = default;

    // Takes ownership of an existing descriptor.
    explicit Socket(int descriptor) noexcept;

    // Closes the owned descriptor. Idempotent.
    ~Socket();

    Socket(const Socket&) = delete;
    Socket& operator=(const Socket&) = delete;

    Socket(Socket&& other) noexcept;
    Socket& operator=(Socket&& other) noexcept;

    int descriptor() const noexcept;
    bool isValid() const noexcept;

    // The address family this socket was created for. Zero when unset.
    int domain() const noexcept;

    // Close the owned descriptor explicitly. Idempotent; the destructor does this
    // automatically, so error paths cannot leak a descriptor.
    void close();

    // Create one TCP stream socket for an address family.
    static Socket createStream(int domain, NetworkError& error);

    bool setNonblocking(bool nonblocking, NetworkError& error);
    bool setNoDelay(bool enabled, NetworkError& error);
    bool setReuseAddress(bool enabled, NetworkError& error);

    //
    // Bound this socket's operating-system send and receive buffer. Zero leaves the
    // operating system default. These exist so a deliberate resource policy can be
    // applied and so controlled socket conditions (a socket that becomes temporarily
    // unavailable) can be produced deliberately rather than by luck. The resulting
    // buffer size is a reported operating-system fact, not a portable guarantee.
    //
    bool setSendBufferBytes(std::size_t bytes, NetworkError& error);
    bool setReceiveBufferBytes(std::size_t bytes, NetworkError& error);

    // The local endpoint. After binding with port 0 this reports the port the
    // operating system actually assigned.
    bool localEndpoint(Endpoint& output, NetworkError& error) const;

    bool remoteEndpoint(Endpoint& output, NetworkError& error) const;

    // The outstanding error of an asynchronous connect. Zero when the establishment
    // completed successfully.
    bool socketError(NetworkError& error) const;

private:
    // The owned descriptor. Invalid means no descriptor is held.
    int descriptor_ = invalidDescriptor;

    // The address family this socket was created for. Zero when unset.
    int domain_ = 0;
};


// Bind a socket to a resolved endpoint and make it listening.
//
// An address already in use is reported explicitly as a failure with its
// operating-system code and description. Another port is never selected silently.
bool bindAndListen(Socket& socket, const ResolvedEndpoint& endpoint, int backlog,
                    NetworkError& error);

// The outcomes of one accept attempt. A listener with no pending connection is
// reported distinctly from a failure.
enum class AcceptOutcome
{
    // One connection was accepted.
    Accepted,

    // No connection is pending. Nothing is lost; the listener remains valid.
    NonePending,

    // The listener failed.
    Failed
};

AcceptOutcome acceptConnection(Socket& listener, Socket& accepted, Endpoint& remote,
                               NetworkError& error);

// The outcomes of one nonblocking connect. InProgress means establishment is
// still underway and the socket is now ready to be polled for writability.
enum class ConnectOutcome
{
    Established,
    InProgress,
    Failed
};

ConnectOutcome beginConnect(Socket& socket, const ResolvedEndpoint& endpoint, NetworkError& error);

// Report whether an in-progress establishment completed successfully.
bool completeConnect(Socket& socket, NetworkError& error);

// Perform exactly one nonblocking send.
//
// Returns the number of bytes actually accepted by the local kernel. That count
// may be less than the requested count: partial transmission is ordinary TCP
// behaviour and is reported as such. It says nothing about the remote side.
std::size_t sendBytes(const Socket& socket, const char* data, std::size_t length,
                       NetworkError& error);

// Perform exactly one nonblocking receive.
//
// Returns the number of bytes received. Zero with no error means the peer shut
// down its send side in an orderly way. A received count need not correspond to
// any send, and no message boundary is implied.
std::size_t receiveBytes(const Socket& socket, char* buffer, std::size_t capacity,
                          NetworkError& error);

// Request an orderly shutdown of the local send side.
bool shutdownWrite(Socket& socket, NetworkError& error);

// Readiness of a socket in the operating system.
enum class Readiness
{
    // Neither requested condition holds. Nothing is pending.
    NotReady,

    Readable,
    Writable,
    ReadableAndWritable,

    // The probe failed; the socket is no longer usable.
    Failed
};

// One operating-system readiness probe with a zero timeout.
//
// The probe never blocks: it reports what is ready right now and returns. That is
// what allows a state machine to make progress promptly, avoids a busy-wait loop
// and avoids a blocking wait for incoming network activity inside a state body.
// No blocking-timeout variant is offered here, so a state machine cannot
// accidentally obstruct the common processing context with one.
Readiness readinessOf(const Socket& socket, bool wantRead, bool wantWrite, NetworkError& error);

// The accept queue depth requested for a listening socket. Small values are used
// deliberately by isolated testing; the default is documented in the transport
// documentation.
constexpr int defaultListenBacklog = 16;

}

#endif // MORIARTY_ENGINE_TRANSPORT_H