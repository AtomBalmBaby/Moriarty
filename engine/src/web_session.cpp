//
// The browser interface connection implementation (Mission 11.2, §4–§5).
//
// One admitted connection identifies the incoming protocol from its first bytes
// and serves it: the existing native protocol framing unchanged, HTTP static asset
// delivery, or WebSocket as another transport for the existing universal capability
// protocol. Every opportunity is bounded work; nothing blocks the dispatcher.
//

#include "moriarty/engine/web_session.h"
#include <algorithm>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <utility>

namespace moriarty::engine::web
{

bool WebSessionSettings::validate(std::string& message) const
{
    message.clear();

    if (maximumHeaderBytes < 1024 || maximumHeaderBytes > 1024u * 1024u)
    {
        message = "the HTTP header bound is outside its allowed range";
        return false;
    }

    if (maximumWebSocketMessageBytes < 1024 || maximumWebSocketMessageBytes > 64u * 1024u * 1024u)
    {
        message = "the WebSocket message bound is outside its allowed range";
        return false;
    }

    if (outboundMessageChunkBytes == 0 || outboundMessageChunkBytes > maximumWebSocketMessageBytes)
    {
        message = "the outbound WebSocket chunk bound is outside its allowed range";
        return false;
    }

    return true;
}

std::string describeSessionProtocol(SessionProtocol protocol)
{
    switch (protocol)
    {
        case SessionProtocol::Unidentified:
        {
            return "unidentified";
        }

        case SessionProtocol::NativeProtocol:
        {
            return "native-protocol";
        }

        case SessionProtocol::Http:
        {
            return "http";
        }

        case SessionProtocol::WebSocket:
        {
            return "websocket";
        }

        default:
        {
            return "unidentified";
        }
    }
}

namespace
{

std::string lowerCaseText(std::string_view text)
{
    std::string output;
    output.reserve(text.size());

    for (const char c : text)
        output.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));

    return output;
}

std::string trimText(std::string_view text)
{
    std::size_t begin = 0;
    std::size_t end = text.size();

    while (begin < end && (text[begin] == ' ' || text[begin] == '\t'))
        ++begin;

    while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t'))
        --end;

    return std::string(text.substr(begin, end - begin));
}

bool readFileContent(const std::string& path, std::string& content)
{
    std::error_code code;

    if (!std::filesystem::is_regular_file(path, code))
        return false;

    std::ifstream file(path, std::ios::binary);
    if (!file.is_open())
        return false;

    std::ostringstream stream;
    stream << file.rdbuf();
    content = stream.str();

    return true;
}

}

WebSession::WebSession(transport::ConnectionId id, transport::Socket socket,
                       transport::Endpoint local, transport::Endpoint remote,
                       const std::shared_ptr<transport::ConnectionDirectory>& directory,
                       const transport::TcpTransportSettings& transportSettings,
                       const std::shared_ptr<protocol::ProtocolContext>& context,
                       WebSessionSettings settings)
    : protocol::ProtocolSession(id, std::move(socket), std::move(local), std::move(remote),
                                directory, transportSettings, context, webSession::IDENTIFYING),
      settings_(std::move(settings)),
      wsDecoder_(settings_.maximumWebSocketMessageBytes)
{
    startedAt_ = std::chrono::steady_clock::now();
    lastActivityAt_ = startedAt_;
}

WebSession::~WebSession() = default;

std::string WebSession::implementationName() const
{
    return "web-session";
}

std::string WebSession::describeState(StateValue value) const
{
    if (value == webSession::IDENTIFYING)
        return "web:IDENTIFYING";

    if (value == webSession::HTTP_SERVING)
        return "web:HTTP_SERVING";

    if (value == webSession::WS_SERVING)
        return "web:WS_SERVING";

    if (value == webSession::WS_DRAINING)
        return "web:WS_DRAINING";

    if (value == webSession::WS_CLOSING)
        return "web:WS_CLOSING";

    return protocol::ProtocolSession::describeState(value);
}

SessionProtocol WebSession::protocolMode() const
{
    return protocol_;
}

std::size_t WebSession::httpRequestCount() const
{
    return httpRequestCount_;
}

std::size_t WebSession::staticFileCount() const
{
    return staticFileCount_;
}

std::size_t WebSession::websocketUpgradeCount() const
{
    return websocketUpgradeCount_;
}

std::size_t WebSession::refusedOriginCount() const
{
    return refusedOriginCount_;
}

std::size_t WebSession::websocketMessagesDecoded() const
{
    return websocketMessagesDecoded_;
}

std::size_t WebSession::websocketMessagesSent() const
{
    return websocketMessagesSent_;
}

void WebSession::execute()
{
    switch (state)
    {
        case webSession::IDENTIFYING:
        {
            identify();
        }

        break;

        case webSession::HTTP_SERVING:
        {
            serveHttpOpportunity();
        }

        break;

        case webSession::WS_SERVING:
        {
            pumpWebSocket();
        }

        break;

        case webSession::WS_DRAINING:
        {
            dispatchBoundedBatch();
            flushWebSocketOutbound();

            if (state != webSession::WS_DRAINING)
                return;

            settleConnection("the WebSocket session drained within its bounds");
        }

        break;

        case webSession::WS_CLOSING:
        {
            settleConnection(lastError_.empty() ? "the connection settled" : lastError_);
        }

        break;

        case moriarty::engine::system::SHUTDOWN:
        {
            if (protocol_ == SessionProtocol::WebSocket)
            {
                state = webSession::WS_DRAINING;
            }
            else if (protocol_ == SessionProtocol::Http || protocol_ == SessionProtocol::Unidentified)
            {
                settleConnection("the engine shutdown settled the connection");
            }
            else
            {
                // Native protocol: the inherited session settles through its own states.
                protocol::ProtocolSession::execute();
            }
        }

        break;

        case moriarty::engine::system::ERROR:
        {
            if (protocol_ == SessionProtocol::NativeProtocol)
            {
                protocol::ProtocolSession::execute();
            }
            else
            {
                settleConnection("the connection entered an error state");
            }
        }

        break;

        default:
        {
            // Native protocol states are served by the inherited session unchanged.
            protocol::ProtocolSession::execute();
        }

        break;
    }
}

void WebSession::identify()
{
    const std::size_t chunkBytes = context_ ? context_->settings().receiveChunkBytes : 8192;

    const transport::TransferReport report = pump();

    if (report.failed)
    {
        lastError_ = report.message;
        settleConnection("the connection failed during identification");
        return;
    }

    std::vector<char> buffer;
    buffer.reserve(chunkBytes);

    const std::size_t taken = takeReceived(buffer, chunkBytes);

    if (taken == 0)
    {
        // A connection that never identifies within its own window settles.
        const auto idle = std::chrono::steady_clock::now() - startedAt_;
        if (idle >= settings_.identificationTimeout)
            settleConnection("the connection never identified itself");
        return;
    }

    lastActivityAt_ = std::chrono::steady_clock::now();
    identifyBuffer_.insert(identifyBuffer_.end(), buffer.begin(), buffer.end());

    // An HTTP request begins with an alphabetic method token. A native protocol
    // frame begins with the high byte of its network-order length field, which is
    // never alphabetic for a frame within the bound. The first received byte
    // therefore discriminates the two without consuming anything incorrectly.
    const char firstByte = identifyBuffer_[0];

    const bool alphabeticFirst = (firstByte >= 'A' && firstByte <= 'Z')
                                 || (firstByte >= 'a' && firstByte <= 'z');

    if (!alphabeticFirst)
    {
        // Native protocol: every sniffed byte belongs to the inherited frame
        // stream, preserved exactly.
        protocol_ = SessionProtocol::NativeProtocol;
        decoder_.feed(identifyBuffer_.data(), identifyBuffer_.size());
        identifyBuffer_.clear();

        state = protocol::session::HANDSHAKE;
        protocol::ProtocolSession::execute();
        return;
    }

    // Wait for the complete header block before deciding.
    const std::size_t headerEnd = identifyBuffer_.find("\r\n\r\n");

    if (headerEnd == std::string::npos)
    {
        if (identifyBuffer_.size() > settings_.maximumHeaderBytes)
        {
            enqueueHttpResponse("HTTP/1.1 431 Request Header Fields Too Large",
                                { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                                "the request header exceeds the bound");
            closeAfterResponse_ = true;
            protocol_ = SessionProtocol::Http;
            state = webSession::HTTP_SERVING;
        }
        return;
    }

    HttpRequest request;
    std::size_t consumed = 0;
    std::string failure;

    if (!parseHttpRequest(identifyBuffer_, request, consumed, failure))
    {
        enqueueHttpResponse("HTTP/1.1 400 Bad Request",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            failure);
        closeAfterResponse_ = true;
        protocol_ = SessionProtocol::Http;
        state = webSession::HTTP_SERVING;
        return;
    }

    identifyBuffer_.erase(0, consumed);

    // A pipelined remainder belongs to the HTTP serving buffer, never lost.
    httpBuffer_ = identifyBuffer_;
    identifyBuffer_.clear();

    protocol_ = SessionProtocol::Http;
    handleRequest(request);

    if (state == webSession::IDENTIFYING)
        state = webSession::HTTP_SERVING;
}

bool WebSession::parseHttpRequest(std::string_view buffer, HttpRequest& request,
                                 std::size_t& consumed, std::string& failure)
{
    const std::size_t headerEnd = buffer.find("\r\n\r\n");

    if (headerEnd == std::string::npos)
    {
        failure = "the request header block is incomplete";
        return false;
    }

    consumed = headerEnd + 4;

    const std::string_view head = buffer.substr(0, headerEnd);

    const std::size_t firstBreak = head.find("\r\n");

    if (firstBreak == std::string::npos)
    {
        failure = "the request line is missing";
        return false;
    }

    const std::string_view requestLine = head.substr(0, firstBreak);

    const std::size_t firstSpace = requestLine.find(' ');

    if (firstSpace == std::string::npos)
    {
        failure = "the request method is missing";
        return false;
    }

    const std::size_t secondSpace = requestLine.find(' ', firstSpace + 1);

    if (secondSpace == std::string::npos)
    {
        failure = "the request target is missing";
        return false;
    }

    request.method = std::string(requestLine.substr(0, firstSpace));
    request.target = std::string(requestLine.substr(firstSpace + 1, secondSpace - firstSpace - 1));
    request.version = std::string(requestLine.substr(secondSpace + 1));

    if (request.method.empty() || request.target.empty())
    {
        failure = "the request method or target is empty";
        return false;
    }

    if (request.version != "HTTP/1.1" && request.version != "HTTP/1.0")
    {
        failure = "the request carries an unsupported HTTP version";
        return false;
    }

    std::size_t position = firstBreak + 2;

    while (position < head.size())
    {
        const std::size_t lineBreak = head.find("\r\n", position);

        const std::string_view line = lineBreak == std::string::npos
                                          ? head.substr(position)
                                          : head.substr(position, lineBreak - position);

        position = lineBreak == std::string::npos ? head.size() : lineBreak + 2;

        const std::size_t colon = line.find(':');

        if (colon == std::string::npos)
            continue;

        request.headers[lowerCaseText(line.substr(0, colon))] = trimText(line.substr(colon + 1));
    }

    request.valid = true;
    return true;
}

void WebSession::handleRequest(const HttpRequest& request)
{
    ++httpRequestCount_;

    lastActivityAt_ = std::chrono::steady_clock::now();

    // Connection disposition.
    const auto connectionHeader = request.headers.find("connection");

    if (connectionHeader != request.headers.end())
    {
        const std::string lowered = lowerCaseText(connectionHeader->second);
        if (lowered.find("close") != std::string::npos)
            closeAfterResponse_ = true;
    }
    else if (request.version == "HTTP/1.0")
    {
        closeAfterResponse_ = true;
    }

    // WebSocket upgrade detection.
    const auto upgradeHeader = request.headers.find("upgrade");

    const bool isUpgrade = upgradeHeader != request.headers.end()
                          && lowerCaseText(upgradeHeader->second).find("websocket") != std::string::npos;

    if (isUpgrade)
    {
        handleWebSocketUpgrade(request);
        return;
    }

    if (request.method == "GET" || request.method == "HEAD")
    {
        serveStaticFile(request, request.method == "GET");
        return;
    }

    enqueueHttpResponse("HTTP/1.1 405 Method Not Allowed",
                        { { "Content-Type", "text/plain" },
                          { "Connection", closeAfterResponse_ ? "close" : "keep-alive" } },
                        "method not allowed");
}

void WebSession::serveHttpOpportunity()
{
    const std::size_t chunkBytes = context_ ? context_->settings().receiveChunkBytes : 8192;

    const transport::TransferReport report = pump();

    if (report.failed)
    {
        lastError_ = report.message;
        settleConnection("the HTTP connection failed");
        return;
    }

    std::vector<char> buffer;
    buffer.reserve(chunkBytes);

    const std::size_t taken = takeReceived(buffer, chunkBytes);

    if (taken > 0)
    {
        lastActivityAt_ = std::chrono::steady_clock::now();
        httpBuffer_.insert(httpBuffer_.end(), buffer.begin(), buffer.end());
    }

    flushSendQueue();

    if (state != webSession::HTTP_SERVING)
        return;

    if (closeAfterResponse_ && sendQueue_.empty())
    {
        settleConnection("the HTTP connection completed its orderly closure");
        return;
    }

    // A pipelined next request, if one is complete.
    const std::size_t headerEnd = httpBuffer_.find("\r\n\r\n");

    if (headerEnd != std::string::npos)
    {
        HttpRequest request;
        std::size_t consumed = 0;
        std::string failure;

        if (!parseHttpRequest(httpBuffer_, request, consumed, failure))
        {
            httpBuffer_.clear();
            enqueueHttpResponse("HTTP/1.1 400 Bad Request",
                                { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                                failure);
            closeAfterResponse_ = true;
            return;
        }

        httpBuffer_.erase(0, consumed);
        handleRequest(request);
        return;
    }

    if (httpBuffer_.size() > settings_.maximumHeaderBytes)
    {
        httpBuffer_.clear();
        enqueueHttpResponse("HTTP/1.1 431 Request Header Fields Too Large",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            "the request header exceeds the bound");
        closeAfterResponse_ = true;
        return;
    }

    // An idle keep-alive connection settles within its own window.
    if (taken == 0)
    {
        const auto idle = std::chrono::steady_clock::now() - lastActivityAt_;
        if (idle >= settings_.keepAliveTimeout)
            settleConnection("the idle HTTP connection timed out");
    }
}

void WebSession::serveStaticFile(const HttpRequest& request, bool bodyExpected)
{
    std::string path = request.target;

    const std::size_t query = path.find('?');

    if (query != std::string::npos)
        path = path.substr(0, query);

    if (path.empty() || path == "/")
        path = "/index.html";

    if (settings_.webRoot.empty())
    {
        enqueueHttpResponse("HTTP/1.1 503 Service Unavailable",
                            { { "Content-Type", "text/plain" },
                              { "Connection", closeAfterResponse_ ? "close" : "keep-alive" } },
                            "the web asset root is not configured");
        return;
    }

    if (!isSafeStaticPath(path))
    {
        enqueueHttpResponse("HTTP/1.1 400 Bad Request",
                            { { "Content-Type", "text/plain" },
                              { "Connection", closeAfterResponse_ ? "close" : "keep-alive" } },
                            "the request path is not usable");
        return;
    }

    const std::string fullPath = settings_.webRoot + path;

    std::string content;

    if (!readFileContent(fullPath, content))
    {
        enqueueHttpResponse("HTTP/1.1 404 Not Found",
                            { { "Content-Type", "text/plain" },
                              { "Connection", closeAfterResponse_ ? "close" : "keep-alive" } },
                            "not found");
        return;
    }

    ++staticFileCount_;

    const std::string connection = closeAfterResponse_ ? "close" : "keep-alive";

    std::vector<std::pair<std::string, std::string>> headers = {
        { "Content-Type", contentTypeFor(path) },
        { "Content-Length", std::to_string(content.size()) },
        { "X-Content-Type-Options", "nosniff" },
        { "Cache-Control", "no-cache" },
        { "Connection", connection }
    };

    enqueueHttpResponse("HTTP/1.1 200 OK", headers, bodyExpected ? content : std::string());
}

bool WebSession::isSafeStaticPath(std::string_view path) const
{
    if (path.empty() || path[0] != '/')
        return false;

    // No traversal, no backslash, no control characters and no null byte.
    std::size_t index = 0;

    while (index < path.size())
    {
        const char c = path[index];

        if (static_cast<unsigned char>(c) < 0x20 || c == 0x7F)
            return false;

        if (c == '\\')
            return false;

        if (c == '.' && index + 1 < path.size() && path[index + 1] == '.')
            return false;

        ++index;
    }

    return true;
}

std::string WebSession::contentTypeFor(const std::string& path)
{
    const std::size_t dot = path.find_last_of('.');

    if (dot == std::string::npos)
        return "application/octet-stream";

    const std::string extension = path.substr(dot + 1);

    if (extension == "html" || extension == "htm")
        return "text/html; charset=utf-8";

    if (extension == "css")
        return "text/css; charset=utf-8";

    if (extension == "js" || extension == "mjs")
        return "text/javascript; charset=utf-8";

    if (extension == "json")
        return "application/json; charset=utf-8";

    if (extension == "svg")
        return "image/svg+xml";

    if (extension == "png")
        return "image/png";

    if (extension == "ico")
        return "image/x-icon";

    if (extension == "txt")
        return "text/plain; charset=utf-8";

    if (extension == "woff2")
        return "font/woff2";

    return "application/octet-stream";
}

void WebSession::handleWebSocketUpgrade(const HttpRequest& request)
{
    const auto keyHeader = request.headers.find("sec-websocket-key");
    const auto versionHeader = request.headers.find("sec-websocket-version");
    const auto connectionHeader = request.headers.find("connection");

    const bool connectionUpgrade = connectionHeader != request.headers.end()
        && lowerCaseText(connectionHeader->second).find("upgrade") != std::string::npos;

    if (keyHeader == request.headers.end() || keyHeader->second.empty()
        || !connectionUpgrade
        || versionHeader == request.headers.end() || versionHeader->second != "13")
    {
        enqueueHttpResponse("HTTP/1.1 400 Bad Request",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            "the WebSocket handshake request is incomplete");
        closeAfterResponse_ = true;
        return;
    }

    // Host validation: only the endpoint's own hosts are accepted.
    const auto hostHeader = request.headers.find("host");

    if (hostHeader == request.headers.end() || !isAllowedHost(hostHeader->second))
    {
        ++refusedOriginCount_;
        enqueueHttpResponse("HTTP/1.1 403 Forbidden",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            "the request host is not authorized");
        closeAfterResponse_ = true;
        return;
    }

    // Origin validation: a browser always sends Origin on a WebSocket handshake.
    // An absent Origin is a non-browser client; the loopback bind already restricts
    // reachability, and the host check above still applies.
    const auto originHeader = request.headers.find("origin");

    if (originHeader != request.headers.end() && !isAllowedOrigin(originHeader->second))
    {
        ++refusedOriginCount_;
        enqueueHttpResponse("HTTP/1.1 403 Forbidden",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            "the request origin is not authorized");
        closeAfterResponse_ = true;
        return;
    }

    const std::string accept = computeWebSocketAcceptKey(keyHeader->second);

    if (accept.empty())
    {
        enqueueHttpResponse("HTTP/1.1 500 Internal Server Error",
                            { { "Content-Type", "text/plain" }, { "Connection", "close" } },
                            "the handshake digest could not be computed");
        closeAfterResponse_ = true;
        return;
    }

    std::vector<std::pair<std::string, std::string>> headers = {
        { "Upgrade", "websocket" },
        { "Connection", "Upgrade" },
        { "Sec-WebSocket-Accept", accept }
    };

    enqueueHttpResponse("HTTP/1.1 101 Switching Protocols", headers, std::string());

    ++websocketUpgradeCount_;

    // This participant announces itself and is attached for routing, exactly as a
    // native session does, so engine-side routing can reach the browser session.
    if (participant_.empty())
        participant_ = "browser-" + std::to_string(connectionId());

    if (context_)
        context_->attachParticipant(participant_, shared_from_this());

    announceSelf();

    protocol_ = SessionProtocol::WebSocket;
    state = webSession::WS_SERVING;
}

void WebSession::pumpWebSocket()
{
    const std::size_t chunkBytes = context_ ? context_->settings().receiveChunkBytes : 8192;

    const transport::TransferReport report = pump();

    if (report.failed)
    {
        lastError_ = report.message;
        state = webSession::WS_CLOSING;
        return;
    }

    if (report.peerClosed)
    {
        state = webSession::WS_CLOSING;
        return;
    }

    std::vector<char> buffer;
    buffer.reserve(chunkBytes);

    const std::size_t taken = takeReceived(buffer, chunkBytes);

    if (taken > 0)
    {
        lastActivityAt_ = std::chrono::steady_clock::now();
        wsDecoder_.feed(buffer.data(), taken);
    }

    if (wsDecoder_.rejected())
    {
        lastError_ = "the WebSocket framing integrity is lost";
        ++rejectedMessageCount_;

        if (context_)
            context_->recordRejectedMessage();

        state = webSession::WS_CLOSING;
        return;
    }

    WebSocketFrame frame;
    std::string error;

    for (;;)
    {
        const WebSocketDecodeStatus status = wsDecoder_.takeFrame(frame, error);

        if (status == WebSocketDecodeStatus::NeedMore)
            break;

        if (status == WebSocketDecodeStatus::Rejected)
        {
            lastError_ = error;
            ++rejectedMessageCount_;

            if (context_)
                context_->recordRejectedMessage();

            state = webSession::WS_CLOSING;
            return;
        }

        ++websocketMessagesDecoded_;

        if (frame.isControl)
        {
            if (frame.opcode == wsOpcodeClose)
            {
                // Echo the peer's close frame, then settle.
                sendCloseFrame(frame.payload);
                state = webSession::WS_CLOSING;
                return;
            }

            if (frame.opcode == wsOpcodePing)
            {
                const auto pong = encodeWebSocketFrame(wsOpcodePong, frame.payload,
                                                       settings_.maximumWebSocketMessageBytes);

                if (pong.succeeded)
                    sendQueue_.push_back(pong.frame);
            }

            // A pong requires no response.
            continue;
        }

        // A data message carries exactly the bytes of the native protocol frame
        // stream. They are fed to the inherited frame decoder unchanged.
        decoder_.feed(frame.payload.data(), frame.payload.size());
    }

    if (decoder_.framingLost())
    {
        lastError_ = "framing integrity lost";
        state = webSession::WS_CLOSING;
        return;
    }

    decodeInboundFrames();

    if (state == protocol::session::CLOSING)
    {
        // The inherited decoder refused a frame. The WebSocket connection settles
        // with its own lifecycle instead of the native one.
        state = webSession::WS_CLOSING;
        return;
    }

    dispatchBoundedBatch();
    flushWebSocketOutbound();

    if (isClosed() || peerClosed())
    {
        lastError_ = lastError_.empty() ? "the connection closed" : lastError_;
        state = webSession::WS_CLOSING;
    }
}

void WebSession::flushWebSocketOutbound()
{
    // Wrap every queued native frame into bounded WebSocket messages. Submission
    // is all-or-nothing against the connection's bounded send buffer, so one frame
    // is chunked across several messages; the peer reassembles the byte stream
    // incrementally, exactly as it does across arbitrary TCP reads.
    while (!outbound_.empty())
    {
        const std::string& frame = outbound_.front();

        std::size_t offset = 0;

        while (offset < frame.size())
        {
            const std::size_t chunk = std::min(frame.size() - offset, settings_.outboundMessageChunkBytes);

            const auto encoded = encodeWebSocketFrame(wsOpcodeBinary, frame.substr(offset, chunk),
                                                     settings_.maximumWebSocketMessageBytes);

            if (!encoded.succeeded)
            {
                lastError_ = encoded.message;
                state = webSession::WS_CLOSING;
                return;
            }

            sendQueue_.push_back(encoded.frame);
            ++websocketMessagesSent_;

            offset += chunk;
        }

        outbound_.pop_front();
    }

    flushSendQueue();
}

void WebSession::sendCloseFrame(const std::string& payload)
{
    const auto close = encodeWebSocketFrame(wsOpcodeClose, payload,
                                            settings_.maximumWebSocketMessageBytes);

    if (close.succeeded)
        sendQueue_.push_back(close.frame);
}

void WebSession::settleConnection(const std::string& reason)
{
    // In WebSocket mode an orderly close frame precedes settlement when the peer
    // is still able to read it. It is queued only once.
    if (protocol_ == SessionProtocol::WebSocket && !closeFrameQueued_)
    {
        sendCloseFrame(std::string());
        closeFrameQueued_ = true;
        flushSendQueue();
    }

    settleResources(reason);
    retireIdentity();

    if (context_)
        context_->recordDisconnect();

    sendQueue_.clear();

    state = moriarty::engine::system::FINISHED;
}

void WebSession::flushSendQueue()
{
    const std::size_t chunkBytes = context_ ? context_->settings().sendChunkBytes : 8192;

    std::size_t flushed = 0;

    while (!sendQueue_.empty() && flushed < chunkBytes)
    {
        const transport::SubmitOutcome outcome = submit(sendQueue_.front());

        if (!outcome.fullyAccepted())
        {
            if (outcome.status == transport::SubmitStatus::Failed ||
                outcome.status == transport::SubmitStatus::ConnectionClosed)
            {
                lastError_ = outcome.describe();
                state = webSession::WS_CLOSING;
                return;
            }

            // Temporarily unavailable: the message stays queued and is retried at a
            // later opportunity. Backpressure is therefore visible, not silent.
            return;
        }

        flushed += outcome.acceptedBytes;
        sendQueue_.pop_front();
    }
}

void WebSession::enqueueHttpResponse(const std::string& statusLine,
                                     const std::vector<std::pair<std::string, std::string>>& headers,
                                     const std::string& body)
{
    std::string response = statusLine + "\r\n";

    for (const auto& header : headers)
        response += header.first + ": " + header.second + "\r\n";

    response += "\r\n";
    response += body;

    // Submission is all-or-nothing against the connection's bounded send buffer,
    // so the response is queued in bounded pieces, in order.
    const std::size_t pieceBytes = 8192;

    std::size_t offset = 0;

    while (offset < response.size())
    {
        const std::size_t piece = std::min(response.size() - offset, pieceBytes);

        sendQueue_.push_back(response.substr(offset, piece));

        offset += piece;
    }
}

std::vector<std::string> WebSession::allowedHosts() const
{
    std::vector<std::string> hosts;

    const transport::Endpoint local = localEndpoint();
    const std::string portText = std::to_string(local.port);

    hosts.push_back(local.address + ":" + portText);

    // Loopback is reachable under either name; only when bound to loopback.
    if (local.address == "127.0.0.1")
        hosts.push_back("localhost:" + portText);

    return hosts;
}

bool WebSession::isAllowedHost(std::string_view host) const
{
    for (const std::string& allowed : allowedHosts())
    {
        if (host == allowed)
            return true;
    }

    return false;
}

bool WebSession::isAllowedOrigin(std::string_view origin) const
{
    for (const std::string& host : allowedHosts())
    {
        const std::string allowed = "http://" + host;

        if (origin == allowed)
            return true;
    }

    return false;
}

std::string WebSession::lowerCase(std::string_view text)
{
    return lowerCaseText(text);
}

std::string WebSession::trimWhitespace(std::string_view text)
{
    return trimText(text);
}

}