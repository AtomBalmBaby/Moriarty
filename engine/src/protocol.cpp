//
// Universal communication protocol implementation for the Moriarty native engine.
//
// Framing, the codec boundary and the logical message contract. Nothing here
// performs capability execution, schedules work or owns a connection: those
// belong to the protocol session layer, which consumes what this file produces.
//
// The JSON processing boundary of Assignment 3.1 supplies the parser and the
// common string escaping, so exactly one escaping implementation and one parser
// exist in the engine.
//

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <sstream>
#include <iomanip>

#include "moriarty/engine/protocol.h"

namespace moriarty::engine::protocol
{

// ---------------------------------------------------------------------------
// ProtocolError
// ---------------------------------------------------------------------------

bool ProtocolError::isNone() const
{
    return failure == ProtocolFailure::None;
}

std::string ProtocolError::code() const
{
    switch (failure)
    {
        case ProtocolFailure::None:
        {
            return "NONE";
        }

        break;

        case ProtocolFailure::FrameTooLarge:
        {
            return "FRAME_TOO_LARGE";
        }

        break;

        case ProtocolFailure::InvalidLength:
        {
            return "INVALID_LENGTH";
        }

        break;

        case ProtocolFailure::VersionUnsupported:
        {
            return "VERSION_UNSUPPORTED";
        }

        break;

        case ProtocolFailure::EncodingUnsupported:
        {
            return "ENCODING_UNSUPPORTED";
        }

        break;

        case ProtocolFailure::MalformedMessage:
        {
            return "MALFORMED_MESSAGE";
        }

        break;

        case ProtocolFailure::InvalidMessage:
        {
            return "INVALID_MESSAGE";
        }

        break;

        case ProtocolFailure::UnknownOperation:
        {
            return "UNKNOWN_OPERATION";
        }

        break;

        case ProtocolFailure::InvalidArgument:
        {
            return "INVALID_ARGUMENT";
        }

        break;

        case ProtocolFailure::DuplicateCorrelation:
        {
            return "DUPLICATE_CORRELATION";
        }

        break;

        case ProtocolFailure::OutstandingLimit:
        {
            return "OUTSTANDING_LIMIT";
        }

        break;

        case ProtocolFailure::CapacityExhausted:
        {
            return "CAPACITY_EXHAUSTED";
        }

        break;

        case ProtocolFailure::IntegerPrecision:
        {
            return "INTEGER_PRECISION";
        }

        break;

        case ProtocolFailure::Cancelled:
        {
            return "CANCELLED";
        }

        break;

        case ProtocolFailure::NotFound:
        {
            return "NOT_FOUND";
        }

        break;

        case ProtocolFailure::ParticipantGone:
        {
            return "PARTICIPANT_GONE";
        }

        break;

        case ProtocolFailure::Internal:
        {
            return "INTERNAL";
        }

        break;

        default:
        {
            return "INTERNAL";
        }

        break;
    }
}

std::string ProtocolError::describe() const
{
    if (isNone())
        return "no error";

    std::string description = code();

    if (!message.empty())
        description += ": " + message;

    return description;
}

// ---------------------------------------------------------------------------
// Value
// ---------------------------------------------------------------------------

Value Value::null()
{
    Value value;
    value.kind_ = Kind::Null;
    return value;
}

Value Value::boolean(bool value)
{
    Value result;
    result.kind_ = Kind::Boolean;
    result.boolean_ = value;
    return result;
}

Value Value::integer(std::int64_t value)
{
    Value result;
    result.kind_ = Kind::Integer;
    result.integer_ = value;
    return result;
}

Value Value::number(double value)
{
    Value result;
    result.kind_ = Kind::Double;
    result.number_ = value;
    return result;
}

Value Value::text(std::string value)
{
    Value result;
    result.kind_ = Kind::String;
    result.text_ = std::move(value);
    return result;
}

Value Value::array(std::vector<Value> values)
{
    Value result;
    result.kind_ = Kind::Array;
    result.elements_ = std::move(values);
    return result;
}

Value Value::object()
{
    Value result;
    result.kind_ = Kind::Object;
    return result;
}

Value::Kind Value::kind() const
{
    return kind_;
}

bool Value::isNull() const
{
    return kind_ == Kind::Null;
}

bool Value::isBoolean() const
{
    return kind_ == Kind::Boolean;
}

bool Value::isInteger() const
{
    return kind_ == Kind::Integer;
}

bool Value::isNumber() const
{
    return kind_ == Kind::Integer || kind_ == Kind::Double;
}

bool Value::isString() const
{
    return kind_ == Kind::String;
}

bool Value::isArray() const
{
    return kind_ == Kind::Array;
}

bool Value::isObject() const
{
    return kind_ == Kind::Object;
}

bool Value::asBoolean(bool& output) const
{
    if (kind_ != Kind::Boolean)
        return false;

    output = boolean_;
    return true;
}

bool Value::asInteger(std::int64_t& output) const
{
    if (kind_ != Kind::Integer)
        return false;

    output = integer_;
    return true;
}

bool Value::asNumber(double& output) const
{
    if (kind_ == Kind::Integer)
    {
        output = static_cast<double>(integer_);
        return true;
    }

    if (kind_ != Kind::Double)
        return false;

    output = number_;
    return true;
}

bool Value::asString(std::string& output) const
{
    if (kind_ != Kind::String)
        return false;

    output = text_;
    return true;
}

bool Value::hasKey(std::string_view key) const
{
    if (kind_ != Kind::Object)
        return false;

    for (const std::string& existing : keys_)
        if (existing == key)
            return true;

    return false;
}

const Value* Value::member(std::string_view key) const
{
    if (kind_ != Kind::Object)
        return nullptr;

    for (std::size_t index = 0; index < keys_.size(); ++index)
        if (keys_[index] == key)
            return &elements_[index];

    return nullptr;
}

const std::vector<std::string>& Value::keys() const
{
    return keys_;
}

std::size_t Value::size() const
{
    if (kind_ == Kind::Object || kind_ == Kind::Array)
        return elements_.size();

    return 0;
}

const Value* Value::element(std::size_t index) const
{
    if (kind_ != Kind::Array && kind_ != Kind::Object)
        return nullptr;

    if (index >= elements_.size())
        return nullptr;

    return &elements_[index];
}

const std::vector<Value>& Value::elements() const
{
    return elements_;
}

void Value::setMember(std::string_view key, Value value)
{
    kind_ = Kind::Object;

    for (std::size_t index = 0; index < keys_.size(); ++index)
    {
        if (keys_[index] == key)
        {
            elements_[index] = std::move(value);
            return;
        }
    }

    keys_.emplace_back(key);
    elements_.push_back(std::move(value));
}

void Value::push(Value value)
{
    if (kind_ == Kind::Null)
        kind_ = Kind::Array;

    elements_.push_back(std::move(value));
}

std::string Value::serialize() const
{
    switch (kind_)
    {
        case Kind::Null:
        {
            return "null";
        }

        case Kind::Boolean:
        {
            return boolean_ ? "true" : "false";
        }

        case Kind::Integer:
        {
            return std::to_string(integer_);
        }

        case Kind::Double:
        {
            std::ostringstream out;
            out << std::setprecision(17) << number_;
            return out.str();
        }

        case Kind::String:
        {
            return "\"" + escapeJsonString(text_) + "\"";
        }

        case Kind::Array:
        {
            std::ostringstream out;
            out << '[';

            for (std::size_t index = 0; index < elements_.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                out << elements_[index].serialize();
            }

            out << ']';
            return out.str();
        }

        case Kind::Object:
        {
            std::ostringstream out;
            out << '{';

            for (std::size_t index = 0; index < elements_.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                out << '"' << escapeJsonString(keys_[index]) << "\":" << elements_[index].serialize();
            }

            out << '}';
            return out.str();
        }

        default:
        {
            return "null";
        }

        break;
    }
}

bool integerIsExactlyRepresentable(std::int64_t value)
{
    return value >= -exactIntegerLimit && value <= exactIntegerLimit;
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

bool FrameDecoder::lengthWithinBound(std::size_t length, std::size_t maximumFrameBytes)
{
    // The length field counts the version byte, the encoding byte and the payload,
    // so the whole frame is headerBytes + length. That total must stay within the
    // configured maximum.
    if (length > maximumFrameBytes)
        return false;

    return headerBytes + length <= maximumFrameBytes;
}

std::size_t FrameDecoder::framedSize(std::size_t regionLength)
{
    return headerBytes + regionLength;
}

FrameDecoder::FrameDecoder(std::size_t maximumFrameBytes)
    : maximumFrameBytes_(maximumFrameBytes)
{
}

void FrameDecoder::feed(const char* bytes, std::size_t length)
{
    if (bytes == nullptr || length == 0)
        return;

    // Once framing integrity is lost, no further byte is appended. Continuing would
    // mean silently discarding arbitrary bytes of a stream that can no longer be
    // segmented, so the connection settles instead.
    if (framingLost_)
        return;

    if (buffer_.size() + length > maximumFrameBytes_)
    {
        // The untrusted length already exceeds the bound, so nothing is allocated
        // beyond it. The rejection is explicit and counted.
        framingLost_ = true;
        ++rejectedCount_;
        return;
    }

    buffer_.insert(buffer_.end(), bytes, bytes + length);
}

FrameDecodeStatus FrameDecoder::takeFrame(Frame& output, ProtocolError& error)
{
    error = ProtocolError();

    if (framingLost_)
    {
        error.failure = ProtocolFailure::InvalidLength;
        error.message = "framing integrity was lost by an earlier rejected frame";
        error.retryable = false;
        return FrameDecodeStatus::Rejected;
    }

    if (buffer_.size() < headerBytes)
        return FrameDecodeStatus::NeedMore;

    // The length field is unsigned 32-bit, network byte order.
    const std::uint32_t regionLength =
        (static_cast<std::uint32_t>(static_cast<unsigned char>(buffer_[0])) << 24) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(buffer_[1])) << 16) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(buffer_[2])) << 8) |
        static_cast<std::uint32_t>(static_cast<unsigned char>(buffer_[3]));

    const std::size_t regionLengthValue = regionLength;

    // The bound is checked before any allocation is attempted from the value.
    if (!lengthWithinBound(regionLengthValue, maximumFrameBytes_))
    {
        framingLost_ = true;
        ++rejectedCount_;

        error.failure = ProtocolFailure::FrameTooLarge;
        error.message = "declared frame region length " + std::to_string(regionLengthValue) +
                        " exceeds the configured maximum of " + std::to_string(maximumFrameBytes_);
        error.retryable = false;
        return FrameDecodeStatus::Rejected;
    }

    // The region holds the version byte, the encoding byte and the payload, so it
    // must be at least two bytes.
    if (regionLengthValue < 2)
    {
        framingLost_ = true;
        ++rejectedCount_;

        error.failure = ProtocolFailure::InvalidLength;
        error.message = "declared frame region length " + std::to_string(regionLengthValue) +
                        " cannot hold the version and encoding identifiers";
        error.retryable = false;
        return FrameDecodeStatus::Rejected;
    }

    if (buffer_.size() < FrameDecoder::framedSize(regionLengthValue))
        return FrameDecodeStatus::NeedMore;

    const std::uint8_t version = static_cast<std::uint8_t>(buffer_[headerBytes]);
    const std::uint8_t encoding = static_cast<std::uint8_t>(buffer_[headerBytes + 1]);

    // Version and encoding are validated at their single defined location. Neither
    // is negotiated, and neither is duplicated inside the payload.
    if (version != protocolVersion)
    {
        framingLost_ = true;
        ++rejectedCount_;

        error.failure = ProtocolFailure::VersionUnsupported;
        error.message = "protocol version " + std::to_string(version) + " is not supported; only version " +
                        std::to_string(protocolVersion) + " is";
        error.retryable = false;
        return FrameDecodeStatus::Rejected;
    }

    if (encoding != encodingJson)
    {
        framingLost_ = true;
        ++rejectedCount_;

        error.failure = ProtocolFailure::EncodingUnsupported;
        error.message = "message encoding " + std::to_string(encoding) + " is not supported";
        error.retryable = false;
        return FrameDecodeStatus::Rejected;
    }


    output.version = version;
    output.encoding = encoding;
    output.payload.assign(buffer_.begin() + static_cast<std::ptrdiff_t>(headerBytes + 2),
                          buffer_.begin() + static_cast<std::ptrdiff_t>(FrameDecoder::framedSize(regionLengthValue)));

    // Consume exactly this frame and nothing else. Remaining bytes stay buffered,
    // so several coalesced frames are handled one at a time.
    buffer_.erase(buffer_.begin(), buffer_.begin() + static_cast<std::ptrdiff_t>(FrameDecoder::framedSize(regionLengthValue)));

    ++decodedCount_;
    return FrameDecodeStatus::Complete;
}

bool FrameDecoder::framingLost() const
{
    return framingLost_;
}

std::size_t FrameDecoder::bufferedBytes() const
{
    return buffer_.size();
}

std::size_t FrameDecoder::decodedCount() const
{
    return decodedCount_;
}

std::size_t FrameDecoder::rejectedCount() const
{
    return rejectedCount_;
}

FrameEncoder::FrameEncoder(std::size_t maximumFrameBytes)
    : maximumFrameBytes_(maximumFrameBytes)
{
}

std::size_t FrameEncoder::maximumFrameBytes() const
{
    return maximumFrameBytes_;
}

bool FrameEncoder::encode(const std::string& payload, std::string& frame, ProtocolError& error)
{
    error = ProtocolError();

    // The region holds the version byte, the encoding byte and the payload.
    const std::size_t regionLength = payload.size() + 2;

    if (!FrameDecoder::lengthWithinBound(regionLength, maximumFrameBytes_))
    {
        error.failure = ProtocolFailure::FrameTooLarge;
        error.message = "payload of " + std::to_string(payload.size()) +
                        " bytes exceeds the configured maximum frame of " +
                        std::to_string(maximumFrameBytes_);
        error.retryable = false;
        return false;
    }

    frame.clear();
    frame.reserve(FrameDecoder::framedSize(regionLength));

    // Network byte order, most significant byte first.
    frame.push_back(static_cast<char>(static_cast<unsigned char>((regionLength >> 24) & 0xFFu)));
    frame.push_back(static_cast<char>(static_cast<unsigned char>((regionLength >> 16) & 0xFFu)));
    frame.push_back(static_cast<char>(static_cast<unsigned char>((regionLength >> 8) & 0xFFu)));
    frame.push_back(static_cast<char>(static_cast<unsigned char>(regionLength & 0xFFu)));

    frame.push_back(static_cast<char>(protocolVersion));
    frame.push_back(static_cast<char>(encodingJson));

    frame.append(payload);

    return true;
}

// ---------------------------------------------------------------------------
// Kind and phase vocabulary
// ---------------------------------------------------------------------------

std::string describeKind(MessageKind kind)
{
    switch (kind)
    {
        case MessageKind::Hello:
        {
            return "hello";
        }

        break;

        case MessageKind::Register:
        {
            return "register";
        }

        break;

        case MessageKind::Unregister:
        {
            return "unregister";
        }

        break;

        case MessageKind::Discover:
        {
            return "discover";
        }

        break;

        case MessageKind::Catalog:
        {
            return "catalog";
        }

        break;

        case MessageKind::Invoke:
        {
            return "invoke";
        }

        break;

        case MessageKind::Result:
        {
            return "result";
        }

        break;

        case MessageKind::Notify:
        {
            return "notify";
        }

        break;

        case MessageKind::Stream:
        {
            return "stream";
        }

        break;

        case MessageKind::Cancel:
        {
            return "cancel";
        }

        break;

        default:
        {
            return "unknown";
        }

        break;
    }
}

bool parseKind(std::string_view name, MessageKind& output)
{
    if (name == "hello")
    {
        output = MessageKind::Hello;
        return true;
    }

    if (name == "register")
    {
        output = MessageKind::Register;
        return true;
    }

    if (name == "unregister")
    {
        output = MessageKind::Unregister;
        return true;
    }

    if (name == "discover")
    {
        output = MessageKind::Discover;
        return true;
    }

    if (name == "catalog")
    {
        output = MessageKind::Catalog;
        return true;
    }

    if (name == "invoke")
    {
        output = MessageKind::Invoke;
        return true;
    }

    if (name == "result")
    {
        output = MessageKind::Result;
        return true;
    }

    if (name == "notify")
    {
        output = MessageKind::Notify;
        return true;
    }

    if (name == "stream")
    {
        output = MessageKind::Stream;
        return true;
    }

    if (name == "cancel")
    {
        output = MessageKind::Cancel;
        return true;
    }

    output = MessageKind::Unknown;
    return false;
}

std::string describePhase(StreamPhase phase)
{
    switch (phase)
    {
        case StreamPhase::Begin:
        {
            return "begin";
        }

        break;

        case StreamPhase::Chunk:
        {
            return "chunk";
        }

        break;

        case StreamPhase::End:
        {
            return "end";
        }

        break;

        case StreamPhase::Fail:
        {
            return "fail";
        }

        break;

        default:
        {
            return "unknown";
        }

        break;
    }
}

bool parsePhase(std::string_view name, StreamPhase& output)
{
    if (name == "begin")
    {
        output = StreamPhase::Begin;
        return true;
    }

    if (name == "chunk")
    {
        output = StreamPhase::Chunk;
        return true;
    }

    if (name == "end")
    {
        output = StreamPhase::End;
        return true;
    }

    if (name == "fail")
    {
        output = StreamPhase::Fail;
        return true;
    }

    output = StreamPhase::Unknown;
    return false;
}

bool isTerminalPhase(StreamPhase phase)
{
    return phase == StreamPhase::End || phase == StreamPhase::Fail;
}

// ---------------------------------------------------------------------------
// The codec boundary
// ---------------------------------------------------------------------------

Value valueFromJson(const json::Node& node)
{
    switch (node.type())
    {
        case json::Type::Null:
        {
            return Value::null();
        }

        break;

        case json::Type::Boolean:
        {
            bool value = false;
            std::string detail;
            if (!node.asBoolean(value, detail))
                return Value::null();

            return Value::boolean(value);
        }

        break;

        case json::Type::Number:
        {
            // The integer form is preferred, so an integral value is never degraded
            // into a floating-point representation.
            std::int64_t integer = 0;
            std::string integerDetail;
            if (node.asInteger(integer, integerDetail))
                return Value::integer(integer);

            double value = 0.0;
            std::string numberDetail;
            if (node.asNumber(value, numberDetail))
                return Value::number(value);

            return Value::null();
        }

        break;

        case json::Type::String:
        {
            std::string value;
            std::string detail;
            if (!node.asString(value, detail))
                return Value::null();

            return Value::text(std::move(value));
        }

        break;

        case json::Type::Array:
        {
            std::vector<Value> elements;
            elements.reserve(node.size());

            for (std::size_t index = 0; index < node.size(); ++index)
                elements.push_back(valueFromJson(*node.element(index)));

            return Value::array(std::move(elements));
        }

        break;

        case json::Type::Object:
        {
            Value result = Value::object();

            for (const std::string& key : node.keys())
                result.setMember(key, valueFromJson(*node.member(key)));

            return result;
        }

        break;

        default:
        {
            return Value::null();
        }

        break;
    }
}

namespace
{

// Read one optional string member. The has* flag records whether the field was
// actually transmitted, so absent and explicitly null stay distinguishable.
bool readOptionalString(const Value& object, std::string_view key, std::string& output, bool& present)
{
    const Value* member = object.member(key);

    if (member == nullptr)
        return true;

    if (member->isNull())
    {
        // Explicitly null. Present, but not a usable value.
        present = true;
        return true;
    }

    if (!member->isString())
        return false;

    present = true;
    return member->asString(output);
}
// Read one string member whose presence is not part of the contract. An absent
// member and an explicitly null member both leave the output empty; a member of
// another kind is reported rather than coerced.
bool readAbsentableString(const Value& object, std::string_view key, std::string& output)
{
    const Value* member = object.member(key);

    if (member == nullptr || member->isNull())
        return true;

    return member->isString() && member->asString(output);
}

// Serialize one error object.
Value errorToObject(const ProtocolError& error)
{
    Value result = Value::object();

    result.setMember("code", Value::text(error.code()));
    result.setMember("message", Value::text(error.message));
    result.setMember("retryable", Value::boolean(error.retryable));
    result.setMember("executed", Value::boolean(error.executed));

    return result;
}

Value declarationToObject(const CapabilityDeclaration& declaration)
{
    Value result = Value::object();

    result.setMember("namespace", Value::text(declaration.namespaceName));
    result.setMember("description", Value::text(declaration.description));
    result.setMember("origin", Value::text(declaration.origin));
    if (declaration.participantRequired)
        result.setMember("participantRequired", Value::boolean(true));

    Value operations = Value::array({});

    for (const OperationDeclaration& operation : declaration.operations)
    {
        Value entry = Value::object();

        entry.setMember("name", Value::text(operation.name));
        entry.setMember("description", Value::text(operation.description));
        entry.setMember("resultType", Value::text(operation.resultType));
        entry.setMember("streamed", Value::boolean(operation.streamed));
        entry.setMember("receiverDependent", Value::boolean(operation.receiverDependent));

        Value parameters = Value::array({});

        for (const ParameterDeclaration& parameter : operation.parameters)
        {
            Value parameterEntry = Value::object();

            parameterEntry.setMember("name", Value::text(parameter.name));
            parameterEntry.setMember("type", Value::text(parameter.type));
            parameterEntry.setMember("description", Value::text(parameter.description));
            parameterEntry.setMember("required", Value::boolean(parameter.required));
            parameterEntry.setMember("requiresReceiver", Value::boolean(parameter.requiresReceiver));

            if (parameter.hasDefault)
                parameterEntry.setMember("default", parameter.defaultValue);

            parameters.push(parameterEntry);
        }

        entry.setMember("parameters", parameters);
        operations.push(entry);
    }

    result.setMember("operations", operations);

    Value resources = Value::array({});

    for (const ResourceDeclaration& resource : declaration.resources)
    {
        Value entry = Value::object();

        entry.setMember("name", Value::text(resource.name));
        entry.setMember("description", Value::text(resource.description));
        entry.setMember("selectorParameter", Value::text(resource.selectorParameter));

        // A simple capability leaves this empty, so it need not implement resource
        // semantics unnecessarily.
        Value resourceOperations = Value::array({});

        for (const OperationDeclaration& operation : resource.operations)
        {
            Value operationEntry = Value::object();

            operationEntry.setMember("name", Value::text(operation.name));
            operationEntry.setMember("description", Value::text(operation.description));
            operationEntry.setMember("resultType", Value::text(operation.resultType));
            operationEntry.setMember("streamed", Value::boolean(operation.streamed));
            operationEntry.setMember("receiverDependent", Value::boolean(true));

            Value parameters = Value::array({});

            for (const ParameterDeclaration& parameter : operation.parameters)
            {
                Value parameterEntry = Value::object();

                parameterEntry.setMember("name", Value::text(parameter.name));
                parameterEntry.setMember("type", Value::text(parameter.type));
                parameterEntry.setMember("description", Value::text(parameter.description));
                parameterEntry.setMember("required", Value::boolean(parameter.required));
                parameterEntry.setMember("requiresReceiver", Value::boolean(true));

                if (parameter.hasDefault)
                    parameterEntry.setMember("default", parameter.defaultValue);

                parameters.push(parameterEntry);
            }

            operationEntry.setMember("parameters", parameters);
            resourceOperations.push(operationEntry);
        }

        entry.setMember("operations", resourceOperations);
        resources.push(entry);
    }

    result.setMember("resources", resources);

    return result;
}

Value declarationsToArray(const std::vector<CapabilityDeclaration>& declarations)
{
    Value result = Value::array({});

    for (const CapabilityDeclaration& declaration : declarations)
        result.push(declarationToObject(declaration));

    return result;
}

// Read one declaration array into the contract representation.
bool readDeclarations(const Value& array, std::vector<CapabilityDeclaration>& output, ProtocolError& error)
{
    if (!array.isArray())
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "capability declarations must be an array";
        error.retryable = false;
        return false;
    }

    for (const Value& entry : array.elements())
    {
        if (!entry.isObject())
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "a capability declaration must be an object";
            error.retryable = false;
            return false;
        }

        CapabilityDeclaration declaration;

        std::string namespaceName;
        if (!entry.member("namespace") || !entry.member("namespace")->asString(namespaceName) || namespaceName.empty())
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "a capability declaration requires a namespace";
            error.retryable = false;
            return false;
        }

        declaration.namespaceName = namespaceName;

        std::string description;
        if (!readAbsentableString(entry, "description", description))
            return false;

        declaration.description = description;

        std::string origin;
        if (entry.member("origin") != nullptr && entry.member("origin")->asString(origin))
            declaration.origin = origin;
        const Value* participantRequiredMember = entry.member("participantRequired");
        if (participantRequiredMember != nullptr)
        {
            bool participantRequired = false;
            if (participantRequiredMember->asBoolean(participantRequired))
                declaration.participantRequired = participantRequired;
        }

        const Value* operations = entry.member("operations");
        if (operations != nullptr && operations->isArray())
        {
            for (const Value& operationEntry : operations->elements())
            {
                OperationDeclaration operation;

                std::string name;
                if (!operationEntry.member("name") || !operationEntry.member("name")->asString(name))
                {
                    error.failure = ProtocolFailure::MalformedMessage;
                    error.message = "an operation declaration requires a name";
                    error.retryable = false;
                    return false;
                }

                operation.name = name;

                std::string operationDescription;
                const Value* descriptionMember = operationEntry.member("description");
                if (descriptionMember != nullptr && descriptionMember->asString(operationDescription))
                    operation.description = operationDescription;

                std::string resultType;
                const Value* resultTypeMember = operationEntry.member("resultType");
                if (resultTypeMember != nullptr && resultTypeMember->asString(resultType))
                    operation.resultType = resultType;

                const Value* streamedMember = operationEntry.member("streamed");
                if (streamedMember != nullptr)
                {
                    bool streamed = false;
                    if (streamedMember->asBoolean(streamed))
                        operation.streamed = streamed;
                }

                const Value* receiverMember = operationEntry.member("receiverDependent");
                if (receiverMember != nullptr)
                {
                    bool receiverDependent = false;
                    if (receiverMember->asBoolean(receiverDependent))
                        operation.receiverDependent = receiverDependent;
                }

                const Value* parameters = operationEntry.member("parameters");
                if (parameters != nullptr && parameters->isArray())
                {
                    for (const Value& parameterEntry : parameters->elements())
                    {
                        ParameterDeclaration parameter;

                        std::string parameterName;
                        if (!parameterEntry.member("name") || !parameterEntry.member("name")->asString(parameterName))
                        {
                            error.failure = ProtocolFailure::MalformedMessage;
                            error.message = "a parameter declaration requires a name";
                            error.retryable = false;
                            return false;
                        }

                        parameter.name = parameterName;

                        std::string parameterType = "string";
                        const Value* typeMember = parameterEntry.member("type");
                        if (typeMember != nullptr && typeMember->asString(parameterType))
                            parameter.type = parameterType;

                        std::string parameterDescription;
                        const Value* parameterDescriptionMember = parameterEntry.member("description");
                        if (parameterDescriptionMember != nullptr && parameterDescriptionMember->asString(parameterDescription))
                            parameter.description = parameterDescription;

                        const Value* requiredMember = parameterEntry.member("required");
                        if (requiredMember != nullptr)
                        {
                            bool required = true;
                            if (requiredMember->asBoolean(required))
                                parameter.required = required;
                        }

                        const Value* receiverRequirement = parameterEntry.member("requiresReceiver");
                        if (receiverRequirement != nullptr)
                        {
                            bool requiresReceiver = false;
                            if (receiverRequirement->asBoolean(requiresReceiver))
                                parameter.requiresReceiver = requiresReceiver;
                        }

                        const Value* defaultMember = parameterEntry.member("default");
                        if (defaultMember != nullptr && !defaultMember->isNull())
                        {
                            parameter.hasDefault = true;
                            parameter.defaultValue = *defaultMember;
                        }

                        operation.parameters.push_back(parameter);
                    }
                }

                declaration.operations.push_back(operation);
            }
        }

        const Value* resources = entry.member("resources");
        if (resources != nullptr && resources->isArray())
        {
            for (const Value& resourceEntry : resources->elements())
            {
                ResourceDeclaration resource;

                std::string resourceName;
                if (!resourceEntry.member("name") || !resourceEntry.member("name")->asString(resourceName))
                {
                    error.failure = ProtocolFailure::MalformedMessage;
                    error.message = "a resource declaration requires a name";
                    error.retryable = false;
                    return false;
                }

                resource.name = resourceName;

                std::string resourceDescription;
                const Value* resourceDescriptionMember = resourceEntry.member("description");
                if (resourceDescriptionMember != nullptr && resourceDescriptionMember->asString(resourceDescription))
                    resource.description = resourceDescription;

                std::string selectorParameter;
                const Value* selectorMember = resourceEntry.member("selectorParameter");
                if (selectorMember != nullptr && selectorMember->asString(selectorParameter))
                    resource.selectorParameter = selectorParameter;

                const Value* resourceOperations = resourceEntry.member("operations");
                if (resourceOperations != nullptr && resourceOperations->isArray())
                {
                    for (const Value& operationEntry : resourceOperations->elements())
                    {
                        OperationDeclaration operation;

                        std::string name;
                        if (!operationEntry.member("name") || !operationEntry.member("name")->asString(name))
                        {
                            error.failure = ProtocolFailure::MalformedMessage;
                            error.message = "a resource operation requires a name";
                            error.retryable = false;
                            return false;
                        }

                        operation.name = name;
                        operation.receiverDependent = true;

                        std::string operationDescription;
                        const Value* operationDescriptionMember = operationEntry.member("description");
                        if (operationDescriptionMember != nullptr && operationDescriptionMember->asString(operationDescription))
                            operation.description = operationDescription;

                        std::string resultType;
                        const Value* operationResultType = operationEntry.member("resultType");
                        if (operationResultType != nullptr && operationResultType->asString(resultType))
                            operation.resultType = resultType;

                        const Value* operationStreamed = operationEntry.member("streamed");
                        if (operationStreamed != nullptr)
                        {
                            bool streamed = false;
                            if (operationStreamed->asBoolean(streamed))
                                operation.streamed = streamed;
                        }

                        const Value* parameters = operationEntry.member("parameters");
                        if (parameters != nullptr && parameters->isArray())
                        {
                            for (const Value& parameterEntry : parameters->elements())
                            {
                                ParameterDeclaration parameter;

                                std::string parameterName;
                                if (!parameterEntry.member("name") || !parameterEntry.member("name")->asString(parameterName))
                                {
                                    error.failure = ProtocolFailure::MalformedMessage;
                                    error.message = "a parameter declaration requires a name";
                                    error.retryable = false;
                                    return false;
                                }

                                parameter.name = parameterName;
                                parameter.requiresReceiver = true;

                                std::string parameterType = "string";
                                const Value* typeMember = parameterEntry.member("type");
                                if (typeMember != nullptr && typeMember->asString(parameterType))
                                    parameter.type = parameterType;

                                const Value* requiredMember = parameterEntry.member("required");
                                if (requiredMember != nullptr)
                                {
                                    bool required = true;
                                    if (requiredMember->asBoolean(required))
                                        parameter.required = required;
                                }

                                operation.parameters.push_back(parameter);
                            }
                        }

                        resource.operations.push_back(operation);
                    }
                }

                declaration.resources.push_back(resource);
            }
        }

        output.push_back(declaration);
    }

    return true;
}

// Reject any integer outside the exact-integer range anywhere in a value tree, so
// a native 64-bit identifier is never carried as a number that JavaScript would
// round.
bool checkIntegerPrecision(const Value& value, ProtocolError& error)
{
    switch (value.kind())
    {
        case Value::Kind::Integer:
        {
            std::int64_t integer = 0;
            value.asInteger(integer);

            if (!integerIsExactlyRepresentable(integer))
            {
                error.failure = ProtocolFailure::IntegerPrecision;
                error.message = "integer value " + std::to_string(integer) +
                                " cannot be represented exactly by a JavaScript consumer";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case Value::Kind::Array:
        {
            for (const Value& element : value.elements())
                if (!checkIntegerPrecision(element, error))
                    return false;

            return true;
        }

        break;

        case Value::Kind::Object:
        {
            for (const Value& element : value.elements())
                if (!checkIntegerPrecision(element, error))
                    return false;

            return true;
        }

        break;

        default:
        {
            return true;
        }

        break;
    }
}

}

std::string encodeMessage(const Message& message, ProtocolError& error)
{
    error = ProtocolError();

    Value envelope = Value::object();
    envelope.setMember("kind", Value::text(describeKind(message.kind)));

    if (message.hasId)
        envelope.setMember("id", Value::text(message.id));

    if (message.hasParticipant)
        envelope.setMember("participant", Value::text(message.participant));
    if (message.hasWorkspace)
        envelope.setMember("workspace", Value::text(message.workspace));

    if (message.hasOperation)
        envelope.setMember("operation", Value::text(message.operation));

    if (message.hasReceiver)
        envelope.setMember("receiver", Value::text(message.receiver));

    if (message.hasTopic)
        envelope.setMember("topic", Value::text(message.topic));

    if (message.hasStreamId)
        envelope.setMember("streamId", Value::text(message.streamId));

    if (message.kind == MessageKind::Stream)
        envelope.setMember("phase", Value::text(describePhase(message.phase)));

    if (message.hasSettlement)
        envelope.setMember("ok", Value::boolean(message.succeeded));

    if (!message.resultType.empty())
        envelope.setMember("resultType", Value::text(message.resultType));

    if (message.hasError)
        envelope.setMember("error", errorToObject(message.error));

    if (!message.declarations.empty())
        envelope.setMember("declarations", declarationsToArray(message.declarations));

    if (!message.content.isNull())
        envelope.setMember("content", message.content);

    return envelope.serialize();
}

bool decodeMessage(std::string_view payload, Message& output, ProtocolError& error)
{
    error = ProtocolError();
    output = Message();

    json::Document document;
    std::string parseMessage;

    if (!json::Document::parse(payload, document, parseMessage))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "payload is not valid JSON: " + parseMessage;
        error.retryable = false;
        return false;
    }

    const Value root = valueFromJson(document.root());

    if (!root.isObject())
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "a logical message must be a JSON object";
        error.retryable = false;
        return false;
    }

    std::string kindName;
    const Value* kindMember = root.member("kind");

    if (kindMember == nullptr || !kindMember->asString(kindName))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "a logical message requires a kind";
        error.retryable = false;
        return false;
    }

    if (!parseKind(kindName, output.kind))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "unknown message kind: " + kindName;
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "id", output.id, output.hasId))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "id must be a string";
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "participant", output.participant, output.hasParticipant))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "participant must be a string";
        error.retryable = false;
        return false;
    }
    if (!readOptionalString(root, "workspace", output.workspace, output.hasWorkspace))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "workspace must be a string";
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "operation", output.operation, output.hasOperation))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "operation must be a string";
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "receiver", output.receiver, output.hasReceiver))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "receiver must be a string";
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "topic", output.topic, output.hasTopic))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "topic must be a string";
        error.retryable = false;
        return false;
    }

    if (!readOptionalString(root, "streamId", output.streamId, output.hasStreamId))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "streamId must be a string";
        error.retryable = false;
        return false;
    }

    const Value* phaseMember = root.member("phase");
    if (phaseMember != nullptr)
    {
        if (phaseMember->isNull())
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "phase cannot be explicitly null";
            error.retryable = false;
            return false;
        }

        std::string phaseName;
        if (!phaseMember->asString(phaseName))
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "phase must be a string";
            error.retryable = false;
            return false;
        }

        if (!parsePhase(phaseName, output.phase))
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "unknown stream phase: " + phaseName;
            error.retryable = false;
            return false;
        }
    }

    const Value* settlementMember = root.member("ok");
    if (settlementMember != nullptr)
    {
        if (!settlementMember->isBoolean())
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "ok must be a boolean";
            error.retryable = false;
            return false;
        }

        output.hasSettlement = true;
        settlementMember->asBoolean(output.succeeded);
    }

    std::string resultType;
    if (!readAbsentableString(root, "resultType", resultType))
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "resultType must be a string";
        error.retryable = false;
        return false;
    }

    output.resultType = resultType;

    const Value* errorMember = root.member("error");
    if (errorMember != nullptr)
    {
        if (!errorMember->isObject())
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "error must be an object";
            error.retryable = false;
            return false;
        }

        output.hasError = true;

        std::string code;
        if (errorMember->member("code") != nullptr)
            errorMember->member("code")->asString(code);

        // The code names the condition. It is mapped to the shared failure enum so
        // both implementations report the same cause for the same condition.
        if (code == "FRAME_TOO_LARGE")
            output.error.failure = ProtocolFailure::FrameTooLarge;
        else if (code == "INVALID_LENGTH")
            output.error.failure = ProtocolFailure::InvalidLength;
        else if (code == "VERSION_UNSUPPORTED")
            output.error.failure = ProtocolFailure::VersionUnsupported;
        else if (code == "ENCODING_UNSUPPORTED")
            output.error.failure = ProtocolFailure::EncodingUnsupported;
        else if (code == "MALFORMED_MESSAGE")
            output.error.failure = ProtocolFailure::MalformedMessage;
        else if (code == "INVALID_MESSAGE")
            output.error.failure = ProtocolFailure::InvalidMessage;
        else if (code == "UNKNOWN_OPERATION")
            output.error.failure = ProtocolFailure::UnknownOperation;
        else if (code == "INVALID_ARGUMENT")
            output.error.failure = ProtocolFailure::InvalidArgument;
        else if (code == "DUPLICATE_CORRELATION")
            output.error.failure = ProtocolFailure::DuplicateCorrelation;
        else if (code == "OUTSTANDING_LIMIT")
            output.error.failure = ProtocolFailure::OutstandingLimit;
        else if (code == "CAPACITY_EXHAUSTED")
            output.error.failure = ProtocolFailure::CapacityExhausted;
        else if (code == "INTEGER_PRECISION")
            output.error.failure = ProtocolFailure::IntegerPrecision;
        else if (code == "CANCELLED")
            output.error.failure = ProtocolFailure::Cancelled;
        else if (code == "PARTICIPANT_GONE")
            output.error.failure = ProtocolFailure::ParticipantGone;
        else
            output.error.failure = ProtocolFailure::Internal;

        std::string message;
        const Value* messageMember = errorMember->member("message");
        if (messageMember != nullptr && messageMember->asString(message))
            output.error.message = message;

        const Value* retryableMember = errorMember->member("retryable");
        if (retryableMember != nullptr)
        {
            bool retryable = false;
            if (retryableMember->asBoolean(retryable))
                output.error.retryable = retryable;
        }

        const Value* executedMember = errorMember->member("executed");
        if (executedMember != nullptr)
        {
            bool executed = false;
            if (executedMember->asBoolean(executed))
                output.error.executed = executed;
        }
    }

    const Value* declarationsMember = root.member("declarations");
    if (declarationsMember != nullptr && !declarationsMember->isNull())
    {
        if (!readDeclarations(*declarationsMember, output.declarations, error))
            return false;
    }

    const Value* contentMember = root.member("content");
    if (contentMember != nullptr)
    {
        output.content = *contentMember;

        if (!checkIntegerPrecision(output.content, error))
            return false;
    }

    return true;
}

bool validateMessage(const Message& message, ProtocolError& error)
{
    error = ProtocolError();

    if (message.kind == MessageKind::Unknown)
    {
        error.failure = ProtocolFailure::MalformedMessage;
        error.message = "the message kind is unknown";
        error.retryable = false;
        return false;
    }

    if (!checkIntegerPrecision(message.content, error))
        return false;

    switch (message.kind)
    {
        case MessageKind::Hello:
        {
            if (!message.hasParticipant || message.participant.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "hello requires a participant identity";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Register:
        {
            if (!message.hasParticipant || message.participant.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "register requires a participant identity";
                error.retryable = false;
                return false;
            }

            if (message.declarations.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "register requires at least one capability declaration";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Unregister:
        {
            if (!message.hasParticipant || message.participant.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "unregister requires a participant identity";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Discover:
        case MessageKind::Catalog:
        {
            if (!message.hasId || message.id.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "discover and catalog require a correlation identity";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Invoke:
        {
            if (!message.hasId || message.id.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "invoke requires a correlation identity";
                error.retryable = false;
                return false;
            }

            if (!message.hasOperation || message.operation.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "invoke requires an operation address";
                error.retryable = false;
                return false;
            }

            // A receiver-dependent operation cannot be invoked without its receiver.
            const Value* receiverMember = message.content.member("receiver");
            if (receiverMember != nullptr && !receiverMember->isNull() && !message.hasReceiver)
            {
                error.failure = ProtocolFailure::InvalidArgument;
                error.message = "a receiver must be transmitted as a field, not only inside content";
                error.retryable = true;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Result:
        {
            if (!message.hasId || message.id.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "result requires the correlation identity it responds to";
                error.retryable = false;
                return false;
            }

            if (!message.hasSettlement)
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "result must state its settlement";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Notify:
        {
            // A notification is not an invocation. It creates no reply obligation,
            // so it carries no correlation identity here.
            if (!message.hasTopic || message.topic.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "notify requires a topic";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Stream:
        {
            if (!message.hasStreamId || message.streamId.empty())
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "stream requires a stream identity";
                error.retryable = false;
                return false;
            }

            if (message.phase == StreamPhase::Unknown)
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "stream requires a phase";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        case MessageKind::Cancel:
        {
            // A cancellation request names either an outstanding request or a stream.
            // It does not establish that cancellation succeeded.
            if ((!message.hasId || message.id.empty()) && (!message.hasStreamId || message.streamId.empty()))
            {
                error.failure = ProtocolFailure::InvalidMessage;
                error.message = "cancel requires a correlation identity or a stream identity";
                error.retryable = false;
                return false;
            }

            return true;
        }

        break;

        default:
        {
            error.failure = ProtocolFailure::MalformedMessage;
            error.message = "the message kind is not usable";
            error.retryable = false;
            return false;
        }

        break;
    }
}

}