#include "moriarty/engine/json.h"

// The vendored parser is private to this translation unit. Its types are never
// exposed through the engine boundary.
#include "../third_party/simpleson/json.h"

#include <cerrno>
#include <cstdlib>

namespace moriarty::engine
{

namespace
{

// Lowercase hexadecimal digit for a nibble.
char hexadecimalDigit(unsigned int nibble)
{
    static const char* digits = "0123456789abcdef";
    return digits[nibble & 0xFu];
}

// Human-readable name of a value kind, used in diagnostics.
std::string describeType(json::Type type)
{
    switch (type)
    {
    case json::Type::Null:
        return "null";

    case json::Type::Boolean:
        return "boolean";

    case json::Type::Number:
        return "number";

    case json::Type::String:
        return "string";

    case json::Type::Object:
        return "object";

    case json::Type::Array:
        return "array";

    default:
        return "a value that could not be interpreted";
    }
}

}

std::string escapeJsonString(std::string_view value)
{
    std::string result;
    result.reserve(value.size());

    for (const char character : value)
    {
        if (character == '"')
        {
            result += "\\\"";
            continue;
        }

        if (character == '\\')
        {
            result += "\\\\";
            continue;
        }

        const unsigned char code = static_cast<unsigned char>(character);

        if (code < 0x20)
        {
            // Named short forms where JSON defines them; every other control
            // character is escaped as \u00XX and never silently passed through.
            if (code == '\n')
                result += "\\n";
            else if (code == '\r')
                result += "\\r";
            else if (code == '\t')
                result += "\\t";
            else
            {
                result += "\\u00";
                result.push_back(hexadecimalDigit(code >> 4));
                result.push_back(hexadecimalDigit(code & 0xF));
            }
            continue;
        }

        result.push_back(character);
    }

    return result;
}

namespace json
{

namespace
{

// Kind of a value held as serialized JSON text by the vendored parser. The
// parser already validated this text while parsing the document, so
// classification reads its first character rather than parsing it again.
Type classify(const std::string& serialized)
{
    if (serialized.empty())
        return Type::Invalid;

    switch (::json::jtype::peek(serialized.c_str()[0]))
    {
    case ::json::jtype::jstring:
        return Type::String;

    case ::json::jtype::jnumber:
        return Type::Number;

    case ::json::jtype::jobject:
        return Type::Object;

    case ::json::jtype::jarray:
        return Type::Array;

    case ::json::jtype::jbool:
        return Type::Boolean;

    case ::json::jtype::jnull:
        return Type::Null;

    default:
        return Type::Invalid;
    }
}

}

struct Node::Builder
{
    static bool value(const std::string& serialized, Node& output,
                      std::size_t depth, std::string& message);

    static bool container(const ::json::jobject& source, Node& output,
                          std::size_t depth, std::string& message);
};

bool Node::Builder::value(const std::string& serialized, Node& output,
                          std::size_t depth, std::string& message)
{
    const Type type = classify(serialized);

    switch (type)
    {
    case Type::String:
    {
        // Decoded exactly once, here. No later access re-parses this value.
        output.type_ = Type::String;
        output.stringValue_ = ::json::parsing::decode_string(serialized.c_str());
        return true;
    }

    case Type::Number:
    case Type::Boolean:
    case Type::Null:
    {
        output.type_ = type;
        output.source_ = serialized;
        return true;
    }

    case Type::Object:
    case Type::Array:
    {
        // A nested container is parsed exactly once, converted, and the parser's
        // own representation is then released. The document is never parsed
        // repeatedly.
        const ::json::jobject nested = ::json::jobject::parse(serialized.c_str());
        return container(nested, output, depth + 1, message);
    }

    default:
        message = "a value could not be interpreted";
        return false;
    }
}

bool Node::Builder::container(const ::json::jobject& source, Node& output,
                              std::size_t depth, std::string& message)
{
    if (depth >= maximumNestingDepth)
    {
        message = "JSON nesting exceeds the maximum depth of "
            + std::to_string(maximumNestingDepth);
        return false;
    }

    const std::size_t count = source.size();

    if (source.is_array())
    {
        output.type_ = Type::Array;
        output.children_.reserve(count);

        for (std::size_t index = 0; index < count; index++)
        {
            Node child;
            if (!value(source.get(index), child, depth, message))
                return false;

            output.children_.push_back(std::move(child));
        }

        return true;
    }

    output.type_ = Type::Object;

    const ::json::key_list_t keys = source.list_keys();
    output.keys_.reserve(keys.size());
    output.children_.reserve(keys.size());

    for (const std::string& key : keys)
    {
        Node child;
        if (!value(source.get(key), child, depth, message))
            return false;

        output.keys_.push_back(key);
        output.children_.push_back(std::move(child));
    }

    return true;
}

Type Node::type() const
{
    return type_;
}

bool Node::isNull() const
{
    return type_ == Type::Null;
}

bool Node::isBoolean() const
{
    return type_ == Type::Boolean;
}

bool Node::isNumber() const
{
    return type_ == Type::Number;
}

bool Node::isString() const
{
    return type_ == Type::String;
}

bool Node::isObject() const
{
    return type_ == Type::Object;
}

bool Node::isArray() const
{
    return type_ == Type::Array;
}

bool Node::asBoolean(bool& value, std::string& message) const
{
    if (type_ != Type::Boolean)
    {
        message = describeType(type_) + " value where a boolean is required";
        return false;
    }

    if (source_ == "true")
    {
        value = true;
        return true;
    }

    if (source_ == "false")
    {
        value = false;
        return true;
    }

    message = "\"" + source_ + "\" is not a boolean";
    return false;
}

bool Node::asInteger(std::int64_t& value, std::string& message) const
{
    if (type_ != Type::Number)
    {
        message = describeType(type_) + " value where an integer is required";
        return false;
    }

    for (const char character : source_)
    {
        if (character == '.' || character == 'e' || character == 'E')
        {
            message = "\"" + source_
                + "\" is a floating-point value where an integer is required";
            return false;
        }
    }

    errno = 0;
    char* end = nullptr;
    const long long parsed = std::strtoll(source_.c_str(), &end, 10);

    if (end == source_.c_str() || *end != '\0')
    {
        message = "\"" + source_ + "\" is not an integer";
        return false;
    }

    if (errno == ERANGE)
    {
        message = "\"" + source_ + "\" is outside the integer range";
        return false;
    }

    value = parsed;
    return true;
}

bool Node::asNumber(double& value, std::string& message) const
{
    if (type_ != Type::Number)
    {
        message = describeType(type_) + " value where a number is required";
        return false;
    }

    errno = 0;
    char* end = nullptr;
    const double parsed = std::strtod(source_.c_str(), &end);

    if (end == source_.c_str() || *end != '\0')
    {
        message = "\"" + source_ + "\" is not a number";
        return false;
    }

    if (errno == ERANGE)
    {
        message = "\"" + source_ + "\" is outside the numeric range";
        return false;
    }

    value = parsed;
    return true;
}

bool Node::asString(std::string& value, std::string& message) const
{
    if (type_ != Type::String)
    {
        message = describeType(type_) + " value where a string is required";
        return false;
    }

    value = stringValue_;
    return true;
}

bool Node::hasKey(std::string_view key) const
{
    if (type_ != Type::Object)
        return false;

    for (const std::string& candidate : keys_)
    {
        if (candidate == key)
            return true;
    }

    return false;
}

const Node* Node::member(std::string_view key) const
{
    if (type_ != Type::Object)
        return nullptr;

    for (std::size_t index = 0; index < keys_.size(); index++)
    {
        if (keys_[index] == key)
            return &children_[index];
    }

    return nullptr;
}

const std::vector<std::string>& Node::keys() const
{
    return keys_;
}

std::size_t Node::size() const
{
    if (type_ == Type::Object || type_ == Type::Array)
        return children_.size();

    return 0;
}

const Node* Node::element(std::size_t index) const
{
    if (type_ != Type::Array)
        return nullptr;

    if (index >= children_.size())
        return nullptr;

    return &children_[index];
}

const std::vector<Node>& Node::children() const
{
    return children_;
}

std::string Node::serialize() const
{
    switch (type_)
    {
    case Type::Null:
        return "null";

    case Type::Boolean:
    case Type::Number:
        return source_;

    case Type::String:
        return "\"" + escapeJsonString(stringValue_) + "\"";

    case Type::Object:
    {
        std::string result;
        result.reserve(64);
        result += "{";

        for (std::size_t index = 0; index < keys_.size(); index++)
        {
            if (index > 0)
                result += ",";

            result += "\"";
            result += escapeJsonString(keys_[index]);
            result += "\":";
            result += children_[index].serialize();
        }

        result += "}";
        return result;
    }

    case Type::Array:
    {
        std::string result;
        result.reserve(64);
        result += "[";

        for (std::size_t index = 0; index < children_.size(); index++)
        {
            if (index > 0)
                result += ",";

            result += children_[index].serialize();
        }

        result += "]";
        return result;
    }

    default:
        // An uninterpretable value has no serialization.
        return std::string();
    }
}

bool Document::parse(std::string_view text, Document& output, std::string& message)
{
    message.clear();
    output.valid_ = false;
    output.failure_.clear();
    output.root_ = Node();

    if (text.empty())
    {
        message = "the document is empty";
        output.failure_ = message;
        return false;
    }

    // The vendored parser works on NUL-terminated pointers, so the text is owned
    // once here. This is one copy, not a repeated parse.
    const std::string owned(text);

    try
    {
        const ::json::jobject parsed = ::json::jobject::parse(owned.c_str());

        if (!Node::Builder::container(parsed, output.root_, 0, message))
        {
            output.failure_ = message;
            return false;
        }
    }
    catch (const std::exception& error)
    {
        message = error.what();
        output.failure_ = message;
        return false;
    }

    output.valid_ = true;
    return true;
}

bool Document::valid() const
{
    return valid_;
}

const std::string& Document::failure() const
{
    return failure_;
}

const Node& Document::root() const
{
    return root_;
}

std::string Document::serialize() const
{
    if (!valid_)
        return std::string();

    return root_.serialize();
}

}

}