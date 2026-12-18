//
// Bidirectional TCP transport implementation for the Moriarty native engine.
//
// Ordinary C++20 and POSIX networking facilities only. No networking framework,
// no connection scheduler, no centralized connection execution loop and no thread
// per connection: every socket is nonblocking, readiness comes from a zero-timeout
// operating-system probe, and each state machine performs bounded work and returns.
//

#include <algorithm>
#include <future>
#include <utility>

#include "moriarty/engine/tcp_transport.h"

namespace moriarty::engine::transport
{

// ---------------------------------------------------------------------------
// Kind description
// ---------------------------------------------------------------------------

std::string describeKind(ConnectionKind kind)
{
    return kind == ConnectionKind::Accepted ? "accepted" : "outbound";
}

// ---------------------------------------------------------------------------
// Submission outcome
// ---------------------------------------------------------------------------

bool SubmitOutcome::fullyAccepted() const
{
    return status == SubmitStatus::Accepted;
}

std::string SubmitOutcome::describe() const
{
    switch (status)
    {
        case SubmitStatus::Accepted:
        {
            return "submission accepted into the send stream (" + std::to_string(acceptedBytes) + " bytes)";
        }

        break;

        case SubmitStatus::Refused:
        {
            return "submission refused: " + message;
        }

        break;

        case SubmitStatus::Failed:
        {
            return "submission failed: " + (message.empty() ? error.describe() : message);
        }

        break;

        case SubmitStatus::ConnectionClosed:
        {
            return "submission refused: the connection is closed";
        }

        break;

        default:
        {
            return "submission status unknown";
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// Configuration-driven transport settings
// ---------------------------------------------------------------------------

bool TcpTransportSettings::loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                                TcpTransportSettings& output, std::string& message)
{
    // An absent transport section is not an error: every value takes its documented
    // default. A present section of the wrong kind is reported.
    if (!engineConfiguration.has("transport"))
    {
        message.clear();
        return output.validate(message);
    }

    configuration::Configuration section;
    std::string sectionMessage;

    if (!engineConfiguration.section("transport", section, sectionMessage))
    {
        message = sectionMessage;
        return false;
    }

    std::string valueMessage;

    if (!section.optionalString("address", defaultAddress, output.address, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    std::int64_t port = defaultPort;
    if (!section.optionalInteger("port", defaultPort, port, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (port < 0 || port > 65535)
    {
        message = "transport.port must be between 0 and 65535; 0 requests an "
                  "operating-system-assigned ephemeral port";
        return false;
    }
    output.port = static_cast<std::int32_t>(port);

    std::int64_t timeoutMs = defaultConnectTimeoutMs;
    if (!section.optionalInteger("connectTimeoutMs", defaultConnectTimeoutMs, timeoutMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (timeoutMs < 0)
    {
        message = "transport.connectTimeoutMs must not be negative";
        return false;
    }
    output.connectTimeout = std::chrono::milliseconds(timeoutMs);

    std::int64_t sendBuffer = static_cast<std::int64_t>(defaultSendBufferBytes);
    if (!section.optionalInteger("sendBufferBytes", static_cast<std::int64_t>(defaultSendBufferBytes),
                                 sendBuffer, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (sendBuffer < static_cast<std::int64_t>(minimumBufferBytes) ||
        sendBuffer > static_cast<std::int64_t>(maximumBufferBytes))
    {
        message = "transport.sendBufferBytes must be between " + std::to_string(minimumBufferBytes) +
                  " and " + std::to_string(maximumBufferBytes);
        return false;
    }
    output.sendBufferBytes = static_cast<std::size_t>(sendBuffer);

    std::int64_t receiveBuffer = static_cast<std::int64_t>(defaultReceiveBufferBytes);
    if (!section.optionalInteger("receiveBufferBytes", static_cast<std::int64_t>(defaultReceiveBufferBytes),
                                 receiveBuffer, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (receiveBuffer < static_cast<std::int64_t>(minimumBufferBytes) ||
        receiveBuffer > static_cast<std::int64_t>(maximumBufferBytes))
    {
        message = "transport.receiveBufferBytes must be between " + std::to_string(minimumBufferBytes) +
                  " and " + std::to_string(maximumBufferBytes);
        return false;
    }
    output.receiveBufferBytes = static_cast<std::size_t>(receiveBuffer);

    std::int64_t maxConnections = static_cast<std::int64_t>(defaultMaxConnections);
    if (!section.optionalInteger("maxConnections", static_cast<std::int64_t>(defaultMaxConnections),
                                 maxConnections, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (maxConnections < 1)
    {
        message = "transport.maxConnections must be at least 1";
        return false;
    }
    output.maxConnections = static_cast<std::size_t>(maxConnections);

    std::int64_t acceptBatch = static_cast<std::int64_t>(defaultAcceptBatchLimit);
    if (!section.optionalInteger("acceptBatchLimit", static_cast<std::int64_t>(defaultAcceptBatchLimit),
                                 acceptBatch, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (acceptBatch < 1 || acceptBatch > static_cast<std::int64_t>(maximumAcceptBatchLimit))
    {
        message = "transport.acceptBatchLimit must be between 1 and " +
                  std::to_string(maximumAcceptBatchLimit);
        return false;
    }
    output.acceptBatchLimit = static_cast<std::size_t>(acceptBatch);

    std::int64_t chunkBytes = static_cast<std::int64_t>(defaultTransferChunkBytes);
    if (!section.optionalInteger("transferChunkBytes", static_cast<std::int64_t>(defaultTransferChunkBytes),
                                 chunkBytes, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (chunkBytes < static_cast<std::int64_t>(minimumBufferBytes) ||
        chunkBytes > static_cast<std::int64_t>(maximumBufferBytes))
    {
        message = "transport.transferChunkBytes must be between " + std::to_string(minimumBufferBytes) +
                  " and " + std::to_string(maximumBufferBytes);
        return false;
    }
    output.transferChunkBytes = static_cast<std::size_t>(chunkBytes);

    std::int64_t socketSendBuffer = 0;
    if (!section.optionalInteger("socketSendBufferBytes", static_cast<std::int64_t>(0), socketSendBuffer,
                                 valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (socketSendBuffer < 0 || socketSendBuffer > static_cast<std::int64_t>(maximumBufferBytes))
    {
        message = "transport.socketSendBufferBytes must be between 0 and " +
                  std::to_string(maximumBufferBytes) + " (0 leaves the operating system default)";
        return false;
    }
    output.socketSendBufferBytes = static_cast<std::size_t>(socketSendBuffer);

    std::int64_t socketReceiveBuffer = 0;
    if (!section.optionalInteger("socketReceiveBufferBytes", static_cast<std::int64_t>(0), socketReceiveBuffer,
                                 valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (socketReceiveBuffer < 0 ||
        socketReceiveBuffer > static_cast<std::int64_t>(maximumBufferBytes))
    {
        message = "transport.socketReceiveBufferBytes must be between 0 and " +
                  std::to_string(maximumBufferBytes) + " (0 leaves the operating system default)";
        return false;
    }
    output.socketReceiveBufferBytes = static_cast<std::size_t>(socketReceiveBuffer);

    std::int64_t shutdownMs = defaultShutdownTimeoutMs;
    if (!section.optionalInteger("shutdownTimeoutMs", defaultShutdownTimeoutMs, shutdownMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    if (shutdownMs < 0 || shutdownMs > 60000)
    {
        message = "transport.shutdownTimeoutMs must be between 0 and 60000";
        return false;
    }
    output.shutdownTimeout = std::chrono::milliseconds(shutdownMs);

    return output.validate(message);
}

bool TcpTransportSettings::validate(std::string& message) const
{
    if (address.empty())
    {
        message = "transport.address must not be empty";
        return false;
    }

    if (port < 0 || port > 65535)
    {
        message = "transport.port must be between 0 and 65535";
        return false;
    }

    if (sendBufferBytes < minimumBufferBytes || sendBufferBytes > maximumBufferBytes)
    {
        message = "transport.sendBufferBytes is out of range";
        return false;
    }

    if (receiveBufferBytes < minimumBufferBytes || receiveBufferBytes > maximumBufferBytes)
    {
        message = "transport.receiveBufferBytes is out of range";
        return false;
    }

    if (maxConnections < 1)
    {
        message = "transport.maxConnections must be at least 1";
        return false;
    }

    if (acceptBatchLimit < 1 || acceptBatchLimit > maximumAcceptBatchLimit)
    {
        message = "transport.acceptBatchLimit is out of range";
        return false;
    }

    if (socketSendBufferBytes > maximumBufferBytes || socketReceiveBufferBytes > maximumBufferBytes)
    {
        message = "the configured operating-system socket buffer bound is out of range";
        return false;
    }

    if (transferChunkBytes < minimumBufferBytes || transferChunkBytes > maximumBufferBytes)
    {
        message = "transport.transferChunkBytes is out of range";
        return false;
    }

    if (shutdownTimeout.count() < 0 || shutdownTimeout.count() > 60000)
    {
        message = "transport.shutdownTimeoutMs must be between 0 and 60000";
        return false;
    }

    if (connectTimeout.count() < 0)
    {
        message = "transport.connectTimeoutMs must not be negative";
        return false;
    }

    message.clear();
    return true;
}

Endpoint TcpTransportSettings::listenEndpoint() const
{
    Endpoint endpoint;
    endpoint.address = address;
    endpoint.port = port;
    return endpoint;
}

// ---------------------------------------------------------------------------
// Connection directory: stable identity and status observation
// ---------------------------------------------------------------------------

void ConnectionDirectory::attach(ConnectionId id, const std::shared_ptr<TcpConnection>& connection)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    if (found == entries_.end() || !found->second.live)
        return;

    found->second.owner = connection;
}

std::shared_ptr<TcpConnection> ConnectionDirectory::tryAcquire(ConnectionId id) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    if (found == entries_.end() || !found->second.live)
        return std::shared_ptr<TcpConnection>();

    return found->second.owner.lock();
}

ConnectionId ConnectionDirectory::adopt(ConnectionKind kind, const Endpoint& local, const Endpoint& remote)
{
    std::lock_guard<std::mutex> lock(mutex_);

    Entry entry;
    entry.kind = kind;
    entry.local = local;
    entry.remote = remote;
    entry.live = true;

    const ConnectionId id = nextId_++;

    // The observation carries its identity and endpoints from adoption, so an
    // adopted connection is identifiable before it has published anything. A stale
    // reference can never name a later connection: identities are never reused.
    entry.status.id = id;
    entry.status.kind = kind;
    entry.status.local = local;
    entry.status.remote = remote;
    entry.status.remote = remote;

    entries_[id] = entry;


    ++adoptedCount_;

    return id;
}

void ConnectionDirectory::publish(ConnectionId id, const ConnectionStatus& status)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    if (found == entries_.end() || !found->second.live)
        return;

    found->second.status = status;
    found->second.published = true;
}

void ConnectionDirectory::retire(ConnectionId id)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    if (found == entries_.end() || !found->second.live)
        return;

    // The retired entry is erased rather than merely marked dead. Retaining every
    // retired connection record would grow the directory without bound across the
    // many connect and disconnect cycles of a long-running engine, and each retained
    // entry holds two endpoint strings, a status copy and an owning reference.

    // Identity uniqueness is unaffected. Identities are allocated monotonically and
    // never reused, and isLive() reports false both for a retired identity and for a
    // never-adopted one, so a stale reference still cannot address a subsequently
    // created connection. Observable accounting is preserved through adoptedCount_
    // and retiredCount_, so erasure loses no reported fact.
    entries_.erase(found);
    ++retiredCount_;
}


bool ConnectionDirectory::isLive(ConnectionId id) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    return found != entries_.end() && found->second.live;
}

bool ConnectionDirectory::observe(ConnectionId id, ConnectionStatus& output) const
{
    std::lock_guard<std::mutex> lock(mutex_);

    const auto found = entries_.find(id);
    if (found == entries_.end() || !found->second.live)
        return false;

    output = found->second.status;
    return true;
}

std::vector<ConnectionStatus> ConnectionDirectory::statuses() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::vector<ConnectionStatus> result;
    result.reserve(entries_.size());

    for (const auto& entry : entries_)
    {
        if (!entry.second.live)
            continue;

        result.push_back(entry.second.status);
    }

    return result;
}

std::size_t ConnectionDirectory::liveCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    std::size_t count = 0;
    for (const auto& entry : entries_)
    {
        if (entry.second.live)
            ++count;
    }

    return count;
}

std::size_t ConnectionDirectory::adoptedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return adoptedCount_;
}

std::size_t ConnectionDirectory::retiredCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return retiredCount_;
}

std::size_t ConnectionDirectory::retainedRecordCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return entries_.size();
}

// ---------------------------------------------------------------------------
// Listener readiness publication
// ---------------------------------------------------------------------------

void ListenerReadinessStore::publishReady(const Endpoint& endpoint)
{
    std::lock_guard<std::mutex> lock(mutex_);
    readiness_ = ListenerReadiness::Ready;
    boundEndpoint_ = endpoint;
    failureReason_.clear();
}

void ListenerReadinessStore::publishFailed(const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);
    readiness_ = ListenerReadiness::Failed;
    failureReason_ = reason;
    boundEndpoint_ = Endpoint();
}

void ListenerReadinessStore::clear()
{
    std::lock_guard<std::mutex> lock(mutex_);
    readiness_ = ListenerReadiness::NotReady;
    boundEndpoint_ = Endpoint();
}

ListenerReadiness ListenerReadinessStore::readiness() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return readiness_;
}

bool ListenerReadinessStore::isReady() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return readiness_ == ListenerReadiness::Ready;
}

Endpoint ListenerReadinessStore::boundEndpoint() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return boundEndpoint_;
}

const std::string& ListenerReadinessStore::failureReason() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return failureReason_;
}

// ---------------------------------------------------------------------------
// One established connection
// ---------------------------------------------------------------------------
TcpConnection::TcpConnection(ConnectionId id, ConnectionKind kind, Socket socket, Endpoint local,
                              Endpoint remote, std::shared_ptr<ConnectionDirectory> directory,
                             const TcpTransportSettings& settings, StateValue initialState)
    : StateMachine(initialState),
      shutdownTimeout_(settings.shutdownTimeout),
      socket_(std::move(socket)),
      id_(id),
      kind_(kind),
      local_(std::move(local)),
      remote_(std::move(remote)),
      directory_(directory),
      sendBufferCapacity_(settings.sendBufferBytes),
      receiveBufferCapacity_(settings.receiveBufferBytes),
      transferChunkBytes_(settings.transferChunkBytes),
      socketSendBufferBytes_(settings.socketSendBufferBytes),
      socketReceiveBufferBytes_(settings.socketReceiveBufferBytes)
{
    // Nonblocking operation is required of every established connection: each
    // transfer performs exactly one operating-system call and returns immediately,
    // so no connection can obstruct the common processing context.
    NetworkError error;

    if (socket_.isValid() && !socket_.setNonblocking(true, error))
        lastError_ = error.describe();

    // Nagle suppression is an optimization, not a requirement. It is reported when
    // unavailable rather than failing the connection.
    if (socket_.isValid() && !socket_.setNoDelay(true, error))
        lastError_ = error.describe();
    // Operating-system socket buffer bounds are applied by the implementing state
    // machine once its socket exists, through applySocketBufferSettings().
}
void TcpConnection::applySocketBufferSettings()
{
    std::lock_guard<std::mutex> lock(mutex_);

    NetworkError error;

    if (!socket_.isValid())
        return;

    if (socketSendBufferBytes_ != 0 && !socket_.setSendBufferBytes(socketSendBufferBytes_, error))
        lastError_ = error.describe();

    if (socketReceiveBufferBytes_ != 0 && !socket_.setReceiveBufferBytes(socketReceiveBufferBytes_, error))
        lastError_ = error.describe();
}


TcpConnection::~TcpConnection()
{
    // Retire the identity, then release the owned descriptor. The identity is never
    // reused, so a stale reference can never address a later connection.
    if (directory_ != nullptr)
        directory_->retire(id_);

    socket_.close();
}

ConnectionId TcpConnection::connectionId() const
{
    return id_;
}

ConnectionKind TcpConnection::kind() const
{
    return kind_;
}

const Endpoint& TcpConnection::localEndpoint() const
{
    return local_;
}

const Endpoint& TcpConnection::remoteEndpoint() const
{
    return remote_;
}

bool TcpConnection::isEstablished() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return socket_.isValid() && !closed_;
}

bool TcpConnection::isConnected() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return socket_.isValid() && !closed_ && !peerClosed_;
}

bool TcpConnection::isClosed() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return closed_ || !socket_.isValid();
}

const Socket& TcpConnection::socket() const
{
    return socket_;
}

SubmitOutcome TcpConnection::submit(std::string_view bytes)
{
    SubmitOutcome outcome;

    std::lock_guard<std::mutex> lock(mutex_);

    if (closed_ || !socket_.isValid())
    {
        outcome.status = SubmitStatus::ConnectionClosed;
        outcome.message = "the connection is closed";
        lastError_ = outcome.message;
        publishObservationLocked();
        return outcome;
    }

    if (bytes.empty())
    {
        outcome.status = SubmitStatus::Accepted;
        outcome.acceptedBytes = 0;
        publishObservationLocked();
        return outcome;
    }

    // Submission is all-or-nothing. When the bounded capacity cannot hold the whole
    // submission it is refused explicitly and nothing is accepted, so bytes are
    // never silently discarded while the connection is still treated as a valid
    // ordered stream.
    const std::size_t freeCapacity = sendBufferCapacity_ - sendBuffer_.size();
    if (bytes.size() > freeCapacity)
    {
        outcome.status = SubmitStatus::Refused;
        outcome.rejectedBytes = bytes.size();
        outcome.message = "the bounded send buffer cannot hold this submission: " +
                          std::to_string(bytes.size()) + " bytes requested, " +
                          std::to_string(freeCapacity) + " bytes of capacity remain";
        ++refusedSubmissions_;
        publishObservationLocked();
        return outcome;
    }

    submittedBytes_ += bytes.size();

    NetworkError error;
    const std::size_t sent = sendBytes(socket_, bytes.data(), bytes.size(), error);

    if (sent == bytes.size())
    {
        outcome.status = SubmitStatus::Accepted;
        outcome.acceptedBytes = sent;
        transmittedBytes_ += sent;
        publishObservationLocked();
        return outcome;
    }

    if (!error.isNone() && !error.isTransient())
    {
        // Ordering can no longer be preserved. The stream is lost, so the loss is
        // counted and reported rather than silently discarded.
        outcome.status = SubmitStatus::Failed;
        outcome.rejectedBytes = bytes.size() - sent;
        outcome.error = error;
        outcome.message = error.describe();
        lastError_ = outcome.message;

        discardedBytes_ += bytes.size() - sent;
        closed_ = true;

        publishObservationLocked();
        return outcome;
    }

    // Partial transmission or temporary unavailability. The whole submission is
    // accepted into the ordered stream; the remainder stays buffered and is flushed
    // by the owning state machine's next opportunity.
    if (sent > 0)
        sendBuffer_.insert(sendBuffer_.end(), bytes.begin() + sent, bytes.end());

    transmittedBytes_ += sent;

    outcome.status = SubmitStatus::Accepted;
    outcome.acceptedBytes = bytes.size();

    publishObservationLocked();
    return outcome;
}

std::size_t TcpConnection::takeReceived(std::vector<char>& output, std::size_t limit)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t count = std::min(receiveBuffer_.size(), limit);
    if (count == 0)
        return 0;

    // Bytes are copied in order and with their exact contents preserved. No framing,
    // no interpretation and no assumption that a receive corresponds to a send.
    output.insert(output.end(), receiveBuffer_.begin(), receiveBuffer_.begin() + count);
    receiveBuffer_.erase(receiveBuffer_.begin(), receiveBuffer_.begin() + count);

    publishObservationLocked();
    return count;
}

std::size_t TcpConnection::pendingReceiveBytes() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return receiveBuffer_.size();
}

std::size_t TcpConnection::pendingSendBytes() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return sendBuffer_.size();
}

std::size_t TcpConnection::receiveBufferCapacity() const
{
    return receiveBufferCapacity_;
}

std::size_t TcpConnection::sendBufferCapacity() const
{
    return sendBufferCapacity_;
}

bool TcpConnection::backpressureActive() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return receiveBuffer_.size() >= receiveBufferCapacity_;
}

std::uint64_t TcpConnection::sentByteCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return transmittedBytes_;
}

std::uint64_t TcpConnection::receivedByteCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return receivedCount_;
}

SendAccounting TcpConnection::sendAccounting() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    SendAccounting accounting;
    accounting.submittedBytes = submittedBytes_;
    accounting.transmittedBytes = transmittedBytes_;
    accounting.bufferedBytes = sendBuffer_.size();
    accounting.refusedSubmissions = refusedSubmissions_;
    accounting.discardedBytes = discardedBytes_;

    return accounting;
}

std::string TcpConnection::lastError() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return lastError_;
}

bool TcpConnection::peerClosed() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return peerClosed_;
}

void TcpConnection::shutdownSendSide()
{
    std::lock_guard<std::mutex> lock(mutex_);

    NetworkError error;
    if (!shutdownWrite(socket_, error) && !error.isTransient())
        lastError_ = error.describe();
}

TransferReport TcpConnection::pump()
{
    TransferReport report;

    std::lock_guard<std::mutex> lock(mutex_);

    if (closed_ || !socket_.isValid())
    {
        report.failed = true;
        report.message = "the connection is closed";
        return report;
    }

    flushSend(report);
    receiveInto(report);

    publishObservationLocked();
    return report;
}

void TcpConnection::flushSend(TransferReport& report)
{
    if (sendBuffer_.empty())
        return;

    const std::size_t limit = std::min(sendBuffer_.size(), transferChunkBytes_);

    NetworkError error;
    const std::size_t sent = sendBytes(socket_, sendBuffer_.data(), limit, error);

    if (sent > 0)
    {
        sendBuffer_.erase(sendBuffer_.begin(), sendBuffer_.begin() + sent);
        transmittedBytes_ += sent;
        report.sentBytes = sent;
        return;
    }

    if (error.isNone())
        return;

    // Temporary unavailability is ordinary TCP behaviour, not an error: the bytes
    // stay buffered and the next opportunity retries them. Only a condition that
    // ends the stream is reported as an error, so an idle connection reports nothing.
    if (!error.isTransient())
    {
        lastError_ = error.describe();

        report.failed = true;
        report.error = error;
        report.message = error.describe();
        closed_ = true;
    }

    // Temporary unavailability leaves the bytes buffered for the next opportunity.
    // Nothing is discarded here, so the stream stays ordered.
}

void TcpConnection::receiveInto(TransferReport& report)
{
    if (peerClosed_)
        return;

    // Bounded receive buffering. When the buffer is at capacity no further bytes
    // are read, so the operating system's receive window shrinks and backpressure
    // reaches the peer. A slow consumer therefore slows only its own connection.
    if (receiveBuffer_.size() >= receiveBufferCapacity_)
        return;

    const std::size_t room = std::min(receiveBufferCapacity_ - receiveBuffer_.size(), transferChunkBytes_);

    std::vector<char> buffer(room);

    NetworkError error;
    const std::size_t received = receiveBytes(socket_, buffer.data(), room, error);

    if (received > 0)
    {
        receiveBuffer_.insert(receiveBuffer_.end(), buffer.begin(), buffer.begin() + received);
        receivedCount_ += received;
        report.receivedBytes = received;
        return;
    }

    // Temporary unavailability is ordinary TCP behaviour, not an error, and it is
    // emphatically not a peer shutdown: nothing about the connection is thereby lost.
    if (!error.isNone())
    {
        if (!error.isTransient())
        {
            lastError_ = error.describe();

            report.failed = true;
            report.error = error;
            report.message = error.describe();
            closed_ = true;
        }

        return;
    }

    // Zero bytes with no error is the operating system's report of an orderly peer
    // shutdown of its send side. Reading stops; sending may continue.
    peerClosed_ = true;
    report.peerClosed = true;
}

void TcpConnection::establishLocalEndpoint()
{
    std::lock_guard<std::mutex> lock(mutex_);

    Endpoint endpoint;
    NetworkError error;

    if (socket_.localEndpoint(endpoint, error))
        local_ = endpoint;
    else
        lastError_ = error.describe();
}

void TcpConnection::settleSendBuffer(const std::string& reason)
{
    std::lock_guard<std::mutex> lock(mutex_);

    if (sendBuffer_.empty())
        return;

    // Bytes that can no longer be transmitted are counted and the reason is
    // reported. A stream loss is therefore explicit, never silent.
    discardedBytes_ += sendBuffer_.size();
    lastError_ = reason;
    sendBuffer_.clear();
}

void TcpConnection::recordError(const std::string& description)
{
    std::lock_guard<std::mutex> lock(mutex_);
    lastError_ = description;
}

void TcpConnection::retireIdentity()
{
    if (directory_ != nullptr)
        directory_->retire(id_);
}

void TcpConnection::publishObservation()
{
    std::lock_guard<std::mutex> lock(mutex_);
    publishObservationLocked();
}

void TcpConnection::publishObservationLocked() const
{
    if (directory_ == nullptr)
        return;

    ConnectionStatus status;
    status.id = id_;
    status.kind = kind_;
    status.local = local_;
    status.remote = remote_;
    status.implementation = implementationName();
    status.stateName = describeState(currentState());
    status.bytesSent = static_cast<std::size_t>(transmittedBytes_);
    status.bytesReceived = static_cast<std::size_t>(receivedCount_);
    status.bufferedSendBytes = sendBuffer_.size();
    status.bufferedReceiveBytes = receiveBuffer_.size();
    status.backpressureActive = receiveBuffer_.size() >= receiveBufferCapacity_;
    status.peerClosed = peerClosed_;
    status.closed = closed_;
    status.lastError = lastError_;

    directory_->publish(id_, status);
}

// ---------------------------------------------------------------------------
// The listening endpoint
// ---------------------------------------------------------------------------

ConnectionFactory defaultConnectionFactory()
{
    return [](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
              const std::shared_ptr<ConnectionDirectory>& directory,
              const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
    {
        return std::make_shared<AcceptedConnection>(id, std::move(socket), local, remote, directory, settings);
    };
}

TcpListener::TcpListener(TcpTransportSettings settings, StateMachineList& machines,
                        const std::shared_ptr<ConnectionDirectory>& directory,
                        ListenerReadinessStore& readiness, ConnectionFactory factory)
    : StateMachine(listen::RESOLVE),
      settings_(std::move(settings)),
      machines_(machines),
      directory_(directory),
      readiness_(readiness),
      factory_(factory ? std::move(factory) : defaultConnectionFactory())
{
}

TcpListener::~TcpListener()
{
    socket_.close();
}

std::string TcpListener::implementationName() const
{
    return "tcp-listener";
}

std::string TcpListener::describeState(StateValue value) const
{
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    if (value == listen::RESOLVE)
        return "listen:RESOLVE";

    if (value == listen::AWAIT_RESOLUTION)
        return "listen:AWAIT_RESOLUTION";

    if (value == listen::BIND)
        return "listen:BIND";

    if (value == listen::ACCEPTING)
        return "listen:ACCEPTING";

    if (value == listen::SHUTDOWN)
        return "listen:SHUTDOWN";

    return moriarty::engine::StateMachine::describeState(value);
}

const Endpoint& TcpListener::boundEndpoint() const
{
    return boundEndpoint_;
}

bool TcpListener::isListening() const
{
    return socket_.isValid();
}

const std::string& TcpListener::failureReason() const
{
    return failureReason_;
}

std::size_t TcpListener::acceptedCount() const
{
    return acceptedCount_;
}

std::size_t TcpListener::refusedAdmissionCount() const
{
    return refusedAdmissionCount_;
}

std::size_t TcpListener::acceptFailureCount() const
{
    return acceptFailureCount_;
}

void TcpListener::execute()
{
    switch (state)
    {
        case listen::RESOLVE:
        {
            // Address resolution can block, so it is arranged on its own execution
            // context and never performed here (invariants A3, A16, A18).
            resolution_ = resolveEndpointAsync(settings_.address, settings_.port);
            resolutionSubmitted_ = true;

            state = listen::AWAIT_RESOLUTION;
        }

        break;

        case listen::AWAIT_RESOLUTION:
        {
            // Waiting: check the condition and return promptly. The machine owns
            // its own waiting and still receives recurring opportunities.
            if (!resolutionSubmitted_)
            {
                state = listen::RESOLVE;
                return;
            }

            if (resolution_.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready)
                return;

            ResolutionResult result = resolution_.get();

            if (!result.succeeded())
            {
                failureReason_ = "address resolution failed: " + result.error.describe();
                state = system::ERROR;
                return;
            }

            // The resolved addresses are retained for binding.
            resolvedEndpoints_ = result.endpoints;

            state = listen::BIND;
        }

        break;

        case listen::BIND:
        {
            NetworkError error;

            socket_ = Socket::createStream(resolvedEndpoints_.front().domain, error);
            if (!socket_.isValid())
            {
                failureReason_ = error.describe();
                state = system::ERROR;
                return;
            }

            NetworkError optionsError;
            socket_.setReuseAddress(true, optionsError);
            socket_.setNonblocking(true, optionsError);

            if (!bindAndListen(socket_, resolvedEndpoints_.front(), defaultListenBacklog, error))
            {
                // A port already in use is reported explicitly with its
                // operating-system code and description. Another port is never
                // selected silently.
                failureReason_ = error.describe();
                state = system::ERROR;
                return;
            }

            Endpoint bound;
            if (!socket_.localEndpoint(bound, error))
            {
                failureReason_ = error.describe();
                state = system::ERROR;
                return;
            }

            boundEndpoint_ = bound;
            readiness_.publishReady(boundEndpoint_);

            state = listen::ACCEPTING;
        }

        break;

        case listen::ACCEPTING:
        {
            NetworkError error;

            const Readiness readiness = readinessOf(socket_, true, false, error);

            if (readiness == Readiness::Failed)
            {
                ++acceptFailureCount_;
                failureReason_ = error.describe();
                state = system::ERROR;
                return;
            }

            // Nothing pending: return promptly. No busy-wait and no blocking wait
            // for incoming connections.
            if (readiness == Readiness::NotReady)
                return;

            Endpoint local;
            NetworkError localError;
            socket_.localEndpoint(local, localError);

            std::size_t admitted = 0;

            while (admitted < settings_.acceptBatchLimit)
            {
                Socket acceptedSocket;
                Endpoint remote;

                const AcceptOutcome outcome = acceptConnection(socket_, acceptedSocket, remote, error);

                if (outcome == AcceptOutcome::NonePending)
                    break;

                if (outcome == AcceptOutcome::Failed)
                {
                    ++acceptFailureCount_;
                    failureReason_ = error.describe();
                    state = system::ERROR;
                    return;
                }

                // The explicit resource policy. Admission beyond the configured
                // limit is refused and counted, and the rejected connection is
                // closed so the peer observes a closed connection.
                if (directory_->liveCount() >= settings_.maxConnections)
                {
                    ++refusedAdmissionCount_;
                    acceptedSocket.close();
                    break;
                }

                const ConnectionId id = directory_->adopt(ConnectionKind::Accepted, local, remote);

                // The admitted instance is attached to the directory as a weak
                // reference, so a consumer can acquire it while it is live and a
                // stale identity can never address a subsequently created connection.
                const std::shared_ptr<TcpConnection> connection = factory_(id, std::move(acceptedSocket), local,
                                                        remote, directory_, settings_);

                // The instance is admitted through the existing registered-instance
                // collection, so it receives ordinary execution opportunities.
                machines_.admit(connection);

                directory_->attach(id, connection);

                ++acceptedCount_;
                ++admitted;
            }
        }

        break;

        case system::SHUTDOWN:
        {
            settle();
            state = system::FINISHED;
        }

        break;

        case system::ERROR:
        {
            if (!failurePublished_)
            {
                readiness_.publishFailed(failureReason_);
                failurePublished_ = true;
            }

            state = system::SHUTDOWN;
        }

        break;

        default:
        {
            failureReason_ = "the listening endpoint received an unhandled state";
            state = system::ERROR;
        }

        break;
    }
}

void TcpListener::settle()
{
    // Listening shutdown releases the listener's own resource and withdraws its
    // readiness publication. It is distinct from engine shutdown: connected
    // instances settle independently.
    readiness_.clear();
    socket_.close();
}

// ---------------------------------------------------------------------------
// An accepted connection
// ---------------------------------------------------------------------------

AcceptedConnection::AcceptedConnection(ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                                        std::shared_ptr<ConnectionDirectory> directory,
                                       const TcpTransportSettings& settings)
    : TcpConnection(id, ConnectionKind::Accepted, std::move(socket), std::move(local),
                    std::move(remote), directory, settings, accepted::ESTABLISHED)
{
}
std::string AcceptedConnection::implementationName() const
{
    return "tcp-accepted-connection";
}


std::string AcceptedConnection::describeState(StateValue value) const
{
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    if (value == accepted::ESTABLISHED)
        return "accepted:ESTABLISHED";

    if (value == accepted::DRAINING)
        return "accepted:DRAINING";

    if (value == accepted::CLOSING)
        return "accepted:CLOSING";

    return moriarty::engine::StateMachine::describeState(value);
}

void AcceptedConnection::execute()
{
    switch (state)
    {
        case accepted::ESTABLISHED:
        {
            // One bounded transfer opportunity: flush buffered sends, then read
            // while receive capacity allows. It returns promptly when nothing is
            // ready, so an idle connection never obstructs anything.
            const TransferReport report = pump();

            if (report.failed)
            {
                state = accepted::CLOSING;
                return;
            }

            // Orderly peer shutdown. Sending continues until the buffered stream is
            // drained, then the connection settles.
            if (report.peerClosed && pendingSendBytes() == 0)
                state = accepted::CLOSING;
        }

        break;

        case accepted::DRAINING:
        {
            // Graceful local shutdown: flush what is buffered within bounds, then
            // settle. Outstanding obligations are settled here rather than dropped.
            pump();

            if (pendingSendBytes() == 0 || isClosed())
            {
                state = accepted::CLOSING;
                return;
            }

            // Bounded drain window. Bytes a peer never accepts are counted as
            // discarded and the reason reported, so shutdown cannot stall on a
            // peer that will not read.
            if (stateElapsed() >= shutdownTimeout_)
                settleSendBuffer("graceful shutdown drain window expired with bytes still buffered");

            state = accepted::CLOSING;
        }

        break;

        case accepted::CLOSING:
        {
            // Settle: request an orderly send-side shutdown, then release the owned
            // descriptor before finishing.
            if (!isClosed())
                shutdownSendSide();

            socket_.close();

            // Retire the identity as part of settlement, so connection retirement does
            // not depend on when the last owning reference happens to be released.
            retireIdentity();

            state = system::FINISHED;
        }

        break;

        case system::SHUTDOWN:
        {
            state = accepted::DRAINING;
        }

        break;

        case system::ERROR:
        {
            state = accepted::CLOSING;
        }

        break;

        default:
        {
            state = system::ERROR;
        }

        break;
    }
}

// ---------------------------------------------------------------------------
// An outbound connection
// ---------------------------------------------------------------------------

OutboundConnection::OutboundConnection(ConnectionId id, Endpoint remote, TcpTransportSettings settings,
                                        std::shared_ptr<ConnectionDirectory> directory)
    : TcpConnection(id, ConnectionKind::Outbound, Socket(), Endpoint(), std::move(remote),
                    directory, settings, outbound::RESOLVE),
      connectTimeout_(settings.connectTimeout)
{
}

std::chrono::milliseconds OutboundConnection::connectTimeout() const
{
    return connectTimeout_;
}

std::string OutboundConnection::implementationName() const
{
    return "tcp-outbound-connection";
}

std::string OutboundConnection::describeState(StateValue value) const
{
    if (value == system::INITIALIZING)
        return "system:INITIALIZING";

    if (value == system::REINITIALIZING)
        return "system:REINITIALIZING";

    if (value == system::ERROR)
        return "system:ERROR";

    if (value == system::SHUTDOWN)
        return "system:SHUTDOWN";

    if (value == system::FINISHED)
        return "system:FINISHED";

    if (value == outbound::RESOLVE)
        return "outbound:RESOLVE";

    if (value == outbound::AWAIT_RESOLUTION)
        return "outbound:AWAIT_RESOLUTION";

    if (value == outbound::CONNECTING)
        return "outbound:CONNECTING";

    if (value == outbound::ESTABLISHED)
        return "outbound:ESTABLISHED";

    if (value == outbound::DRAINING)
        return "outbound:DRAINING";

    if (value == outbound::CLOSING)
        return "outbound:CLOSING";

    return moriarty::engine::StateMachine::describeState(value);
}

void OutboundConnection::execute()
{
    switch (state)
    {
        case outbound::RESOLVE:
        {
            // Blocking address resolution is arranged on its own execution context.
            resolution_ = resolveEndpointAsync(remoteEndpoint().address, remoteEndpoint().port);
            resolutionSubmitted_ = true;

            state = outbound::AWAIT_RESOLUTION;
        }

        break;

        case outbound::AWAIT_RESOLUTION:
        {
            if (!resolutionSubmitted_)
            {
                state = outbound::RESOLVE;
                return;
            }

            if (resolution_.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready)
                return;

            ResolutionResult result = resolution_.get();

            if (!result.succeeded())
            {
                recordError("address resolution failed: " + result.error.describe());
                state = system::ERROR;
                return;
            }

            NetworkError error;

            socket_ = Socket::createStream(result.endpoints.front().domain, error);
            if (!socket_.isValid())
            {
                recordError(error.describe());
                state = system::ERROR;
                return;
            }

            NetworkError optionsError;
            socket_.setNonblocking(true, optionsError);

            // The socket now exists, so the configured operating-system buffer bounds
            // are applied before establishment.
            applySocketBufferSettings();

            const ConnectOutcome outcome = beginConnect(socket_, result.endpoints.front(), error);

            if (outcome == ConnectOutcome::Established)
            {
                establishLocalEndpoint();
                state = outbound::ESTABLISHED;
                return;
            }

            if (outcome == ConnectOutcome::InProgress)
            {
                // Establishment is underway. Completion is observed through a
                // zero-timeout writability probe, so no blocking wait happens here.
                state = outbound::CONNECTING;
                return;
            }

            recordError(error.describe());
            state = system::ERROR;
        }

        break;

        case outbound::CONNECTING:
        {
            NetworkError error;

            const Readiness readiness = readinessOf(socket_, false, true, error);

            if (readiness == Readiness::Failed)
            {
                recordError(error.describe());
                state = system::ERROR;
                return;
            }

            if (readiness == Readiness::Writable || readiness == Readiness::ReadableAndWritable)
            {
                NetworkError completionError;

                if (completeConnect(socket_, completionError))
                {
                    establishLocalEndpoint();
                    state = outbound::ESTABLISHED;
                }
                else
                {
                    // The operating system reports the establishment outcome.
                    recordError(completionError.describe());
                    state = system::ERROR;
                }

                return;
            }

            // State-owned establishment deadline: the deadline does not depend on
            // pass count (A29, A31). Waiting returns promptly in the meantime.
            if (stateElapsed() >= connectTimeout_)
            {
                recordError("connection establishment timed out after " +
                             std::to_string(connectTimeout_.count()) + " ms to " +
                             remoteEndpoint().describe());
                state = system::ERROR;
            }
        }

        break;

        case outbound::ESTABLISHED:
        {
            const TransferReport report = pump();

            if (report.failed)
            {
                state = outbound::CLOSING;
                return;
            }

            if (report.peerClosed && pendingSendBytes() == 0)
                state = outbound::CLOSING;
        }

        break;

        case outbound::DRAINING:
        {
            // Graceful local shutdown: flush what is buffered within bounds, then
            // settle within a bounded drain window so shutdown cannot stall on a
            // peer that never reads.
            pump();

            if (pendingSendBytes() == 0 || isClosed())
            {
                state = outbound::CLOSING;
                return;
            }

            if (stateElapsed() >= shutdownTimeout_)
                settleSendBuffer("graceful shutdown drain window expired with bytes still buffered");

            state = outbound::CLOSING;
        }

        break;

        case outbound::CLOSING:
        {
            if (!isClosed())
                shutdownSendSide();

            socket_.close();

            retireIdentity();

            state = system::FINISHED;
        }

        break;

        case system::SHUTDOWN:
        {
            // Graceful shutdown. Buffered sends are flushed within bounds before the
            // connection settles, so pending network activity is not discarded
            // silently.
            state = outbound::DRAINING;
        }

        break;

        case system::ERROR:
        {
            // An establishment or transfer failure. The connection settles rather
            // than continuing as a valid ordered stream.
            state = outbound::CLOSING;
        }

        break;

        default:
        {
            state = system::ERROR;
        }

        break;
    }
}

}