/**
 * Focused native verification for the Assignment 3.1 configuration lifecycle
 * integration.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interfaces: the configuration state machine, the readiness store, the common
 * state machine infrastructure and the registered-instance list processor.
 *
 * The progress fixture below is a verification fixture, not a capability
 * implementation. It exists only to observe that unrelated progression is not
 * obstructed while configuration loading waits.
 */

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

using namespace moriarty::engine;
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

// Bounded settlement window. The isolated reads are real file reads, so the
// window is generous rather than tuned to one machine's timing.
constexpr std::size_t settlementPassLimit = 2000;

std::string fixturePath(const std::string& name)
{
    return std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/" + name;
}

namespace fixture
{

// Implementation-specific state of the verification fixture.
enum State : StateValue
{
    COUNTING = 0x0100
};

//
// A verification fixture state machine.
//
// It is not a capability implementation. It receives ordinary execution
// opportunities and counts them, so a test can observe whether unrelated
// progression continues while another machine is waiting.
//
class ProgressFixture final : public StateMachine
{
public:
    ProgressFixture()
        : StateMachine(fixture::COUNTING)
    {
    }

    std::string implementationName() const override
    {
        return "progress-fixture";
    }

    std::string describeState(StateValue) const override
    {
        return "COUNTING";
    }

    std::size_t opportunities() const
    {
        return opportunities_;
    }

protected:
    void execute() override
    {
        opportunities_++;
    }

private:
    std::size_t opportunities_ = 0;
};

}

namespace checks
{

void checkReadinessAfterSuccessfulLoad()
{
    ConfigurationStore store;
    StateMachineList machines;

    const std::vector<ConfigurationRequest> requests = {
        ConfigurationRequest{"engine", fixturePath("engine.json"),
                            ConfigurationTarget::Engine},
        ConfigurationRequest{"providers", fixturePath("providers.json"),
                            ConfigurationTarget::Providers}
    };

    auto loader = machines.create<ConfigurationLoader>(store, requests);

    require(loader != nullptr, "the configuration loader is admitted");
    require(loader->currentState() == config::LOAD,
            "the loader starts in its own initialization state");

    std::size_t passes = 0;
    while (!loader->isFinished() && passes < settlementPassLimit)
    {
        machines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    require(loader->isFinished(), "the loader finishes after settling");
    require(loader->failureCount() == 0, "no failure is recorded for a valid configuration");

    require(store.readiness() == Readiness::Ready,
            "readiness is published as Ready after a successful load");
    require(store.isReady(), "the store reports readiness");
    require(store.failureReason().empty(), "a successful load reports no failure reason");

    // Readiness survives the loader's retirement, because it lives in the store.
    require(store.publishedCount() == 2, "both configurations were published");

    const auto engine = store.tryAcquireEngine();
    require(engine != nullptr && engine->loaded(),
            "the engine configuration is acquirable once ready");

    const auto providers = store.tryAcquireProviders();
    require(providers != nullptr && providers->size() == 8,
            "the provider configuration is acquirable once ready");

    if (providers != nullptr)
    {
        const provider::ProviderEntry* intent = providers->findByRole(provider::Role::Intent);
        require(intent != nullptr && intent->modelName == "sanitized-intent-model",
                "the provider for the Intent role is resolved through the loaded configuration");
        require(!intent->hasCredentialReference,
                "the resolved provider carries no credential reference");
    }

    std::cout << "  passes taken: " << passes << '\n';
    std::cout << "  final published state: "
              << loader->describeState(loader->currentState()) << '\n';
    std::cout << "  registered count: " << machines.registeredCount()
              << " retired count: " << machines.retiredCount() << '\n';
}

void checkFailureReporting()
{
    ConfigurationStore store;
    StateMachineList machines;

    const std::vector<ConfigurationRequest> requests = {
        ConfigurationRequest{"missing", fixturePath("no-such-configuration.json"),
                            ConfigurationTarget::Engine}
    };

    auto loader = machines.create<ConfigurationLoader>(store, requests);

    std::size_t passes = 0;
    while (!loader->isFinished() && passes < settlementPassLimit)
    {
        machines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    require(loader->isFinished(), "the loader finishes even when loading fails");
    require(loader->failureCount() == 1, "the failure is recorded");
    require(store.readiness() == Readiness::Failed,
            "readiness is published as Failed, not silently as Ready");
    require(!store.isReady(), "the store does not report readiness after a failure");

    const std::string reason = store.failureReason();
    require(!reason.empty(), "a failure reason is reported");
    require(reason.find("no-such-configuration.json") != std::string::npos,
            "the failure reason names the file that was attempted");
    require(reason.find("could not be opened") != std::string::npos,
            "the failure reason reports a file-access failure");

    // Nothing is published as available, so no consumer can mistake a failure for
    // a partially initialized configuration.
    require(store.tryAcquireEngine() == nullptr,
            "no engine configuration is published after a failure");
    require(store.publishedCount() == 0, "nothing was published");

    // A malformed file is reported distinctly from a missing file.
    ConfigurationStore malformedStore;
    StateMachineList malformedMachines;

    const std::vector<ConfigurationRequest> malformed = {
        ConfigurationRequest{"malformed", fixturePath("malformed.json"),
                            ConfigurationTarget::Engine}
    };

    auto malformedLoader = malformedMachines.create<ConfigurationLoader>(malformedStore,
                                                                        malformed);

    passes = 0;
    while (!malformedLoader->isFinished() && passes < settlementPassLimit)
    {
        malformedMachines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    require(malformedStore.readiness() == Readiness::Failed,
            "a malformed file also reports failure");
    require(malformedStore.failureReason().find("malformed.json") != std::string::npos,
            "the malformed failure names its file");
}

void checkIndependentProgression()
{
    ConfigurationStore store;
    StateMachineList machines;

    const std::vector<ConfigurationRequest> requests = {
        ConfigurationRequest{"engine", fixturePath("engine.json"),
                            ConfigurationTarget::Engine},
        ConfigurationRequest{"providers", fixturePath("providers.json"),
                            ConfigurationTarget::Providers}
    };

    auto loader = machines.create<ConfigurationLoader>(store, requests);
    auto progress = machines.create<fixture::ProgressFixture>();

    // The state before the first opportunity, so the submission state is observed.
    const std::string initialState = loader->describeState(loader->currentState());

    std::vector<std::string> observedStates;
    std::size_t awaitingPasses = 0;
    std::size_t passes = 0;

    while (passes < 40)
    {
        machines.processOnce();
        ++passes;

        observedStates.push_back(loader->describeState(loader->currentState()));

        if (loader->currentState() == config::AWAIT_READ)
            awaitingPasses++;

        std::this_thread::yield();
    }

    // The unrelated machine receives an opportunity on every pass, regardless of
    // what the configuration loader is doing.
    require(progress->opportunities() == passes,
            "an unrelated state machine receives an opportunity on every pass");

    require(initialState == "config:LOAD",
            "the loader begins in its own submission state");

    // Which state the loader happens to be in after a fixed number of passes is
    // timing-dependent, because the isolated reads are real. The invariant that
    // matters is that every observed state is named, so no state is reported as
    // unhandled and the loader never blocks the pass.
    bool everyStateNamed = true;

    for (const std::string& state : observedStates)
    {
        if (state.empty() || state.find("unhandled-state") != std::string::npos)
            everyStateNamed = false;
    }

    require(everyStateNamed, "every observed loader state is named, none reported as unhandled");

    std::cout << "  loader states observed: ";
    for (const std::string& state : observedStates)
        std::cout << state << " ";
    std::cout << '\n';
    std::cout << "  passes where the loader was awaiting its isolated read: "
              << awaitingPasses << '\n';

    // The isolated reads complete, so readiness is reached without the processing
    // context being obstructed.
    std::size_t settlementPasses = 0;
    while (!loader->isFinished() && settlementPasses < settlementPassLimit)
    {
        machines.processOnce();
        ++settlementPasses;
        std::this_thread::yield();
    }

    require(loader->isFinished(), "the loader settles and finishes");
    require(store.isReady(), "readiness is reached");
    require(progress->opportunities() == passes + settlementPasses,
            "the unrelated machine keeps progressing through the whole loading sequence");
}

void checkWithoutDiagnosticConsumer()
{
    ConfigurationStore store;
    StateMachineList machines;

    // No sink at all: the engine must operate correctly with no consumer.
    const std::vector<ConfigurationRequest> requests = {
        ConfigurationRequest{"engine", fixturePath("engine.json"),
                            ConfigurationTarget::Engine}
    };

    auto loader = machines.create<ConfigurationLoader>(store, requests);
    auto diagnostics = machines.create<diagnostics::EngineDiagnostics>(
        machines, EngineIdentity{}, nullptr, std::chrono::milliseconds(5));

    std::size_t passes = 0;
    while (!loader->isFinished() && passes < settlementPassLimit)
    {
        machines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    require(loader->isFinished(), "configuration loading completes with no consumer");
    require(store.isReady(), "readiness is published with no consumer connected");
    require(diagnostics != nullptr,
            "the diagnostic machine is registered and operates with a null sink");

    // Readiness is observable through the published state of registered instances,
    // which is how the existing diagnostic infrastructure consumes it.
    const auto snapshot = machines.diagnosticSnapshot();
    bool sawConfigurationLoader = false;

    for (const InstanceDiagnostic& record : snapshot)
    {
        if (record.implementation == "configuration-loader")
            sawConfigurationLoader = true;
    }

    // The loader may already have been retired; either outcome is honest. Report
    // what was actually observed rather than asserting a timing-dependent fact.
    std::cout << "  configuration loader visible in the diagnostic snapshot: "
              << (sawConfigurationLoader ? "yes" : "no (already retired)") << '\n';

    const auto engine = store.tryAcquireEngine();
    require(engine != nullptr && engine->loaded(),
            "the configuration is available without any diagnostic consumer");
}

void checkShutdownSettling()
{
    ConfigurationStore store;
    StateMachineList machines;

    const std::vector<ConfigurationRequest> requests = {
        ConfigurationRequest{"engine", fixturePath("engine.json"),
                            ConfigurationTarget::Engine}
    };

    auto loader = machines.create<ConfigurationLoader>(store, requests);

    // Request shutdown before the load completes. An external shutdown request does
    // not relieve the machine of settling its outstanding reads.
    loader->requestState(config::SHUTDOWN);

    std::size_t passes = 0;
    while (!loader->isFinished() && passes < settlementPassLimit)
    {
        machines.processOnce();
        ++passes;
        std::this_thread::yield();
    }

    require(loader->isFinished(), "the loader finishes after an external shutdown request");
    require(loader->currentState() == system::FINISHED,
            "the published final state is the finished state");
    require(loader->failureCount() == 0,
            "a graceful shutdown is not reported as a loading failure");
}

}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_configuration_loader_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "configuration lifecycle verification check: " << check << '\n';
    std::cout << "SANITIZED FIXTURES: no credentials and no production values.\n";
    std::cout << "The progress fixture is a verification fixture, not a capability.\n";

    if (check == "loader-readiness-after-successful-load")
        checks::checkReadinessAfterSuccessfulLoad();
    else if (check == "loader-failure-reporting")
        checks::checkFailureReporting();
    else if (check == "loader-independent-progression")
        checks::checkIndependentProgression();
    else if (check == "loader-without-diagnostic-consumer")
        checks::checkWithoutDiagnosticConsumer();
    else if (check == "loader-shutdown-settling")
        checks::checkShutdownSettling();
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