/**
 * Focused native verification for the Assignment 3.1 configuration loading.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interface. The fixtures under engine/tests/fixtures are sanitized verification
 * fixtures; they contain no credentials and no production values.
 */

#include <iostream>
#include <string>
#include <vector>

#include "moriarty/engine/configuration.h"

#ifndef MORIARTY_ENGINE_FIXTURE_DIR
#define MORIARTY_ENGINE_FIXTURE_DIR "engine/tests/fixtures"
#endif

using namespace moriarty::engine::configuration;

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

std::string fixturePath(const std::string& name)
{
    return std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/" + name;
}

std::string readFixture(const std::string& name)
{
    std::string text;
    LoadDiagnostic diagnostic;

    if (!readFileText(fixturePath(name), text, diagnostic))
    {
        std::cout << "  fixture unreadable: " << diagnostic.describe() << '\n';
        ++failures;
        return std::string();
    }

    return text;
}

namespace checks
{

void checkFileAccessFailure()
{
    Configuration configuration;
    LoadDiagnostic diagnostic;

    const bool loaded = loadFile(fixturePath("no-such-configuration.json"),
                                 configuration, diagnostic);

    require(!loaded, "a missing configuration file is reported as a failure");
    require(diagnostic.kind == LoadFailure::FileNotFound,
            "a missing file is distinguished from a read failure");
    require(!diagnostic.succeeded(), "the diagnostic reports failure");
    require(diagnostic.path == fixturePath("no-such-configuration.json"),
            "the diagnostic names the file that was attempted");
    require(!diagnostic.message.empty(), "the diagnostic carries a message");
    require(!configuration.loaded(), "no configuration is produced from a failed load");
}

void checkParseFailure()
{
    Configuration configuration;
    LoadDiagnostic diagnostic;

    const bool loaded = loadFile(fixturePath("malformed.json"), configuration, diagnostic);

    require(!loaded, "a malformed configuration file is reported as a failure");
    require(diagnostic.kind == LoadFailure::Parse,
            "a malformed file is distinguished from a file-access failure");
    require(!diagnostic.message.empty(), "a parse failure carries the parser message");
    require(!configuration.loaded(), "no configuration is produced from a malformed file");
}

void checkRootNotObject()
{
    Configuration configuration;
    LoadDiagnostic diagnostic;

    const bool loaded = loadText("[1, 2, 3]", "inline-array", configuration, diagnostic);

    require(!loaded, "an array root is not a configuration");
    require(diagnostic.kind == LoadFailure::RootNotObject,
            "a non-object root is reported distinctly");

    // The parser accepts an object or an array root only, so a scalar document
    // is refused at parse rather than reaching the root-kind check.
    const bool scalar = loadText("\"text\"", "inline-string", configuration, diagnostic);
    require(!scalar && diagnostic.kind == LoadFailure::Parse,
            "a scalar root is refused at parse, not silently accepted");
}

void checkRequiredValues()
{
    const std::string text = readFixture("engine.json");
    Configuration configuration;
    LoadDiagnostic diagnostic;

    require(loadText(text, "engine.json", configuration, diagnostic),
            "a valid engine configuration loads");
    require(configuration.loaded(), "the configuration is loaded");

    std::string message;
    std::string identity;
    require(configuration.requireString("engine.identity.id", identity, message)
                && identity == "moriarty-native-engine-development",
            "a required string is retrieved from a nested path");

    std::int64_t limit = 0;
    require(configuration.requireInteger("engine.limits.maxFrameBytes", limit, message)
                && limit == 1048576,
            "a required integer is retrieved from a nested path");

    bool enabled = false;
    require(configuration.requireBoolean("evidence.storage.enabled", enabled, message)
                && enabled,
            "a required boolean is retrieved from a nested path");

    std::int64_t busyTimeout = 0;
    require(configuration.requireInteger("database.busyTimeoutMs", busyTimeout, message)
                && busyTimeout == 5000,
            "a required integer is retrieved from another section");

    require(!configuration.requireString("engine.identity.absent", identity, message),
            "an absent required value is reported as missing");
    require(message.find("has no value") != std::string::npos,
            "the missing-value diagnostic names the absence");
    require(message.find("engine.identity.absent") != std::string::npos,
            "the missing-value diagnostic names the path");
}

void checkOptionalValuesAndDefaults()
{
    Configuration configuration;
    LoadDiagnostic diagnostic;

    require(loadText("{\"limits\":{\"maxFrameBytes\":1048576}}", "inline", configuration,
                     diagnostic),
            "an inline configuration loads");

    std::string message;
    std::string region;

    require(configuration.optionalString("engine.region", "unset", region, message)
                && region == "unset",
            "an absent optional string yields its defined default");

    std::int64_t retries = 0;
    require(configuration.optionalInteger("database.retries", 3, retries, message)
                && retries == 3,
            "an absent optional integer yields its defined default");

    double threshold = 0.0;
    require(configuration.optionalNumber("search.threshold", 0.08, threshold, message)
                && threshold == 0.08,
            "an absent optional number yields its defined default");

    bool verbose = false;
    require(configuration.optionalBoolean("diagnostics.verbose", true, verbose, message)
                && verbose,
            "an absent optional boolean yields its defined default");

    std::int64_t limit = 0;
    require(configuration.optionalInteger("limits.maxFrameBytes", 1, limit, message)
                && limit == 1048576,
            "a present optional integer is used instead of its default");

    // A present value of the wrong kind is an error, not a silent fallback.
    std::string wrongType;
    require(!configuration.optionalString("limits.maxFrameBytes", "fallback", wrongType, message),
            "an optional value of the wrong type is reported rather than defaulted");
    require(message.find("number value where a string is required") != std::string::npos,
            "the invalid-type diagnostic names the kind actually found");
}

void checkInvalidValueTypes()
{
    const std::string text = readFixture("engine-invalid-types.json");
    Configuration configuration;
    LoadDiagnostic diagnostic;

    require(loadText(text, "engine-invalid-types.json", configuration, diagnostic),
            "a configuration with wrong-typed values still loads");
    require(configuration.loaded(), "the configuration is loaded");

    std::string message;
    std::int64_t limit = 0;

    require(!configuration.getInteger("engine.limits.maxFrameBytes", limit, message),
            "a string where an integer is required is refused");
    require(message.find("string value where an integer is required") != std::string::npos,
            "the diagnostic names the required kind and the kind found");

    require(!configuration.getInteger("engine.limits.maxQueueDepth", limit, message),
            "a floating-point value is refused where an integer is required");
    require(message.find("floating-point value where an integer is required") != std::string::npos,
            "the diagnostic distinguishes a float from an integer");

    double threshold = 0.0;
    require(configuration.getNumber("engine.limits.maxQueueDepth", threshold, message)
                && threshold == 1.5,
            "the same value is retrieved as a number");

    bool foreignKeys = false;
    require(!configuration.getBoolean("database.foreignKeys", foreignKeys, message),
            "a string where a boolean is required is refused");
    require(message.find("string value where a boolean is required") != std::string::npos,
            "the boolean diagnostic names both kinds");

    std::vector<std::string> features;
    require(!configuration.getStringArray("features", features, message),
            "a scalar where an array is required is refused");
    require(message.find("is not an array") != std::string::npos,
            "the array diagnostic names the mismatch");
}

void checkNestedAndArrayAccess()
{
    const std::string text = readFixture("engine.json");
    Configuration configuration;
    LoadDiagnostic diagnostic;

    require(loadText(text, "engine.json", configuration, diagnostic),
            "a valid engine configuration loads");

    std::string message;

    Configuration storage;
    require(configuration.section("evidence.storage", storage, message) && storage.loaded(),
            "a nested section is retrieved as its own configuration");

    std::int64_t maxBlob = 0;
    require(storage.requireInteger("maxBlobBytes", maxBlob, message) && maxBlob == 2000000,
            "a section's own values are retrieved by relative path");

    std::string evictionOrder;
    require(storage.requireString("evictionOrder", evictionOrder, message)
                && evictionOrder == "oldest_unfavourited_first",
            "a section's string value is retrieved");

    Configuration backoff;
    require(configuration.section("commands.pollingBackoff", backoff, message),
            "a second nested section is retrieved");

    std::int64_t multiplier = 0;
    require(backoff.requireInteger("multiplier", multiplier, message) && multiplier == 2,
            "a second section's value is retrieved");

    std::vector<std::string> features;
    require(configuration.getStringArray("features", features, message) && features.size() == 3,
            "an array of strings is retrieved");
    require(features.size() == 3 && features[0] == "read_file",
            "array elements keep their document order");

    require(!configuration.section("features", storage, message),
            "an array is not retrieved as a section");
    require(!configuration.section("engine.identity.id", storage, message),
            "a scalar is not retrieved as a section");

    require(configuration.has("commands.pollingBackoff.initialMs"),
            "presence is reported for a nested path");
    require(!configuration.has("commands.pollingBackoff.absent"),
            "absence is reported for a nested path");
}

}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_configuration_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "configuration verification check: " << check << '\n';
    std::cout << "SANITIZED FIXTURES: no credentials and no production values.\n";

    if (check == "configuration-file-access-failure")
        checks::checkFileAccessFailure();
    else if (check == "configuration-parse-failure")
        checks::checkParseFailure();
    else if (check == "configuration-root-not-object")
        checks::checkRootNotObject();
    else if (check == "configuration-required-values")
        checks::checkRequiredValues();
    else if (check == "configuration-optional-values-and-defaults")
        checks::checkOptionalValuesAndDefaults();
    else if (check == "configuration-invalid-value-types")
        checks::checkInvalidValueTypes();
    else if (check == "configuration-nested-and-array-access")
        checks::checkNestedAndArrayAccess();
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