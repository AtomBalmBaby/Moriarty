#ifndef MORIARTY_ENGINE_JSON_H
#define MORIARTY_ENGINE_JSON_H

//
// Native JSON processing boundary for the Moriarty engine.
//
// JSON is a representation format, not an architectural authority (specification
// §19.7.1). This header is the only place where the engine talks about JSON as a
// format. Everything below it is the vendored parser; everything above it is a
// typed, engine-owned value tree that configuration loading and, later, message
// encoding and decoding consume.
//
// Deliberately absent here:
//
//  - No communication protocol and no TCP framing. Those belong to the
//    communications assignment.
//  - No parser-specific type crosses this boundary. The vendored json::jobject
//    is a parse-time representation only and is never handed to a consumer.
//  - No repeated parsing. The document is converted from the parser's
//    representation into the engine tree exactly once, and each string is
//    decoded exactly once during that conversion. Accessing a value later does
//    not re-parse it.
//
// Governing requirements: Assignment 3.1 §§3–4, specification §19.7.1, the
// native coding conventions §9.
//

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace moriarty::engine
{

//
// The common, properly tested JSON string escaping mechanism.
//
// Specification §19.7.1 requires one common escaping mechanism rather than one
// per consumer. This function is that mechanism: diagnostic records,
// configuration output and JSON serialization all use it, so behaviour is
// established once and tested once.
//
// Rules:
//
//  - '"' and '\' are escaped with their short forms.
//  - The named control short forms \n, \r and \t are used where JSON defines
//    them. Every other byte below 0x20, including an embedded NUL, is escaped
//    as \u00XX and is never passed through raw.
//  - Valid UTF-8 passes through unchanged, which is valid JSON.
//  - Invalid UTF-8 byte sequences pass through byte-for-byte. This function does
//    not validate or repair input; it escapes the bytes it is given. Repairing
//    or rejecting invalid UTF-8 is a separate explicit decision at the boundary
//    that produced the data, so no information is silently altered here.
//
std::string escapeJsonString(std::string_view value);

namespace json
{

// The kind of one JSON value.
enum class Type
{
    // The value is JSON null.
    Null,

    // The value is true or false.
    Boolean,

    // The value is a JSON number. Integer and floating-point forms are both
    // Numbers; retrieval distinguishes them.
    Number,

    // The value is a JSON string. Its decoded content is held, not its escaped
    // serialization.
    String,

    // The value is a JSON object.
    Object,

    // The value is a JSON array.
    Array,

    // The value could not be interpreted. Never produced by a successful parse.
    Invalid
};

//
// Nesting depth limit for the engine value tree.
//
// The vendored parser allocates nested readers recursively, so deeply nested
// documents consume stack. This limit bounds the engine's own conversion and
// keeps an unusually nested configuration document from exhausting stack. It is
// a bound on engine behaviour (invariant A8), not a removal of the parser's own
// recursive depth, which remains a documented upstream limitation.
//
constexpr std::size_t maximumNestingDepth = 64;

//
// One JSON value in the engine's own representation.
//
// A Node owns what it holds. Scalar nodes keep their serialized text so numeric
// retrieval and serialization do not re-parse. String nodes keep the decoded
// content, decoded once during conversion. Object and array nodes keep their
// children and do not retain a redundant copy of their own serialization.
//
// Object member lookup is a linear scan of the key list, matching the vendored
// parser's own storage. Configuration documents are small; no hashing layer is
// introduced for them.
//
class Node
{
public:
    Node() = default;

    // Kind of this value.
    Type type() const;

    bool isNull() const;
    bool isBoolean() const;
    bool isNumber() const;
    bool isString() const;
    bool isObject() const;
    bool isArray() const;

    //
    // Typed retrieval.
    //
    // Each returns false and writes a diagnostic message when this value is of
    // another kind. A value is never coerced into a type it does not have, so an
    // invalid configuration type is reported rather than silently accepted.
    //
    bool asBoolean(bool& value, std::string& message) const;

    // An integer retrieval. A number written with a fractional part or an
    // exponent is refused, because silently truncating it would lose information.
    bool asInteger(std::int64_t& value, std::string& message) const;

    // A floating-point retrieval. The whole numeric text must be consumed.
    bool asNumber(double& value, std::string& message) const;

    // The decoded string content.
    bool asString(std::string& value, std::string& message) const;

    //
    // Object access.
    //
    bool hasKey(std::string_view key) const;

    // The member for a key, or null when the key is absent or this is not an
    // object. The pointer belongs to this node and remains valid for its life.
    const Node* member(std::string_view key) const;

    // Keys of an object, in document order. Empty for anything else.
    const std::vector<std::string>& keys() const;

    //
    // Array and container extent.
    //
    // For an object this is the member count; for an array it is the element
    // count; for a scalar it is zero.
    std::size_t size() const;

    // The element at an index, or null when out of range or this is not an array.
    const Node* element(std::size_t index) const;

    // Children: array elements in order, or object members in key order.
    const std::vector<Node>& children() const;

    //
    // Serialization, compact and without indentation.
    //
    // Strings are escaped through escapeJsonString, so an embedded NUL or a
    // control character produces valid JSON rather than corrupted output.
    // A Node of kind Invalid has no serialization and produces an empty string.
    //
    std::string serialize() const;

private:
private:
    //
    // Construction handle used only inside this boundary's implementation, to
    // convert the vendored parser's representation into the engine tree.
    //
    // It is declared in a private section, so no consumer can name it, and the
    // parser's own types never appear in this header. The conversion is defined
    // in the boundary implementation only.
    struct Builder;

    friend struct Builder;

    // Document::parse drives the conversion through the construction handle.
    friend class Document;

    Type type_ = Type::Invalid;

    // Serialized JSON text. Kept only for scalar nodes.
    std::string source_;

    // Decoded content. Kept only for string nodes.
    std::string stringValue_;

    // Object keys, in document order.
    std::vector<std::string> keys_;

    // Object members in key order, or array elements in order.
    std::vector<Node> children_;

};

//
// One parsed document.
//
// parse() reads the whole text once and produces the engine tree. A failed parse
// produces an invalid document and a diagnostic message; it never produces a
// partially valid tree that a consumer could mistake for a usable one.
//
class Document
{
public:
    Document() = default;

    //
    // Parse a complete JSON document.
    //
    // Returns true on success. On failure it returns false, leaves the document
    // invalid and writes a diagnostic message.
    //
    // The input is a string view. The vendored parser works on NUL-terminated
    // pointers, so the text is copied once into an owned buffer. That single copy
    // is required for safety and is not a repeated parse.
    //
    static bool parse(std::string_view text, Document& output, std::string& message);

    bool valid() const;

    // Diagnostic message of a failed parse. Empty for a valid document.
    const std::string& failure() const;

    // The root value. Only meaningful when valid() is true.
    const Node& root() const;

    // Serialize the whole document compactly. Empty when the document is invalid.
    std::string serialize() const;

private:
    bool valid_ = false;
    std::string failure_;
    Node root_;
};

}

}

#endif // MORIARTY_ENGINE_JSON_H