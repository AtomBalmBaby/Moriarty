#ifndef MORIARTY_ENGINE_CONFIGURATION_LOADER_H
#define MORIARTY_ENGINE_CONFIGURATION_LOADER_H

//
// Configuration initialization as an ordinary state machine.
//
// Configuration loading is integrated into the approved native lifecycle
// without a central dependency manager:
//
//  - The loader is an independently registered state machine (namespace
//    `config`, states from the implementation range). It receives ordinary
//    execution opportunities and returns promptly.
//  - The blocking part is a file read. It is arranged on its own execution
//    context, so it never obstructs unrelated state machines on the common
//    processing context (invariants A3, A16, A18). The state machine submits,
//    then waits through its own states, checking and returning.
//  - Readiness is published separately from the machine. `ConfigurationStore`
//    holds the loaded configurations and publishes readiness safely, so a
//    consumer checks availability before use and never sees a partially
//    initialized configuration. Because readiness lives in the store, it
//    remains observable after the loader finishes and is retired.
//  - No consumer is notified synchronously. Other subsystems determine
//    readiness by checking the store; there is no startup dependency resolver
//    and no sequenced startup awaits.
//  - Configuration loading does not depend on a connected dashboard. With no
//    diagnostic consumer the loader still initializes and publishes.
//  - Diagnostics expose initialization and error states through the existing
//    diagnostic infrastructure. No configuration content is exposed: failure
//    reasons name the file and the failure kind, never a value.
//
// Not present here: configuration watching, automatic reload, environment or
// editor overlay, or credential resolution. Credential resolution depends on
// the host's secret storage, which is a documented VS Code facility; the native
// engine records the dependency and does not introduce another secret platform.
//
// Governing requirements: Assignment 3.1 §§5, 7, 8, specification §§5, 9, 19.3.
//

#include <cstddef>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/state_machine.h"

namespace moriarty::engine::configuration
{

// Published readiness of configuration initialization. This is the observable
// lifecycle vocabulary for configuration: not yet initialized, initialized, or
// initialized with a reported failure.
enum class Readiness
{
    // Nothing has been published yet.
    NotReady,

    // Every requested configuration loaded successfully.
    Ready,

    // Initialization did not fully succeed. The reason is reported separately.
    Failed
};

// Which configuration a requested file becomes.
enum class ConfigurationTarget
{
    // The general engine configuration, retrieved through Configuration.
    Engine,

    // An existing Moriarty provider configuration file.
    Providers
};

// One file to load.
struct ConfigurationRequest
{
    // A name used in diagnostics.
    std::string name;

    // The explicitly selected file.
    std::string path;

    ConfigurationTarget target = ConfigurationTarget::Engine;
};

//
// Published configuration availability.
//
// This is the readiness contract consumers use. A consumer acquires a
// configuration and handles absence itself; there is no central startup
// dependency resolver and no callback into any consumer.
//
class ConfigurationStore
{
public:
    ConfigurationStore() = default;

    ConfigurationStore(const ConfigurationStore&) = delete;
    ConfigurationStore& operator=(const ConfigurationStore&) = delete;

    // Publish one fully initialized configuration. Publication happens under the
    // store's own mutex, which is never held across any other work, so a
    // consumer's reading speed never paces a producer.
    void publishEngine(std::shared_ptr<const Configuration> configuration);
    void publishProviders(std::shared_ptr<const provider::ProviderConfiguration> configuration);

    // Record that initialization did not fully succeed. The reason names the
    // file and the failure kind; it never carries configuration content.
    void publishFailure(const std::string& reason);

    // Record that every requested configuration loaded successfully.
    void publishSuccess();

    Readiness readiness() const;
    bool isReady() const;

    // Why initialization did not fully succeed. Empty when it did.
    const std::string& failureReason() const;

    // Empty when that configuration is not available. Never partially ready.
    std::shared_ptr<const Configuration> tryAcquireEngine() const;
    std::shared_ptr<const provider::ProviderConfiguration> tryAcquireProviders() const;

    // How many configurations were published. Diagnostic information only.
    std::size_t publishedCount() const;

private:
    mutable std::mutex mutex_;
    std::shared_ptr<const Configuration> engine_;
    std::shared_ptr<const provider::ProviderConfiguration> providers_;
    Readiness readiness_ = Readiness::NotReady;
    std::string failureReason_;
};

namespace config
{

// Implementation-specific states of the configuration loader.
enum State : StateValue
{
    // Submit the file reads to their own execution context, then return.
    LOAD = 0x0100,

    // Check whether the isolated reads have completed. Returns promptly while
    // waiting; the loader owns its own waiting.
    AWAIT_READ = 0x0101,

    // Parse the read text and build the configurations. Bounded work.
    RESOLVE = 0x0102,

    // Publish readiness and the loaded configurations.
    READY = 0x0103,

    // Report that initialization did not fully succeed, then finish.
    FAILED = 0x0104,

    // Settle outstanding obligations, then finish.
    SHUTDOWN = 0x0105
};

}

//
// The configuration loader state machine.
//
// Registered like any other instance. It performs one bounded amount of work
// per opportunity, owns its own timing and progression, and publishes
// readiness into the store rather than into any consumer.
//
class ConfigurationLoader final : public StateMachine
{
public:
    ConfigurationLoader(ConfigurationStore& store, std::vector<ConfigurationRequest> requests);

    ~ConfigurationLoader() override;

    ConfigurationLoader(const ConfigurationLoader&) = delete;
    ConfigurationLoader& operator=(const ConfigurationLoader&) = delete;

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    std::size_t requestCount() const;

    // Failures recorded during resolution. Each names a file and a failure kind;
    // none carries configuration content.
    std::size_t failureCount() const;
    const std::vector<std::string>& failures() const;

protected:
    void execute() override;

private:
    // The result of one isolated file read.
    struct ReadResult
    {
        std::string path;
        std::string text;
        LoadDiagnostic diagnostic;
    };

    void submitReads();
    bool allReadsComplete() const;
    void resolve();

    ConfigurationStore& store_;
    std::vector<ConfigurationRequest> requests_;
    std::vector<std::future<ReadResult>> reads_;
    std::vector<std::string> failures_;
};

}

#endif // MORIARTY_ENGINE_CONFIGURATION_LOADER_H