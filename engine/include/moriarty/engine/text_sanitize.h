#ifndef MORIARTY_ENGINE_TEXT_SANITIZE_H
#define MORIARTY_ENGINE_TEXT_SANITIZE_H

//
// UTF-8 validation, repair and character-boundary truncation (Mission 21).
//
// One observed failure motivated this module: a session became unusable
// because the provider rejected its request with an invalid UTF-8 decoding
// error — committed tool results carried byte sequences that are not valid
// UTF-8, and every later request replayed them verbatim.
//
// The governing rules:
//
//  - Committed WAS evidence is preserved exactly: this module never rewrites
//    authoritative records. Repair happens only at the provider-facing
//    serialization boundary, so a previously affected session stays
//    recoverable without modifying or deleting its committed history.
//  - Invalid byte sequences are replaced with the Unicode replacement
//    character (U+FFFD) at the serialization boundary. Every outgoing
//    provider request therefore contains valid UTF-8.
//  - Byte-based truncation never splits a UTF-8 character: a bound that ends
//    inside a multibyte sequence cuts at the last complete character boundary,
//    so no truncated payload carries a partial character.
//

#include <cstddef>
#include <string>
#include <string_view>

namespace moriarty::engine::text
{

// Whether the whole text is valid UTF-8.
bool isValidUtf8(std::string_view value);

// The text with every invalid byte sequence replaced by U+FFFD (EF BF BD).
// Valid sequences pass through unchanged; valid text is returned identical to
// its input.
std::string sanitizeUtf8(std::string_view value);

// The same repair, additionally reporting how many byte sequences were
// replaced. The count is the sanitizer's own fact about what it replaced —
// never a scan of the result, which would also count replacement characters
// the input already carried validly.
std::string sanitizeUtf8(std::string_view value, std::size_t& repairedSequences);

// The largest byte length at or below `maximumBytes` that ends at a complete
// UTF-8 character boundary. A bound ending inside a multibyte character cuts
// before that character, never through it.
std::size_t truncateAtCharacterBoundary(std::string_view value, std::size_t maximumBytes);

}

#endif // MORIARTY_ENGINE_TEXT_SANITIZE_H