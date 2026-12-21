/**
 * The native engine development executable.

 * --engine: the production engine startup. It is the engine's normal operational
 * path, distinct from every synthetic demonstration mode. It initializes the
 * configuration loader, the database subsystem, the change notification
 * subsystem, the listening TCP endpoint, the universal communication protocol
 * sessions and the native filesystem capabilities through their own state
 * machines, and publishes live engine diagnostics to subscribed participants
 * over the protocol. It requires no inference provider and remains operational
 * with no connected extension. Stop with SIGINT/SIGTERM or the duration limit.

 * --engine-port=N: the production listening port. Defaults to Moriarty's
 * documented default of 1701 on loopback; 0 requests an operating-system-
 * assigned ephemeral port. A port that cannot be bound is reported explicitly
 * and the engine exits with failure; it is never silently reselected.

 * --engine-storage-root=DIR: the isolated storage root for database scopes and
 * the base directory of the native filesystem capabilities. Empty uses the
 * configured default from the engine configuration's "database" section.

 * --engine-config=FILE / --providers-config=FILE name the configuration files
 * the production startup reads through the existing configuration loader.

 * Default (no arguments): the production engine startup (Mission 11.2, §9). Normal
 * invocation launches the production engine on its documented default endpoint;
 * the listening port serves the existing native protocol and the browser interface
 * (HTTP static assets and WebSocket) on the same socket. Every synthetic
 * demonstration remains available through its explicit development flag.
 *
 * --help: print the command-line usage.
 *
 * --web-root=DIR: the directory the browser interface's static assets are served
 * from. Empty derives it from the executable's location (the subproject's web
 * directory); absence is reported per request, never invented.
 * --diagnostics-demo: the sustained Assignment 3 demonstration. It registers
 * the diagnostic state machine, a persistent subsystem and a demo supervisor
 * that admits temporary worker batches on its own interval, and emits framed
 * diagnostic records on standard output. The workload is driven by real state
 * machine instances, not by synthetic values generated in any widget, and the
 * records carry the synthetic workload identity so real engine diagnostics and
 * synthetic workload remain distinguishable.
 *
 * --demo-duration-ms=N: stop the diagnostics demonstration gracefully after
 * N milliseconds. SIGINT and SIGTERM also request graceful shutdown.
 *
 * --configuration-demo: the Assignment 3.1 configuration demonstration. It loads
 * a valid engine configuration and a representative existing provider
 * configuration through the production interfaces, resolves the provider for the
 * Intent role, retrieves representative settings, exercises optional values and
 * defined defaults, reports malformed and missing configuration, and demonstrates
 * readiness through the existing diagnostic infrastructure. It reads sanitized
 * fixtures unless --engine-config= or --providers-config= names a file, contacts
 * no inference endpoint and discloses no credential.
 *
 * --database-demo: the Assignment 4 database demonstration. It initializes
 * independent database scopes, submits and completes database operations,
 * performs parameterized insertion and retrieval, commits and rolls back
 * transactions, demonstrates independent progress during delayed operations,
 * project scope isolation, graceful shutdown and recovery of committed
 * information. It uses actual SQLite databases and actual native state machine
 * execution, all isolated from production data under an isolated storage root
 * (temporary directory by default, or --database-storage-root=).
 *
 * --notification-demo: the Assignment 5 database change notification demonstration.
 * It commits information through actual SQLite transactions, rolls a transaction back,
 * notifies interested consumers only after commits succeed, and demonstrates the refresh
 * pattern and outstanding work discovery through independent native state machines,
 * relevance filtering, multiple scopes, multiple consumers of the same information,
 * consolidation, bounded buffering overflow, duplicate indications, initialization
 * discovery, graceful shutdown and recovery after a process restart. All demonstration
 * databases are isolated from production data under an isolated storage root.
 *
 * --transport-demo: the Assignment 6 bidirectional TCP transport demonstration. It
 * binds a listening state machine to an isolated loopback endpoint, admits multiple
 * independent client connections, transfers binary payloads across partial reads and
 * writes, demonstrates backpressure and slow-consumer isolation, independent progress,
 * closure and retirement, admission afterwards, and graceful listener and engine
 * shutdown. It also starts a genuinely separate operating-system process that
 * communicates over real TCP. It exposes no functional invocation, filesystem access,
 * inference operation or database mutation, implements no application protocol, and
 * never modifies the operator's firewall, production configuration or network services.
 *
 * --transport-port=N: the isolated listening port for the transport demonstration.
 * 0 requests an operating-system-assigned ephemeral port, which is the default.
 *
 * --transport-peer=host:port: run as a separate operating-system process that connects
 * to an endpoint, transmits a binary payload and verifies the echoed bytes exactly.
 * The transport demonstration uses this so one verification path involves a genuinely
 * separate process rather than an in-process peer.
 *
 * --demo-duration-ms=N: stop the diagnostics demonstration gracefully after
 * --demo-duration-ms=N: stop the diagnostics demonstration gracefully after
 * fixtures unless --engine-config= or --providers-config= names a file, contacts
 * no inference endpoint and discloses no credential.
 *
 * The synthetic state machines are NOT implementations of Bash, SQLite,
 * inference, TCP, a dashboard or a bridge. JSON handling is the vendored parser
 * behind the engine's JSON processing boundary, described in
 * engine/third_party/simpleson/PROVENANCE.md.
 */

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <unistd.h>

#include "demo_state_machines.h"
#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "configuration_demo.h"
#include "database_demo.h"
#include "notification_demo.h"
#include "tcp_demo.h"
#include "capability_demo.h"
#include "production_startup.h"
#include "protocol_demo.h"

namespace
{

using moriarty::engine::InstanceId;
using moriarty::engine::StateValue;
using moriarty::engine::StateMachine;
using moriarty::engine::DiagnosticPublisher;
using moriarty::engine::StateMachineList;

// Synthetic demonstration cadence. This exists only so the default
// demonstration terminates promptly. It is not an architectural scheduling
// policy: state-owned timing is measured from monotonic state entry.
constexpr std::chrono::milliseconds passCadence{ 4 };
constexpr std::chrono::milliseconds demoPassCadence{ 50 };

constexpr std::size_t progressPasses = 40;
constexpr std::size_t reinitializationPasses = 6;
constexpr std::size_t settlementPassLimit = 120;

// Bounded settlement window for the diagnostics demonstration's graceful stop.
constexpr std::size_t demoStopPassLimit = 400;

std::atomic<bool> shutdownRequested{ false };

void requestShutdown(int)
{
    shutdownRequested.store(true);
}

std::string labelFor(const std::unordered_map<InstanceId, std::string>& labels, InstanceId id)
{
    const auto found = labels.find(id);
    return found == labels.end() ? std::string("worker") : found->second;
}

// Print the command-line usage.
void printHelp()
{
    std::cout << "moriarty-engine — the Moriarty native engine development executable.\n\n";
    std::cout << "Normal invocation (no arguments) launches the production engine:\n";
    std::cout << "  the listening endpoint serves the existing native protocol and the\n";
    std::cout << "  browser interface (HTTP static assets and WebSocket) on the same port.\n\n";
    std::cout << "Production options:\n";
    std::cout << "  --engine                        run the production engine explicitly.\n";
    std::cout << "  --engine-port=N                 listening port; default 1701 on loopback; 0 = ephemeral.\n";
    std::cout << "                                              an explicit port prevails over the engine\n";
    std::cout << "                                              configuration file's transport.port.\n";
    std::cout << "  --engine-storage-root=DIR       isolated storage root for databases and capabilities.\n";
    std::cout << "                                              default ~/.moriarty/engine when nothing\n";
    std::cout << "                                              names one; it is never the workspace root.\n";
    std::cout << "  --engine-config=FILE            engine configuration file.\n";
    std::cout << "                                              default ~/.moriarty/engine/config.json when\n";
    std::cout << "                                              that file exists.\n";
    std::cout << "  --providers-config=FILE         existing Moriarty provider configuration file.\n";
    std::cout << "                                              default ~/.moriarty/moriarty-providers.json\n";
    std::cout << "                                              when that file exists.\n";
    std::cout << "  --web-root=DIR                  browser interface static asset directory.\n";
    std::cout << "  --demo-duration-ms=N           graceful stop after N milliseconds.\n";
    std::cout << "  --help                         print this help.\n\n";
    std::cout << "Development demonstrations (explicit flags only):\n";
    std::cout << "  --diagnostics-demo              sustained diagnostics demonstration.\n";
    std::cout << "  --configuration-demo            configuration demonstration.\n";
    std::cout << "  --database-demo                 database demonstration.\n";
    std::cout << "  --notification-demo             change notification demonstration.\n";
    std::cout << "  --transport-demo                TCP transport demonstration.\n";
    std::cout << "  --transport-peer=host:port      separate-process TCP peer mode.\n";
    std::cout << "  --transport-port=N              isolated transport demonstration port.\n";
    std::cout << "  --protocol-demo                 universal protocol demonstration.\n";
    std::cout << "  --protocol-port=N               protocol demonstration port.\n";
    std::cout << "  --synthetic-demo               the Assignment 2 synthetic demonstration.\n";
    std::cout << "  --capability-demo               native capability demonstration.\n";
    std::cout << "  --capability-port=N             capability demonstration port.\n";
    std::cout << "  --capability-storage-root=DIR   isolated capability storage root.\n\n";
    std::cout << "Stop the engine with SIGINT or SIGTERM, or the duration limit.\n";
}

// Derive the browser interface web root from the executable's location. The
// development binary lives in engine/build/; the web assets live in engine/web/.
// The first existing index.html wins; absence is reported per request, never
// invented.
std::string deriveWebRoot(const std::string& executablePath)
{
    namespace fs = std::filesystem;

    std::error_code code;
    fs::path executable = fs::weakly_canonical(fs::path(executablePath), code);

    if (code)
        executable = fs::path(executablePath);

    const fs::path directory = executable.parent_path();

    const std::vector<fs::path> candidates = { directory / "web", directory.parent_path() / "web" };

    for (const fs::path& candidate : candidates)
    {
        std::error_code probeCode;
        if (fs::is_regular_file(candidate / "index.html", probeCode) && !probeCode)
            return candidate.string();
    }

    return (directory / "web").string();
}

void printHeader()
{
    std::cout << "Moriarty native engine development build" << '\n';
    std::cout << "Assignment 2: common state machine infrastructure and registered-instance list processor\n";
    std::cout << '\n';
    std::cout << "SYNTHETIC DEMONSTRATION. The state machines below are synthetic fixtures.\n";
    std::cout << "They are not Bash, SQLite, inference, TCP, JSON, dashboard or bridge implementations.\n";
    std::cout << "The infrastructure they use is the production common infrastructure.\n";
    std::cout << '\n';
}

void printSnapshot(std::size_t pass, const StateMachineList& list,
                   const std::unordered_map<InstanceId, std::string>& labels)
{
    const auto records = list.diagnosticSnapshot();

    std::cout << "pass " << pass << " | registered " << list.registeredCount() << " | ";

    if (records.empty())
    {
        std::cout << "(no registered instances)\n";
        return;
    }

    bool first = true;
    for (const auto& record : records)
    {
        if (!first)
            std::cout << ", ";
        first = false;

        std::cout << "instance " << record.id << " [" << labelFor(labels, record.id) << "] = "
                  << record.stateName;
    }

    std::cout << '\n';
}

void traceChanges(std::size_t pass, const StateMachineList& list,
                  const std::unordered_map<InstanceId, std::string>& labels,
                  std::unordered_map<InstanceId, std::string>& previous)
{
    for (const auto& record : list.diagnosticSnapshot())
    {
        const auto found = previous.find(record.id);
        const bool observed = found != previous.end();

        if (observed && found->second == record.stateName)
            continue;

        const std::string before =
            observed ? found->second : std::string("(first observation)");

        std::cout << "  pass " << pass << " | instance " << record.id << " ["
                  << labelFor(labels, record.id) << "] " << before << " -> "
                  << record.stateName << '\n';

        previous[record.id] = record.stateName;
    }
}

std::shared_ptr<StateMachine> findWaitingWorker(
    const std::vector<std::shared_ptr<synthetic::Worker>>& workers)
{
    for (const auto& worker : workers)
        if (worker->currentState() == synthetic::worker::WAIT)
            return worker;

    return nullptr;
}

void settlePass(StateMachineList& list, std::size_t pass,
                const std::unordered_map<InstanceId, std::string>& labels,
                std::unordered_map<InstanceId, std::string>& previous)
{
    list.processOnce();
    traceChanges(pass, list, labels, previous);

    // Yield to the operating system rather than busy-spinning.
    std::this_thread::yield();
    std::this_thread::sleep_for(passCadence);
}

int runSyntheticDemonstration()
{
    printHeader();

    StateMachineList list;
    std::unordered_map<InstanceId, std::string> labels;
    std::unordered_map<InstanceId, std::string> previous;
    std::vector<std::shared_ptr<synthetic::Worker>> workers;

    // --- Registration -------------------------------------------------------
    auto subsystem = list.create<synthetic::PersistentSubsystem>();
    labels[subsystem->id()] = "persistent-subsystem";

    // Five simultaneously registered instances of one temporary worker
    // implementation. Each holds its own identity, state, timing and
    // responsibilities.
    workers.push_back(
        list.create<synthetic::Worker>(1, synthetic::WorkerIntent::COMPLETE, &list,
                                       std::chrono::milliseconds(5000), 1));
    workers.push_back(
        list.create<synthetic::Worker>(2, synthetic::WorkerIntent::COMPLETE, &list,
                                       std::chrono::milliseconds(5000), 3));
    workers.push_back(
        list.create<synthetic::Worker>(3, synthetic::WorkerIntent::TIME_OUT, &list,
                                       std::chrono::milliseconds(120), 0));
    workers.push_back(
        list.create<synthetic::Worker>(4, synthetic::WorkerIntent::WAIT_INDEFINITELY, &list,
                                       std::chrono::milliseconds(60000), 0));
    workers.push_back(
        list.create<synthetic::Worker>(5, synthetic::WorkerIntent::ADMIT_SIBLING, &list,
                                       std::chrono::milliseconds(5000), 2));

    for (const auto& worker : workers)
        labels[worker->id()] = "worker#" + std::to_string(worker->label());

    std::cout << "--- registration ---\n";
    std::cout << "SYNTHETIC: admitted persistent subsystem instance " << subsystem->id()
              << " in state " << subsystem->describeState(subsystem->currentState()) << '\n';
    std::cout << "SYNTHETIC: admitted five temporary worker instances of one implementation:\n";
    for (const auto& worker : workers)
        std::cout << "  instance " << worker->id() << " [" << labelFor(labels, worker->id())
                  << "] initial state " << worker->describeState(worker->currentState()) << '\n';
    std::cout << "SYNTHETIC: registered count after admission: " << list.registeredCount() << '\n';
    std::cout << '\n';

    // --- Execution opportunities --------------------------------------------
    std::cout << "--- execution opportunities ---\n";
    std::cout << "SYNTHETIC: one bounded opportunity per unfinished registered instance per pass.\n";

    for (std::size_t pass = 1; pass <= progressPasses; ++pass)
    {
        settlePass(list, pass, labels, previous);

        // Passes at which several instances are registered at once, each in a
        // different state, are printed explicitly.
        if (pass == 3 || pass == 5 || pass == 8)
            printSnapshot(pass, list, labels);
    }

    std::cout << '\n';

    // --- External state inspection ------------------------------------------
    std::cout << "--- external state inspection ---\n";

    std::shared_ptr<StateMachine> waitingWorker = findWaitingWorker(workers);

    if (waitingWorker != nullptr)
    {
        const auto snapshot = waitingWorker->stateSnapshot();
        std::cout << "SYNTHETIC: instance " << waitingWorker->id() << " ["
                  << labelFor(labels, waitingWorker->id()) << "] is publicly readable in state "
                  << waitingWorker->describeState(snapshot.state) << " after "
                  << std::chrono::duration_cast<std::chrono::milliseconds>(
                      std::chrono::steady_clock::now() - snapshot.enteredAt).count()
                  << " ms of state-owned elapsed time. It returns promptly each opportunity "
                      "without obstructing the other instances.\n";
    }
    else
    {
        std::cout << "SYNTHETIC: no instance is waiting; inspection unavailable.\n";
    }

    std::cout << '\n';

    // --- External state change: reinitialization ----------------------------
    std::cout << "--- external state change: reinitialization ---\n";

    if (waitingWorker != nullptr)
    {
        std::cout << "SYNTHETIC: requesting REINITIALIZING for instance " << waitingWorker->id()
                  << ". The request becomes effective at the beginning of the next opportunity.\n";
        waitingWorker->requestState(moriarty::engine::system::REINITIALIZING);

        for (std::size_t pass = 1; pass <= reinitializationPasses; ++pass)
            settlePass(list, progressPasses + pass, labels, previous);
    }

    std::cout << '\n';

    // --- External state change: shutdown ------------------------------------
    std::cout << "--- external state change: multi-state shutdown ---\n";
    std::cout << "SYNTHETIC: requesting SHUTDOWN for the persistent subsystem and the waiting worker.\n";
    std::cout << "SYNTHETIC: an external shutdown request does not relieve either machine of settling.\n";

    subsystem->requestState(moriarty::engine::system::SHUTDOWN);
    if (waitingWorker != nullptr)
        waitingWorker->requestState(moriarty::engine::system::SHUTDOWN);

    // Release every demonstration-owned reference to the temporary workers so
    // retirement actually destroys them. The inspection handle is released too:
    // it is an additional owner, and retaining it would keep a retired instance
    // alive. The persistent subsystem handle is retained so its
    // post-retirement state remains readable.
    waitingWorker.reset();
    workers.clear();

    std::size_t settlementPasses = 0;
    while (list.registeredCount() > 0 && settlementPasses < settlementPassLimit)
    {
        ++settlementPasses;
        settlePass(list, progressPasses + reinitializationPasses + settlementPasses, labels, previous);
    }

    printSnapshot(progressPasses + reinitializationPasses + settlementPasses, list, labels);

    std::cout << '\n';

    // --- Retirement accounting ----------------------------------------------
    std::cout << "--- retirement accounting ---\n";
    std::cout << "SYNTHETIC: instances retired and released by the processor: "
              << list.retiredCount() << '\n';
    std::cout << "SYNTHETIC: registered count remaining: " << list.registeredCount() << '\n';
    std::cout << "SYNTHETIC: synthetic worker instances created: "
              << synthetic::Worker::createdCount() << '\n';
    std::cout << "SYNTHETIC: synthetic worker instances destroyed: "
              << synthetic::Worker::destroyedCount() << '\n';
    std::cout << "SYNTHETIC: subsystem final published state: "
              << subsystem->describeState(subsystem->currentState()) << '\n';
    std::cout << "SYNTHETIC: subsystem initialization passes taken: "
              << subsystem->initializationPasses() << '\n';
    std::cout << "SYNTHETIC: subsystem draining passes taken: " << subsystem->drainingPasses() << '\n';
    std::cout << "SYNTHETIC: subsystem schema failure simulated: "
              << (subsystem->schemaFailed() ? "yes" : "no") << '\n';

    std::cout << '\n';
    std::cout << "Demonstration complete.\n";

    return 0;
}

void printDemoHeader()
{
    std::cout << "Moriarty native engine development build" << '\n';
    std::cout << "Assignment 3: live engine diagnostics and the sustained synthetic demonstration\n";
    std::cout << '\n';
    std::cout << "SYNTHETIC DEMONSTRATION (diagnostics mode). The workload state machines are\n";
    std::cout << "synthetic fixtures driven by the real registered-instance infrastructure.\n";
    std::cout << "Lines beginning with the diagnostic prefix are structured engine diagnostic\n";
    std::cout << "records of that synthetic workload; they are labelled syntheticWorkload and are\n";
    std::cout << "not production capability activity.\n";
    std::cout << '\n';
}

int runDiagnosticsDemonstration(long long durationMs)
{
    printDemoHeader();

    StateMachineList machines;
    DiagnosticPublisher publisher(256);

    moriarty::engine::EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "Moriarty native engine development build";
    identity.processId = static_cast<int>(getpid());
    identity.startedAt = std::chrono::steady_clock::now();
    identity.syntheticWorkload = true;

    auto diagnostics = machines.create<moriarty::engine::diagnostics::EngineDiagnostics>(
        machines, identity, &publisher, std::chrono::milliseconds(250));
    auto subsystem = machines.create<synthetic::PersistentSubsystem>();
    auto supervisor = machines.create<synthetic::demo::DemoSupervisor>(
        &machines, std::chrono::milliseconds(2500));

    std::signal(SIGINT, requestShutdown);
    std::signal(SIGTERM, requestShutdown);

    std::cout << "SYNTHETIC: admitted engine-diagnostics, persistent subsystem and demo supervisor.\n";
    std::cout << "SYNTHETIC: stop with SIGINT/SIGTERM, or the demo-duration-ms limit; shutdown is graceful.\n";
    std::cout << '\n';

    const auto startedAt = std::chrono::steady_clock::now();
    std::size_t stoppingPasses = 0;
    bool stopping = false;

    while (machines.registeredCount() > 0)
    {
        const long long elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - startedAt).count();

        if (!stopping && (shutdownRequested.load() || (durationMs > 0 && elapsedMs >= durationMs)))
        {
            stopping = true;
            std::cout << "SYNTHETIC: graceful shutdown requested; instances settle through their own states.\n";
            diagnostics->requestState(moriarty::engine::system::SHUTDOWN);
            subsystem->requestState(moriarty::engine::system::SHUTDOWN);
            supervisor->requestState(moriarty::engine::system::SHUTDOWN);
        }

        machines.processOnce();

        if (stopping && ++stoppingPasses >= demoStopPassLimit)
        {
            std::cout << "SYNTHETIC: settlement window exhausted; exiting.\n";
            break;
        }

        std::this_thread::yield();
        std::this_thread::sleep_for(demoPassCadence);
    }

    publisher.stop();

    std::cout << '\n';
    std::cout << "SYNTHETIC: demonstration finished.\n";
    std::cout << "SYNTHETIC: diagnostic records emitted: " << diagnostics->emittedCount() << '\n';
    std::cout << "SYNTHETIC: observed transitions recorded: " << diagnostics->observedTransitionCount() << '\n';
    std::cout << "SYNTHETIC: instances retired: " << machines.retiredCount() << '\n';
    std::cout << "SYNTHETIC: registered count remaining: " << machines.registeredCount() << '\n';
    std::cout << "SYNTHETIC: worker batches spawned: " << supervisor->batchesSpawned() << '\n';
    std::cout << "SYNTHETIC: diagnostic records dropped by bounded buffering: "
              << publisher.droppedCount() << '\n';

    return 0;
}

}

int main(int argc, char** argv)
{
    bool engineMode = false;
    bool diagnosticsDemo = false;
    bool configurationDemo = false;
    bool databaseDemo = false;
    bool notificationDemo = false;
    bool transportDemo = false;
    bool protocolDemo = false;
    bool capabilityDemo = false;
    bool syntheticDemo = false;
    bool helpMode = false;
    std::string webRoot;
    bool enginePortExplicit = false;
    std::int32_t enginePort = 1701;
    std::int32_t capabilityPort = 0;
    std::string capabilityStorageRoot;
    std::string engineStorageRoot;
    std::int32_t protocolPort = 0;
    std::string transportPeer;
    std::int32_t transportPort = 0;
    long long durationMs = 0;

    moriarty::engine::ConfigurationDemoPaths paths;
    moriarty::engine::DatabaseDemoPaths databasePaths;
    moriarty::engine::NotificationDemoPaths notificationPaths;

    for (int index = 1; index < argc; ++index)
    {
        const std::string argument = argv[index];

        if (argument == "--engine")
            engineMode = true;
        else if (argument == "--diagnostics-demo")
            diagnosticsDemo = true;
        else if (argument == "--configuration-demo")
            configurationDemo = true;
        else if (argument == "--database-demo")
            databaseDemo = true;
        else if (argument == "--notification-demo")
            notificationDemo = true;
        else if (argument == "--transport-demo")
            transportDemo = true;
        else if (argument == "--protocol-demo")
            protocolDemo = true;
        else if (argument == "--capability-demo")
            capabilityDemo = true;
        else if (argument == "--synthetic-demo")
            syntheticDemo = true;
        else if (argument == "--help")
            helpMode = true;
        else if (argument.starts_with("--engine-port="))
        {
            enginePort = static_cast<std::int32_t>(std::strtol(argument.c_str() + 14, nullptr, 10));
            enginePortExplicit = true;
        }
        else if (argument.starts_with("--engine-storage-root="))
            engineStorageRoot = argument.substr(22);
        else if (argument.starts_with("--capability-port="))
            capabilityPort = static_cast<std::int32_t>(std::strtol(argument.c_str() + 18, nullptr, 10));
        else if (argument.starts_with("--capability-storage-root="))
            capabilityStorageRoot = argument.substr(26);
        else if (argument.starts_with("--protocol-port="))
            protocolPort = static_cast<std::int32_t>(std::strtol(argument.c_str() + 16, nullptr, 10));
        else if (argument.starts_with("--transport-peer="))
            transportPeer = argument.substr(17);
        else if (argument.starts_with("--transport-port="))
            transportPort = static_cast<std::int32_t>(std::strtol(argument.c_str() + 17, nullptr, 10));
        else if (argument.starts_with("--demo-duration-ms="))
            durationMs = std::strtoll(argument.c_str() + 19, nullptr, 10);
        else if (argument.starts_with("--web-root="))
            webRoot = argument.substr(11);
        else if (argument.starts_with("--engine-config="))
        {
            paths.engineConfiguration = argument.substr(16);
            databasePaths.engineConfiguration = paths.engineConfiguration;
        }
        else if (argument.starts_with("--providers-config="))
            paths.providerConfiguration = argument.substr(19);
        else if (argument.starts_with("--database-storage-root="))
        {
            databasePaths.storageRoot = argument.substr(24);
            notificationPaths.storageRoot = databasePaths.storageRoot;
        }
    }

    if (helpMode)
    {
        printHelp();
        return 0;
    }

    if (engineMode)
    {
        moriarty::engine::ProductionEnginePaths productionPaths;
        productionPaths.port = enginePort;
        productionPaths.portExplicit = enginePortExplicit;
        productionPaths.engineConfiguration = paths.engineConfiguration;
        productionPaths.providerConfiguration = paths.providerConfiguration;
        productionPaths.storageRoot = engineStorageRoot;
        productionPaths.durationMs = durationMs;
    productionPaths.webRoot = webRoot.empty() ? deriveWebRoot(argv[0]) : webRoot;
        return moriarty::engine::runProductionEngine(productionPaths);
    }

    if (diagnosticsDemo)
        return runDiagnosticsDemonstration(durationMs);

    if (configurationDemo)
        return moriarty::engine::runConfigurationDemonstration(paths);

    if (databaseDemo)
        return moriarty::engine::runDatabaseDemonstration(databasePaths);

    if (notificationDemo)
        return moriarty::engine::runNotificationDemonstration(notificationPaths);

    if (!transportPeer.empty())
        return moriarty::engine::runTransportPeerMode(transportPeer, 1024);

    if (capabilityDemo)
    {
        moriarty::engine::CapabilityDemonstrationPaths capabilityPaths;
        capabilityPaths.port = capabilityPort;
        capabilityPaths.storageRoot = capabilityStorageRoot;
        capabilityPaths.durationMs = durationMs;
        return moriarty::engine::runCapabilityDemonstration(capabilityPaths);
    }

    if (protocolDemo)
    {
        moriarty::engine::protocol::ProtocolDemonstrationPaths protocolPaths;
        protocolPaths.port = protocolPort;
        protocolPaths.durationMs = durationMs;
        return moriarty::engine::protocol::runProtocolDemonstration(protocolPaths);
    }

    if (transportDemo)
    {
        moriarty::engine::TransportDemoPaths transportPaths;
        transportPaths.port = transportPort;
        transportPaths.durationMs = durationMs;
        return moriarty::engine::runTransportDemonstration(transportPaths);
    }

    if (syntheticDemo)
        return runSyntheticDemonstration();

    // Mission 11.2, §9: normal invocation launches the production engine. The
    // listening endpoint serves the existing native protocol and the browser
    // interface on the same port. Every synthetic demonstration remains available
    // through its explicit development flag.
    moriarty::engine::ProductionEnginePaths defaultPaths;
    defaultPaths.port = enginePort;
    defaultPaths.portExplicit = enginePortExplicit;
    defaultPaths.engineConfiguration = paths.engineConfiguration;
    defaultPaths.providerConfiguration = paths.providerConfiguration;
    defaultPaths.storageRoot = engineStorageRoot;
    defaultPaths.durationMs = durationMs;
    defaultPaths.webRoot = webRoot.empty() ? deriveWebRoot(argv[0]) : webRoot;

    return moriarty::engine::runProductionEngine(defaultPaths);
}