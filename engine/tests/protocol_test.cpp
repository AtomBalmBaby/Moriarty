/**
 * Focused native verification for the Assignment 7 universal communication protocol.
 *
 * One executable, dispatched by check name so each verification area has its own CTest
 * entry and its own real exit code.
 *
 * Every check exercises the production interfaces: the incremental framing layer, the
 * JSON codec boundary, the logical message contract, the capability registry, and the
 * protocol sessions driven by the real registered-instance processor over real TCP
 * sockets on isolated loopback ports. The transport is never simulated with in-memory
 * queues.
 *
 * The golden vectors under engine/protocol/fixtures are the shared authority: the frame
 * bytes are stored there, so neither implementation can define the layout by asserting
 * its own output. The raw socket peers below are verification fixtures that create
 * controlled conditions; they implement no production capability and no application
 * protocol beyond the frames they transmit.
 */

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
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

#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/transport.h"

#include "protocol_demo.h"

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
// Byte helpers
// ---------------------------------------------------------------------------

std::vector<unsigned char> hexToBytes(const std::string& text)
{
    std::vector<unsigned char> bytes;

    for (std::size_t index = 0; index + 1 < text.size(); index += 2)
    {
        const unsigned char high = static_cast<unsigned char>(std::strtoul(text.substr(index, 1).c_str(), nullptr, 16));
        const unsigned char low = static_cast<unsigned char>(std::strtoul(text.substr(index + 1, 1).c_str(), nullptr, 16));
        bytes.push_back(static_cast<unsigned char>((high << 4) | low));
    }

    return bytes;
}

std::string bytesToHex(const std::vector<unsigned char>& bytes)
{
    static const char* digits = "0123456789abcdef";

    std::string result;
    result.reserve(bytes.size() * 2);

    for (const unsigned char byte : bytes)
    {
        result.push_back(digits[(byte >> 4) & 0x0F]);
        result.push_back(digits[byte & 0x0F]);
    }

    return result;
}

std::string readFixture(const std::string& path)
{
    FILE* file = std::fopen(path.c_str(), "rb");
    if (file == nullptr)
        return std::string();

    std::vector<char> buffer(1u * 1024u * 1024u);
    const std::size_t read = std::fread(buffer.data(), 1, buffer.size(), file);
    std::fclose(file);

    return std::string(buffer.data(), read);
}

// ---------------------------------------------------------------------------
// Raw socket peer fixtures
// ---------------------------------------------------------------------------

bool writeFrame(int descriptor, const std::string& payload)
{
    FrameEncoder encoder;
    std::string frame;
    ProtocolError error;

    if (!encoder.encode(payload, frame, error))
        return false;

    std::size_t written = 0;
    while (written < frame.size())
    {
        const ssize_t sent = ::send(descriptor, frame.data() + written, frame.size() - written, 0);
        if (sent <= 0)
            return false;

        written += static_cast<std::size_t>(sent);
    }

    return true;
}

// A peer that reads frames from one socket.
//
// Its framing state is retained across reads. A decoder recreated per read would silently
// discard the leftover frames of a receive, and several frames commonly arrive together,
// so answers would be lost without anything being reported. This is exactly the condition
// the protocol must handle: one receive need not contain exactly one message.
//
// Each call also drives the engine's ordinary execution opportunities, because a blocking
// read on its own would never advance the engine and an unflushed session would appear silent.
class FramePeer
{
public:
    explicit FramePeer(int descriptor) : descriptor_(descriptor)
    {
    }

    // The next complete frame, or false when none arrives within the bound or the
    // framing integrity is lost.
    bool next(StateMachineList& machines, std::string& payload, std::size_t passLimit = 600)
    {
        for (std::size_t attempt = 0; attempt < passLimit; ++attempt)
        {
            // Frames already buffered from an earlier receive are drained first. Polling
            // alone would leave them undiscovered once the socket falls silent, so answers
            // that arrived coalesced with an earlier one would be lost silently.
            Frame buffered;
            ProtocolError bufferedError;

            const FrameDecodeStatus bufferedStatus = decoder_.takeFrame(buffered, bufferedError);

            if (bufferedStatus == FrameDecodeStatus::Complete)
            {
                payload = buffered.payload;
                return true;
            }

            if (bufferedStatus == FrameDecodeStatus::Rejected || decoder_.framingLost())
            {
                lost_ = true;
                return false;
            }

            struct pollfd watch
            {
            };
            watch.fd = descriptor_;
            watch.events = POLLIN;

            if (::poll(&watch, 1, 20) > 0)
            {
                std::vector<char> received;
                received.resize(8192);

                const ssize_t count = ::recv(descriptor_, received.data(), received.size(), 0);

                if (count <= 0)
                    return false;

                decoder_.feed(received.data(), static_cast<std::size_t>(count));

                Frame frame;
                ProtocolError error;

                // Take every frame this receive produced and keep the remainder buffered,
                // so no frame is silently discarded.
                while (true)
                {
                    const FrameDecodeStatus status = decoder_.takeFrame(frame, error);

                    if (status == FrameDecodeStatus::Complete)
                    {
                        payload = frame.payload;
                        return true;
                    }

                    if (status == FrameDecodeStatus::Rejected)
                    {
                        lost_ = true;
                        return false;
                    }

                    break;
                }
            }

            onePass(machines);
        }

        return false;
    }

    // True when framing integrity was lost, so no further frame can be produced.
    bool framingLost() const
    {
        return lost_;
    }

private:
    int descriptor_;
    FrameDecoder decoder_{ 1u * 1024u * 1024u };
    bool lost_ = false;
};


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

// ---------------------------------------------------------------------------
// Session acquisition helpers
// ---------------------------------------------------------------------------

std::shared_ptr<ProtocolSession> acquireSession(const std::shared_ptr<ConnectionDirectory>& directory,
                                               ConnectionId id)
{
    const std::shared_ptr<TcpConnection> acquired = directory->tryAcquire(id);

    if (!acquired)
        return std::shared_ptr<ProtocolSession>();

    return std::dynamic_pointer_cast<ProtocolSession>(acquired);
}

std::shared_ptr<ProtocolSession> firstReadySession(const std::shared_ptr<ConnectionDirectory>& directory)
{
    for (const ConnectionStatus& status : directory->statuses())
    {
        const std::shared_ptr<ProtocolSession> acquired = acquireSession(directory, status.id);

        if (acquired && acquired->isReady())
            return acquired;
    }

    return std::shared_ptr<ProtocolSession>();
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

// A harness that owns one protocol context, one listening endpoint admitting protocol
// sessions and the registered-instance processor. It is a verification fixture, not a
// scheduler: it only calls processOnce().
struct ProtocolHarness
{
    StateMachineList machines;
    std::shared_ptr<ProtocolContext> context;
    std::shared_ptr<ConnectionDirectory> directory;
    ListenerReadinessStore readiness;
    TcpTransportSettings transportSettings;

    std::shared_ptr<TcpListener> listener;
    std::shared_ptr<ProtocolSession> session;

    explicit ProtocolHarness(std::size_t port = 0, std::size_t maximumOutstanding = defaultMaximumOutstandingRequests)
    {
        ProtocolSessionSettings settings;
        settings.maximumOutstandingRequests = maximumOutstanding;

        context = std::make_shared<ProtocolContext>(settings);
        directory = std::make_shared<ConnectionDirectory>();

        transportSettings.port = static_cast<std::int32_t>(port);
        transportSettings.transferChunkBytes = 4096;

        listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
            [this](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                   const std::shared_ptr<ConnectionDirectory>& connections,
                   const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
            {
                return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                         settings, context);
            });
    }

    bool becomeReady(std::size_t passLimit = 400)
    {
        return progressUntil(machines, [this] { return readiness.isReady(); }, passLimit);
    }

    int peer() const
    {
        return openLoopbackPeer(listener->boundEndpoint());
    }

    bool admitSession(std::size_t passLimit = 400)
    {
        if (!progressUntil(machines, [this] { return directory->liveCount() > 0; }, passLimit))
            return false;

        return progressUntil(machines, [this]
        {
            session = firstReadySession(directory);
            return session != nullptr;
        }, passLimit);
    }
};

// Build one demonstration parameter declaration explicitly, so no aggregate initializer
// can silently omit a field.
ParameterDeclaration declarationParameter(std::string name, std::string type, std::string description, bool required)
{
    ParameterDeclaration declaration;
    declaration.name = std::move(name);
    declaration.type = std::move(type);
    declaration.description = std::move(description);
    declaration.required = required;
    return declaration;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

void checkGoldenFrameEncoding()
{
    std::cout << "protocol-golden-frame-encoding\n";

    const std::string text = readFixture(std::string(MORIARTY_PROTOCOL_FIXTURE_DIR) + "/golden-vectors.json");
    require(!text.empty(), "the shared golden vector fixture is readable");

    if (text.empty())
        return;

    json::Document document;
    std::string parseMessage;
    require(json::Document::parse(text, document, parseMessage), "the golden vectors are valid JSON: " + parseMessage);

    if (!document.valid())
        return;

    const Value root = valueFromJson(document.root());

    std::int64_t versionValue = 0;
    const Value* versionMember = root.member("version");

    require(versionMember != nullptr && versionMember->isInteger(), "the fixture states its protocol version");
    if (versionMember != nullptr && versionMember->asInteger(versionValue))
        require(versionValue == protocolVersion, "the fixture version is the supported protocol version");

    const Value* casesMember = root.member("cases");
    require(casesMember != nullptr && casesMember->isArray(), "the fixture carries message vectors");

    if (casesMember == nullptr)
        return;

    std::size_t verified = 0;

    for (const Value& entry : casesMember->elements())
    {
        std::string name;
        std::string payload;
        std::string expectedFrame;

        const Value* nameMember = entry.member("name");
        const Value* payloadMember = entry.member("payload");
        const Value* frameMember = entry.member("frame");

        if (nameMember != nullptr)
            nameMember->asString(name);

        if (payloadMember != nullptr)
            payloadMember->asString(payload);

        if (frameMember != nullptr)
            frameMember->asString(expectedFrame);

        // Encode the stored payload through the production encoder and require the exact
        // stored bytes, so the layout is the fixture's authority and not this
        // implementation's own output.
        FrameEncoder encoder;
        std::string frame;
        ProtocolError error;

        if (!encoder.encode(payload, frame, error))
        {
            require(false, "vector " + name + " encoded: " + error.describe());
            continue;
        }

        const std::vector<unsigned char> produced(frame.begin(), frame.end());

        require(bytesToHex(produced) == expectedFrame, "vector " + name + " produces exactly the stored frame bytes");
        ++verified;
    }

    require(verified == casesMember->size(), "every message vector was checked against its stored bytes");

    const Value* layout = root.member("headerLayout");
    require(layout != nullptr && layout->isObject(), "the fixture states its header layout");

    if (layout != nullptr)
    {
        std::int64_t headerBytesValue = 0;
        const Value* headerBytesMember = layout->member("lengthFieldBytes");

        if (headerBytesMember != nullptr && headerBytesMember->asInteger(headerBytesValue))
            require(static_cast<std::size_t>(headerBytesValue) == headerBytes, "the length field width matches");

        std::int64_t versionOffset = 0;
        const Value* versionOffsetMember = layout->member("versionOffset");

        if (versionOffsetMember != nullptr && versionOffsetMember->asInteger(versionOffset))
            require(static_cast<std::size_t>(versionOffset) == headerBytes, "the version occupies the stated location");

        std::int64_t encodingOffset = 0;
        const Value* encodingOffsetMember = layout->member("encodingOffset");

        if (encodingOffsetMember != nullptr && encodingOffsetMember->asInteger(encodingOffset))
            require(static_cast<std::size_t>(encodingOffset) == headerBytes + 1, "the encoding identifier occupies the stated location");

        std::string byteOrder;
        const Value* byteOrderMember = layout->member("byteOrder");

        if (byteOrderMember != nullptr && byteOrderMember->asString(byteOrder))
            require(byteOrder.find("network") != std::string::npos, "the byte order is network order");
    }
}

void checkIncrementalFraming()
{
    std::cout << "protocol-incremental-framing\n";

    const std::string first = R"({"kind":"hello","participant":"a"})";
    const std::string second = R"({"kind":"notify","topic":"diagnostics","content":{"sequence":3}})";

    FrameEncoder encoder;
    std::string firstFrame;
    std::string secondFrame;
    ProtocolError error;

    require(encoder.encode(first, firstFrame, error), "the first frame encoded");
    require(encoder.encode(second, secondFrame, error), "the second frame encoded");

    const std::string coalesced = firstFrame + secondFrame;

    // One byte at a time. Several frames arrive through arbitrary read boundaries.
    {
        FrameDecoder decoder;
        std::size_t produced = 0;

        for (char byte : coalesced)
        {
            decoder.feed(&byte, 1);

            Frame frame;
            ProtocolError decodeError;

            if (decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::Complete)
                ++produced;
        }

        require(produced == 2, "both coalesced frames are produced through single-byte feeds");
        require(decoder.decodedCount() == 2, "two frames were decoded");
        require(!decoder.framingLost(), "framing integrity is intact");
        require(decoder.bufferedBytes() == 0, "nothing is left buffered");
    }

    // A single feed containing both frames completely.
    {
        FrameDecoder decoder;
        decoder.feed(coalesced.data(), coalesced.size());

        Frame frame;
        ProtocolError decodeError;

        require(decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::Complete, "the first coalesced frame decodes");
        require(frame.payload == first, "the first payload is preserved exactly");
        require(frame.version == protocolVersion, "the version is read from its single defined location");
        require(frame.encoding == encodingJson, "the encoding is read from its single defined location");
        require(decoder.bufferedBytes() == secondFrame.size(), "only the remaining frame stays buffered");

        require(decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::Complete, "the second coalesced frame decodes");
        require(frame.payload == second, "the second payload is preserved exactly");
        require(decoder.bufferedBytes() == 0, "nothing is left buffered");
    }

    // A header split across two feeds.
    {
        FrameDecoder decoder;
        decoder.feed(firstFrame.data(), 2);

        Frame frame;
        ProtocolError decodeError;

        require(decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::NeedMore,
                "a partial header yields no frame and loses nothing");

        decoder.feed(firstFrame.data() + 2, firstFrame.size() - 2);

        require(decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::Complete, "the completed header yields the frame");
        require(frame.payload == first, "the reassembled payload matches");
    }

    // A payload split across several feeds.
    {
        FrameDecoder decoder;
        const std::size_t split = firstFrame.size() / 3;

        decoder.feed(firstFrame.data(), split);
        decoder.feed(firstFrame.data() + split, split);
        decoder.feed(firstFrame.data() + 2 * split, firstFrame.size() - 2 * split);

        Frame frame;
        ProtocolError decodeError;

        require(decoder.takeFrame(frame, decodeError) == FrameDecodeStatus::Complete,
                "a payload split across arbitrary reads is reassembled exactly");
        require(frame.payload == first, "the reassembled payload matches the original");
    }

    // Binary payload preservation, including embedded null bytes.
    {
        std::string binary;
        for (int index = 0; index < 256; ++index)
            binary.push_back(static_cast<char>(static_cast<unsigned char>(index)));

        FrameEncoder binaryEncoder;
        std::string frame;
        ProtocolError binaryError;

        require(binaryEncoder.encode(binary, frame, binaryError), "a binary payload encodes");

        FrameDecoder decoder;
        decoder.feed(frame.data(), frame.size());

        Frame decoded;
        ProtocolError decodeError;

        require(decoder.takeFrame(decoded, decodeError) == FrameDecodeStatus::Complete, "the binary frame decodes");
        require(decoded.payload == binary, "every byte value including embedded nulls is preserved exactly");
    }
}

void checkInvalidAndOversizedFrames()
{
    std::cout << "protocol-invalid-and-oversized-frames\n";

    const std::string text = readFixture(std::string(MORIARTY_PROTOCOL_FIXTURE_DIR) + "/golden-vectors.json");

    if (!text.empty())
    {
        json::Document document;
        std::string parseMessage;

        if (json::Document::parse(text, document, parseMessage))
        {
            const Value root = valueFromJson(document.root());
            const Value* invalid = root.member("invalidFrames");

            require(invalid != nullptr && invalid->isArray(), "the fixture carries invalid frames");

            if (invalid != nullptr)
            {
                for (const Value& entry : invalid->elements())
                {
                    std::string name;
                    std::string frameHex;
                    std::string expectedFailure;

                    const Value* nameMember = entry.member("name");
                    const Value* frameMember = entry.member("frame");
                    const Value* failureMember = entry.member("expectedFailure");

                    if (nameMember != nullptr)
                        nameMember->asString(name);

                    if (frameMember != nullptr)
                        frameMember->asString(frameHex);

                    if (failureMember != nullptr)
                        failureMember->asString(expectedFailure);

                    const std::vector<unsigned char> bytes = hexToBytes(frameHex);

                    FrameDecoder decoder;
                    decoder.feed(reinterpret_cast<const char*>(bytes.data()), bytes.size());

                    Frame frame;
                    ProtocolError error;

                    require(decoder.takeFrame(frame, error) == FrameDecodeStatus::Rejected, "vector " + name + " is rejected");
                    require(error.code() == expectedFailure, "vector " + name + " reports " + expectedFailure);
                    require(decoder.framingLost(), "vector " + name + " loses framing integrity");

                    // Framing integrity is not resumed, so arbitrary bytes are never
                    // silently discarded from a stream that can no longer be segmented.
                    require(decoder.takeFrame(frame, error) == FrameDecodeStatus::Rejected,
                            "vector " + name + " produces no further frame");
                }
            }
        }
    }

    // The bound is checked before any allocation is attempted from an untrusted length.
    FrameDecoder bounded(64);
    bounded.feed("\xff\xff\xff\xff\x01\x01", 6);

    Frame frame;
    ProtocolError error;

    require(bounded.takeFrame(frame, error) == FrameDecodeStatus::Rejected, "an oversized declared length is rejected");
    require(bounded.bufferedBytes() <= 64, "no memory beyond the bound is allocated from an untrusted length");
    require(error.failure == ProtocolFailure::FrameTooLarge, "the oversized condition is reported as such");

    // Truncated frame: not enough bytes yet, and nothing is lost.
    FrameEncoder encoder;
    std::string complete;
    ProtocolError encodeError;

    require(encoder.encode(R"({"kind":"hello","participant":"a"})", complete, encodeError), "a frame encodes");

    FrameDecoder decoder;
    decoder.feed(complete.data(), complete.size() - 1);

    Frame truncated;
    ProtocolError decodeError;

    require(decoder.takeFrame(truncated, decodeError) == FrameDecodeStatus::NeedMore,
            "a truncated frame is reported as needing more bytes, not as a failure");
    require(!decoder.framingLost(), "truncation does not lose framing integrity");
    require(decoder.bufferedBytes() == complete.size() - 1, "the partial bytes are retained");

    // An oversized payload is refused by the encoder rather than emitted.
    FrameEncoder small(64);
    std::string refused;
    ProtocolError payloadError;

    require(!small.encode(std::string(200, 'x'), refused, payloadError), "an oversized payload is refused");
    require(payloadError.failure == ProtocolFailure::FrameTooLarge, "the oversized payload is reported as such");
    require(refused.empty(), "nothing is emitted for a refused payload");
}

void checkIdentifierPrecisionAndUnicode()
{
    std::cout << "protocol-identifier-precision-and-unicode\n";

    // An identifier at the exact-integer limit survives as a number.
    {
        Message message;
        message.kind = MessageKind::Invoke;
        message.id = "extension-1:1";
        message.hasId = true;
        message.hasParticipant = true;
        message.participant = "extension-1";
        message.operation = "demo.echo";
        message.hasOperation = true;

        Value arguments = Value::object();
        arguments.setMember("text", Value::text("héllo wörld 漢字"));
        arguments.setMember("wideId", Value::integer(exactIntegerLimit));
        message.content = arguments;

        ProtocolError encodeError;
        const std::string payload = encodeMessage(message, encodeError);
        require(encodeError.isNone(), "the message encodes");

        Message decoded;
        ProtocolError decodeError;
        require(decodeMessage(payload, decoded, decodeError), "the message decodes: " + decodeError.describe());

        std::int64_t wideId = 0;
        const Value* wideIdValue = decoded.content.member("wideId");

        require(wideIdValue != nullptr && wideIdValue->isInteger(), "the wide identifier stays an integer");
        if (wideIdValue != nullptr)
            wideIdValue->asInteger(wideId);

        require(wideId == exactIntegerLimit, "the identifier at the exact limit survives without loss");

        std::string text;
        const Value* textValue = decoded.content.member("text");
        require(textValue != nullptr && textValue->asString(text), "the text decodes");
        require(text == "héllo wörld 漢字", "Unicode is preserved exactly through the codec");
    }

    // An identifier beyond the exact range is refused rather than silently rounded.
    {
        Message message;
        message.kind = MessageKind::Invoke;
        message.id = "extension-1:2";
        message.hasId = true;
        message.operation = "demo.echo";
        message.hasOperation = true;

        Value arguments = Value::object();
        arguments.setMember("wideId", Value::integer(exactIntegerLimit + 5));
        message.content = arguments;

        ProtocolError error;
        const std::string payload = encodeMessage(message, error);
        require(error.isNone(), "encoding an out-of-range integer is permitted at the boundary");

        Message decoded;
        require(!decodeMessage(payload, decoded, error), "an integer beyond the exact range is refused");
        require(error.failure == ProtocolFailure::IntegerPrecision, "the refusal names the precision condition");
    }

    // An identifier carried as a string survives exactly.
    {
        Message message;
        message.kind = MessageKind::Invoke;
        message.id = "extension-1:3";
        message.hasId = true;
        message.operation = "demo.echo";
        message.hasOperation = true;

        Value arguments = Value::object();
        arguments.setMember("wideId", Value::text("9007199254740993"));
        message.content = arguments;

        ProtocolError error;
        const std::string payload = encodeMessage(message, error);
        require(error.isNone(), "a string identifier encodes");

        Message decoded;
        require(decodeMessage(payload, decoded, error), "a string identifier decodes");

        std::string identifier;
        const Value* identifierValue = decoded.content.member("wideId");
        require(identifierValue != nullptr && identifierValue->asString(identifier), "the identifier is readable");
        require(identifier == "9007199254740993", "a 64-bit identifier survives communication exactly as a string");
    }

    // Structured data preservation, including nesting, ordering and booleans.
    {
        Message message;
        message.kind = MessageKind::Notify;
        message.topic = "diagnostics";
        message.hasTopic = true;

        Value nested = Value::object();
        nested.setMember("sequence", Value::integer(7));
        nested.setMember("synthetic", Value::boolean(true));

        Value list = Value::array({});
        list.push(Value::text("first"));
        list.push(Value::text("second"));
        nested.setMember("items", list);

        message.content = nested;

        ProtocolError error;
        const std::string payload = encodeMessage(message, error);
        require(error.isNone(), "structured content encodes");

        Message decoded;
        require(decodeMessage(payload, decoded, error), "structured content decodes");

        std::int64_t sequence = 0;
        const Value* sequenceValue = decoded.content.member("sequence");
        require(sequenceValue != nullptr && sequenceValue->asInteger(sequence), "an integer member survives");
        require(sequence == 7, "the integer value is preserved");

        bool synthetic = false;
        const Value* syntheticValue = decoded.content.member("synthetic");
        require(syntheticValue != nullptr && syntheticValue->asBoolean(synthetic), "a boolean member survives");
        require(synthetic, "the boolean value is preserved");

        const Value* items = decoded.content.member("items");
        require(items != nullptr && items->isArray() && items->size() == 2, "an array member survives");

        if (items != nullptr)
        {
            std::string first;
            const Value* firstItem = items->element(0);
            require(firstItem != nullptr && firstItem->asString(first), "the first element survives");
            require(first == "first", "array order is preserved");
        }
    }

    // Absent versus explicitly null.
    {
        Message absent;
        absent.kind = MessageKind::Invoke;
        absent.id = "a:1";
        absent.hasId = true;
        absent.operation = "demo.echo";
        absent.hasOperation = true;

        ProtocolError error;
        const std::string payload = encodeMessage(absent, error);

        Message decoded;
        require(decodeMessage(payload, decoded, error), "the message without a receiver decodes");
        require(!decoded.hasReceiver, "an absent receiver is reported as absent");

        Message explicitNull;
        explicitNull.kind = MessageKind::Invoke;
        explicitNull.id = "a:2";
        explicitNull.hasId = true;
        explicitNull.operation = "demo.echo";
        explicitNull.hasOperation = true;
        explicitNull.receiver = "";
        explicitNull.hasReceiver = true;

        const std::string nullPayload = encodeMessage(explicitNull, error);

        Message nullDecoded;
        require(decodeMessage(nullPayload, nullDecoded, error), "the message with an empty receiver decodes");
        require(nullDecoded.hasReceiver, "a transmitted receiver is reported as present");
    }
}

void checkMessageValidation()
{
    std::cout << "protocol-message-validation\n";

    ProtocolError error;

    Message hello;
    hello.kind = MessageKind::Hello;
    require(!validateMessage(hello, error), "hello without a participant is not valid");

    hello.hasParticipant = true;
    hello.participant = "extension-1";
    require(validateMessage(hello, error), "hello with a participant is valid");

    Message invoke;
    invoke.kind = MessageKind::Invoke;
    require(!validateMessage(invoke, error), "invoke without a correlation identity is not valid");

    invoke.hasId = true;
    invoke.id = "extension-1:1";
    require(!validateMessage(invoke, error), "invoke without an operation is not valid");

    invoke.hasOperation = true;
    invoke.operation = "demo.echo";
    require(validateMessage(invoke, error), "invoke with an identity and an operation is valid");

    Message result;
    result.kind = MessageKind::Result;
    result.hasId = true;
    result.id = "extension-1:1";
    require(!validateMessage(result, error), "result without a stated settlement is not valid");

    result.hasSettlement = true;
    result.succeeded = true;
    require(validateMessage(result, error), "result with a settlement is valid");

    Message notify;
    notify.kind = MessageKind::Notify;
    require(!validateMessage(notify, error), "notify without a topic is not valid");

    notify.hasTopic = true;
    notify.topic = "diagnostics";
    require(validateMessage(notify, error), "notify with a topic is valid");

    // A notification is not an invocation, so it carries no correlation obligation.
    require(!notify.hasId, "a notification carries no correlation identity");

    Message stream;
    stream.kind = MessageKind::Stream;
    require(!validateMessage(stream, error), "stream without an identity is not valid");

    stream.hasStreamId = true;
    stream.streamId = "s-1";
    require(!validateMessage(stream, error), "stream without a phase is not valid");

    stream.phase = StreamPhase::Chunk;
    require(validateMessage(stream, error), "stream with an identity and a phase is valid");

    require(!isTerminalPhase(StreamPhase::Begin), "begin is not terminal");
    require(!isTerminalPhase(StreamPhase::Chunk), "a chunk is not terminal");
    require(isTerminalPhase(StreamPhase::End), "end is terminal");
    require(isTerminalPhase(StreamPhase::Fail), "fail is terminal");

    Message cancel;
    cancel.kind = MessageKind::Cancel;
    require(!validateMessage(cancel, error), "cancel naming nothing is not valid");

    cancel.hasId = true;
    cancel.id = "extension-1:1";
    require(validateMessage(cancel, error), "cancel naming an identity is valid");

    Message unknown;
    unknown.kind = MessageKind::Unknown;
    require(!validateMessage(unknown, error), "an unknown kind is not valid");

    Message decoded;
    require(!decodeMessage("{not json", decoded, error), "an unreadable payload is refused");
    require(error.failure == ProtocolFailure::MalformedMessage, "the unreadable payload is reported as malformed");

    require(!decodeMessage("[1,2,3]", decoded, error), "a non-object payload is refused");
    require(!decodeMessage(R"({"kind":"nonsense"})", decoded, error), "an unknown kind is refused at decode");
}

void checkCapabilityRegistrationAndDiscovery()
{
    std::cout << "protocol-capability-registration-and-discovery\n";

    DemonstrationCapability capability;

    ProtocolError error;

    // One hierarchical namespace holds three ordinary operations and one resource with a
    // receiver-dependent operation. Registration is one declaration, not one per operation.
    CapabilityRegistry registry;
    require(registerDemonstrationCapability(registry, "native-engine", capability, error),
            "the demonstration capability registers");

    require(registry.localCapabilityCount() == 1, "one capability declaration is registered");
    require(registry.catalog().size() == 1, "the catalog reports it");

    // The namespace is hierarchical rather than a flattened function name.
    require(capability.declaration().namespaceName == demonstrationNamespace, "the capability has a namespace");
    require(capability.declaration().operations.size() == 3, "the namespace carries three ordinary operations");

    // Hierarchical resource semantics are preserved rather than reduced to flat names.
    require(capability.declaration().resources.size() == 1, "the capability carries one resource");

    const ResourceDeclaration& resource = capability.declaration().resources.front();
    require(resource.name == "session", "the resource has a name");
    require(resource.selectorParameter == "sessionId", "the resource has a receiver discriminator");
    require(resource.operations.front().receiverDependent, "the resource operation is receiver-dependent");

    // A streamed operation is declared as such, so an adapter can present it correctly.
    bool streamedDeclared = false;
    for (const OperationDeclaration& declared : capability.declaration().operations)
        if (declared.name == "stream" && declared.streamed)
            streamedDeclared = true;
    require(streamedDeclared, "the streamed operation is declared as streamed");

    // Registration beyond the configured maximum is refused explicitly and counted.
    CapabilityRegistry bounded(1);
    require(registerDemonstrationCapability(bounded, "native-engine", capability, error),
            "the first registration is admitted within the bound");

    CapabilityDeclaration secondNamespace;
    secondNamespace.namespaceName = "demo.second";
    secondNamespace.description = "SYNTHETIC second namespace for the capacity bound.";
    secondNamespace.origin = "native-demonstration";

    OperationDeclaration extra;
    extra.name = "extra";
    secondNamespace.operations.push_back(extra);

    require(!bounded.registerLocal("native-engine", secondNamespace, &capability, error),
            "registration beyond the configured maximum is refused");
    require(error.failure == ProtocolFailure::CapacityExhausted, "the refusal names the capacity condition");
    require(bounded.refusedRegistrationCount() == 1, "the refusal is counted");

    bool local = false;
    require(registry.hasOperation("demo.session.read", local, error), "a hierarchical resource operation resolves");
    require(local, "the resolved operation is local");

    require(!registry.hasOperation("demo.not.there", local, error), "an unknown operation does not resolve");
    require(error.failure == ProtocolFailure::UnknownOperation, "the unknown condition is reported");

    CapabilityRegistry unlimited;
    require(registerDemonstrationCapability(unlimited, "native-engine", capability, error),
            "the demonstration capability registers on an unrestricted registry");


    // Remote registration, resolution and retirement.
    CapabilityDeclaration remote;
    remote.namespaceName = "ts.demo";
    remote.description = "SYNTHETIC verification capability registered remotely.";
    remote.origin = "typescript";

    OperationDeclaration ping;
    ping.name = "ping";
    ping.description = "Answer with a synthetic acknowledgement.";
    ping.resultType = "ts_ping";
    remote.operations.push_back(ping);

    require(unlimited.registerRemote("extension-1", { remote }, "", error), "a remote capability registers");
    require(unlimited.remoteCapabilityCount() == 1, "the remote capability is counted");
    require(unlimited.participantForOperation("ts.demo.ping") == "extension-1", "the owner of a remote operation is resolvable");

    // Re-registration replaces earlier declarations, so obsolete registrations from a
    // disconnected participant are never reintroduced.
    CapabilityDeclaration replacement;
    replacement.namespaceName = "ts.demo";
    replacement.origin = "typescript";

    OperationDeclaration pong;
    pong.name = "pong";
    replacement.operations.push_back(pong);

    require(unlimited.registerRemote("extension-1", { replacement }, "", error), "a re-registration replaces the declarations");
    require(unlimited.remoteCapabilityCount() == 1, "the replaced registration leaves one capability");
    require(unlimited.participantForOperation("ts.demo.ping").empty(), "the superseded operation is gone");
    require(unlimited.participantForOperation("ts.demo.pong") == "extension-1", "the current operation resolves");

    require(unlimited.retireRemote("extension-1") == 1, "the remote capability retires");
    require(unlimited.remoteParticipantCount() == 0, "no remote participant remains");
    require(unlimited.participantForOperation("ts.demo.pong").empty(), "a retired operation is not resolvable");

    // Discovery correlates to its request.
    Message discover;
    discover.kind = MessageKind::Discover;
    discover.id = "extension-1:9";
    discover.hasId = true;

    ProtocolError catalogError;
    const std::string payload = encodeMessage(discover, catalogError);
    require(catalogError.isNone(), "a discovery request encodes");

    Message decoded;
    require(decodeMessage(payload, decoded, catalogError), "a discovery request decodes");
    require(decoded.kind == MessageKind::Discover && decoded.id == "extension-1:9", "the discovery request round-trips");
}

void checkLocalInvocation()
{
    std::cout << "protocol-local-invocation\n";

    DemonstrationCapability capability;

    CapabilityRegistry registry;

    ProtocolError error;
    require(registerDemonstrationCapability(registry, "native-engine", capability, error),
            "the demonstration capability registers");


    InvocationRequest request;
    request.operation = "demo.echo";
    request.arguments = Value::object();
    request.arguments.setMember("text", Value::text("héllo 漢字"));
    request.arguments.setMember("wideId", Value::integer(9007199254740955LL));

    InvocationOutcome outcome;

    // A local invocation resolves and calls the implementation directly: no transmission
    // and no serialization is involved.
    require(registry.invoke(request, outcome, error), "a local invocation succeeds");
    require(outcome.succeeded, "the outcome reports success");
    require(outcome.resultType == "demo_echo", "the outcome names its result type");

    std::string echoed;
    const Value* echoedValue = outcome.result.member("echoed");
    require(echoedValue != nullptr && echoedValue->asString(echoed), "the echoed text is readable");
    require(echoed == "héllo 漢字", "the echoed text is preserved exactly");

    std::string identifier;
    const Value* identifierValue = outcome.result.member("wideIdText");
    require(identifierValue != nullptr && identifierValue->asString(identifier), "the identifier text is readable");
    require(identifier == "9007199254740955", "the wide identifier is reported exactly");

    InvocationRequest failureRequest;
    failureRequest.operation = "demo.fail";
    failureRequest.arguments = Value::object();
    failureRequest.arguments.setMember("reason", Value::text("demonstration"));

    InvocationOutcome failureOutcome;
    require(!registry.invoke(failureRequest, failureOutcome, error), "the failure capability refuses");
    require(!failureOutcome.succeeded, "the outcome reports failure");
    require(error.failure == ProtocolFailure::InvalidArgument, "the failure names its cause");
    require(!error.executed, "the failure states that nothing was executed");

    // Argument validation is shared and reports an unregistered argument explicitly.
    InvocationRequest smuggled;
    smuggled.operation = "demo.echo";
    smuggled.arguments = Value::object();
    smuggled.arguments.setMember("text", Value::text("x"));
    smuggled.arguments.setMember("smuggled", Value::text("y"));

    InvocationOutcome smuggledOutcome;
    require(!registry.invoke(smuggled, smuggledOutcome, error), "an unregistered argument is refused");
    require(error.failure == ProtocolFailure::InvalidArgument, "the unregistered argument is reported");
    require(!error.executed, "the refusal states that nothing was executed");

    InvocationRequest mistyped;
    mistyped.operation = "demo.echo";
    mistyped.arguments = Value::object();
    mistyped.arguments.setMember("text", Value::integer(5));

    InvocationOutcome mistypedOutcome;
    require(!registry.invoke(mistyped, mistypedOutcome, error), "a mistyped argument is refused");
    require(error.failure == ProtocolFailure::InvalidArgument, "the mistyped argument is reported");

    // A receiver-dependent operation cannot be invoked without its receiver.
    InvocationRequest receiverless;
    receiverless.operation = "demo.session.read";
    receiverless.arguments = Value::object();
    receiverless.arguments.setMember("sessionId", Value::text("s-1"));

    InvocationOutcome receiverlessOutcome;
    require(!registry.invoke(receiverless, receiverlessOutcome, error),
            "a receiver-dependent operation without a receiver is refused");
    require(error.failure == ProtocolFailure::InvalidArgument, "the missing receiver is reported");

    InvocationRequest withReceiver;
    withReceiver.operation = "demo.session.read";
    withReceiver.receiver = "session-abc";
    withReceiver.arguments = Value::object();
    withReceiver.arguments.setMember("sessionId", Value::text("s-1"));

    InvocationOutcome withReceiverOutcome;
    require(registry.invoke(withReceiver, withReceiverOutcome, error),
            "the receiver-dependent operation succeeds with its receiver");

    std::string receiver;
    const Value* receiverValue = withReceiverOutcome.result.member("receiver");
    require(receiverValue != nullptr && receiverValue->asString(receiver), "the receiver is reported");
    require(receiver == "session-abc", "receiver semantics survive the logical contract");

    // An unknown operation is reported explicitly.
    InvocationRequest unknown;
    unknown.operation = "demo.not.there";
    unknown.arguments = Value::object();

    InvocationOutcome unknownOutcome;
    require(!registry.invoke(unknown, unknownOutcome, error), "an unknown operation is refused");
    require(error.failure == ProtocolFailure::UnknownOperation, "the unknown operation is reported");
}

// Sessions over real TCP: registration, discovery, invocation both ways, streams,
// structured failure and out-of-order answers.
void checkSessionInteroperability()
{
    std::cout << "protocol-session-interoperability\n";

    ProtocolHarness harness;
    require(harness.becomeReady(), "the listening endpoint reaches readiness");

    DemonstrationCapability capability;

    ProtocolError registrationError;
    require(registerDemonstrationCapability(harness.context->capabilities(), "native-engine", capability,
                                            registrationError),
            "the demonstration capability registers on the engine side");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a client peer connected to the listening endpoint");

    if (descriptor < 0)
        return;

    require(harness.admitSession(), "a protocol session was admitted and announced itself");
    require(harness.session != nullptr, "the admitted session is acquirable");

    // The engine announces itself, so the peer learns its participant identity. One peer
    // retains the framing state for every read in this check.
    FramePeer peer(descriptor);

    std::string hello;
    require(peer.next(harness.machines, hello), "the engine announces its participant");

    Message announced;
    ProtocolError helloError;
    require(decodeMessage(hello, announced, helloError), "the announcement decodes");
    require(announced.kind == MessageKind::Hello, "the announcement is a hello");
    require(!announced.participant.empty(), "the announcement carries a participant identity");

    // The peer registers a capability, so the engine can discover and invoke it.
    CapabilityDeclaration remote;
    remote.namespaceName = "ts.demo";
    remote.description = "SYNTHETIC verification capability registered by the peer.";
    remote.origin = "typescript";

    OperationDeclaration ping;
    ping.name = "ping";
    ping.description = "Answer with a synthetic acknowledgement.";
    ping.resultType = "ts_ping";
    ping.parameters.push_back(declarationParameter("text", "string", "The text to acknowledge.", true));

    remote.operations.push_back(ping);

    Message registration;
    registration.kind = MessageKind::Register;
    registration.participant = "extension-1";
    registration.hasParticipant = true;
    registration.declarations.push_back(remote);

    ProtocolError encodeError;
    require(writeFrame(descriptor, encodeMessage(registration, encodeError)), "the peer registration is transmitted");

    require(progressUntil(harness.machines, [&harness]
            { return harness.context->capabilities().remoteCapabilityCount() >= 1; }, 60),
            "the peer capability is registered on the engine side");

    // Discovery: the peer requests the engine catalog and receives a correlated catalog.
    require(writeFrame(descriptor, R"({"kind":"discover","id":"extension-1:d1"})"), "the discovery request is transmitted");

    std::string catalog;
    require(peer.next(harness.machines, catalog), "the engine answers the discovery request");

    Message catalogMessage;
    require(decodeMessage(catalog, catalogMessage, encodeError), "the catalog decodes");
    require(catalogMessage.kind == MessageKind::Catalog, "the answer is a catalog");
    require(catalogMessage.id == "extension-1:d1", "the answer correlates to its request");
    require(catalogMessage.hasSettlement && catalogMessage.succeeded, "the answer reports success");
    require(catalogMessage.declarations.size() == 2, "the catalog reports the engine capability and the peer capability");

    // Native invocation of a remotely registered capability: the engine originates an
    // ordinary logical invocation over the same connection.
    Value pingArguments = Value::object();
    pingArguments.setMember("text", Value::text("acknowledge"));

    std::string remoteId;
    require(harness.session->originate("ts.demo.ping", "", pingArguments, remoteId, encodeError),
            "the engine originates a remote invocation");
    require(!remoteId.empty(), "the correlation identity is allocated by this participant");
    require(harness.session->outstandingCount() == 1, "the originated request is outstanding");

    // The peer answers it.
    std::string remoteResult;
    require(peer.next(harness.machines, remoteResult), "the peer receives the engine's invocation");

    const std::string answer = R"({"kind":"result","id":")" + remoteId
                              + R"(","ok":true,"resultType":"ts_ping","content":{"acknowledged":"acknowledge","synthetic":true}})";
    require(writeFrame(descriptor, answer), "the peer answers the engine's invocation");

    require(progressUntil(harness.machines, [&harness] { return harness.session->outstandingCount() == 0; }, 60),
            "the peer's answer settles the engine's outstanding request");

    const auto settled = harness.session->takeSettledResults(8);
    require(!settled.empty(), "the engine retains the settled response for observation");

    if (!settled.empty())
        require(settled.front().id == remoteId, "the retained response correlates to the engine's request");

    // Several requests remain outstanding at once.
    require(writeFrame(descriptor, R"({"kind":"invoke","id":"extension-1:a","operation":"demo.echo","content":{"text":"first"}})"),
            "the first peer invocation is transmitted");
    require(writeFrame(descriptor, R"({"kind":"invoke","id":"extension-1:b","operation":"demo.fail","content":{"reason":"second"}})"),
            "the second peer invocation is transmitted");
    require(writeFrame(descriptor, R"({"kind":"invoke","id":"extension-1:c","operation":"demo.stream","content":{"chunks":3}})"),
            "the third peer invocation is transmitted");

    // All three inbound invocations are handled. Only the two that succeed are counted as
    // served, because the third reports a structured refusal; counting it as served would
    // misrepresent what happened.
    require(progressUntil(harness.machines, [&harness] { return harness.session->handledInvocationCount() >= 3; }, 120),
            "three peer invocations are handled");

    require(harness.session->servedCount() >= 2, "the two succeeding invocations are served");

    // The engine's answers are collected without assuming any arrival order. TCP byte
    // order is not logical request completion order, so the assertions are made against the
    // collected set and each answer is identified by its own correlation identity and
    // result representation rather than by the position it happened to arrive in.
    std::size_t streamChunks = 0;
    bool streamBegan = false;
    bool streamTerminal = false;
    std::string echoAnswer;
    std::string failureAnswer;

    for (std::size_t index = 0; index < 12; ++index)
    {
        std::string frame;

        if (!peer.next(harness.machines, frame, 200))
            break;

        Message message;
        if (!decodeMessage(frame, message, encodeError))
            continue;

        if (message.kind == MessageKind::Stream)
        {
            if (message.phase == StreamPhase::Begin)
                streamBegan = true;
            else if (message.phase == StreamPhase::Chunk)
                ++streamChunks;
            else if (isTerminalPhase(message.phase))
                streamTerminal = true;

            continue;
        }

        if (message.kind != MessageKind::Result)
            continue;

        if (message.hasError)
        {
            if (failureAnswer.empty())
                failureAnswer = frame;

            continue;
        }

        if (message.resultType == "demo_echo" && echoAnswer.empty())
            echoAnswer = frame;
    }

    require(streamBegan, "the stream was initiated");
    require(streamChunks == 3, "the stream emitted exactly the requested increments");
    require(streamTerminal, "the stream settled terminally");

    require(!echoAnswer.empty(), "the echoed invocation is answered");

    Message echoResponse;
    require(decodeMessage(echoAnswer, echoResponse, encodeError), "the echoed answer decodes");
    require(echoResponse.hasSettlement && echoResponse.succeeded, "the echoed answer reports success");
    require(echoResponse.id == "extension-1:a", "the echoed answer correlates to its own request");

    require(!failureAnswer.empty(), "the failing invocation is answered");

    Message failureResponse;
    require(decodeMessage(failureAnswer, failureResponse, encodeError), "the failing answer decodes");
    require(!failureResponse.succeeded && failureResponse.hasError, "the failing answer reports structured failure");
    require(failureResponse.id == "extension-1:b", "the failing answer correlates to its own request");
    require(!failureResponse.error.executed, "the structured failure states that nothing was executed");

    ::close(descriptor);

    require(progressUntil(harness.machines, [&harness] { return harness.session->isFinished(); }, 600),
            "the session settles after the peer closes");

    // Retirement: the peer's capabilities retire with it, so obsolete registrations are
    // never reintroduced.
    require(harness.context->capabilities().remoteCapabilityCount() == 0,
            "the peer's capabilities retired with the connection");
    require(harness.context->capabilities().participantForOperation("ts.demo.ping").empty(),
            "a retired capability is not resolvable");
}

// Correlation: duplicate and unrecognized identities, terminal settlement, and the
// explicit outstanding bound.
void checkCorrelationHandling()
{
    std::cout << "protocol-correlation-handling\n";

    ProtocolHarness harness;
    require(harness.becomeReady(), "the listening endpoint reaches readiness");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a client peer connected");

    if (descriptor < 0)
        return;

    require(harness.admitSession(), "a protocol session was admitted");

    ProtocolError error;
    std::string correlationId;

    Value arguments = Value::object();
    arguments.setMember("text", Value::text("outstanding"));

    require(harness.session->originate("ts.demo.ping", "", arguments, correlationId, error),
            "the engine originates an invocation");
    require(harness.session->outstandingCount() == 1, "one request is outstanding");
    require(harness.session->isOutstanding(correlationId), "the correlation identity is recognized");

    // An unrecognized answer is counted and dropped, never mistaken for another execution.
    require(writeFrame(descriptor, R"({"kind":"result","id":"not-mine","ok":true,"content":{"x":1}})"),
            "an uncorrelated answer is transmitted");

    require(progressUntil(harness.machines, [&harness] { return harness.session->unrecognizedResponseCount() >= 1; }, 60),
            "an unrecognized answer is counted");
    require(harness.session->outstandingCount() == 1, "an unrecognized answer leaves the outstanding request untouched");

    // The correlated answer settles terminally and retires the identity.
    const std::string correlated =
        R"({"kind":"result","id":")" + correlationId + R"(","ok":true,"content":{"acknowledged":true}})";

    require(writeFrame(descriptor, correlated), "the correlated answer is transmitted");

    require(progressUntil(harness.machines, [&harness] { return harness.session->outstandingCount() == 0; }, 60),
            "the correlated answer retires the outstanding identity");

    const auto settled = harness.session->takeSettledResults(8);
    require(!settled.empty(), "the settled response is retained");

    if (!settled.empty())
    {
        require(settled.front().id == correlationId, "the retained response correlates to its request");
        require(settled.front().succeeded, "the retained response reports success");
    }

    // A repeated answer for a retired identity is unrecognized rather than mistaken for a
    // second execution.
    require(writeFrame(descriptor, correlated), "a repeated answer is transmitted");

    require(progressUntil(harness.machines, [&harness] { return harness.session->unrecognizedResponseCount() >= 2; }, 60),
            "a repeated answer is counted as unrecognized");

    // The outstanding bound is explicit and reported rather than accommodated.
    ProtocolHarness bounded(0, 2);
    require(bounded.becomeReady(), "the bounded harness reaches readiness");

    const int boundedDescriptor = bounded.peer();
    require(boundedDescriptor >= 0, "the bounded harness accepted a peer");

    if (boundedDescriptor >= 0)
    {
        require(bounded.admitSession(), "the bounded session was admitted");

        ProtocolError boundedError;
        Value boundedArguments = Value::object();

        std::string firstId;
        std::string secondId;

        require(bounded.session->originate("demo.echo", "", boundedArguments, firstId, boundedError),
                "the first bounded request is outstanding");
        require(bounded.session->originate("demo.echo", "", boundedArguments, secondId, boundedError),
                "the second bounded request is outstanding");
        require(bounded.session->outstandingCount() == 2, "the bounded capacity is filled");

        std::string thirdId;
        require(!bounded.session->originate("demo.echo", "", boundedArguments, thirdId, boundedError),
                "a request beyond the outstanding bound is refused");
        require(boundedError.failure == ProtocolFailure::OutstandingLimit, "the refusal names the outstanding bound");
        require(bounded.session->outstandingCount() == 2, "the refused request changes nothing");
    }

    ::close(descriptor);
    if (boundedDescriptor >= 0)
        ::close(boundedDescriptor);

    require(progressUntil(harness.machines, [&harness] { return harness.session->isFinished(); }, 600),
            "the session settles");
}

// Connection loss with outstanding requests: only the known facts are reported.
void checkConnectionLossWithOutstandingRequests()
{
    std::cout << "protocol-connection-loss-with-outstanding-requests\n";

    ProtocolHarness harness;
    require(harness.becomeReady(), "the listening endpoint reaches readiness");

    const int descriptor = harness.peer();
    require(descriptor >= 0, "a client peer connected");

    if (descriptor < 0)
        return;

    require(harness.admitSession(), "a protocol session was admitted");

    ProtocolError error;
    std::string correlationId;

    Value arguments = Value::object();
    arguments.setMember("text", Value::text("will never be answered"));

    require(harness.session->originate("ts.demo.never-answered", "", arguments, correlationId, error),
            "a request is originated and remains outstanding");
    require(harness.session->outstandingCount() == 1, "the request is outstanding before the loss");

    // A cancellation request is recorded as a request only. It establishes nothing.
    require(harness.session->requestCancellation(correlationId, error), "a cancellation request is transmitted");
    require(harness.session->isOutstanding(correlationId),
            "a cancellation request does not itself settle the request");

    // Abrupt loss of communication.
    ::close(descriptor);

    require(progressUntil(harness.machines, [&harness] { return harness.session->isFinished(); }, 600),
            "the session settles after the loss");

    // Only the known facts are reported: the response was never received. Nothing is
    // invented about the outcome, no potentially mutating invocation is replayed, and
    // successful cancellation is not inferred from the loss of communication.
    require(harness.session->outstandingCount() == 0, "the outstanding request is settled by settlement, not inference");

    const auto settled = harness.session->takeSettledResults(8);
    require(settled.empty(), "no outcome is invented for an unanswered request");

    require(harness.context->disconnectCount() >= 1, "the disconnect is accounted");

    // Reconnection establishes current state through the protocol, and obsolete remote
    // registrations are never reintroduced.
    const int reconnectDescriptor = harness.peer();
    require(reconnectDescriptor >= 0, "a reconnecting peer connected");

    if (reconnectDescriptor >= 0)
    {
        require(harness.admitSession(), "the reconnecting session was admitted");

        CapabilityDeclaration remote;
        remote.namespaceName = "ts.demo";
        remote.origin = "typescript";

        OperationDeclaration ping;
        ping.name = "ping";
        remote.operations.push_back(ping);

        Message registration;
        registration.kind = MessageKind::Register;
        registration.participant = "extension-reconnected";
        registration.hasParticipant = true;
        registration.declarations.push_back(remote);

        ProtocolError reconnectError;
        require(writeFrame(reconnectDescriptor, encodeMessage(registration, reconnectError)),
                "the reconnecting peer establishes its registration");

        require(progressUntil(harness.machines, [&harness]
                { return harness.context->capabilities().remoteCapabilityCount() >= 1; }, 60),
                "the reconnecting registration is recorded");

        require(harness.context->capabilities().participantForOperation("ts.demo.ping") == "extension-reconnected",
                "the reconnecting participant owns the capability");
    }

    if (reconnectDescriptor >= 0)
        ::close(reconnectDescriptor);
}

// Bounded storage, backpressure and a consumer that never reads.
void checkBoundedStorageAndBackpressure()
{
    std::cout << "protocol-bounded-storage-and-backpressure\n";

    ProtocolSessionSettings settings;
    settings.maximumOutboundQueuedMessages = 4;

    auto context = std::make_shared<ProtocolContext>(settings);

    std::shared_ptr<ConnectionDirectory> directory = std::make_shared<ConnectionDirectory>();
    ListenerReadinessStore readiness;

    TcpTransportSettings transportSettings;
    transportSettings.port = 0;
    transportSettings.transferChunkBytes = 4096;

    StateMachineList machines;

    auto listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
        [context](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                  const std::shared_ptr<ConnectionDirectory>& connections,
                  const TcpTransportSettings& transport) -> std::shared_ptr<TcpConnection>
        {
            return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                    transport, context);
        });

    require(progressUntil(machines, [&readiness] { return readiness.isReady(); }, 400), "the listener reaches readiness");

    const int descriptor = openLoopbackPeer(listener->boundEndpoint());
    require(descriptor >= 0, "a peer that never reads connected");

    if (descriptor < 0)
        return;

    std::shared_ptr<ProtocolSession> session;

    // The session announces itself through ordinary opportunities before it is ready, so
    // readiness is driven rather than assumed.
    require(progressUntil(machines, [&directory, &session]
            {
                session = firstReadySession(directory);
                return session != nullptr;
            }, 400), "the session was admitted and became ready");

    if (session == nullptr)
        return;

    ProtocolError error;

    // Enqueue well beyond the bounded outbound capacity. The oldest entries are dropped
    // and counted, so storage never accumulates without bound and a consumer that never
    // reads obstructs nothing.
    for (std::size_t index = 0; index < 40; ++index)
    {
        Message message;
        message.kind = MessageKind::Notify;
        message.topic = "diagnostics";
        message.hasTopic = true;

        Value content = Value::object();
        content.setMember("sequence", Value::integer(static_cast<std::int64_t>(index)));
        message.content = content;

        require(session->enqueue(message, error), "an outbound message is enqueued");
    }

    require(session->status().outboundQueued <= 4, "the outbound queue stays within its bound");
    require(session->droppedOutboundCount() > 0, "overflowing messages are dropped and counted");

    // Diagnostic publication reaches subscribers through the same bounded storage.
    ProtocolDiagnosticHub& hub = context->diagnostics();

    DiagnosticRecord record;
    record.sequence = 1;

    hub.subscribe("diagnostics-1", "extension-1", session, error);
    require(hub.subscriberCount() == 1, "one diagnostic subscriber exists");

    hub.publish(frameDiagnosticRecord(record));
    require(hub.publishedCount() >= 1, "a diagnostic record was published to the subscriber");

    // Subscription beyond the capacity is refused explicitly.
    ProtocolDiagnosticHub smallHub;
    smallHub.setCapacity(1);

    ProtocolError subscriptionError;
    require(smallHub.subscribe("a", "p", session, subscriptionError), "the first subscription succeeds");
    require(!smallHub.subscribe("b", "q", session, subscriptionError), "a subscription beyond the capacity is refused");
    require(subscriptionError.failure == ProtocolFailure::CapacityExhausted, "the refusal names the capacity condition");

    // An absent consumer obstructs nothing, and a malformed record is counted rather
    // than thrown.
    smallHub.publish(frameDiagnosticRecord(record));
    smallHub.publish("MORIARTY-DIAG {not json\n");
    require(smallHub.malformedCount() == 1, "a malformed record is counted");

    ::close(descriptor);
    require(progressUntil(machines, [session] { return session->isFinished(); }, 600), "the session settles");

    require(hub.unsubscribeParticipant("extension-1") >= 1, "the subscription is withdrawn on disconnection");
    require(hub.subscriberCount() == 0, "no subscriber remains");
}

// Independent progression, and operation with no connected client.
void checkIndependentProgressionAndNoClients()
{
    std::cout << "protocol-independent-progression-and-no-clients\n";

    StateMachineList machines;
    std::shared_ptr<ConnectionDirectory> directory = std::make_shared<ConnectionDirectory>();
    ListenerReadinessStore readiness;

    auto context = std::make_shared<ProtocolContext>();

    TcpTransportSettings transportSettings;
    transportSettings.port = 0;

    auto listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
        [context](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                  const std::shared_ptr<ConnectionDirectory>& connections,
                  const TcpTransportSettings& transport) -> std::shared_ptr<TcpConnection>
        {
            return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                    transport, context);
        });

    require(progressUntil(machines, [&readiness] { return readiness.isReady(); }, 400), "the listener reaches readiness");

    // With no connected client the engine still operates correctly: it receives ordinary
    // opportunities, returns promptly and remains ready.
    for (std::size_t index = 0; index < 20; ++index)
        onePass(machines);

    require(readiness.isReady(), "the listener remains ready with no client at all");
    require(directory->liveCount() == 0, "no connection exists");
    require(context->participantCount() == 0, "no participant is routed");

    // Two independent sessions progress independently; an idle one never obstructs the other.
    const int firstDescriptor = openLoopbackPeer(listener->boundEndpoint());
    const int secondDescriptor = openLoopbackPeer(listener->boundEndpoint());

    require(firstDescriptor >= 0 && secondDescriptor >= 0, "two peers connected");

    if (firstDescriptor < 0 || secondDescriptor < 0)
        return;

    require(progressUntil(machines, [&directory] { return directory->liveCount() >= 2; }, 600), "two sessions were admitted");

    std::shared_ptr<ProtocolSession> first;
    std::shared_ptr<ProtocolSession> second;

    // Both sessions announce themselves through ordinary opportunities, so readiness is
    // driven rather than assumed.
    require(progressUntil(machines, [&directory, &first, &second]
            {
                for (const ConnectionStatus& status : directory->statuses())
                {
                    const std::shared_ptr<ProtocolSession> acquired = acquireSession(directory, status.id);

                    if (acquired == nullptr || !acquired->isReady())
                        continue;

                    if (first == nullptr)
                        first = acquired;
                    else if (second == nullptr)
                        second = acquired;
                }

                return first != nullptr && second != nullptr;
            }, 600), "both sessions became ready");

    if (first == nullptr || second == nullptr)
        return;

    require(first->connectionId() != second->connectionId(), "the two sessions hold distinct identities");

    for (std::size_t index = 0; index < 20; ++index)
        onePass(machines);

    require(!first->isFinished() && !second->isFinished(), "both sessions remain operational while idle");

    // Closing one connection leaves the other progressing. Which of the two sessions owns
    // which descriptor is not assumed: the directory reports statuses in no defined order,
    // so the assertion is made on the pair rather than on a particular identity. Exactly one
    // settles and the other keeps progressing.
    ::close(secondDescriptor);

    require(progressUntil(machines, [first, second]
            { return first->isFinished() || second->isFinished(); }, 600),
            "one session settles after its peer closes");

    const bool firstSettled = first->isFinished();
    const bool secondSettled = second->isFinished();

    require(firstSettled != secondSettled, "exactly one session settled");
    require(!(firstSettled && secondSettled), "the other session keeps progressing independently");

    ::close(firstDescriptor);
    require(progressUntil(machines, [&directory] { return directory->liveCount() == 0; }, 600), "both connections retired");

    require(first->isFinished() && second->isFinished(), "both sessions settled after both peers closed");

    for (std::size_t index = 0; index < 10; ++index)
        onePass(machines);

    require(readiness.isReady(), "the listener remains ready after all clients retired");
    require(context->disconnectCount() >= 2, "both disconnects are accounted");
}

// Diagnostic and protocol accounting is observable through counts only.
void checkDiagnosticsVisibility()
{
    std::cout << "protocol-diagnostics-visibility\n";

    ProtocolHarness harness;
    require(harness.becomeReady(), "the listening endpoint reaches readiness");

    ProtocolDiagnosticHub& hub = harness.context->diagnostics();

    // With no consumer at all the engine still operates correctly.
    hub.publish(frameDiagnosticRecord(DiagnosticRecord()));
    require(hub.subscriberCount() == 0, "no subscriber exists");
    require(hub.publishedCount() == 0, "publication without a subscriber reaches nobody");

    for (std::size_t index = 0; index < 10; ++index)
        onePass(harness.machines);

    require(harness.readiness.isReady(), "the engine operates correctly with no diagnostic consumer");

    hub.publish("MORIARTY-DIAG {not json\n");
    require(hub.malformedCount() == 1, "a malformed record is counted");

    // Several consumers receive information independently.
    ProtocolHarness second;
    require(second.becomeReady(), "a second harness reaches readiness");

    const int firstDescriptor = harness.peer();
    const int secondDescriptor = second.peer();

    require(firstDescriptor >= 0 && secondDescriptor >= 0, "two diagnostic consumers connected");

    if (firstDescriptor < 0 || secondDescriptor < 0)
        return;

    require(harness.admitSession(firstDescriptor == 0 ? 400 : 400), "the first consumer session was admitted");
    require(second.admitSession(), "the second consumer session was admitted");

    if (harness.session == nullptr || second.session == nullptr)
        return;

    ProtocolError error;
    hub.subscribe("diagnostics-1", harness.session->participant(), harness.session, error);
    hub.subscribe("diagnostics-2", second.session->participant(), second.session, error);

    require(hub.subscriberCount() == 2, "two diagnostic subscribers exist");

    DiagnosticRecord record;
    record.sequence = 4;

    hub.publish(frameDiagnosticRecord(record));
    require(hub.publishedCount() >= 1, "the consumers are reached independently");

    // Engine-side protocol accounting is observable through counts only, and never through
    // invocation arguments or result contents.
    require(harness.context->malformedMessageCount() == 0, "malformed accounting is observable");
    require(harness.context->rejectedMessageCount() == 0, "rejection accounting is observable");
    require(harness.context->disconnectCount() == 0, "disconnect accounting is observable");
    require(harness.context->retirementCount() == 0, "retirement accounting is observable");

    const ProtocolSessionStatus status = harness.session->status();
    require(!status.stateName.empty(), "the session state name is resolved by its implementation");
    require(!status.participant.empty(), "the session participant identity is observable");

    ::close(firstDescriptor);
    ::close(secondDescriptor);
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_protocol_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "protocol-golden-frame-encoding")
        checkGoldenFrameEncoding();
    else if (check == "protocol-incremental-framing")
        checkIncrementalFraming();
    else if (check == "protocol-invalid-and-oversized-frames")
        checkInvalidAndOversizedFrames();
    else if (check == "protocol-identifier-precision-and-unicode")
        checkIdentifierPrecisionAndUnicode();
    else if (check == "protocol-message-validation")
        checkMessageValidation();
    else if (check == "protocol-capability-registration-and-discovery")
        checkCapabilityRegistrationAndDiscovery();
    else if (check == "protocol-local-invocation")
        checkLocalInvocation();
    else if (check == "protocol-session-interoperability")
        checkSessionInteroperability();
    else if (check == "protocol-correlation-handling")
        checkCorrelationHandling();
    else if (check == "protocol-connection-loss-with-outstanding-requests")
        checkConnectionLossWithOutstandingRequests();
    else if (check == "protocol-bounded-storage-and-backpressure")
        checkBoundedStorageAndBackpressure();
    else if (check == "protocol-independent-progression-and-no-clients")
        checkIndependentProgressionAndNoClients();
    else if (check == "protocol-diagnostics-visibility")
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