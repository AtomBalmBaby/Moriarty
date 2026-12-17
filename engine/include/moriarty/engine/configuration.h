#ifndef MORIARTY_ENGINE_CONFIGURATION_H
#define MORIARTY_ENGINE_CONFIGURATION_H

//
// Native configuration loading for the Moriarty engine.
//
// A configuration is a JSON document read from an explicitly named file and
// queried by path. This is deliberately a small mechanism, not a configuration
// framework:
//
//  - One retrieval vocabulary: string, integer, number, boolean, section and
//    string or integer array. There are no hundreds of individual accessors.
//  - Required retrieval reports what is missing; optional retrieval reports the
//    same thing only when the value is present but has the wrong type, and
//    otherwise yields its defined default.
//  - A value is never coerced into a type it does not have. An invalid type is
//    reported with the path and the kind actually found.
//  - File access and parse failure are reported distinctly, so a consumer can
//    tell a missing file from a malformed one.
//
// The mechanism is general: engine settings, database settings, transport
// settings and provider configuration all load through it.
//
// Not present here: watching, automatic reload, environment or editor overlay,
// schema registration, or any configuration editing. Those are later concerns.
//
// Governing requirements: Assignment 3.1 §5, specification §14, the native
// coding conventions.
//

#include <cstdint>
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

#include "moriarty/engine/json.h"

namespace moriarty::engine::configuration
{

// Why a configuration could not be loaded. These are distinct so a consumer can
// report accurately instead of collapsing every failure into one message.
enum class LoadFailure
{
    // Nothing failed.
    None,

    // The named file does not exist or cannot be opened.
    FileNotFound,

    // The file exists but could not be read, or exceeded the size bound.
    FileRead,

    // The file was read but is not valid JSON.
    Parse,

    // The JSON is valid but its root is not an object.
    RootNotObject
};

// Diagnostic of one load attempt. Never contains configuration contents.
struct LoadDiagnostic
{
    LoadFailure kind = LoadFailure::None;

    // The file that was attempted.
    std::string path;

    // What went wrong, in words a consumer can report.
    std::string message;

    bool succeeded() const;

    // One-line description for diagnostics and reporting.
    std::string describe() const;
};

// Bound on a configuration file's size. Configuration documents are small; this
// keeps a mistaken or hostile path from consuming unbounded memory (invariant
// A8). Exceeding it is reported as FileRead.
constexpr std::size_t maximumConfigurationBytes = 8u * 1024u * 1024u;

//
// One loaded configuration.
//
// A Configuration owns the values it holds. A section obtained from one is a
// copy of its subtree, so it never references a document that could be released
// while the section is still in use.
//
class Configuration
{
public:
    Configuration() = default;

    // Constructed from a parsed document. Only meaningful when the document is
    // valid and its root is an object.
    explicit Configuration(json::Document&& document);

    // Whether this configuration holds usable values.
    bool loaded() const;

    // Whether a path names a value.
    bool has(std::string_view path) const;

    //
    // Typed retrieval by path.
    //
    // A path is a dot-separated sequence of object keys, or of array indices
    // where the current value is an array, for example "evidence.storage" or
    // "features.0". Returns false and writes a diagnostic message when the path
    // is absent or the value has another kind.
    //
    bool getString(std::string_view path, std::string& value, std::string& message) const;
    bool getInteger(std::string_view path, std::int64_t& value, std::string& message) const;
    bool getNumber(std::string_view path, double& value, std::string& message) const;
    bool getBoolean(std::string_view path, bool& value, std::string& message) const;

    //
    // Required retrieval. Absence and wrong type are both reported.
    //
    bool requireString(std::string_view path, std::string& value, std::string& message) const;
    bool requireInteger(std::string_view path, std::int64_t& value, std::string& message) const;
    bool requireNumber(std::string_view path, double& value, std::string& message) const;
    bool requireBoolean(std::string_view path, bool& value, std::string& message) const;

    //
    // Optional retrieval with a defined default.
    //
    // An absent path yields the default and succeeds. A present value of the
    // wrong kind is reported and fails: a typo in a configuration file is an
    // error, not a silent fallback.
    //
    bool optionalString(std::string_view path, std::string defaultValue,
                        std::string& value, std::string& message) const;
    bool optionalInteger(std::string_view path, std::int64_t defaultValue,
                         std::int64_t& value, std::string& message) const;
    bool optionalNumber(std::string_view path, double defaultValue,
                        double& value, std::string& message) const;
    bool optionalBoolean(std::string_view path, bool defaultValue,
                         bool& value, std::string& message) const;

    //
    // Nested object access. The section is copied out, so it stays valid
    // independently of this configuration.
    //
    bool section(std::string_view path, Configuration& output, std::string& message) const;

    //
    // Array access.
    //
    bool getStringArray(std::string_view path, std::vector<std::string>& values,
                        std::string& message) const;
    bool getIntegerArray(std::string_view path, std::vector<std::int64_t>& values,
                         std::string& message) const;

    // The root value. Only meaningful when loaded() is true.
    const json::Node& root() const;

private:
    friend class ConfigurationLoader;

    // Internal: a configuration built from one subtree node.
    explicit Configuration(json::Node root);

    // Resolve a path to its value, or report why it could not be resolved.
    const json::Node* resolve(std::string_view path, std::string& message) const;

    json::Document document_;
    json::Node subtree_;
    bool loaded_ = false;
};

// Read a file's text without interpreting it.
//
// Used where the blocking read must be isolated from the processing context and
// interpretation happens elsewhere, which is what the configuration state
// machine does. Reports file-access failure only; it does not parse.
bool readFileText(const std::string& path, std::string& text, LoadDiagnostic& diagnostic);

// Load a configuration from already-read text. Used by fixtures and by the
// configuration state machine after its isolated read completes.
bool loadText(std::string_view text, const std::string& sourceName,
              Configuration& output, LoadDiagnostic& diagnostic);

// Load a configuration file by explicit path. The read happens here, so a
// consumer that must not block its processing context should arrange it
// elsewhere; the configuration state machine does exactly that.
bool loadFile(const std::string& path, Configuration& output, LoadDiagnostic& diagnostic);

}

#endif // MORIARTY_ENGINE_CONFIGURATION_H