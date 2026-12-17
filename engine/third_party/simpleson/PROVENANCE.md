# Simpleson — vendored provenance and local modifications

**Vendored into:** `engine/third_party/simpleson/`
**Assignment:** 3.1 — JSON and native configuration infrastructure
**Date of vendoring:** 2026-12-16

## 1. Upstream identity

| Property | Value |
|---|---|
| Project | `gregjesl/simpleson` |
| Upstream revision vendored | `master` at commit `5de8b8138f6f2e5f64a918d92fb37d43dbb255ee` |
| Files vendored | `json.h`, `json.cpp` |
| Licence | MIT, "Copyright (c) 2018 Gregory Eslinger" — retained verbatim as `LICENSE.md` |
| Version reported upstream | 1.1.0 |
| Dependencies | none; standard library only (`<string>`, `<vector>`, `<utility>`, `<cstdio>`, `<stdexcept>`, `<cctype>`, `<string.h>`, `<assert.h>`) |
| Retrieval | `curl` of the raw `master` files on the development host, 2026-12-16 |
| File sizes as retrieved | `json.h` 36270 bytes, `json.cpp` 30174 bytes, `LICENSE` 1073 bytes |

The MIT licence obliges retention of the copyright and permission notice. `LICENSE.md`
is the unmodified upstream text and must travel with any redistribution of this code.

## 2. Why this library

Specification §19.7.1 names Simpleson as the preferred initial parser candidate, with
its Unicode decoding deficiency required to be investigated and corrected before
adoption. Assignment 0 §7.1 recorded it as exactly two files, no external dependencies,
C++98 source that compiles under C++20, MIT licensing, and CI coverage across Windows,
Ubuntu, macOS and ESP32.

The assignment's direction — "prefer the small existing library with focused corrections
over introducing a substantially larger dependency or writing another JSON parser from
scratch" — is followed. `nlohmann/json` is not introduced.

## 3. Known upstream limitations that remain

These are **not** corrected here. They are recorded so consumers do not assume otherwise.

1. **Whole-document residency.** The parsed document is held entirely in memory. The
   upstream project states it is not suitable for very large datasets (over about
   100 MB).
2. **Linear key lookup.** Object storage is a `std::vector<std::pair<std::string,
   std::string>>`; `has_key`, `get`, `set` and `list_keys` scan linearly. There are no
   iterators; traversal is index-based.
3. **Recursive parsing.** Arrays and objects allocate nested `reader` objects, so deeply
   nested documents consume stack during parse. The engine's JSON boundary adds its own
   explicit nesting-depth guard during node conversion; it does **not** remove the
   library's own recursive parse depth, which remains a real limit.
4. **Proxies outlive nothing.** `proxy` and `const_proxy` hold references to their source
   `jobject`. A proxy must not outlive the object it references.
5. **Comparison serializes.** `jobject::operator==` serializes both operands and compares
   the strings.
6. **`pretty()` does not escape object keys.** Pretty printing emits keys without JSON
   escaping. The engine does not use `pretty()`.
7. **`encode_string` cannot carry an embedded NUL.** It takes a NUL-terminated pointer,
   so a NUL inside the string terminates the input. The engine serializes strings through
   the engine's own `std::string_view` escaping instead, which handles an embedded NUL.

## 4. Local modifications (complete record)

Every change is marked in the vendored source with the comment
`Local correction (Assignment 3.1)`. `json.h` is **unmodified**. All modifications are in
`json.cpp`.

### 4.1 Explicit `[[fallthrough]]` annotations — five sites

The build enables `-Werror` with `-Wimplicit-fallthrough=3` (native coding conventions
§2 requirement 7). The vendored source contains five deliberate fallthroughs already
labelled by an upstream comment (`// Fall through deliberate`), but the comment text is
not recognised by GCC at warning level 3, so the build failed with five warnings.

Each site now carries the upstream comment plus a standard `[[fallthrough]];`
annotation. The control flow is unchanged; the fallthrough is simply made explicit and
compiler-checked. The five sites are the guarded-state patterns in
`reader::push_string`, `reader::push_array`, `reader::push_object`, and two in
`reader::push_number`.

**Effect on behaviour:** none.

### 4.2 `decode_string` — Unicode escape decoding

**Defect confirmed present upstream.** At the time of vendoring, `json.cpp` contained:

```cpp
case 'u':
    // #todo Unicode support
    index += 4;
    break;
```

The escape was validated syntactically by the reader but the decoder **skipped it
without converting it**, so any string containing escaped non-ASCII was silently
corrupted. This is the deficiency Assignment 0 §7.1 and specification §19.7.1 identified.

**Correction.** The four hexadecimal digits are now read and converted to a code point,
which is emitted as UTF-8. A following `\uDC00`–`\uDCFF` low surrogate is combined with a
preceding `\uD800`–`\uDBFF` high surrogate into one supplementary code point. Malformed
digits are refused with `json::parsing_error("Invalid unicode escape")`.

Three helpers were added above `decode_string` in an anonymous namespace:
`hexadecimalValue`, `readCodePoint`, `appendHexPair` and `appendUtf8`.

**Lone surrogate policy.** A lone surrogate has no UTF-8 representation. It is refused
explicitly with `json::parsing_error("Lone surrogate in unicode escape")` rather than
repaired or replaced. Code points above `0x10FFFF` are refused with
`json::parsing_error("Unicode escape out of range")`. Refusing is deliberate: silently
substituting U+FFFD would alter information, which the assignment forbids.

**Effect on behaviour:** documents containing escaped non-ASCII now decode correctly
instead of losing those characters. Documents containing a lone surrogate or an
out-of-range code point now fail instead of succeeding with corrupted content.

### 4.3 `encode_string` — control character escaping

**Defect.** Only `\b`, `\f`, `\n`, `\r`, `\t` were escaped. Every other byte below
`0x20` was passed through raw, producing text that is not valid JSON and cannot be
parsed back.

**Correction.** Every remaining control character is escaped as `\u00XX` (lowercase
hex). Every other byte, including `0x7F`, passes through unchanged, which JSON permits.

This rule now matches the engine's own common escaping mechanism exactly, so the two
implementations do not disagree. An earlier draft of this correction also escaped
`0x7F`; that was removed so the rule is identical in both places rather than
divergent between the library encoder and the engine boundary.

**Effect on behaviour:** produced documents are now parseable. The embedded-NUL limit
in §3 item 7 is unchanged and remains a documented constraint of this function's
signature.

### 4.5 `is_control_character` — the solidus escape

**Defect, found by verification rather than by reading.** `is_control_character`
accepted `b`, `f`, `n`, `r`, `t`, `"` and `\` but not `/`. Meanwhile `encode_string`
emits `/` as `\/` and `decode_string` handles `\/`. The library therefore produced a
document its own parser could not read back: `{"s":"a\/b"}` was refused.

**Correction.** `/` is accepted as a control character. It is a valid JSON escape.

**Effect on behaviour:** documents containing `\/` now parse. This is a round-trip
correctness fix, and it was only discovered because a focused test asserted that the
escaped-solidus case decodes. Reading the source alone would not have shown it.

### 4.6 Trailing separator rejection

**Defect, confirmed by direct probing.** A comma immediately followed by the closing
character was accepted:

```text
ACCEPTED {"a":1,}
ACCEPTED [1,2,]
```

In `jobject::parse` the loop exits at the closing character before any further entry is
parsed, so the comma is never validated. `parse_array` reaches the same outcome.

**Correction.** After a comma, whitespace is skipped and a following closing character
is refused with `json::parsing_error("Unexpected trailing separator")`. Documents with
an interior double comma were already refused and remain refused.

**Effect on behaviour:** malformed documents with a trailing separator are now rejected
instead of silently accepted. This is required by the assignment's malformed-input
rejection requirement.

### 4.4 `jobject::parse` — trailing content rejection

**Defect.** After the closing brace or bracket the function advanced one character and
returned. Anything following the document was silently ignored, so
`{"a":1} trailing garbage` parsed successfully.

**Correction.** Whitespace after the closing character is skipped and any remaining
content is refused with `json::parsing_error("Unexpected trailing content")`. The whole
document must be consumed.

**Effect on behaviour:** malformed documents with trailing content are now rejected
instead of partially accepted. This is required by the assignment's malformed-input
rejection requirement and by "JSON input must not silently lose or corrupt information".

## 5. Verification of the corrected library

The corrected `json.cpp` compiles under the project's exact warning configuration:

```text
g++ -std=c++20 -Wall -Wextra -Wpedantic -Werror -Wimplicit-fallthrough=3
```

with **zero warnings and zero errors** (GCC 16.2.1, Red Hat, on the development host),
and the whole native tree builds with zero warnings under the same configuration.

Behavioural verification of every correction above is through the engine's own focused
native tests in `engine/tests/json_test.cpp`, registered as eight named CTest checks:

```text
json-valid-parse
json-serialize-round-trip
json-unicode-and-surrogate-pairs
json-escaped-strings
json-nested-structures
json-malformed-input-rejection
json-control-character-escaping
json-nesting-depth-bound
```

Corrections 4.2, 4.5 and 4.6 are each covered by a named assertion, and the round-trip
check in `json-control-character-escaping` asserts that escaping and decoding are
inverses rather than two unrelated implementations.

Full results are recorded in
`docs/native-engine/Assignment_03_1_JSON_and_Configuration.md`.