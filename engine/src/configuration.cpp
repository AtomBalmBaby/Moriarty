#include "moriarty/engine/configuration.h"

#include <fstream>
#include <sstream>
#include <limits>

namespace moriarty::engine::configuration
{

namespace
{

// Quote a path in a diagnostic message.
std::string quoted(std::string_view path)
{
    return "\"" + std::string(path) + "\"";
}

// Describe a path that names no value.
std::string pathAbsent(std::string_view path)
{
    return quoted(path) + " has no value";
}

// Whether every character of a segment is a decimal digit.
bool isIndexSegment(std::string_view segment)
{
    if (segment.empty())
        return false;

    for (const char character : segment)
    {
        if (character < '0' || character > '9')
            return false;
    }

    return true;
}

// Convert an index segment to an array index, refusing anything that does not
// fit. A manual conversion is used rather than a throwing one so a malformed
// path is reported instead of propagating an exception.
bool parseIndex(std::string_view segment, std::size_t& index)
{
    std::size_t value = 0;

    for (const char character : segment)
    {
        const std::size_t digit = static_cast<std::size_t>(character - '0');

        if (value > (std::numeric_limits<std::size_t>::max() - digit) / 10u)
            return false;

        value = value * 10u + digit;
    }

    index = value;
    return true;
}

}

bool LoadDiagnostic::succeeded() const
{
    return kind == LoadFailure::None;
}

std::string LoadDiagnostic::describe() const
{
    if (succeeded())
        return std::string();

    return path + ": " + message;
}

Configuration::Configuration(json::Document&& document)
    : document_(std::move(document)),
      loaded_(document_.valid() && document_.root().isObject())
{
}

Configuration::Configuration(json::Node root)
    : subtree_(std::move(root)),
      loaded_(true)
{
}

bool Configuration::loaded() const
{
    return loaded_;
}

const json::Node& Configuration::root() const
{
    // A document-backed configuration reads its root from the document; a
    // section-backed configuration holds its own subtree. A document that is
    // not valid has no root to read, so the selection is made on validity.
    return document_.valid() ? document_.root() : subtree_;
}

const json::Node* Configuration::resolve(std::string_view path, std::string& message) const
{
    message.clear();

    if (!loaded_)
    {
        message = "the configuration is not loaded";
        return nullptr;
    }

    const json::Node* current = &root();
    std::size_t start = 0;

    while (start <= path.size())
    {
        std::size_t end = path.find('.', start);
        const std::size_t stop = end == std::string_view::npos ? path.size() : end;
        const std::string_view segment = path.substr(start, stop - start);

        if (segment.empty())
        {
            message = quoted(path) + " contains an empty path segment";
            return nullptr;
        }

        if (current->isObject())
        {
            const json::Node* next = current->member(segment);
            if (next == nullptr)
            {
                message = pathAbsent(path);
                return nullptr;
            }
            current = next;
        }
        else if (current->isArray() && isIndexSegment(segment))
        {
            std::size_t index = 0;

            if (!parseIndex(segment, index))
            {
                message = quoted(path) + " contains an index that does not fit";
                return nullptr;
            }
            const json::Node* next = current->element(index);
            if (next == nullptr)
            {
                message = quoted(path) + " has no element at index " + std::string(segment);
                return nullptr;
            }
            current = next;
        }
        else
        {
            message = quoted(path)
                + " cannot be resolved: "
                + (current->isArray() ? "array" : "not an object")
                + " at segment " + std::string(segment);
            return nullptr;
        }

        if (end == std::string_view::npos)
            break;

        start = end + 1;
    }

    return current;
}

bool Configuration::has(std::string_view path) const
{
    std::string message;
    return resolve(path, message) != nullptr;
}

bool Configuration::getString(std::string_view path, std::string& value,
                              std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    return node->asString(value, message);
}

bool Configuration::getInteger(std::string_view path, std::int64_t& value,
                               std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    return node->asInteger(value, message);
}

bool Configuration::getNumber(std::string_view path, double& value,
                              std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    return node->asNumber(value, message);
}

bool Configuration::getBoolean(std::string_view path, bool& value,
                               std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    return node->asBoolean(value, message);
}

bool Configuration::requireString(std::string_view path, std::string& value,
                                  std::string& message) const
{
    return getString(path, value, message);
}

bool Configuration::requireInteger(std::string_view path, std::int64_t& value,
                                   std::string& message) const
{
    return getInteger(path, value, message);
}

bool Configuration::requireNumber(std::string_view path, double& value,
                                  std::string& message) const
{
    return getNumber(path, value, message);
}

bool Configuration::requireBoolean(std::string_view path, bool& value,
                                   std::string& message) const
{
    return getBoolean(path, value, message);
}

bool Configuration::optionalString(std::string_view path, std::string defaultValue,
                                   std::string& value, std::string& message) const
{
    if (!has(path))
    {
        value = defaultValue;
        return true;
    }

    return getString(path, value, message);
}

bool Configuration::optionalInteger(std::string_view path, std::int64_t defaultValue,
                                    std::int64_t& value, std::string& message) const
{
    if (!has(path))
    {
        value = defaultValue;
        return true;
    }

    return getInteger(path, value, message);
}

bool Configuration::optionalNumber(std::string_view path, double defaultValue,
                                   double& value, std::string& message) const
{
    if (!has(path))
    {
        value = defaultValue;
        return true;
    }

    return getNumber(path, value, message);
}

bool Configuration::optionalBoolean(std::string_view path, bool defaultValue,
                                    bool& value, std::string& message) const
{
    if (!has(path))
    {
        value = defaultValue;
        return true;
    }

    return getBoolean(path, value, message);
}

bool Configuration::section(std::string_view path, Configuration& output,
                            std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    if (!node->isObject())
    {
        message = quoted(path) + " is not an object";
        return false;
    }

    output = Configuration(*node);
    return true;
}

bool Configuration::getStringArray(std::string_view path, std::vector<std::string>& values,
                                   std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    if (!node->isArray())
    {
        message = quoted(path) + " is not an array";
        return false;
    }

    values.clear();
    values.reserve(node->size());

    for (const json::Node& child : node->children())
    {
        std::string value;
        if (!child.asString(value, message))
            return false;

        values.push_back(value);
    }

    return true;
}

bool Configuration::getIntegerArray(std::string_view path, std::vector<std::int64_t>& values,
                                    std::string& message) const
{
    const json::Node* node = resolve(path, message);
    if (node == nullptr)
        return false;

    if (!node->isArray())
    {
        message = quoted(path) + " is not an array";
        return false;
    }

    values.clear();
    values.reserve(node->size());

    for (const json::Node& child : node->children())
    {
        std::int64_t value = 0;
        if (!child.asInteger(value, message))
            return false;

        values.push_back(value);
    }

    return true;
}

bool loadText(std::string_view text, const std::string& sourceName,
              Configuration& output, LoadDiagnostic& diagnostic)
{
    diagnostic.kind = LoadFailure::None;
    diagnostic.path = sourceName;
    diagnostic.message.clear();

    output = Configuration();

    if (text.size() > maximumConfigurationBytes)
    {
        diagnostic.kind = LoadFailure::FileRead;
        diagnostic.message = "exceeds the configuration size bound";
        return false;
    }

    json::Document document;
    std::string message;

    if (!json::Document::parse(text, document, message))
    {
        diagnostic.kind = LoadFailure::Parse;
        diagnostic.message = message;
        return false;
    }

    if (!document.root().isObject())
    {
        diagnostic.kind = LoadFailure::RootNotObject;
        diagnostic.message = "the document root is not an object";
        return false;
    }

    output = Configuration(std::move(document));
    return true;
}

bool readFileText(const std::string& path, std::string& text, LoadDiagnostic& diagnostic)
{
    diagnostic.kind = LoadFailure::None;
    diagnostic.path = path;
    diagnostic.message.clear();

    text.clear();

    std::ifstream file(path, std::ios::binary);

    if (!file.is_open())
    {
        diagnostic.kind = LoadFailure::FileNotFound;
        diagnostic.message = "the configuration file could not be opened";
        return false;
    }

    if (!file.good())
    {
        diagnostic.kind = LoadFailure::FileRead;
        diagnostic.message = "the configuration file could not be read";
        return false;
    }

    std::ostringstream contents;
    contents << file.rdbuf();

    if (file.bad())
    {
        diagnostic.kind = LoadFailure::FileRead;
        diagnostic.message = "the configuration file could not be read completely";
        return false;
    }

    text = contents.str();

    if (text.size() > maximumConfigurationBytes)
    {
        diagnostic.kind = LoadFailure::FileRead;
        diagnostic.message = "exceeds the configuration size bound";
        return false;
    }

    return true;
}

bool loadFile(const std::string& path, Configuration& output, LoadDiagnostic& diagnostic)
{
    output = Configuration();

    std::string text;

    if (!readFileText(path, text, diagnostic))
        return false;

    return loadText(text, path, output, diagnostic);
}

}