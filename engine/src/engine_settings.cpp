//
// The effective engine configuration resolution (Mission 11.7, §1 and §2).
//
// Precedence: explicit command-line arguments, then the engine configuration
// file, then the compiled defaults. Every read goes through the existing
// configuration infrastructure; nothing here parses JSON itself.
//

#include "engine_settings.h"

#include <cstdlib>
#include <filesystem>

#include "moriarty/engine/tcp_transport.h"

namespace moriarty::engine
{

namespace
{

// Record one actionable diagnostic and mark the resolution invalid.
void reject(StartupConfiguration& output, const std::string& diagnostic)
{
    output.diagnostics.push_back(diagnostic);
    output.valid = false;
}

}

std::string moriartyHomeDirectory()
{
    const char* home = ::getenv("HOME");

    if (home == nullptr || *home == '\0')
        return std::string();

    return std::string(home) + "/.moriarty";
}

std::string defaultEngineDirectory(const std::string& homeDirectory)
{
    return homeDirectory.empty() ? std::string() : homeDirectory + "/engine";
}

std::string defaultEngineConfigurationPath(const std::string& homeDirectory)
{
    const std::string engine = defaultEngineDirectory(homeDirectory);

    return engine.empty() ? std::string() : engine + "/config.json";
}

std::string defaultProviderConfigurationPath(const std::string& homeDirectory)
{
    return homeDirectory.empty() ? std::string() : homeDirectory + "/moriarty-providers.json";
}

std::string defaultEngineStorageRoot(const std::string& homeDirectory)
{
    return defaultEngineDirectory(homeDirectory);
}

int resolveStartupConfiguration(const ProductionEnginePaths& paths,
                                StartupConfiguration& output)
{
    namespace fs = std::filesystem;

    output = StartupConfiguration();

    const std::string home = moriartyHomeDirectory();

    if (home.empty() && paths.storageRoot.empty())
    {
        reject(output,
               "the HOME environment variable is not set, so the permanent engine "
               "locations (~/.moriarty/engine) cannot be established; name "
               "--engine-storage-root explicitly");
        return 1;
    }

    // --- The engine configuration file ---------------------------------------
    const bool explicitConfiguration = !paths.engineConfiguration.empty();

    output.engineConfigurationPath = explicitConfiguration
        ? paths.engineConfiguration
        : defaultEngineConfigurationPath(home);

    if (!output.engineConfigurationPath.empty())
    {
        configuration::LoadDiagnostic diagnostic;

        if (!configuration::loadFile(output.engineConfigurationPath,
                                     output.engineConfiguration, diagnostic))
        {
            if (explicitConfiguration)
            {
                // An explicitly named file that cannot be used is invalid: the
                // named value is never silently substituted with a default.
                reject(output, "the engine configuration file named with --engine-config "
                               "could not be used: " + diagnostic.describe()
                           + "; correct the file or remove the argument");
                return 1;
            }

            if (diagnostic.kind != configuration::LoadFailure::FileNotFound)
            {
                // The default file exists but could not be read or parsed:
                // reported, never silently defaulted over.
                reject(output, "the default engine configuration file could not be used: "
                               + diagnostic.describe()
                           + "; correct the file or remove it");
                return 1;
            }

            // The default file is absent: the compiled defaults stand and the
            // absence is stated rather than fabricated.
            output.engineConfigurationPath.clear();
        }
        else
        {
            output.engineConfigurationFound = true;
        }
    }

    // --- The listening address and port --------------------------------------
    transport::TcpTransportSettings transportSettings;

    if (output.engineConfigurationFound)
    {
        std::string message;

        if (!transport::TcpTransportSettings::loadFromConfiguration(
                output.engineConfiguration, transportSettings, message))
        {
            reject(output, "the engine configuration transport section is invalid: "
                           + message + "; correct the file");
            return 1;
        }
    }

    output.listenAddress = transportSettings.address;

    if (paths.portExplicit)
        output.port = paths.port;
    else
        output.port = transportSettings.port;

    if (output.port < 0 || output.port > 65535)
    {
        reject(output, "the listening port " + std::to_string(output.port)
                       + " is outside 0..65535; 0 requests an operating-system-"
                         "assigned ephemeral port");
        return 1;
    }

    // --- The engine storage root ---------------------------------------------
    const std::string compiledStorageRoot = defaultEngineStorageRoot(home);

    if (paths.storageRoot.empty() && output.engineConfigurationFound)
    {
        std::string configured;
        std::string message;

        if (!output.engineConfiguration.optionalString(
                "database.storageRoot", compiledStorageRoot, configured, message))
        {
            reject(output, "database.storageRoot is invalid: " + message
                           + "; correct the file");
            return 1;
        }

        output.storageRoot = configured.empty() ? compiledStorageRoot : configured;
    }
    else
    {
        output.storageRoot = paths.storageRoot.empty() ? compiledStorageRoot
                                                       : paths.storageRoot;
    }

    if (output.storageRoot.empty())
    {
        reject(output, "the engine storage root is empty; name --engine-storage-root "
                       "or configure database.storageRoot");
        return 1;
    }

    // --- The provider configuration location ---------------------------------
    const bool explicitProviderConfiguration = !paths.providerConfiguration.empty();

    bool providerConfigured = explicitProviderConfiguration;

    output.providerConfigurationPath = explicitProviderConfiguration
        ? paths.providerConfiguration
        : defaultProviderConfigurationPath(home);

    if (output.engineConfigurationFound && !explicitProviderConfiguration
        && output.engineConfiguration.has("providers.config"))
    {
        std::string configuredProvider;
        std::string message;

        if (!output.engineConfiguration.getString(
                "providers.config", configuredProvider, message))
        {
            reject(output, "providers.config is invalid: " + message + "; correct the file");
            return 1;
        }

        if (!configuredProvider.empty())
        {
            output.providerConfigurationPath = configuredProvider;
            providerConfigured = true;
        }
    }

    if (!output.providerConfigurationPath.empty())
    {
        std::error_code code;

        if (fs::is_regular_file(output.providerConfigurationPath, code) && !code)
            output.providerConfigurationFound = true;
        else if (providerConfigured)
        {
            // A configured or explicitly named provider file that does not
            // exist is reported, never silently defaulted over.
            reject(output, "the provider configuration file "
                           + output.providerConfigurationPath
                           + " does not exist; correct providers.config, the "
                             "--providers-config argument, or create the file");
            return 1;
        }
    }

    // --- The registered project seeds ----------------------------------------
    if (output.engineConfigurationFound && output.engineConfiguration.has("projects"))
    {
        const json::Node* projects = output.engineConfiguration.root().member("projects");

        if (projects == nullptr || !projects->isArray())
        {
            reject(output, "\"projects\" must be an array of project objects; correct the file");
            return 1;
        }

        std::size_t index = 0;

        for (const json::Node& entry : projects->children())
        {
            if (!entry.isObject())
            {
                reject(output, "projects[" + std::to_string(index)
                               + "] is not an object; correct the file");
                return 1;
            }

            const json::Node* workspace = entry.member("workspace");

            if (workspace == nullptr || !workspace->isString())
            {
                reject(output, "projects[" + std::to_string(index)
                               + "] must name a \"workspace\" string; correct the file");
                return 1;
            }

            ProjectSeed seed;
            std::string message;

            if (!workspace->asString(seed.workspace, message))
            {
                reject(output, "projects[" + std::to_string(index)
                               + "] names a workspace that could not be read; correct the file");
                return 1;
            }

            if (seed.workspace.empty())
            {
                reject(output, "projects[" + std::to_string(index)
                               + "] names an empty workspace; correct the file");
                return 1;
            }

            const json::Node* name = entry.member("name");

            if (name != nullptr && !name->isNull())
            {
                if (!name->asString(seed.name, message))
                {
                    reject(output, "projects[" + std::to_string(index)
                                   + "] names a \"name\" that is not a string; correct the file");
                    return 1;
                }
            }

            output.projectSeeds.push_back(seed);
            ++index;
        }
    }

    // --- The existing engine configuration options ---------------------------
    // The tool invocation purpose is validated here so a wrong-typed value is
    // reported at startup with an actionable diagnostic; the inference
    // settings continue to load it through the published configuration store.
    if (output.engineConfigurationFound)
    {
        bool invocationPurpose = true;
        std::string message;

        if (!output.engineConfiguration.optionalBoolean(
                "tools.invocationPurpose", invocationPurpose, invocationPurpose, message))
        {
            reject(output, "tools.invocationPurpose is invalid: " + message
                           + "; correct the file");
            return 1;
        }
    }

    return output.valid ? 0 : 1;
}

}