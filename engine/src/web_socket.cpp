//
// WebSocket frame implementation for the Moriarty native engine's browser
// interface.
//
// The handshake digest and base64 use the system OpenSSL libcrypto through its
// public EVP interface: no cryptographic primitive is reimplemented in the
// engine. The RFC 6455 frame codec below is protocol logic, not cryptography;
// no system WebSocket library is installed on the target host, so the frame
// handling is ordinary engine code over the existing byte transport.
//

#include <openssl/evp.h>

#include "moriarty/engine/web_socket.h"

namespace moriarty::engine::web
{

std::string computeWebSocketAcceptKey(std::string_view clientKey)
{
    const std::string combined = std::string(clientKey) + webSocketHandshakeGuid;

    // SHA-1 through the system libcrypto EVP interface.
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int digestLength = 0;

    EVP_MD_CTX* context = EVP_MD_CTX_new();
    if (context == nullptr)
        return std::string();

    EVP_MD* algorithm = EVP_MD_fetch(nullptr, "SHA1", nullptr);
    if (algorithm == nullptr)
    {
        EVP_MD_CTX_free(context);
        return std::string();
    }

    const bool computed = EVP_DigestInit_ex(context, algorithm, nullptr) == 1
        && EVP_DigestUpdate(context, combined.data(), combined.size()) == 1
        && EVP_DigestFinal_ex(context, digest, &digestLength) == 1;

    EVP_MD_free(algorithm);
    EVP_MD_CTX_free(context);

    if (!computed)
        return std::string();

    // Base64 through the system libcrypto one-shot encoder.
    unsigned char buffer[static_cast<std::size_t>((EVP_MAX_MD_SIZE / 3 + 1) * 4) + 1];

    const int length = EVP_EncodeBlock(buffer, digest, static_cast<int>(digestLength));

    if (length <= 0)
        return std::string();

    return std::string(reinterpret_cast<const char*>(buffer), static_cast<std::size_t>(length));
}

WebSocketFrameDecoder::WebSocketFrameDecoder(std::size_t maximumMessageBytes)
    : maximumMessageBytes_(maximumMessageBytes)
{
}

void WebSocketFrameDecoder::feed(const char* bytes, std::size_t length)
{
    buffer_.insert(buffer_.end(), bytes, bytes + length);
}

WebSocketDecodeStatus WebSocketFrameDecoder::takeFrame(WebSocketFrame& output, std::string& error)
{
    if (rejected_)
    {
        error = "the WebSocket framing integrity is lost";
        return WebSocketDecodeStatus::Rejected;
    }

    for (;;)
    {
        const std::size_t available = buffer_.size() - consumed_;

        // A header needs at least two bytes: the flags/opcode byte and the
        // length byte.
        if (available < 2)
            return WebSocketDecodeStatus::NeedMore;

        const std::uint8_t first = static_cast<std::uint8_t>(buffer_[consumed_]);
        const std::uint8_t second = static_cast<std::uint8_t>(buffer_[consumed_ + 1]);

        const bool fin = (first & 0x80u) != 0;
        const std::uint8_t rsv = static_cast<std::uint8_t>(first & 0x70u);
        const std::uint8_t opcode = static_cast<std::uint8_t>(first & 0x0Fu);
        const bool masked = (second & 0x80u) != 0;

        std::uint64_t length = second & 0x7Fu;
        std::size_t headerBytes = 2;

        if (length == 126)
        {
            if (available < 4)
                return WebSocketDecodeStatus::NeedMore;

            length = (static_cast<std::uint64_t>(static_cast<std::uint8_t>(buffer_[consumed_ + 2])) << 8)
                     | static_cast<std::uint64_t>(static_cast<unsigned char>(buffer_[consumed_ + 3]));
            headerBytes = 4;
        }
        else if (length == 127)
        {
            if (available < 10)
                return WebSocketDecodeStatus::NeedMore;

            length = 0;
            for (std::size_t i = 0; i < 8; ++i)
                length = (length << 8) | static_cast<std::uint64_t>(static_cast<unsigned char>(buffer_[consumed_ + 2 + i]));

            headerBytes = 10;
        }

        // The explicit bound, checked before any allocation.
        if (length > maximumMessageBytes_)
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "the WebSocket message length exceeds the configured bound";
            return WebSocketDecodeStatus::Rejected;
        }

        // Reserved bits must be zero.
        if (rsv != 0)
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "the WebSocket frame carries reserved bits";
            return WebSocketDecodeStatus::Rejected;
        }

        const bool isControl = opcode >= 0x8;

        // Control frames must not be fragmented.
        if (isControl && (!fin || length > 125))
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "a WebSocket control frame must not be fragmented";
            return WebSocketDecodeStatus::Rejected;
        }

        std::size_t maskBytes = masked ? 4 : 0;

        const std::size_t bodyBytes = headerBytes + maskBytes + static_cast<std::size_t>(length);

        if (available < bodyBytes)
            return WebSocketDecodeStatus::NeedMore;

        std::vector<char> payload(static_cast<std::size_t>(length));

        for (std::size_t i = 0; i < static_cast<std::size_t>(length); ++i)
        {
            char value = buffer_[consumed_ + headerBytes + maskBytes + i];

            if (masked)
            {
                const std::uint8_t maskKey = static_cast<std::uint8_t>(buffer_[consumed_ + headerBytes + (i % 4)]);
                value = static_cast<char>(static_cast<unsigned char>(value) ^ maskKey);
            }

            payload[i] = value;
        }

        consumed_ += bodyBytes;
        ++decodedCount_;

        if (isControl)
        {
            output.opcode = opcode;
            output.payload.assign(payload.data(), payload.size());
            output.isControl = true;
            return WebSocketDecodeStatus::Complete;
        }

        // Data frames: reassemble continuations into one message.
        if (!fin && opcode == wsOpcodeContinuation && !inFragment_)
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "a WebSocket continuation arrived without a start fragment";
            return WebSocketDecodeStatus::Rejected;
        }

        if (opcode != wsOpcodeContinuation)
        {
            if (inFragment_)
            {
                rejected_ = true;
                ++rejectedCount_;
                error = "a WebSocket data frame interrupted an unfinished fragmented message";
                return WebSocketDecodeStatus::Rejected;
            }

            if (opcode != wsOpcodeText && opcode != wsOpcodeBinary)
            {
                rejected_ = true;
                ++rejectedCount_;
                error = "the WebSocket frame carries an unsupported opcode";
                return WebSocketDecodeStatus::Rejected;
            }

            if (fin)
            {
                output.opcode = opcode;
                output.payload.assign(payload.data(), payload.size());
                output.isControl = false;
                return WebSocketDecodeStatus::Complete;
            }

            inFragment_ = true;
            fragmentOpcode_ = opcode;
            fragmentPayload_.clear();
            fragmentPayload_.insert(fragmentPayload_.end(), payload.begin(), payload.end());
            continue;
        }

        // Continuation.
        if (!inFragment_)
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "a WebSocket continuation arrived without a start fragment";
            return WebSocketDecodeStatus::Rejected;
        }

        fragmentPayload_.insert(fragmentPayload_.end(), payload.begin(), payload.end());

        if (fragmentPayload_.size() > maximumMessageBytes_)
        {
            rejected_ = true;
            ++rejectedCount_;
            error = "the fragmented WebSocket message exceeds the configured bound";
            return WebSocketDecodeStatus::Rejected;
        }

        if (fin)
        {
            output.opcode = fragmentOpcode_;
            output.payload.assign(fragmentPayload_.data(), fragmentPayload_.size());
            output.isControl = false;

            inFragment_ = false;
            fragmentPayload_.clear();

            return WebSocketDecodeStatus::Complete;
        }
    }
}

bool WebSocketFrameDecoder::rejected() const
{
    return rejected_;
}

std::size_t WebSocketFrameDecoder::bufferedBytes() const
{
    return buffer_.size() - consumed_;
}

std::size_t WebSocketFrameDecoder::decodedCount() const
{
    return decodedCount_;
}

std::size_t WebSocketFrameDecoder::rejectedCount() const
{
    return rejectedCount_;
}

WebSocketEncodeOutcome encodeWebSocketFrame(std::uint8_t opcode, const std::string& payload,
                                            std::size_t maximumMessageBytes)
{
    WebSocketEncodeOutcome outcome;

    if (payload.size() > maximumMessageBytes)
    {
        outcome.message = "the WebSocket payload exceeds the configured bound";
        return outcome;
    }

    std::string frame;
    frame.reserve(payload.size() + 10);

    frame.push_back(static_cast<char>(0x80u | opcode));

    if (payload.size() <= 125)
    {
        frame.push_back(static_cast<char>(payload.size()));
    }
    else if (payload.size() <= 65535)
    {
        frame.push_back(static_cast<char>(126));
        frame.push_back(static_cast<char>((payload.size() >> 8) & 0xFFu));
        frame.push_back(static_cast<char>(payload.size() & 0xFFu));
    }
    else
    {
        frame.push_back(static_cast<char>(127));

        for (int shift = 56; shift >= 0; shift -= 8)
            frame.push_back(static_cast<char>((static_cast<std::uint64_t>(payload.size()) >> shift) & 0xFFu));
    }

    frame.append(payload);
    outcome.frame = frame;

    outcome.succeeded = true;
    return outcome;
}

}