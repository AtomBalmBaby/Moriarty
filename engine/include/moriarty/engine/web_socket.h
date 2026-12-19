#ifndef MORIARTY_ENGINE_WEB_SOCKET_H
#define MORIARTY_ENGINE_WEB_SOCKET_H

//
// WebSocket (RFC 6455) frame support for the Moriarty native engine's browser
// interface (Mission 11.2, §4–§5).
//
// WebSocket is another transport for the existing universal communication
// protocol. It introduces no browser-specific tool catalog, no parallel session
// management, no second agentic loop and no separate inference abstraction: a
// WebSocket message carries exactly the bytes of one native protocol frame, so
// the browser discovers and invokes registered engine capabilities through the
// same logical contracts every other client uses. This header implements only
// the WebSocket layer itself: the handshake accept key, incremental frame
// decoding over arbitrary received bytes, and server-to-client frame encoding.
//
// Deliberately absent: any application protocol semantics, any HTTP handling,
// any scheduling, and any authentication platform. TLS is not implemented; the
// browser interface binds to loopback by default and validates browser origins
// and hosts at the session layer, so unrestricted remote access is never enabled
// before suitable authentication and transport security exist.
//

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace moriarty::engine::web
{

// The RFC 6455 opcodes used here.
constexpr std::uint8_t wsOpcodeContinuation = 0x0;
constexpr std::uint8_t wsOpcodeText = 0x1;
constexpr std::uint8_t wsOpcodeBinary = 0x2;
constexpr std::uint8_t wsOpcodeClose = 0x8;
constexpr std::uint8_t wsOpcodePing = 0x9;
constexpr std::uint8_t wsOpcodePong = 0xA;

// The fixed RFC 6455 handshake GUID. The accept key is
// base64(sha1(clientKey + guid)); it is computed here with ordinary standard
// C++ facilities and no external dependency.
constexpr const char* webSocketHandshakeGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// The default bound on one decoded WebSocket message, in payload bytes. A
// message beyond the bound is rejected explicitly rather than accommodated;
// memory is never allocated from an untrusted length before the bound is checked.
constexpr std::size_t defaultMaximumWebSocketMessageBytes = 16u * 1024u * 1024u;

// Compute the Sec-WebSocket-Accept value for a client's Sec-WebSocket-Key.
std::string computeWebSocketAcceptKey(std::string_view clientKey);

// One decoded WebSocket message: a complete data message after continuation
// reassembly, or one control frame. Client frames are always masked; the mask
// is removed here and the payload is preserved exactly.
struct WebSocketFrame
{
    // The effective data opcode of a completed message (text or binary), or the
    // control opcode when isControl is true.
    std::uint8_t opcode = 0;
    std::string payload;
    bool isControl = false;
};

// The outcome of one incremental decode attempt.
enum class WebSocketDecodeStatus
{
    // A complete message was produced.
    Complete,

    // Not enough bytes yet. Nothing is lost; feed more and try again.
    NeedMore,

    // The message violates the WebSocket protocol. Framing integrity is lost and
    // no further message is produced.
    Rejected
};

//
// Incremental WebSocket frame decoder over arbitrary TCP reads.
//
// It handles partial headers, partial payloads, fragmented messages, control
// frames arriving between data fragments, and several messages arriving in one
// read. It never assumes one receive contains exactly one message.
//
// Memory is bounded: bytes are appended only while the declared message length
// is within the configured maximum, and a declared length beyond that bound is
// rejected before any allocation happens.
//
class WebSocketFrameDecoder
{
public:
    explicit WebSocketFrameDecoder(std::size_t maximumMessageBytes = defaultMaximumWebSocketMessageBytes);

    // Append received bytes. Bounded by the configured maximum.
    void feed(const char* bytes, std::size_t length);

    // Decode the next complete message, or report what is needed.
    WebSocketDecodeStatus takeFrame(WebSocketFrame& output, std::string& error);

    // True once a message was rejected, so no further message is produced.
    bool rejected() const;

    std::size_t bufferedBytes() const;
    std::size_t decodedCount() const;
    std::size_t rejectedCount() const;

private:
    std::size_t maximumMessageBytes_;
    std::vector<char> buffer_;

    // Incremental parse position within the buffered bytes.
    std::size_t consumed_ = 0;

    // Fragmentation state of the message currently being assembled.
    bool inFragment_ = false;
    std::uint8_t fragmentOpcode_ = 0;
    std::vector<char> fragmentPayload_;

    bool rejected_ = false;
    std::size_t decodedCount_ = 0;
    std::size_t rejectedCount_ = 0;
};

//
// Encode one server-to-client WebSocket frame. Server frames are never masked.
// An oversized payload is reported explicitly rather than emitted.
//
struct WebSocketEncodeOutcome
{
    bool succeeded = false;
    std::string frame;
    std::string message;
};

WebSocketEncodeOutcome encodeWebSocketFrame(std::uint8_t opcode, const std::string& payload,
                                            std::size_t maximumMessageBytes);

}

#endif // MORIARTY_ENGINE_WEB_SOCKET_H