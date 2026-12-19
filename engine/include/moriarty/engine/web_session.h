#ifndef MORIARTY_ENGINE_WEB_SESSION_H
#define MORIARTY_ENGINE_WEB_SESSION_H

//
// The browser interface connection state machine (Mission 11.2, §4–§5).
//
// One listening endpoint serves both the existing native protocol and browser
// HTTP/WebSocket connections on the same socket. Each admitted connection is one
// ordinary independently registered state machine that identifies the incoming
// protocol from its first bytes and then serves it:
//
//   - Native protocol framing is preserved exactly: the sniffed bytes are fed to
//     the inherited frame decoder and the inherited session serves them unchanged,
//     so existing native protocol clients keep full compatibility.
//   - HTTP requests are served as static assets from the engine's own web root.
//   - A WebSocket upgrade establishes WebSocket as another transport for the
//     existing universal capability protocol: each WebSocket data message carries
//     exactly the bytes of the native protocol frame stream, so the browser
//     discovers and invokes registered engine capabilities through the same
//     logical contracts every other client uses. No browser-specific tool catalog,
//     no parallel session management, no second agentic loop and no separate
//     inference abstraction is introduced.
//
// Preserved properties:
//
//   - Bounded work per execution opportunity: bounded bytes read, bounded WebSocket
//     messages decoded, bounded messages dispatched, bounded bytes flushed.
//   - The main dispatcher performs no blocking connection work; every socket is
//     nonblocking and readiness comes from the operating-system probe.
//   - One slow or failing connection never obstructs another.
//   - Explicit lifecycle settlement: the connection settles its own resources and
//     retires its identity before finishing.
//   - Browser origins and hosts are validated at the handshake. The endpoint binds
//     to loopback by default; unrestricted remote browser access is never enabled
//     before suitable authentication and transport security exist.
//
// The handshake digest and base64 use the system OpenSSL libcrypto; no
// cryptographic primitive is reimplemented here. TLS is not implemented: the
// interface binds to loopback and validates origins, so it is not exposed
// unencrypted to untrusted networks.
//

#include <chrono>
#include <cstddef>
#include <deque>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/web_socket.h"

namespace moriarty::engine::web
{

// ---------------------------------------------------------------------------
// Explicit resource boundaries for one browser interface connection.
// ---------------------------------------------------------------------------

struct WebSessionSettings
{
    // The directory static assets are served from. Empty disables static delivery
    // and is reported per request, never accommodated silently.
    std::string webRoot;

    // The bound on one received HTTP request header block. A header block beyond
    // it is answered with 400 and the connection settles.
    std::size_t maximumHeaderBytes = 16384;

    // The bound on one decoded WebSocket message. A message beyond it is rejected
    // explicitly before any allocation happens.
    std::size_t maximumWebSocketMessageBytes = defaultMaximumWebSocketMessageBytes;

    // The bounded chunk size of one outbound WebSocket message. Submission is
    // all-or-nothing against the connection's bounded send buffer, so one native
    // protocol frame is chunked across several messages; the peer reassembles the
    // byte stream incrementally, exactly as it does across arbitrary TCP reads.
    std::size_t outboundMessageChunkBytes = 16384;

    // A connection that never identifies itself within this window settles.
    std::chrono::milliseconds identificationTimeout{ 60000 };

    // An idle HTTP keep-alive connection settles after this window.
    std::chrono::milliseconds keepAliveTimeout{ 15000 };

    bool validate(std::string& message) const;
};

// Which protocol an identified connection serves.
enum class SessionProtocol
{
    // No bytes have been identified yet.
    Unidentified,

    // The existing native protocol framing over raw TCP.
    NativeProtocol,

    // Plain HTTP static asset delivery.
    Http,

    // The universal capability protocol carried by WebSocket.
    WebSocket
};

std::string describeSessionProtocol(SessionProtocol protocol);

// ---------------------------------------------------------------------------
// Implementation-specific states of one browser interface connection.
// ---------------------------------------------------------------------------

namespace webSession
{

enum State : StateValue
{
    // Receive bounded bytes and identify the incoming protocol from them.
    IDENTIFYING = 0x0200,

    // Serve HTTP requests on one connection, keep-alive within bounds.
    HTTP_SERVING = 0x0201,

    // Serve the universal protocol over WebSocket: bounded message decode, bounded
    // dispatch and bounded outbound flush.
    WS_SERVING = 0x0202,

    // Local shutdown requested. Queued messages are flushed within bounds, then
    // the connection settles.
    WS_DRAINING = 0x0203,

    // Peer closure, protocol violation or failure observed. Resources are settled
    // and the machine finishes.
    WS_CLOSING = 0x0204
};

}

//
// One admitted connection that serves whichever protocol it identifies.
//
// The inherited protocol session supplies the entire logical message handling,
// bounded queues, correlation, streams, deferred settlement and native lifecycle.
// This machine adds only protocol identification, HTTP static delivery, the
// WebSocket handshake and the WebSocket byte-transport layer over the same
// logical protocol.
//
class WebSession final : public protocol::ProtocolSession
{
public:
    WebSession(transport::ConnectionId id, transport::Socket socket,
               transport::Endpoint local, transport::Endpoint remote,
               const std::shared_ptr<transport::ConnectionDirectory>& directory,
               const transport::TcpTransportSettings& transportSettings,
               const std::shared_ptr<protocol::ProtocolContext>& context,
               WebSessionSettings settings);

    ~WebSession() override;

    WebSession(const WebSession&) = delete;
    WebSession& operator=(const WebSession&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    // The identified protocol. Unidentified before the first bytes arrive.
    SessionProtocol protocolMode() const;

    // Accounting. Counts and causes only; never payload contents.
    std::size_t httpRequestCount() const;
    std::size_t staticFileCount() const;
    std::size_t websocketUpgradeCount() const;
    std::size_t refusedOriginCount() const;
    std::size_t websocketMessagesDecoded() const;
    std::size_t websocketMessagesSent() const;

protected:
    void execute() override;

private:
    // One parsed HTTP request. Header names are lowercased so comparison is
    // case-insensitive without duplicating the vocabulary.
    struct HttpRequest
    {
        std::string method;
        std::string target;
        std::string version;
        std::unordered_map<std::string, std::string> headers;
        bool valid = false;
        std::string failure;
    };

    void identify();
    void serveHttpOpportunity();
    void handleRequest(const HttpRequest& request);
    void serveStaticFile(const HttpRequest& request, bool bodyExpected);
    void handleWebSocketUpgrade(const HttpRequest& request);
    void pumpWebSocket();
    void flushWebSocketOutbound();
    void sendCloseFrame(const std::string& payload);
    void settleConnection(const std::string& reason);
    void flushSendQueue();

    // Parse one complete HTTP request from buffered bytes. Reports whether a
    // complete header block is present and how many bytes it consumed.
    static bool parseHttpRequest(std::string_view buffer, HttpRequest& request,
                                 std::size_t& consumed, std::string& failure);

    void enqueueHttpResponse(const std::string& statusLine,
                             const std::vector<std::pair<std::string, std::string>>& headers,
                             const std::string& body);

    std::vector<std::string> allowedHosts() const;
    bool isAllowedHost(std::string_view host) const;
    bool isAllowedOrigin(std::string_view origin) const;
    bool isSafeStaticPath(std::string_view path) const;
    static std::string contentTypeFor(const std::string& path);
    static std::string lowerCase(std::string_view text);
    static std::string trimWhitespace(std::string_view text);

    WebSessionSettings settings_;
    SessionProtocol protocol_ = SessionProtocol::Unidentified;

    // Bytes received before identification, retained for the native path.
    std::string identifyBuffer_;

    // Bytes received while serving HTTP, awaiting the next request.
    std::string httpBuffer_;

    // The incremental WebSocket message decoder over received bytes.
    WebSocketFrameDecoder wsDecoder_;

    // Ordered outbound bytes: HTTP responses, WebSocket frames and the handshake
    // response. Submitted one submission at a time within bounds.
    std::deque<std::string> sendQueue_;

    // True once an orderly WebSocket close frame has been queued.
    bool closeFrameQueued_ = false;

    // True once the peer requested closure or the response completed a close.
    bool closeAfterResponse_ = false;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::steady_clock::time_point lastActivityAt_{};

    std::size_t httpRequestCount_ = 0;
    std::size_t staticFileCount_ = 0;
    std::size_t websocketUpgradeCount_ = 0;
    std::size_t refusedOriginCount_ = 0;
    std::size_t websocketMessagesDecoded_ = 0;
    std::size_t websocketMessagesSent_ = 0;
};

}

#endif // MORIARTY_ENGINE_WEB_SESSION_H