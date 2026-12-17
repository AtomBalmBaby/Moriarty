#include "configuration_demo.h"

#include <chrono>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

#ifndef MORIARTY_ENGINE_FIXTURE_DIR
#define MORIARTY_ENGINE_FIXTURE_DIR "engine/tests/fixtures"
#endif

namespace moriarty::engine
{

namespace
{

// Bounded settlement window. The reads are real file reads on their own execution
// contexts, so the window is generous rather than tuned to one machine's timing.
constexpr std::size_t settlementPassLimit = 2000;
constexpr std::size_t diagnosticObservationPasses = 12;

std::string fixturePath(const std::string& name)
{
    return std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/" + name;
}

std::string chosenPath(const std::string& requested, const std::string& fixture)
{
    return requested.empty() ? fixture : requested;
}

std::string describe(const std::optional<std::string>& value)
{
    return value.has_value() ? *value : std::string("(not set)");
}

std::string describe(const std::optional<std::int64_t>& value)
{
    return value.has_value() ? std::to_string(*value) : std::string("(not set)");
}

std::string describe(const std::optional<bool>& value)
{
    if (!value.has_value())
        return "(not set)";

    return *value ? "true" : "false";
}

void printHeader()
{
    std::cout << "Moriarty native engine development build\n";
    std::cout << "Assignment 3.1: JSON processing, configuration loading and provider interpretation\n";
    std::cout << '\n';
    std::cout << "The loading code below is the production implementation. The configuration files it\n";
    std::cout << "reads are SANITIZED FIXTURES derived from the real formats. They contain no\n";
    std::cout << "credentials and no production values.\n";
    std::cout << "No inference endpoint is contacted and no credential is disclosed.\n";
    std::cout << '\n';
}

// Report readiness through the existing diagnostic infrastructure by observing the
// registered collection. No diagnostic consumer is required.
void reportReadiness(const StateMachineList& machines,
                     const configuration::ConfigurationStore& store)
{
    std::cout << "--- readiness through the diagnostic snapshot ---\n";

    const auto snapshot = machines.diagnosticSnapshot();

    if (snapshot.empty())
    {
        std::cout << "no instances remain registered; the loader has been retired.\n";
    }
    else
    {
        for (const InstanceDiagnostic& record : snapshot)
        {
            std::cout << "instance " << record.id << " [" << record.implementation << "] = "
                      << record.stateName << '\n';
        }
    }

    std::cout << "published readiness: ";

    switch (store.readiness())
    {
    case configuration::Readiness::Ready:
        std::cout << "Ready\n";
        break;

    case configuration::Readiness::Failed:
        std::cout << "Failed\n";
        break;

    default:
        std::cout << "NotReady\n";
        break;
    }

    std::cout << "configurations published: " << store.publishedCount() << '\n';
    std::cout << '\n';
}

void reportEngineConfiguration(const configuration::Configuration& engine,
                               const std::string& sourceName)
{
    std::cout << "--- engine configuration: " << sourceName << " ---\n";

    std::string message;
    std::string identity;

    if (engine.requireString("engine.identity.id", identity, message))
        std::cout << "engine identity: " << identity << '\n';
    else
        std::cout << "engine identity missing: " << message << '\n';

    std::int64_t maxFrameBytes = 0;

    if (engine.getInteger("engine.limits.maxFrameBytes", maxFrameBytes, message))
        std::cout << "maximum frame bytes: " << maxFrameBytes << '\n';
    else
        std::cout << "maximum frame bytes unreadable: " << message << '\n';

    // Required versus optional, and defined defaults.
    std::string region;

    if (engine.optionalString("engine.region", "unset", region, message))
        std::cout << "engine region: " << region << " (defined default, path absent)\n";

    double threshold = 0.0;

    if (engine.optionalNumber("search.rerankThreshold", 0.08, threshold, message))
        std::cout << "rerank threshold: " << threshold
                  << " (defined default, path absent)\n";

    bool verbose = false;

    if (engine.optionalBoolean("diagnostics.verbose", true, verbose, message))
        std::cout << "diagnostics verbose: " << (verbose ? "true" : "false")
                  << " (defined default, path absent)\n";

    // Nested section access, and array access.
    configuration::Configuration storage;
    std::string storageMessage;

    if (engine.section("evidence.storage", storage, storageMessage))
    {
        std::int64_t maxProjectBytes = 0;
        std::string evictionOrder;

        std::cout << "nested section evidence.storage:\n";

        if (storage.getInteger("maxProjectBytes", maxProjectBytes, storageMessage))
            std::cout << "  max project bytes: " << maxProjectBytes << '\n';

        if (storage.getString("evictionOrder", evictionOrder, storageMessage))
            std::cout << "  eviction order: " << evictionOrder << '\n';
    }
    else
    {
        std::cout << "nested section evidence.storage unavailable: "
                  << storageMessage << '\n';
    }

    std::vector<std::string> features;

    if (engine.getStringArray("features", features, message))
    {
        std::cout << "features: ";
        for (const std::string& feature : features)
            std::cout << feature << " ";
        std::cout << '\n';
    }
    else
    {
        std::cout << "features unavailable: " << message << '\n';
    }

    std::cout << '\n';
}

void reportProviderConfiguration(const provider::ProviderConfiguration& providers,
                                 const std::string& sourceName)
{
    std::cout << "--- provider configuration: " << sourceName << " ---\n";
    std::cout << "entries loaded: " << providers.size() << '\n';

    if (providers.hasProblems())
    {
        std::cout << "reported problems:\n";
        for (const std::string& problem : providers.problems())
            std::cout << "  " << problem << '\n';
    }
    else
    {
        std::cout << "no problems reported.\n";
    }

    std::cout << '\n';
    std::cout << "--- role resolution ---\n";

    for (const provider::Role role : {provider::Role::Chat, provider::Role::Intent,
                                      provider::Role::Fim, provider::Role::Embedding})
    {
        const provider::ProviderEntry* entry = providers.findByRole(role);

        if (entry == nullptr)
        {
            std::cout << provider::describeRole(role) << ": no configured provider\n";
            continue;
        }

        std::cout << provider::describeRole(role) << ": " << entry->label
                  << " [" << entry->id << "]\n";
    }

    std::cout << '\n';
    std::cout << "--- representative settings of the Intent provider ---\n";

    const provider::ProviderEntry* intent = providers.findByRole(provider::Role::Intent);

    if (intent == nullptr)
    {
        std::cout << "no provider is configured for the Intent role.\n";
        std::cout << '\n';
        return;
    }

    std::cout << "provider identity: " << intent->provider << '\n';
    std::cout << "provider kind: " << provider::describeProviderKind(intent->kind) << '\n';
    std::cout << "model identifier: " << intent->modelName << '\n';
    std::cout << "endpoint hostname: " << describe(intent->apiHostname) << '\n';
    std::cout << "endpoint protocol: " << describe(intent->apiProtocol) << '\n';
    std::cout << "endpoint port: " << describe(intent->apiPort) << '\n';
    std::cout << "endpoint path: " << describe(intent->apiPath) << '\n';
    std::cout << "reasoning effort: " << describe(intent->reasoningEffort) << '\n';
    std::cout << "repository level: " << describe(intent->repositoryLevel) << '\n';

    std::cout << "credential reference: "
              << (intent->hasCredentialReference ? "present" : "absent") << '\n';

    if (intent->hasCredentialReference)
    {
        // Only the storage key is reported. It is a reference, never a credential.
        std::cout << "credential resolves through: " << intent->credentialStorageKey << '\n';
    }

    std::cout << "native communication supported: "
              << (intent->nativeCommunicationSupported ? "yes" : "no") << '\n';
    std::cout << "Parsing this configuration is not supporting communication with it: the\n";
    std::cout << "native engine has no transport or inference integration yet.\n";

    std::cout << '\n';
    std::cout << "--- preserved provider-specific properties ---\n";

    const provider::ProviderEntry* extra =
        providers.findById("sanitized-with-extra-properties");

    if (extra == nullptr)
    {
        std::cout << "no entry with provider-specific properties in this file.\n";
    }
    else
    {
        for (const auto& property : extra->additionalProperties)
            std::cout << "  " << property.first << " = " << property.second << '\n';
    }

    std::cout << '\n';
}

void reportFailureCase(const std::string& name, const std::string& path,
                       configuration::ConfigurationTarget target)
{
    configuration::ConfigurationStore store;
    StateMachineList machines;

    const std::vector<configuration::ConfigurationRequest> requests = {
        configuration::ConfigurationRequest{name, path, target}
    };

    auto loader = machines.create<configuration::ConfigurationLoader>(store, requests);

    std::size_t passes = 0;
    while (!loader->isFinished() && passes < settlementPassLimit)
    {
        machines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    std::cout << "--- failure case: " << name << " ---\n";
    std::cout << "file attempted: " << path << '\n';
    std::cout << "loader failures recorded: " << loader->failureCount() << '\n';

    for (const std::string& failure : loader->failures())
        std::cout << "  " << failure << '\n';

    std::cout << "published readiness: "
              << (store.readiness() == configuration::Readiness::Failed ? "Failed"
                                                                       : "not Failed") << '\n';
    std::cout << "configurations published: " << store.publishedCount() << '\n';
    std::cout << "A failure is reported, not compensated for, and nothing is published as\n";
    std::cout << "available.\n";
    std::cout << '\n';
}

}

int runConfigurationDemonstration(const ConfigurationDemoPaths& paths)
{
    printHeader();

    const std::string enginePath =
        chosenPath(paths.engineConfiguration, fixturePath("engine.json"));
    const std::string providerPath =
        chosenPath(paths.providerConfiguration, fixturePath("providers.json"));

    StateMachineList machines;
    DiagnosticPublisher publisher(256);

    EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "Moriarty native engine development build";
    identity.syntheticWorkload = true;

    // The diagnostic machine is an ordinary registered instance. It receives
    // opportunities and never drives the machines it observes.
    auto diagnostics = machines.create<diagnostics::EngineDiagnostics>(
        machines, identity, &publisher, std::chrono::milliseconds(200));

    configuration::ConfigurationStore store;

    const std::vector<configuration::ConfigurationRequest> requests = {
        configuration::ConfigurationRequest{"engine", enginePath,
                                            configuration::ConfigurationTarget::Engine},
        configuration::ConfigurationRequest{"providers", providerPath,
                                            configuration::ConfigurationTarget::Providers}
    };

    auto loader = machines.create<configuration::ConfigurationLoader>(store, requests);

    std::cout << "--- registration ---\n";
    std::cout << "admitted engine-diagnostics, the configuration loader and nothing else.\n";
    std::cout << "The blocking file reads are arranged on their own execution contexts, so\n";
    std::cout << "they do not obstruct unrelated state machines on the common processing\n";
    std::cout << "context.\n";
    std::cout << '\n';

    // A bounded number of observation passes, so the waiting states are actually
    // observed rather than merely described.
    std::cout << "--- configuration loading progression ---\n";

    for (std::size_t pass = 1; pass <= diagnosticObservationPasses; pass++)
    {
        machines.processOnce();

        std::cout << "pass " << pass << " | loader = "
                  << loader->describeState(loader->currentState())
                  << " | readiness = "
                  << (store.readiness() == configuration::Readiness::Ready ? "Ready"
                     : store.readiness() == configuration::Readiness::Failed ? "Failed"
                                                                            : "NotReady")
                  << '\n';

        std::this_thread::yield();
    }

    std::size_t settlementPasses = 0;
    while (!loader->isFinished() && settlementPasses < settlementPassLimit)
    {
        machines.processOnce();
        ++settlementPasses;
        std::this_thread::yield();
    }

    std::cout << "loader settled in " << settlementPasses << " further passes and finished in state "
              << loader->describeState(loader->currentState()) << '\n';
    std::cout << "Readiness lives in the store, so it stays observable after the loader is\n";
    std::cout << "retired. No consumer was notified synchronously.\n";
    std::cout << '\n';

    reportReadiness(machines, store);

    const auto engine = store.tryAcquireEngine();
    const auto providers = store.tryAcquireProviders();

    if (engine == nullptr || providers == nullptr)
    {
        std::cout << "configuration is not available: " << store.failureReason() << '\n';
        publisher.stop();
        return 1;
    }

    reportEngineConfiguration(*engine, enginePath);
    reportProviderConfiguration(*providers, providerPath);

    reportFailureCase("missing-engine-configuration",
                      fixturePath("no-such-engine-configuration.json"),
                      configuration::ConfigurationTarget::Engine);

    reportFailureCase("malformed-provider-configuration",
                      fixturePath("malformed.json"),
                      configuration::ConfigurationTarget::Providers);

    publisher.stop();

    std::cout << "--- demonstration complete.\n";
    std::cout << "Diagnostic records emitted: " << diagnostics->emittedCount() << '\n';
    std::cout << "Instances retired: " << machines.retiredCount() << '\n';

    return 0;
}

}