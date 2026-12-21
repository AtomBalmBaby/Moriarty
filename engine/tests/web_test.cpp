/**
 * Focused verification for the browser interface hosting (Mission 11.2).
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code.
 *
 * Every check exercises the production interfaces: the real listening endpoint
 * admitting web sessions over real TCP sockets on isolated operating-system-
 * assigned loopback ports, protocol identification from the incoming bytes,
 * HTTP static asset delivery from an isolated temporary web root, the existing
 * native protocol framing preserved on the same port, and WebSocket as another
 * transport for the existing universal capability protocol. The transport is
 * never simulated with in-memory queues.
 *
 * The raw socket peers below are verification fixtures that create controlled
 * conditions; they implement no production capability and no application
 * protocol beyond the frames they transmit. The echo capability is a labelled
 * verification fixture, not a production capability.
 */

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <functional>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include "moriarty/engine/database.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/transport.h"
#include "moriarty/engine/web_session.h"
#include "moriarty/engine/web_socket.h"

using namespace moriarty::engine;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::transport;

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

void onePass(StateMachineList& machines)
{
    machines.processOnce();
    std::this_thread::yield();
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
}

bool progressUntil(StateMachineList& machines, const std::function<bool()>& condition, std::size_t passLimit)
{
    for (std::size_t index = 0; index < passLimit; ++index)
    {
        if (condition())
            return true;

        onePass(machines);
    }

    return condition();
}

// ---------------------------------------------------------------------------
// Raw byte helpers
// ---------------------------------------------------------------------------

bool writeAll(int descriptor, const std::string& bytes)
{
    std::size_t written = 0;

    while (written < bytes.size())
    {
        const ssize_t sent = ::send(descriptor, bytes.data() + written, bytes.size() - written, 0);
        if (sent <= 0)
            return false;

        written += static_cast<std::size_t>(sent);
    }

    return true;
}

// One nonblocking read attempt. Empty when nothing is pending.
std::string readChunk(int descriptor)
{
    struct pollfd watch
    {
    };
    watch.fd = descriptor;
    watch.events = POLLIN;

    if (::poll(&watch, 1, 20) <= 0)
        return std::string();

    std::vector<char> buffer(8192);
    const ssize_t count = ::recv(descriptor, buffer.data(), buffer.size(), 0);

    if (count <= 0)
        return std::string();

    return std::string(buffer.data(), static_cast<std::size_t>(count));
}

int openLoopbackPeer(const Endpoint& endpoint)
{
    int descriptor = ::socket(AF_INET, SOCK_STREAM, 0);
    if (descriptor < 0)
        return -1;

    struct sockaddr_in address
    {
    };
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<std::uint16_t>(endpoint.port));

    if (::connect(descriptor, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
    {
        ::close(descriptor);
        return -1;
    }

    return descriptor;
}

bool writeFile(const std::string& path, const std::string& content)
{
    std::FILE* file = std::fopen(path.c_str(), "wb");
    if (file == nullptr)
        return false;

    const std::size_t written = std::fwrite(content.data(), 1, content.size(), file);
    std::fclose(file);

    return written == content.size();
}

// ---------------------------------------------------------------------------
// Native frame helpers over the universal protocol codec
// ---------------------------------------------------------------------------

bool encodeNativePayload(const std::string& payload, std::string& frame)
{
    FrameEncoder encoder;
    ProtocolError error;

    return encoder.encode(payload, frame, error);
}

// ---------------------------------------------------------------------------
// WebSocket client fixture (verification fixture, masked client frames)
// ---------------------------------------------------------------------------

class WebSocketClient
{
public:
    explicit WebSocketClient(int descriptor) : descriptor_(descriptor)
    {
    }

    // Perform the upgrade handshake. True when a complete response header
    // block arrived; the caller inspects the status line.
    bool handshake(StateMachineList& machines, const std::string& host, const std::string& origin,
                   const std::string& key, std::string& response, std::size_t passLimit = 600)
    {
        std::string request = "GET /protocol HTTP/1.1\r\n"
                              "Host: " + host + "\r\n"
                              "Upgrade: websocket\r\n"
                              "Connection: Upgrade\r\n"
                              "Sec-WebSocket-Key: " + key + "\r\n"
                              "Sec-WebSocket-Version: 13\r\n";

        if (!origin.empty())
            request += "Origin: " + origin + "\r\n";

        request += "\r\n";

        if (!writeAll(descriptor_, request))
            return false;

        response.clear();

        for (std::size_t attempt = 0; attempt < passLimit; ++attempt)
        {
            if (response.find("\r\n\r\n") != std::string::npos)
                return true;

            const std::string chunk = readChunk(descriptor_);

            if (!chunk.empty())
                response += chunk;

            onePass(machines);
        }

        return false;
    }

    // Send one masked client frame.
    bool sendFrame(std::uint8_t opcode, const std::string& payload)
    {
        std::string frame;
        frame.reserve(payload.size() + 14);

        frame.push_back(static_cast<char>(0x80u | opcode));

        const std::size_t length = payload.size();

        if (length <= 125)
        {
            frame.push_back(static_cast<char>(0x80u | length));
        }
        else if (length <= 65535)
        {
            frame.push_back(static_cast<char>(0x80u | 126));
            frame.push_back(static_cast<char>((length >> 8) & 0xFFu));
            frame.push_back(static_cast<char>(length & 0xFFu));
        }
        else
        {
            frame.push_back(static_cast<char>(0x80u | 127));

            for (int shift = 56; shift >= 0; shift -= 8)
                frame.push_back(static_cast<char>((static_cast<std::uint64_t>(length) >> shift) & 0xFFu));
        }

        const std::uint8_t maskKey[4] = { 0x37, 0xfa, 0x21, 0x3c };

        for (std::size_t i = 0; i < 4; ++i)
            frame.push_back(static_cast<char>(maskKey[i]));

        for (std::size_t i = 0; i < payload.size(); ++i)
            frame.push_back(static_cast<char>(static_cast<unsigned char>(payload[i]) ^ maskKey[i % 4]));

        return writeAll(descriptor_, frame);
    }

    // Send one native protocol frame stream as one WebSocket binary message.
    bool sendNativeFrame(const std::string& payload)
    {
        std::string frame;

        if (!encodeNativePayload(payload, frame))
            return false;

        return sendFrame(web::wsOpcodeBinary, frame);
    }

    // Receive one server frame (never masked). True on success within the bound.
    bool receiveFrame(StateMachineList& machines, web::WebSocketFrame& frame, std::size_t passLimit = 600)
    {
        for (std::size_t attempt = 0; attempt < passLimit; ++attempt)
        {
            if (tryParse(frame))
                return true;

            const std::string chunk = readChunk(descriptor_);

            if (!chunk.empty())
                buffer_ += chunk;

            onePass(machines);
        }

        return false;
    }

    // Receive frames until one carries a JSON message of the given kind.
    bool receiveMessageOfKind(StateMachineList& machines, const std::string& kind,
                              std::string& payload, std::size_t passLimit = 1200)
    {
        for (std::size_t attempt = 0; attempt < passLimit; ++attempt)
        {
            web::WebSocketFrame frame;
            std::string error;

            if (!receiveFrame(machines, frame, 200))
                return false;

            if (frame.isControl)
                continue;

            // The payload is the native frame stream; decode it at the codec.
            FrameDecoder decoder;
            decoder.feed(frame.payload.data(), frame.payload.size());

            Frame nativeFrame;
            ProtocolError decodeError;

            const FrameDecodeStatus status = decoder.takeFrame(nativeFrame, decodeError);

            if (status != FrameDecodeStatus::Complete)
                continue;

            json::Document document;
            std::string parseMessage;

            if (!json::Document::parse(nativeFrame.payload, document, parseMessage))
                continue;

            const Value root = valueFromJson(document.root());

            std::string kindName;
            const Value* kindMember = root.member("kind");

            if (kindMember != nullptr && kindMember->asString(kindName) && kindName == kind)
            {
                payload = nativeFrame.payload;
                return true;
            }
        }

        return false;
    }

private:
    // Try to parse one complete server frame from the retained buffer.
    bool tryParse(web::WebSocketFrame& frame)
    {
        if (buffer_.size() < 2)
            return false;

        const std::uint8_t first = static_cast<std::uint8_t>(buffer_[0]);
        const std::uint8_t second = static_cast<std::uint8_t>(buffer_[1]);

        const bool fin = (first & 0x80u) != 0;
        const std::uint8_t opcode = static_cast<std::uint8_t>(first & 0x0Fu);
        const bool masked = (second & 0x80u) != 0;

        if (masked)
        {
            // Server frames are never masked; a masked frame is not ours.
            buffer_.clear();
            return false;
        }

        std::uint64_t length = second & 0x7Fu;
        std::size_t headerBytes = 2;

        if (length == 126)
        {
            if (buffer_.size() < 4)
                return false;

            length = (static_cast<std::uint64_t>(static_cast<std::uint8_t>(buffer_[2])) << 8)
                     | static_cast<std::uint64_t>(static_cast<unsigned char>(buffer_[3]));
            headerBytes = 4;
        }
        else if (length == 127)
        {
            if (buffer_.size() < 10)
                return false;

            length = 0;
            for (std::size_t i = 0; i < 8; ++i)
                length = (length << 8) | static_cast<std::uint64_t>(static_cast<unsigned char>(buffer_[2 + i]));

            headerBytes = 10;
        }

        if (buffer_.size() < headerBytes + static_cast<std::size_t>(length))
            return false;

        frame.opcode = opcode;
        frame.payload.assign(buffer_, headerBytes, static_cast<std::size_t>(length));
        frame.isControl = opcode >= 0x8;

        buffer_.erase(0, headerBytes + static_cast<std::size_t>(length));

        (void)fin;

        return true;
    }

    int descriptor_;
    std::string buffer_;
};

// ---------------------------------------------------------------------------
// Labelled verification fixture capability
// ---------------------------------------------------------------------------

class EchoCapability final : public CapabilityImplementation
{
public:
    const CapabilityDeclaration& declaration() const override
    {
        static const CapabilityDeclaration declared = [] {
            CapabilityDeclaration declaration;

            declaration.namespaceName = "webdemo";
            declaration.description = "Labelled verification fixture for browser interface invocation.";
            declaration.origin = "verification-fixture";

            OperationDeclaration operation;
            operation.name = "echo";
            operation.description = "Echo the supplied text.";
            operation.resultType = "webdemo_echo";

            ParameterDeclaration parameter;
            parameter.name = "text";
            parameter.type = "string";
            parameter.description = "The text to echo.";
            parameter.required = true;

            operation.parameters.push_back(parameter);
            declaration.operations.push_back(operation);

            return declaration;
        }();

        return declared;
    }

    InvocationOutcome invoke(const InvocationRequest& request, ProtocolError& error) override
    {
        error = ProtocolError();

        std::string text;
        const Value* member = request.arguments.member("text");

        if (member == nullptr || !member->asString(text))
        {
            error.failure = ProtocolFailure::InvalidArgument;
            error.message = "the echo fixture requires a text argument";
            return InvocationOutcome();
        }

        Value result = Value::object();
        result.setMember("echo", Value::text(text));

        InvocationOutcome outcome;
        outcome.succeeded = true;
        outcome.resultType = "webdemo_echo";
        outcome.result = std::move(result);

        return outcome;
    }
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

struct WebHarness
{
    StateMachineList machines;
    std::shared_ptr<ProtocolContext> context;
    std::shared_ptr<ConnectionDirectory> directory;
    ListenerReadinessStore readiness;
    TcpTransportSettings transportSettings;

    std::string webRoot;
    std::string scratchRoot;

    EchoCapability echo;

    std::shared_ptr<TcpListener> listener;

    explicit WebHarness()
    {
        std::error_code code;

        scratchRoot = (std::filesystem::temp_directory_path() /
                       ("moriarty-web-test-" + std::to_string(static_cast<long>(::getpid())))).string();

        webRoot = (std::filesystem::path(scratchRoot) / "web").string();

        std::filesystem::create_directories(webRoot, code);
        std::filesystem::create_directories(std::filesystem::path(webRoot) / "css", code);

        writeFile(webRoot + "/index.html", "INDEX-FIXTURE-CONTENT");
        writeFile(webRoot + "/css/style.css", "CSS-FIXTURE-CONTENT");

        // A file outside the web root: traversal must never reach it.
        writeFile(scratchRoot + "/secret-outside.txt", "SECRET-OUTSIDE");

        context = std::make_shared<ProtocolContext>();
        directory = std::make_shared<ConnectionDirectory>();

        ProtocolError registrationError;
        context->capabilities().registerLocal("test-engine", echo.declaration(), &echo, registrationError);

        transportSettings.port = 0;
        transportSettings.transferChunkBytes = 4096;

        listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
            [this](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                   const std::shared_ptr<ConnectionDirectory>& connections,
                   const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
            {
                web::WebSessionSettings webSettings;
                webSettings.webRoot = webRoot;

                return std::make_shared<web::WebSession>(id, std::move(socket), local, remote,
                                                         connections, settings, context, webSettings);
            });
    }

    ~WebHarness()
    {
        std::error_code code;
        std::filesystem::remove_all(scratchRoot, code);
    }

    bool becomeReady(std::size_t passLimit = 400)
    {
        return progressUntil(machines, [this] { return readiness.isReady(); }, passLimit);
    }

    int peer() const
    {
        return openLoopbackPeer(listener->boundEndpoint());
    }

    std::string hostHeader() const
    {
        const Endpoint bound = listener->boundEndpoint();
        return bound.address + ":" + std::to_string(bound.port);
    }

    std::shared_ptr<web::WebSession> lastSession(std::size_t passLimit = 400)
    {
        if (!progressUntil(machines, [this] { return directory->liveCount() > 0; }, passLimit))
            return nullptr;

        std::shared_ptr<web::WebSession> session;

        progressUntil(machines, [this, &session]
        {
            for (const ConnectionStatus& status : directory->statuses())
            {
                const std::shared_ptr<TcpConnection> acquired = directory->tryAcquire(status.id);

                if (!acquired)
                    continue;

                const std::shared_ptr<web::WebSession> candidate =
                    std::dynamic_pointer_cast<web::WebSession>(acquired);

                if (candidate != nullptr)
                {
                    session = candidate;
                    return true;
                }
            }

            return false;
        }, passLimit);

        return session;
    }
};

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

void checkHttpStaticIndex()
{
    std::cout << "web-http-static-index\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    const std::string request = "GET / HTTP/1.1\r\nHost: " + harness.hostHeader() +
                                "\r\nConnection: close\r\n\r\n";

    require(writeAll(descriptor, request), "the GET request was written");

    std::string response;

    for (std::size_t attempt = 0; attempt < 600 && response.find("INDEX-FIXTURE-CONTENT") == std::string::npos; ++attempt)
    {
        const std::string chunk = readChunk(descriptor);
        response += chunk;
        onePass(harness.machines);
    }

    require(response.find("HTTP/1.1 200") == 0, "the root request answered 200");
    require(response.find("text/html") != std::string::npos, "the response carries the HTML content type");
    require(response.find("INDEX-FIXTURE-CONTENT") != std::string::npos, "the index.html content was delivered");

    ::close(descriptor);
}

void checkHttpStaticAsset()
{
    std::cout << "web-http-static-asset\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    const std::string request = "GET /css/style.css HTTP/1.1\r\nHost: " + harness.hostHeader() +
                                "\r\nConnection: close\r\n\r\n";

    require(writeAll(descriptor, request), "the asset request was written");

    std::string response;

    for (std::size_t attempt = 0; attempt < 600 && response.find("CSS-FIXTURE-CONTENT") == std::string::npos; ++attempt)
    {
        const std::string chunk = readChunk(descriptor);
        response += chunk;
        onePass(harness.machines);
    }

    require(response.find("HTTP/1.1 200") == 0, "the asset request answered 200");
    require(response.find("text/css") != std::string::npos, "the response carries the CSS content type");
    require(response.find("CSS-FIXTURE-CONTENT") != std::string::npos, "the stylesheet content was delivered");

    ::close(descriptor);
}

void checkHttpUnknownPath()
{
    std::cout << "web-http-unknown-path\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    const std::string request = "GET /definitely-absent.txt HTTP/1.1\r\nHost: " + harness.hostHeader() +
                                "\r\nConnection: close\r\n\r\n";

    require(writeAll(descriptor, request), "the request was written");

    std::string response;

    for (std::size_t attempt = 0; attempt < 600 && response.find("HTTP/1.1 404") == std::string::npos; ++attempt)
    {
        const std::string chunk = readChunk(descriptor);
        response += chunk;
        onePass(harness.machines);
    }

    require(response.find("HTTP/1.1 404") == 0, "an unknown path answered 404");

    ::close(descriptor);
}

void checkHttpTraversalRejected()
{
    std::cout << "web-http-traversal-rejected\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    const std::string request = "GET /../secret-outside.txt HTTP/1.1\r\nHost: " + harness.hostHeader() +
                                "\r\nConnection: close\r\n\r\n";

    require(writeAll(descriptor, request), "the traversal request was written");

    std::string response;

    for (std::size_t attempt = 0; attempt < 600 && response.find("\r\n\r\n") == std::string::npos; ++attempt)
    {
        const std::string chunk = readChunk(descriptor);
        response += chunk;
        onePass(harness.machines);
    }

    require(response.find("SECRET-OUTSIDE") == std::string::npos, "the file outside the web root was not delivered");
    require(response.find("HTTP/1.1 400") == 0 || response.find("HTTP/1.1 404") == 0,
            "the traversal request was refused explicitly");

    ::close(descriptor);
}

void checkHttpKeepAlive()
{
    std::cout << "web-http-keep-alive\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    // Two pipelined requests on one connection.
    const std::string requests =
        "GET / HTTP/1.1\r\nHost: " + harness.hostHeader() + "\r\nConnection: keep-alive\r\n\r\n"
        "GET /css/style.css HTTP/1.1\r\nHost: " + harness.hostHeader() + "\r\nConnection: close\r\n\r\n";

    require(writeAll(descriptor, requests), "the pipelined requests were written");

    std::string response;


    for (std::size_t attempt = 0; attempt < 900; ++attempt)
    {

        const std::string chunk = readChunk(descriptor);
        response += chunk;

        std::size_t found = 0;
        std::size_t position = 0;

        while ((position = response.find("HTTP/1.1 200", position)) != std::string::npos)
        {
            ++found;
            position += 12;
        }

        if (found >= 2)
            break;

        onePass(harness.machines);
    }

    std::size_t found = 0;
    std::size_t position = 0;

    while ((position = response.find("HTTP/1.1 200", position)) != std::string::npos)
    {
        ++found;
        position += 12;
    }

    require(found >= 2, "both pipelined requests answered 200 on one connection");
    require(response.find("INDEX-FIXTURE-CONTENT") != std::string::npos, "the first response carried the index");
    require(response.find("CSS-FIXTURE-CONTENT") != std::string::npos, "the second response carried the stylesheet");


    ::close(descriptor);
}

void checkNativeProtocolInterop()
{
    std::cout << "web-native-protocol-interop\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    // The existing native protocol framing, unchanged, on the same port.
    std::string helloFrame;
    require(encodeNativePayload("{\"kind\":\"hello\",\"participant\":\"native-client\"}", helloFrame),
            "the hello frame was encoded");

    require(writeAll(descriptor, helloFrame), "the hello frame was written");

    std::string discoverFrame;
    require(encodeNativePayload("{\"kind\":\"discover\",\"id\":\"native-1\"}", discoverFrame),
            "the discover frame was encoded");

    require(writeAll(descriptor, discoverFrame), "the discover frame was written");

    // The engine announces itself and answers the catalog.
    std::string helloResponse;
    std::string catalogPayload;

    FrameDecoder decoder(1u * 1024u * 1024u);
    bool gotHello = false;
    bool gotCatalog = false;

    for (std::size_t attempt = 0; attempt < 900 && !(gotHello && gotCatalog); ++attempt)
    {
        const std::string chunk = readChunk(descriptor);

        if (!chunk.empty())
            decoder.feed(chunk.data(), chunk.size());

        Frame frame;
        ProtocolError error;

        while (!decoder.framingLost())
        {
            const FrameDecodeStatus status = decoder.takeFrame(frame, error);

            if (status == FrameDecodeStatus::NeedMore)
                break;

            if (status == FrameDecodeStatus::Rejected)
            {
                gotHello = gotCatalog = true; // stop; reported below
                break;
            }

            json::Document document;
            std::string parseMessage;

            if (json::Document::parse(frame.payload, document, parseMessage))
            {
                const Value root = valueFromJson(document.root());

                std::string kind;
                const Value* kindMember = root.member("kind");

                if (kindMember != nullptr && kindMember->asString(kind))
                {
                    if (kind == "hello")
                        gotHello = true;

                    if (kind == "catalog")
                    {
                        gotCatalog = true;
                        catalogPayload = frame.payload;
                    }
                }
            }
        }

        onePass(harness.machines);
    }

    require(gotHello, "the native session announced itself over the same endpoint");
    require(gotCatalog, "the native discover request was answered with a catalog");

    require(catalogPayload.find("webdemo") != std::string::npos,
            "the catalog carries the registered capability");

    require(!decoder.framingLost(), "native framing integrity was preserved");

    ::close(descriptor);
}

void checkWebSocketHandshakeRfc6455()
{
    std::cout << "web-ws-handshake-rfc6455\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    const bool completed = client.handshake(harness.machines, harness.hostHeader(),
                                            "http://" + harness.hostHeader(),
                                            "dGhlIHNhbXBsZSBub25jZQ==", response);

    require(completed, "the handshake response header block arrived");
    require(response.find("HTTP/1.1 101") == 0, "the upgrade answered 101 Switching Protocols");
    require(response.find("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") != std::string::npos,
            "the accept key matches the RFC 6455 test vector");
    require(response.find("Sec-WebSocket-Accept") != std::string::npos, "the response carries the accept header");

    ::close(descriptor);
}

void checkWebSocketOriginRejected()
{
    std::cout << "web-ws-origin-rejected\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    // The session is observable while live; the reference keeps it readable
    // after settlement, so the refusal count is checked on the admitted instance.
    const std::shared_ptr<web::WebSession> session = harness.lastSession();
    require(session != nullptr, "the connection was admitted");

    WebSocketClient client(descriptor);

    std::string response;

    const bool completed = client.handshake(harness.machines, harness.hostHeader(),
                                            "http://evil.example", "dGhlIHNhbXBsZSBub25jZQ==", response);

    require(completed, "the rejection response arrived");
    require(response.find("HTTP/1.1 403") == 0, "a foreign origin was refused with 403");

    require(session != nullptr && session->refusedOriginCount() >= 1, "the refusal was counted");

    ::close(descriptor);
}

void checkWebSocketHostRejected()
{
    std::cout << "web-ws-host-rejected\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    const bool completed = client.handshake(harness.machines, "evil.example", "",
                                            "dGhlIHNhbXBsZSBub25jZQ==", response);

    require(completed, "the rejection response arrived");
    require(response.find("HTTP/1.1 403") == 0, "a foreign host was refused with 403");

    ::close(descriptor);
}

void checkWebSocketDiscoveryAndInvocation()
{
    std::cout << "web-ws-discovery-and-invocation\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    require(client.handshake(harness.machines, harness.hostHeader(),
                             "http://" + harness.hostHeader(), "dGhlIHNhbXBsZSBub25jZQ==", response),
            "the WebSocket handshake completed");

    require(response.find("HTTP/1.1 101") == 0, "the upgrade answered 101");

    // The browser announces itself through the same logical contract.
    require(client.sendNativeFrame("{\"kind\":\"hello\",\"participant\":\"browser-client\"}"),
            "the hello frame was sent over WebSocket");

    // Discovery through the unchanged logical contract.
    require(client.sendNativeFrame("{\"kind\":\"discover\",\"id\":\"browser-1\"}"),
            "the discover frame was sent over WebSocket");

    std::string catalogPayload;

    require(client.receiveMessageOfKind(harness.machines, "catalog", catalogPayload),
            "the catalog arrived over WebSocket");

    require(catalogPayload.find("webdemo") != std::string::npos,
            "the catalog carries the registered capability");

    // Invocation through the unchanged logical contract.
    require(client.sendNativeFrame("{\"kind\":\"invoke\",\"id\":\"browser-2\",\"operation\":\"webdemo.echo\","
                                   "\"content\":{\"text\":\"hello-browser\"}}"),
            "the invoke frame was sent over WebSocket");

    std::string resultPayload;

    require(client.receiveMessageOfKind(harness.machines, "result", resultPayload),
            "the correlated result arrived over WebSocket");

    require(resultPayload.find("\"echo\":\"hello-browser\"") != std::string::npos
                || resultPayload.find("hello-browser") != std::string::npos,
            "the invoked capability answered with its result");

    const std::shared_ptr<web::WebSession> session = harness.lastSession();
    require(session != nullptr && session->protocolMode() == web::SessionProtocol::WebSocket,
            "the connection was identified as WebSocket");
    require(session != nullptr && session->websocketUpgradeCount() >= 1, "the upgrade was counted");
    require(session != nullptr && session->websocketMessagesDecoded() >= 3,
            "the WebSocket messages were decoded");

    ::close(descriptor);
}

void checkWebSocketFragmentedFrames()
{
    std::cout << "web-ws-fragmented-frames\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    require(client.handshake(harness.machines, harness.hostHeader(),
                             "http://" + harness.hostHeader(), "dGhlIHNhbXBsZSBub25jZQ==", response),
            "the WebSocket handshake completed");

    // One native frame stream split across two WebSocket messages: the engine
    // reassembles it incrementally, exactly as it does across arbitrary reads.
    std::string discoverFrame;
    require(encodeNativePayload("{\"kind\":\"discover\",\"id\":\"fragmented-1\"}", discoverFrame),
            "the discover frame was encoded");

    const std::size_t split = discoverFrame.size() / 2;

    require(client.sendFrame(web::wsOpcodeBinary, discoverFrame.substr(0, split)),
            "the first fragment was sent");

    require(client.sendFrame(web::wsOpcodeBinary, discoverFrame.substr(split)),
            "the second fragment was sent");

    std::string catalogPayload;

    require(client.receiveMessageOfKind(harness.machines, "catalog", catalogPayload),
            "the fragmented frame stream was reassembled and answered");

    // Two frames coalesced into one WebSocket message.
    std::string helloFrame;
    std::string invokeFrame;

    require(encodeNativePayload("{\"kind\":\"hello\",\"participant\":\"fragmented-client\"}", helloFrame),
            "the hello frame was encoded");

    require(encodeNativePayload("{\"kind\":\"invoke\",\"id\":\"fragmented-2\",\"operation\":\"webdemo.echo\","
                                "\"content\":{\"text\":\"coalesced\"}}", invokeFrame),
            "the invoke frame was encoded");

    require(client.sendFrame(web::wsOpcodeBinary, helloFrame + invokeFrame),
            "the coalesced frames were sent in one message");

    std::string resultPayload;

    require(client.receiveMessageOfKind(harness.machines, "result", resultPayload),
            "the coalesced invocation was answered");

    require(resultPayload.find("coalesced") != std::string::npos,
            "the coalesced invocation carried its result");

    ::close(descriptor);
}

void checkWebSocketCloseHandshake()
{
    std::cout << "web-ws-close-handshake\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    require(client.handshake(harness.machines, harness.hostHeader(),
                             "http://" + harness.hostHeader(), "dGhlIHNhbXBsZSBub25jZQ==", response),
            "the WebSocket handshake completed");

    // The session is observable while live; the reference keeps it readable
    // after settlement, so observability is checked on the admitted instance.
    const std::shared_ptr<web::WebSession> session = harness.lastSession();
    require(session != nullptr, "the session was observable");

    // An orderly close request.
    require(client.sendFrame(web::wsOpcodeClose, std::string()), "the close frame was sent");

    web::WebSocketFrame closeFrame;
    bool sawClose = false;

    for (std::size_t attempt = 0; attempt < 600; ++attempt)
    {
        if (!client.receiveFrame(harness.machines, closeFrame, 200))
            break;

        if (closeFrame.isControl && closeFrame.opcode == web::wsOpcodeClose)
        {
            sawClose = true;
            break;
        }
    }

    require(sawClose, "the engine answered the close request with an orderly close frame");

    ::close(descriptor);
}

// Browser-based operation without a connected VS Code instance (Mission 11.7,
// §6 and §8 item 12): the engine's permanent storage established under an
// isolated temporary root, projects registered and discovered over WebSocket,
// with no extension instance connected anywhere.
void checkWebSocketProjectsWithoutVsCode()
{
    std::cout << "web-ws-projects-without-vscode\n";

    std::error_code code;

    const std::string root =
        (std::filesystem::temp_directory_path() /
         ("moriarty-web-projects-" + std::to_string(static_cast<long>(::getpid())))).string();

    const std::string workspace = root + "/workspace";

    require(std::filesystem::create_directories(workspace, code) && !code,
            "an isolated permanent storage root and workspace were created");

    // A real database scope under the isolated root, opened exactly as
    // production does. The operator's real databases are never touched.
    const std::string databasePath = root + "/engine.db";

    auto scope = std::make_shared<database::DatabaseScope>(
        database::engineScopeName, databasePath, sqlite::ConnectionSettings(), 64, nullptr);

    require(scope != nullptr, "the engine scope was created");

    std::uint64_t openHandle = 0;
    database::SubmissionFailure openFailure;

    const bool opened = scope->submit(
        [databasePath](sqlite::Connection& connection, database::OperationResult& result)
        {
            sqlite::ErrorInfo error;

            if (!connection.open(databasePath, error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            if (!connection.applySettings(sqlite::ConnectionSettings(), error))
            {
                result.succeeded = false;
                result.sqliteCode = error.code;
                result.message = error.describe();
                return;
            }

            database::SchemaOutcome schema;

            if (!database::initializeSchema(connection, database::demonstrationSchemaVersion, schema))
            {
                result.succeeded = false;
                result.message = schema.message;
                return;
            }

            std::string message;

                        if (!moriarty::engine::session::initializeSessionSchema(connection, message))
            {
                result.succeeded = false;
                result.message = message;
                return;
            }

            result.succeeded = true;
        },
        openHandle, openFailure);

    require(opened, "the scope initialization was submitted");

    database::CompletedOperation openRecord;

    bool scopeReady = false;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (scope->takeCompleted(openRecord) && openRecord.id == openHandle)
        {
            scopeReady = openRecord.status == database::OperationStatus::Succeeded;
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(scopeReady, "the engine scope opened under the isolated storage root");

    if (!scopeReady)
    {
        scope->shutdown();
        std::filesystem::remove_all(root, code);
        return;
    }

    StateMachineList machines;
    auto context = std::make_shared<ProtocolContext>();

    database::DatabaseReadinessStore databaseReadiness;
    databaseReadiness.publishReady(database::engineScopeName, scope);

    projects::ProjectRegistry registry;
    projects::WorkspaceResolver resolver(&registry);

    machines.create<projects::ProjectRegistrySubsystem>(
        databaseReadiness, registry, resolver, std::vector<projects::ProjectInfo>{});

    projects::NativeProjectCapability projectsCapability(
        machines, registry, projects::ProjectCapabilitySettings());

    ProtocolError registrationError;

    require(context->capabilities().registerLocal("test-engine",
                                                 projectsCapability.declaration(),
                                                 &projectsCapability, registrationError),
            "the projects capability registers");

    TcpTransportSettings transportSettings;
    transportSettings.port = 0;
    transportSettings.transferChunkBytes = 4096;

    auto directory = std::make_shared<ConnectionDirectory>();
    ListenerReadinessStore readiness;

    auto listener = machines.create<TcpListener>(
        transportSettings, machines, directory, readiness,
        [context](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                  const std::shared_ptr<ConnectionDirectory>& connections,
                  const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
        {
            web::WebSessionSettings webSettings;

            return std::make_shared<web::WebSession>(id, std::move(socket), local, remote,
                                                    connections, settings, context, webSettings);
        });

    require(progressUntil(machines, [&] { return readiness.isReady() && registry.isReady(); }, 800),
            "the listening endpoint became ready and the project registry established");

    const Endpoint bound = listener->boundEndpoint();
    const std::string host = bound.address + ":" + std::to_string(bound.port);

    const int descriptor = openLoopbackPeer(bound);
    require(descriptor >= 0, "a loopback browser peer connected");

    if (descriptor < 0)
    {
        scope->shutdown();
        std::filesystem::remove_all(root, code);
        return;
    }

    WebSocketClient client(descriptor);

    std::string response;

    require(client.handshake(machines, host, "http://" + host, "dGhlIHNhbXBsZSBub25jZQ==", response),
            "the WebSocket handshake completed");
    require(response.find("HTTP/1.1 101") == 0, "the upgrade answered 101");

    require(client.sendNativeFrame("{\"kind\":\"hello\",\"participant\":\"browser-client\"}"),
            "the hello frame was sent over WebSocket");

    // Register a project by its workspace path over WebSocket.
    require(client.sendNativeFrame("{\"kind\":\"invoke\",\"id\":\"browser-1\",\"operation\":\"projects.register\","
                                   "\"content\":{\"workspace\":\"" + workspace + "\",\"name\":\"web-project\"}}"),
            "the project registration was sent over WebSocket");

    std::string registeredPayload;

    require(client.receiveMessageOfKind(machines, "result", registeredPayload),
            "the registration result arrived over WebSocket");
    require(registeredPayload.find("project_registered") != std::string::npos,
            "the registration settled as project_registered");
    require(registeredPayload.find(workspace) != std::string::npos,
            "the registration carries the canonical workspace root");
    require(registeredPayload.find("\"persisted\":true") != std::string::npos,
            "the registration states that it was persisted");

    // Discover the registered projects over WebSocket.
    require(client.sendNativeFrame("{\"kind\":\"invoke\",\"id\":\"browser-2\",\"operation\":\"projects.list\","
                                   "\"content\":{}}"),
            "the project listing was sent over WebSocket");

    std::string listedPayload;

    require(client.receiveMessageOfKind(machines, "result", listedPayload),
            "the listing result arrived over WebSocket");
    require(listedPayload.find("\"count\":1") != std::string::npos,
            "the listing reports exactly the one registered project");
    require(listedPayload.find(workspace) != std::string::npos,
            "the listing carries the registered project's workspace");

    // No VS Code instance is connected anywhere: the engine operated with only
    // the browser peer over its listening endpoint.

    ::close(descriptor);

    scope->shutdown();
    std::filesystem::remove_all(root, code);
}

void checkGracefulShutdown()
{
    std::cout << "web-graceful-shutdown\n";

    WebHarness harness;
    require(harness.becomeReady(), "the listening endpoint became ready");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a loopback peer connected");

    if (descriptor < 0)
        return;

    WebSocketClient client(descriptor);

    std::string response;

    require(client.handshake(harness.machines, harness.hostHeader(),
                             "http://" + harness.hostHeader(), "dGhlIHNhbXBsZSBub25jZQ==", response),
            "the WebSocket handshake completed");

    const std::shared_ptr<web::WebSession> session = harness.lastSession();
    require(session != nullptr, "the session was observable");

    if (session == nullptr)
    {
        ::close(descriptor);
        return;
    }

    // Graceful shutdown: the connection settles through its own states and the
    // registered collection empties; the engine itself is not terminated by it.
    session->requestState(moriarty::engine::system::SHUTDOWN);

    const bool settled = progressUntil(harness.machines,
                                       [session] { return session->currentState() == moriarty::engine::system::FINISHED; },
                                       600);

    require(settled, "the browser session settled gracefully through its own states");

    ::close(descriptor);
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_web_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "web-http-static-index")
        checkHttpStaticIndex();
    else if (check == "web-http-static-asset")
        checkHttpStaticAsset();
    else if (check == "web-http-unknown-path")
        checkHttpUnknownPath();
    else if (check == "web-http-traversal-rejected")
        checkHttpTraversalRejected();
    else if (check == "web-http-keep-alive")
        checkHttpKeepAlive();
    else if (check == "web-native-protocol-interop")
        checkNativeProtocolInterop();
    else if (check == "web-ws-handshake-rfc6455")
        checkWebSocketHandshakeRfc6455();
    else if (check == "web-ws-origin-rejected")
        checkWebSocketOriginRejected();
    else if (check == "web-ws-host-rejected")
        checkWebSocketHostRejected();
    else if (check == "web-ws-discovery-and-invocation")
        checkWebSocketDiscoveryAndInvocation();
    else if (check == "web-ws-fragmented-frames")
        checkWebSocketFragmentedFrames();
    else if (check == "web-ws-close-handshake")
        checkWebSocketCloseHandshake();
    else if (check == "web-graceful-shutdown")
        checkGracefulShutdown();
    else if (check == "web-ws-projects-without-vscode")
        checkWebSocketProjectsWithoutVsCode();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << check << ": " << failures << " failures\n";
        return 1;
    }

    std::cout << check << ": passed\n";
    return 0;
}