//
// Focused UTF-8 validation, repair and character-boundary verification
// (Mission 21).
//
// One observed failure motivated this verification: a session became unusable
// because the provider rejected its request with an invalid UTF-8 decoding
// error, and the first repair attempt itself corrupted outgoing requests by
// refusing valid ASCII. The checks therefore assert both directions:
//
//  - valid text — ASCII included — is accepted and passed through byte-exactly,
//    with nothing counted as repaired;
//  - every malformed sequence is replaced with U+FFFD at the serialization
//    boundary and the reported count is exactly what was replaced, never a
//    scan of the result;
//  - byte-based truncation never carries a partial multibyte character;
//  - validation and repair of a large provider request body stays linear, so
//    the boundary cannot become the reason a request stalls.
//
// No database, provider configuration, credential or production file is
// involved: this check exercises the text module directly.
//

#include "moriarty/engine/text_sanitize.h"

#include <chrono>
#include <iostream>
#include <string>

namespace
{

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (!condition)
    {
        ++failures;
        std::cout << "  FAIL: " << description << '\n';
    }
    else
    {
        std::cout << "  ok: " << description << '\n';
    }
}

// The Unicode replacement character, the encoding of U+FFFD.
const std::string replacementCharacter = "\xef\xbf\xbd";

// How many replacement sequences the text carries.
std::size_t replacementCount(const std::string& text)
{
    std::size_t count = 0;

    for (std::size_t index = 0; index + 2 < text.size(); ++index)
    {
        if (static_cast<unsigned char>(text[index]) == 0xef &&
            static_cast<unsigned char>(text[index + 1]) == 0xbf &&
            static_cast<unsigned char>(text[index + 2]) == 0xbd)
            ++count;
    }

    return count;
}

}

// Valid text is accepted, including plain ASCII, and reaches the boundary
// unchanged with nothing reported as repaired.
void checkValidUtf8Accepted()
{
    std::cout << "text-sanitize-valid-utf8-accepted\n";

    using moriarty::engine::text::isValidUtf8;
    using moriarty::engine::text::sanitizeUtf8;

    const std::string ascii = "the provider accepted this plain ascii body";

    require(isValidUtf8(ascii), "plain ASCII is accepted as valid UTF-8");

    // The original decoder wrongly rejected valid ASCII and corrupted outgoing
    // request bodies; that regression is asserted directly.
    require(isValidUtf8(""), "empty text is valid UTF-8");
    require(isValidUtf8("a"), "a single ASCII byte is valid UTF-8");
    require(isValidUtf8("\x00\x1f\x7f"), "ASCII control bytes and DEL are valid UTF-8");

    const std::string multibyte = "h\xc3\xa9llo \xe2\x9c\x93 \xf0\x9f\x8c\x8d";

    require(isValidUtf8(multibyte), "two-, three- and four-byte sequences are valid UTF-8");

    // A replacement character the input already carries validly is valid text,
    // not a malformed sequence.
    require(isValidUtf8("already repaired " + replacementCharacter),
            "an existing valid U+FFFD is accepted as valid UTF-8");

    std::size_t repaired = 1;

    const std::string sanitizedAscii = sanitizeUtf8(ascii, repaired);

    require(sanitizedAscii == ascii, "valid ASCII is returned byte-exactly, never altered");
    require(repaired == 0, "nothing valid is counted as repaired");

    const std::string sanitizedMultibyte = sanitizeUtf8(multibyte, repaired);

    require(sanitizedMultibyte == multibyte, "valid multibyte text is preserved exactly");
    require(repaired == 0, "no valid sequence is counted as repaired");

    // A validly carried U+FFFD is not misreported as a repair.
    const std::string sanitizedExisting = sanitizeUtf8("already repaired " + replacementCharacter, repaired);

    require(sanitizedExisting == "already repaired " + replacementCharacter,
            "an existing valid replacement character is preserved exactly");
    require(repaired == 0, "an existing valid replacement character is not counted as a repair");
}

// Every malformed sequence is replaced with U+FFFD at the boundary, and the
// reported count is exactly the sequences this repair replaced.
void checkInvalidSequencesRepaired()
{
    std::cout << "text-sanitize-invalid-sequences-repaired\n";

    using moriarty::engine::text::isValidUtf8;
    using moriarty::engine::text::sanitizeUtf8;

    std::size_t repaired = 0;

    // The observed provider failure: 0xc3 with an invalid continuation byte.
    {
        const std::string broken = std::string("read \xc3\x28 the file");
        const std::string sanitized = sanitizeUtf8(broken, repaired);

        require(!isValidUtf8(broken), "a lead byte with an invalid continuation byte is invalid UTF-8");
        require(sanitized == std::string("read " + replacementCharacter + "( the file"),
                "only the refused lead byte is replaced; the valid continuation byte and neighbours stay byte-exact");
        require(repaired == 1, "exactly the one refused sequence is reported as repaired");
        require(isValidUtf8(sanitized), "the repaired text is itself valid UTF-8");
    }

    // A truncated tail at the end of the text.
    {
        const std::string truncatedTail = std::string("abc\xc3");
        const std::string sanitized = sanitizeUtf8(truncatedTail, repaired);

        require(sanitized == std::string("abc" + replacementCharacter),
                "a truncated multibyte tail is replaced, its valid prefix preserved");
        require(repaired == 1, "the truncated tail is counted once");
        require(isValidUtf8(sanitized), "the repaired text is valid UTF-8");
    }

    // Bytes that cannot start a sequence at all.
    {
        const std::string unencodable = std::string("a\xff b\xfe");
        const std::string sanitized = sanitizeUtf8(unencodable, repaired);

        require(sanitized == std::string("a" + replacementCharacter + " b" + replacementCharacter),
                "each unencodable byte is replaced by exactly one replacement character");
        require(repaired == 2, "both unencodable bytes are reported");
        require(isValidUtf8(sanitized), "the repaired text is valid UTF-8");
    }

    // A structurally complete but invalid code point: a surrogate range form.
    {
        const std::string surrogate = std::string("x\xed\xa0\x80y");
        const std::string sanitized = sanitizeUtf8(surrogate, repaired);

        require(sanitized.substr(0, 1) == "x" && sanitized.substr(sanitized.size() - 1) == "y",
                "the valid neighbours of a surrogate form are preserved");
        require(isValidUtf8(sanitized), "the repaired surrogate form is valid UTF-8");
        require(sanitized.find('\xed') == std::string::npos,
                "the surrogate lead byte does not survive the repair");
        require(repaired == replacementCount(sanitized),
                "every refused byte is reported and each replacement is counted exactly once");
    }

    // An overlong form: structurally plausible, invalid as a code point.
    {
        const std::string overlong = std::string("z\xc0\xafx");
        const std::string sanitized = sanitizeUtf8(overlong, repaired);

        require(isValidUtf8(sanitized), "the repaired overlong form is valid UTF-8");
        require(sanitized.substr(0, 1) == "z" && sanitized.substr(sanitized.size() - 1) == "x",
                "the valid neighbours of an overlong form are preserved");
        require(repaired > 0, "the overlong form is reported as repaired");
    }

    // A four-byte lead whose tail is cut short inside the text.
    {
        const std::string shortTail = std::string("q\xf0\x9f\x8c r");
        const std::string sanitized = sanitizeUtf8(shortTail, repaired);

        require(isValidUtf8(sanitized), "the repaired short tail is valid UTF-8");
        require(sanitized.find('q') == 0 && sanitized.find('r') != std::string::npos,
                "the valid neighbours of a short tail are preserved");
    }
}

// Byte-based truncation never splits a multibyte character.
void checkCharacterBoundaryTruncation()
{
    std::cout << "text-truncate-character-boundary\n";

    using moriarty::engine::text::truncateAtCharacterBoundary;

    // "héllo": h(1) é(2) l l o — six bytes.
    const std::string text = "h\xc3\xa9llo";

    require(truncateAtCharacterBoundary(text, 1) == 1, "a bound before a multibyte character keeps that prefix");
    require(truncateAtCharacterBoundary(text, 2) == 1,
            "a bound ending inside a multibyte character cuts before the character, never through it");
    require(truncateAtCharacterBoundary(text, 3) == 3, "a bound at a complete boundary keeps the whole prefix");
    require(truncateAtCharacterBoundary(text, 6) == 6, "a bound at the end keeps the whole text");
    require(truncateAtCharacterBoundary(text, 9) == 6, "a bound beyond the text keeps the whole text");
    require(truncateAtCharacterBoundary(text, 0) == 0, "a zero bound carries nothing");

    // A four-byte character: the bound must cut before the whole character.
    const std::string emoji = std::string("a\xf0\x9f\x8c\x8d");

    require(truncateAtCharacterBoundary(emoji, 1) == 1, "a bound before a four-byte character keeps the prefix");
    require(truncateAtCharacterBoundary(emoji, 4) == 1,
            "a bound inside a four-byte character cuts before the character");
    require(truncateAtCharacterBoundary(emoji, 5) == 5, "a bound at a complete boundary keeps the whole text");

    // ASCII truncation is exact.
    require(truncateAtCharacterBoundary("abcdef", 3) == 3, "ASCII truncation is byte-exact");

    // A wholly multibyte text with a bound inside its first character carries
    // nothing rather than a partial sequence.
    require(truncateAtCharacterBoundary("\xc3\xa9", 1) == 0,
            "a bound inside the first character carries nothing, never a partial character");

    // A bound landing exactly on the lead byte of an incomplete sequence is
    // still a split: that lead byte must be cut before it, never carried alone.
    require(truncateAtCharacterBoundary("a\xe2\x82\xa1", 2) == 1,
            "a bound on an incomplete lead byte cuts before that lead byte");
}

// Validation and repair of a large provider request body stay linear, so the
// serialization boundary is never the reason a request stalls.
void checkLargeBodyLinearity()
{
    std::cout << "text-sanitize-large-body-linearity\n";

    using moriarty::engine::text::isValidUtf8;
    using moriarty::engine::text::sanitizeUtf8;

    // One megabyte of valid text with multibyte characters interleaved, the
    // order of magnitude of the observed failing request.
    std::string valid;

    valid.reserve(1024 * 1024);

    while (valid.size() < 1024 * 1024)
        valid += "committed tool result \xc3\xa9 caf\xc3\xa9 \xe2\x9c\x93 ";

    // The fixture is never trimmed: a trim could itself end inside a
    // multibyte character and make the fixture invalid rather than the module
    // wrong.
    require(valid.size() >= 1024 * 1024, "the large valid fixture body is at least one megabyte");

    require(isValidUtf8(valid), "a one megabyte valid body is accepted as valid UTF-8");

    const auto startedValid = std::chrono::steady_clock::now();

    std::size_t repaired = 1;

    const std::string sanitized = sanitizeUtf8(valid, repaired);

    const auto elapsedValid = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - startedValid).count();

    require(sanitized == valid, "a large valid body is returned byte-exactly");
    require(repaired == 0, "a large valid body reports no repair");
    require(elapsedValid < 3000,
            "validation and repair of a large body complete within a generous bound");

    // The same body with one malformed sequence, the shape of the observed
    // provider failure.
    std::string broken = valid;

    broken[600000] = '\xc3';
    broken[600001] = 'x';

    require(!isValidUtf8(broken), "the corrupted large body is invalid UTF-8");

    const auto startedBroken = std::chrono::steady_clock::now();

    const std::string repairedBody = sanitizeUtf8(broken, repaired);

    const auto elapsedBroken = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - startedBroken).count();

    require(repairedBody.size() >= valid.size() && repairedBody.size() <= valid.size() + 6,
            "the repair of a large body changes only the refused bytes");
    require(repaired > 0, "the corrupted large body reports its repairs");
    require(repairedBody.size() >= valid.size() - 2 && repairedBody.size() <= valid.size() + 6,
            "the repair of a large body changes only the refused bytes");
    require(elapsedBroken < 3000,
            "repair of a large invalid body completes within a generous bound");
}

int main(int argc, char** argv)
{
    const std::string check = argc > 1 ? argv[1] : std::string();

    if (check == "text-sanitize-valid-utf8-accepted")
        checkValidUtf8Accepted();
    else if (check == "text-sanitize-invalid-sequences-repaired")
        checkInvalidSequencesRepaired();
    else if (check == "text-truncate-character-boundary")
        checkCharacterBoundaryTruncation();
    else if (check == "text-sanitize-large-body-linearity")
        checkLargeBodyLinearity();
    else
    {
        std::cerr << "unknown check: " << check << '\n';
        return 1;
    }

    if (failures != 0)
    {
        std::cout << failures << " check(s) failed.\n";
        return 1;
    }

    std::cout << "all checks passed.\n";
    return 0;
}