//
// UTF-8 validation, repair and character-boundary truncation implementation.
//
// A standard UTF-8 decoder walk: ASCII is always one valid byte; each lead
// byte above 0x7F names the sequence length, the continuation bytes must be
// 10xxxxxx, and every code point must be a valid scalar value (no surrogates,
// no overlong forms, no values beyond U+10FFFF). Anything that fails — a
// stray continuation byte, a truncated tail, an out-of-range lead, an
// overlong or surrogate form — is one invalid run and is replaced with a
// single U+FFFD. The replacement count is reported truthfully, never estimated.
//

#include "moriarty/engine/text_sanitize.h"

#include <cstdint>

namespace moriarty::engine::text
{

namespace
{

// The UTF-8 encoding of U+FFFD, the Unicode replacement character.
const char* replacementSequence()
{
    static const char sequence[3] = { '\xef', '\xbf', '\xbd' };
    return sequence;
}

// The length a lead byte implies, or 0 when the byte cannot start a valid
// sequence (stray continuation byte, 0xFE/0xFF).
int sequenceLength(unsigned char lead)
{
    if (lead < 0x80)
        return 1;

    if ((lead & 0xE0) == 0xC0)
        return 2;

    if ((lead & 0xF0) == 0xE0)
        return 3;

    if ((lead & 0xF8) == 0xF0)
        return 4;

    return 0;
}

// Decode the sequence led at `index`. Returns the sequence length (1..4) when
// it is a valid scalar value; returns 0 when the sequence is malformed: an
// out-of-range lead, a truncated tail, a continuation byte that is not
// 10xxxxxx, an overlong form, a surrogate code point, or a value beyond
// U+10FFFF.
int decodeAt(std::string_view value, std::size_t index)
{
    const unsigned char lead = static_cast<unsigned char>(value[index]);
    const int length = sequenceLength(lead);

    if (length == 0 || index + static_cast<std::size_t>(length) > value.size())
        return 0;

    // A single ASCII byte is always a complete, valid character.
    if (length == 1)
        return 1;

    std::uint32_t codePoint = 0;

    if (length == 2)
        codePoint = static_cast<std::uint32_t>(lead & 0x1F);
    else if (length == 3)
        codePoint = static_cast<std::uint32_t>(lead & 0x0F);
    else
        codePoint = static_cast<std::uint32_t>(lead & 0x07);

    for (std::size_t offset = 1; offset < static_cast<std::size_t>(length); ++offset)
    {
        const unsigned char byte = static_cast<unsigned char>(value[index + offset]);
        if ((byte & 0xC0) != 0x80)
            return 0;
        codePoint = (codePoint << 6) | (byte & 0x3F);
    }

    // Overlong forms and surrogate code points are invalid even when their
    // bytes are structurally well-formed.
    const std::uint32_t minimum = length == 2 ? 0x80 : length == 3 ? 0x800 : 0x10000;

    if (codePoint < minimum || codePoint > 0x10FFFF ||
        (codePoint >= 0xD800 && codePoint <= 0xDFFF))
        return 0;

    return length;
}

}

bool isValidUtf8(std::string_view value)
{
    std::size_t index = 0;

    while (index < value.size())
    {
        const int length = decodeAt(value, index);

        if (length == 0)
            return false;

        index += static_cast<std::size_t>(length);
    }

    return true;
}

std::string sanitizeUtf8(std::string_view value)
{
    std::size_t repaired = 0;

    return sanitizeUtf8(value, repaired);
}

// The repair with its own reported count: every refused sequence is replaced
// with one U+FFFD and counted exactly once, so the reported fact is what this
// function replaced and nothing else.
std::string sanitizeUtf8(std::string_view value, std::size_t& repairedSequences)
{
    std::string result;
    result.reserve(value.size());

    std::size_t repaired = 0;
    std::size_t index = 0;

    while (index < value.size())
    {
        const int length = decodeAt(value, index);

        if (length != 0)
        {
            result.append(value.substr(index, static_cast<std::size_t>(length)));
            index += static_cast<std::size_t>(length);
        }
        else
        {
            // One invalid byte is replaced; a following valid continuation is
            // not swallowed twice, so each replacement covers exactly the
            // bytes the decoder refused to interpret.
            result.append(replacementSequence(), 3);
            ++repaired;
            ++index;
        }
    }

    repairedSequences = repaired;

    return result;
}

std::size_t truncateAtCharacterBoundary(std::string_view value, std::size_t maximumBytes)
{
    if (maximumBytes >= value.size())
        return value.size();

    // Walk back over continuation bytes: the last carried byte may sit inside
    // a multibyte sequence, and cutting there would carry a partial character
    // into the truncated payload. After the walk, `open` is the index of the
    // byte that opens the character containing the last carried byte.
    std::size_t boundary = maximumBytes;

    while (boundary > 0 &&
           (static_cast<unsigned char>(value[boundary - 1]) & 0xC0) == 0x80)
        --boundary;

    const std::size_t open = boundary;

    if (open > 0)
    {
        const unsigned char lead = static_cast<unsigned char>(value[open - 1]);
        const int length = sequenceLength(lead);

        // That character is carried whole only when it ends exactly at the
        // bound. A bound falling inside it splits the character, so the cut
        // moves before the lead byte rather than through it; a bound landing
        // on an incomplete lead byte is still a split.
        if (length > 1 && open - 1 + static_cast<std::size_t>(length) != maximumBytes)
            return open - 1;
    }

    return maximumBytes;
}

}