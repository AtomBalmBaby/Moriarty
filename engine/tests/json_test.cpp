/**
 * Focused native verification for the Assignment 3.1 JSON processing boundary.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interface: the vendored parser with its recorded local corrections, behind the
 * engine's JSON boundary. No test double of the parser or the boundary is used.
 *
 * The Unicode and surrogate-pair checks are the behavioural verification of the
 * local correction recorded in engine/third_party/simpleson/PROVENANCE.md: the
 * upstream decoder dropped escaped non-ASCII content, and the corrected decoder
 * must not do so.
 */

#include <iostream>
#include <string>
#include <vector>

#include "moriarty/engine/json.h"

using namespace moriarty::engine;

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

// Parse a document and report whether it succeeded.
bool parseDocument(const std::string& text, json::Document& document, std::string& message)
{
    return json::Document::parse(text, document, message);
}

namespace checks
{

void checkValidParse()
{
    json::Document document;
    std::string message;

    require(parseDocument("{\"a\":1,\"b\":\"text\",\"c\":true,\"d\":null}", document, message),
            "a document with every value kind parses");
    require(document.valid(), "the document is valid");
    require(message.empty(), "a successful parse reports no message");

    const json::Node& root = document.root();

    require(root.isObject(), "the root is an object");
    require(root.size() == 4, "the root holds four members");

    std::int64_t integer = 0;
    require(root.member("a")->asInteger(integer, message) && integer == 1,
            "an integer value is retrieved as an integer");

    std::string text;
    require(root.member("b")->asString(text, message) && text == "text",
            "a string value is retrieved as a string");

    bool flag = false;
    require(root.member("c")->asBoolean(flag, message) && flag,
            "a boolean value is retrieved as a boolean");

    require(root.member("d")->isNull(), "a null value is recognized as null");

    require(root.member("a")->isNumber(), "an integer is a number kind");
    require(!root.member("a")->isString(), "an integer is not a string kind");
}

void checkSerializeRoundTrip()
{
    json::Document document;
    std::string message;

    require(parseDocument("{\"a\":1,\"b\":[1,2,3],\"c\":{\"d\":\"e\"}}", document, message),
            "a nested document parses");

    const std::string serialized = document.serialize();

    require(serialized == "{\"a\":1,\"b\":[1,2,3],\"c\":{\"d\":\"e\"}}",
            "serialization is compact and preserves the document");

    json::Document reparsed;
    require(parseDocument(serialized, reparsed, message), "the serialized document reparses");
    require(reparsed.serialize() == serialized, "serialize then parse then serialize is stable");

    json::Document invalid;
    require(invalid.serialize().empty(), "an invalid document has no serialization");
}

void checkUnicodeAndSurrogatePairs()
{
    json::Document document;
    std::string message;
    std::string value;

    // Escaped non-ASCII. The upstream decoder dropped this silently.
    require(parseDocument("{\"s\":\"caf\\u00e9\"}", document, message),
            "an escaped non-ASCII document parses");
    require(document.root().member("s")->asString(value, message) && value == "caf\xc3\xa9",
            "caf\\u00e9 decodes to the UTF-8 bytes of U+00E9, not to nothing");

    // A supplementary code point written as a surrogate pair.
    require(parseDocument("{\"s\":\"\\uD83D\\uDE00\"}", document, message),
            "a surrogate-pair escape parses");
    require(document.root().member("s")->asString(value, message)
                && value == "\xf0\x9f\x98\x80",
            "a surrogate pair reconstructs one supplementary code point as UTF-8");

    // Escaped ASCII inside a non-ASCII string, so ordering is preserved.
    require(parseDocument("{\"s\":\"\\u0041\\u00e9\\u0042\"}", document, message),
            "mixed escapes parse");
    require(document.root().member("s")->asString(value, message) && value == "A" "\xc3\xa9" "B",
            "escapes decode in document order");

    // A lone surrogate has no UTF-8 representation and must be refused, not
    // repaired, so information is never silently altered.
    require(!parseDocument("{\"s\":\"\\uD83D\"}", document, message),
            "a lone surrogate is refused rather than silently repaired");

    // A high surrogate followed by something that is not a low surrogate cannot
    // form a code point, so it is refused rather than left as a lone surrogate.
    require(!parseDocument("{\"s\":\"\\uD800\\uE000\"}", document, message),
            "a high surrogate not followed by a low surrogate is refused");

    // Malformed hex digits.
    require(!parseDocument("{\"s\":\"\\uZZZZ\"}", document, message),
            "a malformed unicode escape is refused");

    // Raw bytes pass through unchanged: the boundary does not validate or
    // repair input, so nothing is silently altered.
    require(parseDocument("{\"s\":\"caf\xe9\"}", document, message),
            "a document carrying a raw non-UTF-8 byte parses");
    require(document.root().member("s")->asString(value, message) && value == "caf\xe9",
            "raw bytes are preserved byte for byte, not validated or repaired");
}

void checkEscapedStrings()
{
    json::Document document;
    std::string message;
    std::string value;

    require(parseDocument("{\"s\":\"a\\\"b\"}", document, message),
            "an escaped quotation mark parses");
    require(document.root().member("s")->asString(value, message) && value == "a\"b",
            "an escaped quotation mark decodes");

    require(parseDocument("{\"s\":\"a\\\\b\"}", document, message),
            "an escaped reverse solidus parses");
    require(document.root().member("s")->asString(value, message) && value == "a\\b",
            "an escaped reverse solidus decodes");

    require(parseDocument("{\"s\":\"a\\/b\"}", document, message),
            "an escaped solidus parses");
    require(document.root().member("s")->asString(value, message) && value == "a/b",
            "an escaped solidus decodes");

    require(parseDocument("{\"s\":\"a\\nb\\tc\"}", document, message),
            "named control short forms parse");
    require(document.root().member("s")->asString(value, message)
                && value == "a\nb\tc",
            "named control short forms decode to their characters");

    require(parseDocument("{\"s\":\"a\\bb\\fc\"}", document, message),
            "backspace and formfeed short forms parse");
    require(document.root().member("s")->asString(value, message)
                && value == "a\bb\fc",
            "backspace and formfeed short forms decode");

    require(parseDocument("{\"s\":\"a\\rc\"}", document, message),
            "carriage return short form parses");
    require(document.root().member("s")->asString(value, message) && value == "a\rc",
            "carriage return short form decodes");

    // An embedded NUL must survive, so information is not silently lost.
    require(parseDocument("{\"s\":\"a\\u0000b\"}", document, message),
            "an embedded NUL escape parses");
    require(document.root().member("s")->asString(value, message) && value.size() == 3,
            "an embedded NUL is retained rather than truncating the string");
    require(value[1] == '\0', "the retained character is a NUL");
}

void checkNestedStructures()
{
    json::Document document;
    std::string message;

    require(parseDocument(
        "{\"evidence\":{\"storage\":{\"maxProjectBytes\":64000000,\"enabled\":true},"
        "\"features\":[\"read_file\",\"grep\"]}}",
        document, message),
        "a deeply nested document parses");

    const json::Node& root = document.root();
    const json::Node* evidence = root.member("evidence");

    require(evidence != nullptr && evidence->isObject(), "a nested object is reachable");

    const json::Node* storage = evidence->member("storage");
    require(storage != nullptr && storage->isObject(), "a second-level object is reachable");

    std::int64_t limit = 0;
    require(storage->member("maxProjectBytes")->asInteger(limit, message)
                && limit == 64000000,
            "a deeply nested integer is retrieved correctly");

    bool enabled = false;
    require(storage->member("enabled")->asBoolean(enabled, message) && enabled,
            "a deeply nested boolean is retrieved correctly");

    const json::Node* features = evidence->member("features");
    require(features != nullptr && features->isArray() && features->size() == 2,
            "a nested array is reachable with its element count");

    std::string first;
    require(features->element(0)->asString(first, message) && first == "read_file",
            "a nested array element is retrieved by index");

    require(features->element(2) == nullptr, "an out-of-range element returns null");
    require(!root.member("absent"), "an absent member returns null");
    require(!root.hasKey("absent"), "an absent key is reported as absent");

    require(document.root().member("evidence")->member("features")->member("nope") == nullptr,
            "descending through the wrong kind returns null rather than throwing");
}

void checkMalformedInputRejection()
{
    json::Document document;
    std::string message;

    require(!parseDocument("", document, message), "empty input is refused");
    require(!parseDocument("{", document, message), "an unterminated object is refused");
    require(!parseDocument("{\"a\":}", document, message), "a missing value is refused");
    require(!parseDocument("{\"a\":1,}", document, message), "a trailing comma is refused");
    require(!parseDocument("[1,2", document, message), "an unterminated array is refused");
    require(!parseDocument("{\"a\":1} trailing", document, message),
            "trailing content after the document is refused, not silently ignored");
    require(!parseDocument("not json", document, message), "non-JSON text is refused");
    require(!parseDocument("{\"a\":1}{\"b\":2}", document, message),
            "two adjacent documents are refused");

    require(!document.valid(), "a refused parse leaves the document invalid");
    require(!message.empty(), "a refused parse reports a message");
}

void checkControlCharacterEscaping()
{
    // The corrected vendored encoder must not emit a raw control character.
    require(escapeJsonString("plain") == "plain", "printable text passes through unchanged");
    require(escapeJsonString("a\"b") == "a\\\"b", "a quotation mark is escaped");
    require(escapeJsonString("a\\b") == "a\\\\b", "a reverse solidus is escaped");
    require(escapeJsonString(std::string("a\nb")) == "a\\nb", "newline uses its named short form");
    require(escapeJsonString(std::string("a" "\x1F" "b")) == "a\\u001fb",
            "an unnamed control character is escaped as \\u00XX");
    // The length is given explicitly: constructing from a char pointer would
    // stop at the embedded NUL and hide the very thing being tested.
    require(escapeJsonString(std::string("a" "\x00" "b", 3)) == "a\\u0000b",
            "an embedded NUL is escaped rather than truncating");
    require(escapeJsonString(std::string("a" "\x7f" "b")) == std::string("a") + "\x7f" + "b",
            "0x7F passes through unchanged, which JSON permits");
    require(escapeJsonString("caf\xc3\xa9") == "caf\xc3\xa9",
            "valid UTF-8 passes through unchanged");

    // A serialized node round-trips through the boundary, so escaping and
    // decoding are inverses rather than two unrelated implementations.
    json::Document document;
    std::string message;

    require(parseDocument("{\"s\":\"a\\u0000b\\u001fc\"}", document, message),
            "a control-character document parses");

    const std::string serialized = document.root().member("s")->serialize();
    require(serialized == "\"a\\u0000b\\u001fc\"",
            "a string node serializes its control characters as escapes");

    // A serialized string node is a value, not a document, so it is wrapped to
    // be reparsed as a document. An invalid document has no root member, so the
    // member is checked before it is read.
    json::Document reparsed;
    const bool reparsedOk = parseDocument("{\"s\":" + serialized + "}", reparsed, message);
    require(reparsedOk, "the escaped serialization reparses as a document");

    const json::Node* member = reparsedOk ? reparsed.root().member("s") : nullptr;
    require(member != nullptr, "the reparsed document carries the member");

    std::string value;
    require(member != nullptr && member->asString(value, message) && value.size() == 5,
            "the escaped serialization round-trips without loss");
}

void checkNestingDepthBound()
{
    json::Document document;
    std::string message;

    // Within the bound.
    std::string within;
    for (std::size_t depth = 0; depth < json::maximumNestingDepth; depth++)
        within += "{\"a\":";
    within += "1";
    for (std::size_t depth = 0; depth < json::maximumNestingDepth; depth++)
        within += "}";

    require(parseDocument(within, document, message),
            "nesting within the bound parses");

    // Beyond the bound: reported, not accepted and not silently truncated.
    std::string beyond;
    for (std::size_t depth = 0; depth <= json::maximumNestingDepth; depth++)
        beyond += "{\"a\":";
    beyond += "1";
    for (std::size_t depth = 0; depth <= json::maximumNestingDepth; depth++)
        beyond += "}";

    require(!parseDocument(beyond, document, message),
            "nesting beyond the bound is refused");
    require(message.find("maximum depth") != std::string::npos,
            "the refusal names the nesting bound");

    // Arrays nest too.
    std::string arrayNesting;
    for (std::size_t depth = 0; depth <= json::maximumNestingDepth; depth++)
        arrayNesting += "[";
    arrayNesting += "1";
    for (std::size_t depth = 0; depth <= json::maximumNestingDepth; depth++)
        arrayNesting += "]";

    require(!parseDocument(arrayNesting, document, message),
            "array nesting beyond the bound is refused");
}

}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_json_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "JSON boundary verification check: " << check << '\n';

    if (check == "json-valid-parse")
        checks::checkValidParse();
    else if (check == "json-serialize-round-trip")
        checks::checkSerializeRoundTrip();
    else if (check == "json-unicode-and-surrogate-pairs")
        checks::checkUnicodeAndSurrogatePairs();
    else if (check == "json-escaped-strings")
        checks::checkEscapedStrings();
    else if (check == "json-nested-structures")
        checks::checkNestedStructures();
    else if (check == "json-malformed-input-rejection")
        checks::checkMalformedInputRejection();
    else if (check == "json-control-character-escaping")
        checks::checkControlCharacterEscaping();
    else if (check == "json-nesting-depth-bound")
        checks::checkNestingDepthBound();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}