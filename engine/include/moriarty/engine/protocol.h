#ifndef MORIARTY_ENGINE_PROTOCOL_H
#define MORIARTY_ENGINE_PROTOCOL_H

//
// Universal communication protocol for the Moriarty native engine (Assignment 7).
//
// This header is the shared authority for both the C++ and TypeScript
// implementations. Its prose and engine/protocol/README.md describe the same
// contract, and the shared golden vectors under engine/protocol/fixtures prove
// that both languages interpret identical bytes identically.
//
// Explicit architectural separation, maintained here and nowhere conflated:
//
//   1. Transport      -- TCP (Assignment 6). Bytes only.
//   2. Framing        -- length-prefixed frames with version and encoding tags.
//   3. Codec          -- JSON is the initial representation; this boundary is
//                         the only place that names JSON.
//   4. Logical semantics -- the Message contract below, which knows no encoding.
//   5. Capabilities   -- registration, discovery and invocation.
//   6. Model languages -- adapters over the capability contract. Not implemented
//                         here; they belong to the inference subsystem.
//   7. Implementations -- ordinary capability handlers, in any language.
//
// TCP is one transport. JSON is one message representation. Conventional JSON
// function calling is one model-facing invocation interface, and Moriarty
// hierarchical invocation is another. Neither defines the capability
// implementation, and JSON-RPC is not the internal architectural authority.
//
// Deliberately absent: negotiation machinery, speculative message types,
// authentication platforms, TLS, and any scheduler or centralized execution
// controller. Only the minimum coherent protocol the demonstrated requirements
// need is defined.
//

#include <cstddef>
#include <cstdint>
#include <deque>
#include <string>
#include <string_view>
#include <vector>

#include "moriarty/engine/json.h"

namespace moriarty::engine::protocol
{

// ---------------------------------------------------------------------------
// Protocol identification and limits.
// ---------------------------------------------------------------------------

// The protocol version. It occupies exactly one defined location: the first byte
// after the length field. It is not repeated inside any message payload.
constexpr std::uint8_t protocolVersion = 1;

// Encoding identifiers. One byte, immediately after the version byte.
//   0 is never a valid encoding and is reported as unsupported.
//   1 is UTF-8 JSON, the initial and only implemented encoding.
//   2 through 254 are reserved for future encodings and are reported as
//   unsupported rather than guessed.
//   255 is never valid.
constexpr std::uint8_t encodingNone = 0;
constexpr std::uint8_t encodingJson = 1;
constexpr std::uint8_t reservedEncodingStart = 2;
constexpr std::uint8_t reservedEncodingEnd = 254;

// The fixed-width length field, in network byte order.
constexpr std::size_t headerBytes = 4;

// Explicit maximum frame size, in bytes. This is the whole frame: the length
// field is not counted inside it. Memory is never allocated from an untrusted
// length before the bound is checked.
constexpr std::size_t defaultMaximumFrameBytes = 4u * 1024u * 1024u;
constexpr std::size_t minimumMaximumFrameBytes = 64;
constexpr std::size_t maximumMaximumFrameBytes = 64u * 1024u * 1024u;

// The largest integer a JavaScript number represents exactly. Values outside it
// are refused rather than silently rounded, because a native 64-bit identifier
// must survive communication without precision loss. Protocol identifiers are
// therefore strings; only integers inside this range are carried as numbers.
constexpr std::int64_t exactIntegerLimit = 9007199254740955LL;

// Bounded storage defaults. Every one of these is an explicit resource boundary,
// and exceeding one is reported rather than accommodated.
constexpr std::size_t defaultMaximumInboundQueuedMessages = 256;
constexpr std::size_t defaultMaximumOutboundQueuedMessages = 256;
constexpr std::size_t defaultMaximumOutstandingRequests = 256;
constexpr std::size_t defaultMaximumRegisteredCapabilities = 1024;
constexpr std::size_t defaultMaximumActiveStreams = 64;
constexpr std::size_t defaultMaximumDispatchBatch = 16;

// ---------------------------------------------------------------------------
// Explicit protocol failure reporting.
// ---------------------------------------------------------------------------

// Why a frame or message was refused. The code is stable and shared between the
// two implementations, so a participant reports the same cause for the same
// condition. It never carries payload contents.
enum class ProtocolFailure
{
    // Nothing failed.
    None,

    // The frame length exceeds the configured bound. Nothing was allocated.
    FrameTooLarge,

    // The length field is inconsistent or unreadable.
    InvalidLength,

    // The version byte is not a supported protocol version.
    VersionUnsupported,

    // The encoding byte is not a supported message encoding.
    EncodingUnsupported,

    // The payload is not well-formed for its encoding.
    MalformedMessage,

    // The message is structurally valid but not acceptable as this kind.
    InvalidMessage,

    // The sender or an operation is not recognized.
    UnknownOperation,

    // An argument is missing, mistyped or out of range.
    InvalidArgument,

    // A correlation identity is duplicated on the connection.
    DuplicateCorrelation,

    // The bounded outstanding-request capacity is exhausted.
    OutstandingLimit,

    // A bounded registration, stream or queue capacity is exhausted.
    CapacityExhausted,

    // An integer value cannot survive exact representation.
    IntegerPrecision,
    // The operation was cancelled.
    Cancelled,

    // The requested thing does not exist where the operation was performed. It is a real
    // operating-system result of a capability execution, not a refusal of the request,
    // so it is reported distinctly rather than folded into an internal condition.
    NotFound,

    // The peer or its participant is gone.
    ParticipantGone,

    // An internal condition prevented the operation.
    Internal
};

struct ProtocolError
{
    ProtocolFailure failure = ProtocolFailure::None;
    std::string message;

    bool isNone() const;

    // Whether the operation was actually executed. A refusal before execution is
    // not evidence that nothing happened remotely, and a loss of communication is
    // not evidence either. This field states only what is known here.
    bool executed = false;

    // Whether retrying is meaningful at all.
    bool retryable = false;

    std::string code() const;
    std::string describe() const;
};

// ---------------------------------------------------------------------------
// Framing.
// ---------------------------------------------------------------------------
//
// Chosen frame layout, stated explicitly:
//
//   bytes 0..3   payload-region length, unsigned 32-bit, network byte order
//   byte  4      protocol version
//   byte  5      encoding identifier
//   bytes 6..    encoded message payload
//
// The length field counts everything after it: the version byte, the encoding
// byte and the payload. So the whole frame is headerBytes + length bytes, and
// the payload is length - 2 bytes. The version and the encoding identifier are
// each present exactly once per frame, at a fixed defined location, and are not
// duplicated inside the payload.
//
// Binary payload bytes are preserved exactly. Received bytes are never
// interpreted by this layer; it measures and segments them and nothing else.
//
struct Frame
{
    std::uint8_t version = 0;
    std::uint8_t encoding = 0;

    // The encoded payload, without the header and without the two tag bytes.
    std::string payload;
};

// The outcome of one incremental decode attempt.
enum class FrameDecodeStatus
{
    // A complete frame was produced.
    Complete,

    // Not enough bytes yet. Nothing is lost; feed more and try again.
    NeedMore,

    // The frame cannot be accepted. The stream's framing integrity is lost.
    Rejected
};

//
// Incremental frame decoder over arbitrary TCP reads.
//
// It handles partial headers, partial payloads, several frames arriving together
// and frames split across any read boundary. It never assumes one receive
// contains exactly one message.
//
// Memory is bounded: bytes are appended only while the declared length is within
// the configured maximum, and a declared length beyond that bound is rejected
// before any allocation happens.
//
// Framing integrity is explicit. A rejected frame does not resume framing at the
// next byte. Once rejected, framingLost() is true and no further frame is
// produced, because continuing would mean silently discarding arbitrary bytes of
// a stream whose integrity is gone. The owning connection settles instead.
//
class FrameDecoder
{
public:
    explicit FrameDecoder(std::size_t maximumFrameBytes = defaultMaximumFrameBytes);

    // Append received bytes. Bounded by the configured maximum.
    void feed(const char* bytes, std::size_t length);

    // Decode the next complete frame, or report what is needed.
    FrameDecodeStatus takeFrame(Frame& output, ProtocolError& error);

    // True once a frame was rejected, so no further frame can be produced.
    bool framingLost() const;

    std::size_t bufferedBytes() const;
    std::size_t decodedCount() const;
    std::size_t rejectedCount() const;

    // True when the declared length is within the bound, so nothing was allocated
    // from an untrusted value. Exposed for verification.
    static bool lengthWithinBound(std::size_t length, std::size_t maximumFrameBytes);

    // The whole frame size for a given payload region length.
    static std::size_t framedSize(std::size_t regionLength);

private:
    // The configured bound. Nothing is allocated from an untrusted length beyond it.
    std::size_t maximumFrameBytes_;

    // Buffered bytes awaiting a complete frame. Bounded by the configured maximum.
    std::vector<char> buffer_;

    // True once framing integrity was lost, so no further frame is produced.
    bool framingLost_ = false;

    std::size_t decodedCount_ = 0;
    std::size_t rejectedCount_ = 0;
};

//
// Incremental frame encoder.
//
// Produces the same layout the decoder consumes, so the two implementations agree
// byte for byte. An oversized payload is refused explicitly rather than emitted.
//
class FrameEncoder
{
public:
    explicit FrameEncoder(std::size_t maximumFrameBytes = defaultMaximumFrameBytes);

    // Encode one payload as one complete frame. Reports an oversized payload.
    bool encode(const std::string& payload, std::string& frame, ProtocolError& error);

    std::size_t maximumFrameBytes() const;

private:
    std::size_t maximumFrameBytes_;
};

// ---------------------------------------------------------------------------
// Codec-independent value tree.
// ---------------------------------------------------------------------------
//
// Argument, result and notification contents are carried by this value tree, not
// by any codec's type. The JSON boundary converts between them, so the logical
// message contract names no JSON type and a future encoding supplies its own
// equivalent without changing consumers. This is a value representation, not a
// second parser: parsing happens exactly once, inside the JSON boundary.
//
class Value
{
public:
    enum class Kind
    {
        Null,
        Boolean,
        Integer,
        Double,
        String,
        Array,
        Object
    };

    Value() = default;

    static Value null();
    static Value boolean(bool value);
    static Value integer(std::int64_t value);
    static Value number(double value);
    static Value text(std::string value);
    static Value array(std::vector<Value> values);
    static Value object();

    Kind kind() const;

    bool isNull() const;
    bool isBoolean() const;
    bool isInteger() const;
    bool isNumber() const;
    bool isString() const;
    bool isArray() const;
    bool isObject() const;

    bool asBoolean(bool& output) const;
    bool asInteger(std::int64_t& output) const;
    bool asNumber(double& output) const;
    bool asString(std::string& output) const;

    bool hasKey(std::string_view key) const;
    const Value* member(std::string_view key) const;
    const std::vector<std::string>& keys() const;

    std::size_t size() const;
    const Value* element(std::size_t index) const;
    const std::vector<Value>& elements() const;

    // Mutation used while assembling messages.
    void setMember(std::string_view key, Value value);
    void push(Value value);

    // Compact rendering used only by the JSON codec boundary.
    std::string serialize() const;

private:
    Kind kind_ = Kind::Null;
    bool boolean_ = false;
    std::int64_t integer_ = 0;
    double number_ = 0.0;
    std::string text_;
    std::vector<Value> elements_;
    std::vector<std::string> keys_;
};

// ---------------------------------------------------------------------------
// The logical message contract.
// ---------------------------------------------------------------------------
//
// One envelope, discriminated by kind. There is no distinct message type per
// subsystem: registration, discovery, invocation, response, notification,
// streaming and cancellation are all members of this one vocabulary.
//
enum class MessageKind
{
    // Unknown or unreadable. Never produced by a successful parse.
    Unknown = 0,

    // A participant announces its identity and readiness.
    Hello,

    // A participant declares the capabilities it now provides.
    Register,

    // A participant retires capabilities it no longer provides. An empty operation
    // retires every capability that participant registered.
    Unregister,

    // A participant requests the catalog of capabilities the peer provides.
    Discover,

    // The catalog responding to a Discover request.
    Catalog,

    // Request one exposed operation.
    Invoke,

    // The correlated terminal response to an Invoke request.
    Result,

    // Indicate an occurrence. It creates no reply obligation, so it is not an
    // invocation unless this contract says otherwise, which it does not.
    Notify,

    // Incremental information associated with an operation or a subscription.
    Stream,

    // Request cancellation. It does not establish that cancellation succeeded.
    Cancel
};

std::string describeKind(MessageKind kind);
bool parseKind(std::string_view name, MessageKind& output);

// Which phases of a stream exist, and which of them are terminal.
enum class StreamPhase
{
    Unknown = 0,

    // The stream begins.
    Begin,

    // One increment of information.
    Chunk,

    // The stream completed successfully. Terminal.
    End,

    // The stream failed. Terminal.
    Fail
};

std::string describePhase(StreamPhase phase);
bool parsePhase(std::string_view name, StreamPhase& output);
bool isTerminalPhase(StreamPhase phase);

// ---------------------------------------------------------------------------
// Capability declaration representation.
// ---------------------------------------------------------------------------
//
// One registration is sufficient for every supported invocation interface.
// A declaration carries enough semantic information for a model-facing adapter
// to present the capability, and enough receiver information for hierarchical
// invocation, without flattening a hierarchy into a JSON function name.
//
// Ordinary function-like tools, hierarchical namespaces, resources and receivers,
// receiver-dependent operations, chained logical operations, local capabilities,
// remotely registered capabilities, bridged TypeScript capabilities and MCP
// capabilities are all describable here. A simple capability need not implement
// resource semantics: `resources` is empty for it.
//
// The concepts are reused from the existing Moriarty hierarchical registry:
// namespace, resource, selector, operation, parameter type, required/optional,
// default and result contract. The implementation is not reproduced.

struct ParameterDeclaration
{
    std::string name;
    std::string type;
    std::string description;

    // Whether the parameter must be supplied. Distinguishing required from
    // optional is part of the contract, not a convention.
    bool required = true;

    // A registered default, present only when one is defined.
    bool hasDefault = false;
    Value defaultValue;

    // Receiver requirements where applicable.
    bool requiresReceiver = false;
};

struct OperationDeclaration
{
    std::string name;
    std::string description;
    std::string resultType;

    std::vector<ParameterDeclaration> parameters;

    // Whether this operation produces streamed information rather than one
    // immediate result. Relevant execution characteristic.
    bool streamed = false;

    // Whether the operation is receiver-dependent.
    bool receiverDependent = false;
};

struct ResourceDeclaration
{
    std::string name;
    std::string description;

    // The parameter that discriminates a receiver instance.
    std::string selectorParameter;

    std::vector<OperationDeclaration> operations;
};

struct CapabilityDeclaration
{
    // Stable capability identity: the namespace. Hierarchical, not a flat name.
    std::string namespaceName;
    std::string description;

    std::vector<OperationDeclaration> operations;
    std::vector<ResourceDeclaration> resources;

    // Where the capability is implemented and how it was registered. Reporting
    // information only; it is not part of the functional contract.
    std::string origin;

    // Mission 11.8 capability precedence. True when this capability explicitly
    // requires a project-bound participant implementation rather than a native
    // engine-wide implementation. The distinction belongs to capability
    // registration and routing, never to the model: the model neither selects a
    // participant nor supplies a participant identifier. Absent on the wire when
    // false, so an existing declaration is unchanged.
    bool participantRequired = false;
};

//
// One logical message.
//
// Fields present in the wire form depend on the kind. Absent and explicitly null
// are distinguished: `hasReceiver`, `hasError` and the optional flags record
// whether a field was actually transmitted, so a consumer never infers presence
// from a default value.
//
struct Message
{
    MessageKind kind = MessageKind::Unknown;

    // Correlation identity. Opaque string, unique within the sending
    // participant's scope on the connection. Absent for Notify.
    std::string id;
    bool hasId = false;

    // The originating participant. Set by Hello, and echoed by responses.
    std::string participant;
    bool hasParticipant = false;

    // Mission 11.8 participant scope declaration. The canonical workspace root
    // this participant declares when it connects, carried by Hello and Register.
    // The engine resolves it against the established project registry; absence
    // stays absence and is never inferred from connection order, the listening
    // port, the process working directory or the display name. Absent on the
    // wire when the participant declares no workspace.
    std::string workspace;
    bool hasWorkspace = false;

    // Dotted hierarchical operation address, e.g. "demo.echo" or
    // "demo.session.read". Preserves namespace and operation identity without
    // flattening a hierarchy into a function name.
    std::string operation;
    bool hasOperation = false;

    // Receiver discriminator for a receiver-dependent operation. Distinguishing
    // an absent receiver from an explicitly empty one matters for resources.
    std::string receiver;
    bool hasReceiver = false;

    // Topic for a Notify or a subscription stream.
    std::string topic;
    bool hasTopic = false;

    // Stream identity and phase.
    std::string streamId;
    bool hasStreamId = false;
    StreamPhase phase = StreamPhase::Unknown;

    // Terminal response settlement.
    bool hasSettlement = false;
    bool succeeded = false;

    // Declared result representation of a successful response or declaration.
    std::string resultType;

    // Structured failure. Present only when hasError is true.
    ProtocolError error;
    bool hasError = false;

    // Variable content: invocation arguments, result data, notification data and
    // stream chunk data. Empty when the kind carries no content.
    Value content;

    // Capability declarations carried by Register and Catalog.
    std::vector<CapabilityDeclaration> declarations;
};

// ---------------------------------------------------------------------------
// The codec boundary.
// ---------------------------------------------------------------------------
//
// This is the only place in the protocol that names JSON. Encoding serializes one
// logical message; decoding parses one payload and produces one logical message.
// The Assignment 3.1 JSON processing boundary supplies the parser and the common
// string escaping, so no second parser exists. A future encoding implements these
// same two functions and no consumer of the logical contract changes.
//
// Cross-language rules the two implementations must apply consistently:
//
//   Strings and Unicode   UTF-8 text, preserved byte for byte, never repaired
//                         silently at this boundary.
//   Booleans              JSON true and false, never 0, 1 or an empty string.
//   Null values           JSON null, and explicitly distinguishable from an
//                         absent field through the has* flags above.
//   Numeric values        JSON numbers. An integer outside the exact-integer
//                         range is refused with IntegerPrecision rather than
//                         rounded, so a native 64-bit identifier never loses
//                         precision in a JavaScript consumer.
//   Arrays and objects    JSON arrays and objects, order preserved.
//   Identifiers           always strings on the wire, never numbers.
//   Missing versus null   an absent field is absent; an explicitly null field is
//                         null. The distinction is recorded, not inferred.
//   Invalid or unsupported an unreadable payload is MalformedMessage and an
//                         acceptable-but-unusable message is InvalidMessage.
//                         Neither is coerced into something usable.

// Serialize one logical message as one compact payload. Reports an oversized
// payload explicitly rather than emitting it.
std::string encodeMessage(const Message& message, ProtocolError& error);

// Decode one payload into one logical message. Never produces a partially valid
// message that a consumer could mistake for a usable one.
bool decodeMessage(std::string_view payload, Message& output, ProtocolError& error);

// Validate one logical message independently of any encoding, so argument
// checking and authorization are shared rather than duplicated per invocation
// language.
bool validateMessage(const Message& message, ProtocolError& error);

// Convert one JSON boundary value into the codec-independent tree. The parser's
// own types never appear above this boundary.
Value valueFromJson(const json::Node& node);

// Whether an integer can be represented exactly by a JavaScript consumer.
bool integerIsExactlyRepresentable(std::int64_t value);

}

#endif // MORIARTY_ENGINE_PROTOCOL_H