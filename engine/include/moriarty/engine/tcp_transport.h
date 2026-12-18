#ifndef MORIARTY_ENGINE_TCP_TRANSPORT_H
#define MORIARTY_ENGINE_TCP_TRANSPORT_H

//
// Bidirectional TCP transport for the Moriarty native engine (Assignment 6).
//
// TCP is the transport. It is not the application protocol, the message
// representation, the invocation mechanism or the agentic execution architecture.
// Nothing here interprets received bytes as JSON, a command, an invocation, a
// provider request or any other application-specific representation. Received
// bytes are preserved exactly, including binary data and embedded null bytes.
//
// Governing commitments:
//
//  - Independent state machines manage their own connection lifecycles: a
//    listening endpoint, an accepted connection and an outbound connection. Each
//    owns its own state, timing, buffers, errors and shutdown, and settles its own
//    resources before reaching system::FINISHED.
//  - No central execution controller, no separate connection scheduler and no
//    centralized connection execution loop. There is no thread per connection:
//    every socket is nonblocking and readiness comes from a zero-timeout
//    operating-system probe, so a connection never blocks the common processing
//    context and unrelated state machines keep progressing while connections are
//    idle, connecting, sending, receiving or failing.
//  - No UI dependency, no inference dependency, and no assumption that a TCP
//    connection corresponds to an agent, a conversation or a provider. The engine
//    operates correctly with no connected client.
//  - Configuration comes from the Assignment 3.1 configuration infrastructure. No
//    second configuration mechanism is introduced. Binding to loopback is the
//    default; binding to another interface requires deliberate configuration.
//  - This is transport, not an authentication or authorization platform. An
//    established network connection is not an authenticated or authorized
//    application participant, and unencrypted TCP is unsuitable for credentials
//    or sensitive information over untrusted networks.
//
// Deliberately absent, belonging to the communications assignment: message
// framing, JSON network encoding, universal envelopes, correlation and invocation
// semantics, application-level acknowledgement or replay, capability discovery,
// the TypeScript bridge, diagnostics migration to the production protocol,
// inference communication, TLS and any authentication platform.
//

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/transport.h"

namespace moriarty::engine::transport
{

// ---------------------------------------------------------------------------
// Configuration-driven transport settings.
// ---------------------------------------------------------------------------

// Loaded through the existing configuration retrieval vocabulary from the engine
// configuration's "transport" section. Absent paths yield the documented defaults;
// a present value of the wrong kind is reported rather than coerced.
//
// Defaults, recorded in the governing specification and in the transport
// documentation:
//
//   transport.address            127.0.0.1  -- loopback by default
//   transport.port               1701       -- Moriarty's default listening port
//   transport.connectTimeoutMs   5000
//   transport.sendBufferBytes    65536
//   transport.receiveBufferBytes 65536
//   transport.maxConnections     64
//   transport.acceptBatchLimit   8
//   transport.transferChunkBytes 32768
//
// Port 0 requests an operating-system-assigned ephemeral port for isolated testing
// and demonstration. A port that cannot be bound is reported explicitly; another
// port is never selected silently.
//
struct TcpTransportSettings
{
    static constexpr const char* defaultAddress = "127.0.0.1";
    static constexpr std::int32_t defaultPort = 1701;
    static constexpr std::int64_t defaultConnectTimeoutMs = 5000;
    static constexpr std::size_t defaultSendBufferBytes = 64u * 1024u;
    static constexpr std::size_t defaultReceiveBufferBytes = 64u * 1024u;
    static constexpr std::size_t defaultMaxConnections = 64;
    static constexpr std::size_t defaultAcceptBatchLimit = 8;
    static constexpr std::size_t defaultTransferChunkBytes = 32u * 1024u;
    static constexpr std::int64_t defaultShutdownTimeoutMs = 2000;

    // Configuration path bounds. Values outside them are reported, not clamped.
    static constexpr std::size_t minimumBufferBytes = 1;
    static constexpr std::size_t maximumBufferBytes = 16u * 1024u * 1024u;
    static constexpr std::size_t maximumAcceptBatchLimit = 256;

    std::string address = defaultAddress;
    std::int32_t port = defaultPort;

    std::chrono::milliseconds connectTimeout{ defaultConnectTimeoutMs };

    std::size_t sendBufferBytes = defaultSendBufferBytes;
    std::size_t receiveBufferBytes = defaultReceiveBufferBytes;

    // Explicit resource policy for simultaneous connections. This is the only
    // limit on connection instances; there is no arbitrary fixed ceiling.
    std::size_t maxConnections = defaultMaxConnections;

    // Bounded acceptance work per listening opportunity.
    std::size_t acceptBatchLimit = defaultAcceptBatchLimit;

    // Bounded byte transfer per opportunity, so one opportunity is bounded work
    // and a large payload spans several partial reads and writes.
    std::size_t transferChunkBytes = defaultTransferChunkBytes;

    //
    // Operating-system socket buffer bounds. Zero leaves the operating system
    // default. They exist as a deliberate resource policy and as a way to produce
    // controlled socket conditions, such as a socket that becomes temporarily
    // unavailable. The resulting size is an operating-system fact, not a portable
    // guarantee.
    //
    std::size_t socketSendBufferBytes = 0;
    std::size_t socketReceiveBufferBytes = 0;

    // Bounded drain window for graceful shutdown. Buffered bytes that a peer never
    // accepts within this window are counted as discarded and the reason is
    // reported, so a connection always settles rather than stalling shutdown.
    std::chrono::milliseconds shutdownTimeout{ defaultShutdownTimeoutMs };

    // Load from a loaded engine configuration. Reports what is missing, wrong or
    // out of range. Never coerces a value of another kind.
    static bool loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                      TcpTransportSettings& output, std::string& message);

    // Report settings that cannot be used. An unusable port range, an out-of-range
    // buffer bound or an empty address is reported explicitly.
    bool validate(std::string& message) const;

    // The endpoint this listener would bind to.
    Endpoint listenEndpoint() const;
};

//
// Connection identity.
//
// A connection identity is stable for the lifetime of a connection and is
// allocated monotonically, so it is never reused. It is deliberately not a socket
// descriptor: the operating system may reuse descriptor numbers, so a descriptor
// cannot identify a connection. Because identities are never reused, a stale
// reference naming a retired connection can never accidentally address a
// subsequently created connection: it names an identity that no longer exists.
//
using ConnectionId = std::uint64_t;

constexpr ConnectionId connectionIdNone = 0;

// How a connection came to exist. This is distinct from its identity.
enum class ConnectionKind
{
    // Accepted by a listening endpoint.
    Accepted,

    // Established outbound by this engine.
    Outbound
};

std::string describeKind(ConnectionKind kind);

//
// Why a byte submission was not accepted.
//
// Submission is all-or-nothing. When the bounded send buffer cannot hold the whole
// submission the submission is refused explicitly and nothing is accepted: bytes
// are never silently discarded while the connection continues to be treated as a
// valid ordered stream.
//
enum class SubmitStatus
{
    // The whole submission was accepted into the connection's ordered send stream.
    Accepted,

    // The bounded send capacity cannot hold it. Nothing was accepted.
    Refused,

    // A non-transient network failure ended the stream.
    Failed,

    // The connection is closed, so nothing can be accepted any more.
    ConnectionClosed
};

struct SubmitOutcome
{
    SubmitStatus status = SubmitStatus::Accepted;

    // Bytes accepted into the send stream. Zero unless the status is Accepted.
    std::size_t acceptedBytes = 0;

    // Bytes of this submission refused. Zero unless the status is Refused.
    std::size_t rejectedBytes = 0;

    NetworkError error;
    std::string message;

    bool fullyAccepted() const;

    std::string describe() const;
};

// Accounting of one connection's send side. Diagnostic information only; it never
// carries payload contents.
struct SendAccounting
{
    std::uint64_t submittedBytes = 0;
    std::uint64_t transmittedBytes = 0;
    std::size_t bufferedBytes = 0;
    std::size_t refusedSubmissions = 0;

    // Bytes discarded because the stream could no longer preserve ordering.
    // Nonzero means the stream was lost, not merely delayed.
    std::size_t discardedBytes = 0;
};

// Diagnostic observation of one connection. An explicit copy; it never drives
// execution and never carries payload contents.
struct ConnectionStatus
{
    ConnectionId id = connectionIdNone;
    ConnectionKind kind = ConnectionKind::Accepted;

    Endpoint local;
    Endpoint remote;

    std::string stateName;
    std::string implementation;

    std::size_t bytesSent = 0;
    std::size_t bytesReceived = 0;

    std::size_t bufferedSendBytes = 0;
    std::size_t bufferedReceiveBytes = 0;

    // True when the receive buffer is at capacity, so no further bytes are read
    // from the socket this opportunity. Backpressure is therefore visible.
    bool backpressureActive = false;

    bool peerClosed = false;
    bool closed = false;

    std::string lastError;
};

// Forward declaration: the directory stores weak ownership references to connection
// instances without becoming a second owner of any of them.
class TcpConnection;

//
// Stable connection identity and status observation.
//
// This is identity and observation bookkeeping, not execution control. It admits
// no execution pass, arbitrates no resource and schedules no connection. It is
// also where the explicit connection resource policy is counted: a listener checks
// liveCount() against the configured maximum and refuses admission beyond it.
//
class ConnectionDirectory
{
public:
    ConnectionDirectory() = default;

    ConnectionDirectory(const ConnectionDirectory&) = delete;
    ConnectionDirectory& operator=(const ConnectionDirectory&) = delete;

    // Allocate a stable identity for one connection. Monotonic, never reused.
    ConnectionId adopt(ConnectionKind kind, const Endpoint& local, const Endpoint& remote);

    // Publish the current observation of one connection. Called by the connection
    // itself; the copy is stored, so no consumer ever references live buffers.
    void publish(ConnectionId id, const ConnectionStatus& status);

    // Retire one identity and release its record. Idempotent and safe from any
    // context. The record is erased, so retired bookkeeping does not accumulate
    // without bound. Identities are never reused, so a stale reference still
    // cannot address a subsequently created connection: it names an identity that
    // is neither live nor known.
    void retire(ConnectionId id);

    // False for a retired or never-adopted identity, including a stale reference.
    bool isLive(ConnectionId id) const;

    // Attach the owning reference of one connection so a consumer can acquire it
    // while it is live. A weak reference is stored, so the directory never extends
    // a connection's lifetime and never becomes a second owner.
    void attach(ConnectionId id, const std::shared_ptr<TcpConnection>& connection);

    // Acquire one live connection, or null when its identity is retired, unknown or
    // its owning references are gone. A stale reference therefore cannot address a
    // subsequently created connection: identities are never reused.
    std::shared_ptr<TcpConnection> tryAcquire(ConnectionId id) const;

    // Copy one observation. Returns false for a retired or unknown identity.
    bool observe(ConnectionId id, ConnectionStatus& output) const;

    // Explicit bounded copy for diagnostics only.
    std::vector<ConnectionStatus> statuses() const;

    // Identities currently live, i.e. adopted and not retired.
    std::size_t liveCount() const;
    std::size_t adoptedCount() const;
    std::size_t retiredCount() const;

    // How many identity records the directory actually retains. Retired records are
    // erased, so this stays bounded by the live connection count instead of growing
    // with every connection the engine has ever had.
    std::size_t retainedRecordCount() const;

private:
    struct Entry
    {
        ConnectionKind kind = ConnectionKind::Accepted;
        Endpoint local;
        Endpoint remote;
        bool live = true;
        bool published = false;
        ConnectionStatus status;
        std::weak_ptr<TcpConnection> owner;
    };

    mutable std::mutex mutex_;
    std::unordered_map<ConnectionId, Entry> entries_;
    ConnectionId nextId_ = 1;
    std::size_t adoptedCount_ = 0;
    std::size_t retiredCount_ = 0;
};

// ---------------------------------------------------------------------------
// One established connection and its bidirectional byte transport.
// ---------------------------------------------------------------------------

// One bounded transport opportunity's report.
struct TransferReport
{
    // Bytes handed to the local kernel. Not a remote acknowledgement.
    std::size_t sentBytes = 0;

    // Bytes taken from the socket this opportunity.
    std::size_t receivedBytes = 0;

    // The peer shut down its send side in an orderly way.
    bool peerClosed = false;

    // A non-transient network failure ended the stream.
    bool failed = false;

    NetworkError error;
    std::string message;
};

//
// One established TCP connection: bidirectional byte transport, bounded buffers
// and stable identity.
//
// This is itself a state machine, as the governing specification describes the TCP
// connection to be. The two concrete implementations differ only in how the
// connection is established; the byte transport, buffering, backpressure, identity
// and closure semantics are shared here.
//
// Send semantics, stated explicitly:
//
//  - A successful submission means the bytes were accepted into this connection's
//    ordered send stream: written to the socket, or buffered because the socket
//    was temporarily unavailable. It establishes nothing about the remote side.
//  - A successful local transmission means every submitted byte was handed to the
//    local kernel. The kernel may still hold bytes, and nothing here acknowledges
//    remote receipt.
//  - Neither establishes that any remote application received, processed or
//    committed anything. No application-level delivery acknowledgement exists at
//    this layer, and none is invented.
//
// Receive semantics: received bytes are appended to a bounded receive buffer and
// taken by an application consumer through takeReceived(). Bytes are preserved
// exactly, in order, with no framing and no interpretation. When the receive buffer
// is at capacity no further bytes are read, so the operating system's receive
// window shrinks and backpressure reaches the peer: a slow consumer therefore
// slows only its own connection and never obstructs unrelated connections.
//
// A pending send buffer is never silently discarded. If capacity cannot hold a
// submission the submission is refused and reported. If the stream can no longer
// preserve ordering, the failure is reported, the discarded bytes are counted and
// the connection settles.
//
class TcpConnection : public StateMachine
{
public:
    // initialState is the implementation's own first state, so a derived machine
    // can begin established, resolving or connecting without a second assignment.
    TcpConnection(ConnectionId id, ConnectionKind kind, Socket socket, Endpoint local,
                  Endpoint remote, std::shared_ptr<ConnectionDirectory> directory,
                  const TcpTransportSettings& settings, StateValue initialState);
    ~TcpConnection() override;

    TcpConnection(const TcpConnection&) = delete;
    TcpConnection& operator=(const TcpConnection&) = delete;

    ConnectionId connectionId() const;
    ConnectionKind kind() const;

    const Endpoint& localEndpoint() const;
    const Endpoint& remoteEndpoint() const;

    bool isEstablished() const;
    bool isConnected() const;
    bool isClosed() const;

    const Socket& socket() const;

    //
    // Application-independent submission.
    //
    // Callable from any context. It performs one nonblocking send and buffers the
    // remainder when the socket is temporarily unavailable. It never waits, never
    // blocks and never calls back into a consumer.
    //
    SubmitOutcome submit(std::string_view bytes);

    //
    // Observation of received bytes.
    //
    // Appends up to `limit` buffered bytes to `output` in order, preserving their
    // exact contents. Returns the number of bytes taken. Never blocks.
    //
    std::size_t takeReceived(std::vector<char>& output, std::size_t limit);

    std::size_t pendingReceiveBytes() const;
    std::size_t pendingSendBytes() const;
    std::size_t receiveBufferCapacity() const;
    std::size_t sendBufferCapacity() const;

    // True when the receive buffer is at capacity, so reading is suspended.
    bool backpressureActive() const;

    // The last reported network error description. Returned by value, since it is
    // guarded by the connection's own mutex.
    std::string lastError() const;

    // Bytes actually handed to the local kernel. This is local transmission, not
    // remote receipt and not any remote application acknowledgement.
    std::uint64_t sentByteCount() const;
    std::uint64_t receivedByteCount() const;
    SendAccounting sendAccounting() const;

    bool peerClosed() const;

    // Request orderly local shutdown of the send side. Idempotent. The owning
    // state machine still settles its own resources before finishing.
    void shutdownSendSide();

protected:
    // One bounded transport opportunity: flush buffered sends, then read up to the
    // chunk bound while receive capacity allows. Returns promptly when nothing is
    // ready. The owning state machine drives this; it is not a scheduler.
    TransferReport pump();

    // Publish this connection's observation into the directory when one is set.
    void publishObservation();

    // Record the socket's actual local endpoint once establishment completes.
    void establishLocalEndpoint();

    // Settle a send buffer that can no longer be transmitted. The bytes are counted
    // as discarded and the reason is reported, so a stream loss is never silent.
    void settleSendBuffer(const std::string& reason);

    // Retire this connection's identity. Called when the connection settles, so
    // retirement does not depend on when the last owning reference is released.
    void retireIdentity();

    // Apply the configured operating-system socket buffer bounds. Called by an
    // implementing state machine once its socket exists, because an outbound
    // connection creates its socket after this base is constructed. Zero leaves the
    // operating system default.
    void applySocketBufferSettings();

    void recordError(const std::string& description);

    // The bounded drain window, so an implementing state machine can settle its own
    // graceful shutdown within a bound rather than stalling on a peer that never
    // reads.
    std::chrono::milliseconds shutdownTimeout_;

    // The owned descriptor is protected, so the owning implementation can create it
    // during establishment and release it during settlement.
    Socket socket_;

private:
    void flushSend(TransferReport& report);
    void receiveInto(TransferReport& report);

    // Publish the observation with the connection mutex already held.
    void publishObservationLocked() const;

    ConnectionId id_;
    ConnectionKind kind_;
    Endpoint local_;
    Endpoint remote_;
    // Shared ownership of the identity and observation directory. A connection keeps
    // the directory alive for as long as it exists, so a settling or destroyed
    // connection can never publish against a directory that has already been released.
    // A null directory means this connection publishes nothing.
    std::shared_ptr<ConnectionDirectory> directory_;

    std::size_t sendBufferCapacity_;
    std::size_t receiveBufferCapacity_;
    std::size_t transferChunkBytes_;

    // Operating-system socket buffer bounds. Zero leaves the operating system default.
    std::size_t socketSendBufferBytes_;
    std::size_t socketReceiveBufferBytes_;

    // Guards the buffers, the accounting and the socket calls. It is never held
    // across a state body, across any other work or across any consumer, and the
    // only nesting is connection -> directory, which nothing inverts.
    mutable std::mutex mutex_;

    std::vector<char> sendBuffer_;

    std::vector<char> receiveBuffer_;

    std::uint64_t submittedBytes_ = 0;
    std::uint64_t transmittedBytes_ = 0;
    std::uint64_t receivedCount_ = 0;
    std::size_t refusedSubmissions_ = 0;
    std::size_t discardedBytes_ = 0;

    std::string lastError_;
    bool peerClosed_ = false;
    bool closed_ = false;
};

// ---------------------------------------------------------------------------
// Published listening readiness.
// ---------------------------------------------------------------------------

enum class ListenerReadiness
{
    NotReady,
    Ready,
    Failed
};

//
// The readiness contract transport-dependent subsystems use. A consumer acquires
// the bound endpoint and handles absence itself; there is no central startup
// dependency resolver and no callback into any consumer. Readiness lives here, so
// it stays observable after the listener finishes and is retired.
//
class ListenerReadinessStore
{
public:
    ListenerReadinessStore() = default;

    ListenerReadinessStore(const ListenerReadinessStore&) = delete;
    ListenerReadinessStore& operator=(const ListenerReadinessStore&) = delete;

    // Publish a bound, listening endpoint. The port reported is the one actually
    // bound, which differs from the configured port when port 0 was requested.
    void publishReady(const Endpoint& endpoint);

    // Record that the listener did not initialize. The reason names the failure;
    // it never carries payload contents.
    void publishFailed(const std::string& reason);

    // Remove the publication on listener shutdown, so consumers observe absence.
    void clear();

    ListenerReadiness readiness() const;
    bool isReady() const;

    Endpoint boundEndpoint() const;
    const std::string& failureReason() const;

private:
    mutable std::mutex mutex_;
    ListenerReadiness readiness_ = ListenerReadiness::NotReady;
    Endpoint boundEndpoint_;
    std::string failureReason_;
};

// ---------------------------------------------------------------------------
// The listening endpoint.
// ---------------------------------------------------------------------------

namespace listen
{

// Implementation-specific states of the listening endpoint.
enum State : StateValue
{
    // Submit the address resolution to its own execution context, then return.
    RESOLVE = 0x0100,

    // Check whether resolution completed. Returns promptly while waiting.
    AWAIT_RESOLUTION = 0x0101,

    // Bind and listen. A port in use is reported, never silently reselected.
    BIND = 0x0102,

    // Probe for pending connections with a zero-timeout readiness check and accept
    // a bounded batch. Returns promptly when nothing is pending.
    ACCEPTING = 0x0103,

    // Close the listening socket, then finish.
    SHUTDOWN = 0x0104
};

}

//
// The listening endpoint as an ordinary independently registered state machine.
// It binds to its configured endpoint, admits accepted connection instances into
// the existing registered-instance collection, and manages its own lifecycle. It
// owns exactly one blocking-free resource: its listening socket. Admission beyond
// the configured connection limit is refused explicitly and counted.
//
// Which connection implementation is admitted is a factory. The default admits an
// AcceptedConnection; a caller may supply a factory that admits a higher layer
// over the same byte transport. The listener still owns binding, acceptance,
// resource policy and identity, so this is not a redesign of functioning
// infrastructure and not a second scheduler.
//
// Connection admission factory.
using ConnectionFactory = std::function<std::shared_ptr<TcpConnection>(
    ConnectionId, Socket, Endpoint, Endpoint,
    const std::shared_ptr<ConnectionDirectory>&, const TcpTransportSettings&)>;

// The factory that admits an ordinary accepted byte connection.
ConnectionFactory defaultConnectionFactory();

class TcpListener final : public StateMachine
{
public:
    TcpListener(TcpTransportSettings settings, StateMachineList& machines,
                const std::shared_ptr<ConnectionDirectory>& directory,
                ListenerReadinessStore& readiness,
                ConnectionFactory factory = defaultConnectionFactory());

    ~TcpListener() override;

    TcpListener(const TcpListener&) = delete;
    TcpListener& operator=(const TcpListener&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The endpoint actually bound. The port differs from the configured port when
    // an ephemeral port was requested.
    const Endpoint& boundEndpoint() const;

    bool isListening() const;

    // Why initialization failed. Empty when it did not.
    const std::string& failureReason() const;

    std::size_t acceptedCount() const;
    std::size_t refusedAdmissionCount() const;
    std::size_t acceptFailureCount() const;

protected:
    void execute() override;

private:
    void settle();

    TcpTransportSettings settings_;
    StateMachineList& machines_;
    std::shared_ptr<ConnectionDirectory> directory_;
    ListenerReadinessStore& readiness_;

    Socket socket_;
    Endpoint boundEndpoint_;

    std::future<ResolutionResult> resolution_;
    bool resolutionSubmitted_ = false;

    // The resolved addresses binding was attempted with.
    std::vector<ResolvedEndpoint> resolvedEndpoints_;

    std::string failureReason_;
    bool failurePublished_ = false;

    std::size_t acceptedCount_ = 0;
    std::size_t refusedAdmissionCount_ = 0;
    std::size_t acceptFailureCount_ = 0;

    // Which connection implementation is admitted. Never a scheduler: it only
    // constructs the instance that the listener then admits through the existing
    // registered-instance collection.
    ConnectionFactory factory_;
};

// ---------------------------------------------------------------------------
// An accepted connection.
// ---------------------------------------------------------------------------

namespace accepted
{

// Implementation-specific states of an accepted connection.
enum State : StateValue
{
    // Established. Both directions are serviced, one bounded transfer per opportunity.
    ESTABLISHED = 0x0100,

    // Local shutdown requested. Buffered sends are flushed within bounds, then
    // the connection settles.
    DRAINING = 0x0101,

    // Peer closure or failure observed. The socket is released, then the machine
    // finishes.
    CLOSING = 0x0102
};

}

//
// One connection accepted by a listening endpoint.
//
// It is admitted into the existing registered-instance collection by the listener
// and manages its own state, timing, buffers, errors and shutdown independently.
// Several accepted connections of this implementation coexist simultaneously, and
// one slow or failing connection never obstructs another.
//
class AcceptedConnection final : public TcpConnection
{
public:
    AcceptedConnection(ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                        std::shared_ptr<ConnectionDirectory> directory,
                        const TcpTransportSettings& settings);

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

protected:
    void execute() override;
};

// ---------------------------------------------------------------------------
// An outbound connection.
// ---------------------------------------------------------------------------

namespace outbound
{

// Implementation-specific states of an outbound connection.
enum State : StateValue
{
    // Submit the address resolution to its own execution context, then return.
    RESOLVE = 0x0100,

    // Check whether resolution completed. Returns promptly while waiting.
    AWAIT_RESOLUTION = 0x0101,

    // Nonblocking connect, then probe writability. The establishment deadline is
    // state-owned, so the deadline does not depend on pass count.
    CONNECTING = 0x0102,

    // Established. Both directions are serviced, one bounded transfer per opportunity.
    ESTABLISHED = 0x0103,

    // Local shutdown requested. Buffered sends are flushed within bounds.
    DRAINING = 0x0104,

    // Peer closure or failure observed, or the establishment deadline expired.
    CLOSING = 0x0105
};

}

//
// One connection established outbound by this engine.
//
// Address resolution happens on its own execution context, so the blocking part
// never obstructs the common processing context. Establishment completion is
// observed through a zero-timeout writability probe and the socket's own reported
// error, so no blocking wait occurs inside a state body and no busy-wait loop is
// needed. Several outbound connections coexist and progress independently.
//
class OutboundConnection final : public TcpConnection
{
public:
    OutboundConnection(ConnectionId id, Endpoint remote, TcpTransportSettings settings,
                        std::shared_ptr<ConnectionDirectory> directory);

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The configured establishment deadline. State-owned, so expiry does not
    // depend on how many scheduling passes have occurred.
    std::chrono::milliseconds connectTimeout() const;

protected:
    void execute() override;

private:
    std::future<ResolutionResult> resolution_;
    bool resolutionSubmitted_ = false;
    std::chrono::milliseconds connectTimeout_;
};

}

#endif // MORIARTY_ENGINE_TCP_TRANSPORT_H