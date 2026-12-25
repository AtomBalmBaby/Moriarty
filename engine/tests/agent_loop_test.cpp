//
// Focused native verification for the Mission 11.1 agentic execution cycle.
//
// Every check runs the actual production state machines through the production
// interfaces: the AgentLoop runs in its own independently executing thread
// admitted through the threaded registry; the ProviderConnection consumes the
// outgoing inference queue in its own thread and communicates through the
// production inference provider interface over an isolated scripted fixture
// server; tool workers execute through the real native filesystem capability
// against real temporary files inside an isolated storage root. No substitute
// agentic loop, no directly invoked tools standing in for model-generated
// invocations, and no manual forcing of subsequent inference states.
//
// The fixture server and its scripts are verification fixtures, labelled as
// such. No production network service, provider configuration, credential or
// live inference is involved. Every database lives in an isolated scratch
// directory created by the test itself.
//

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <poll.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/agent_loop.h"
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/json.h"
#include "moriarty/engine/mission_commander.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/openai_compatible_provider.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/provider_connection.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/threaded_registry.h"
#include "moriarty/engine/tool_repetition.h"

using namespace moriarty::engine;
using namespace moriarty::engine::agent;
using namespace moriarty::engine::connection;
using namespace moriarty::engine::queue;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::inference;
using namespace moriarty::engine::commander;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::configuration;
using namespace moriarty::engine::provider;
using namespace moriarty::engine::database;
using namespace moriarty::engine::session;
using namespace moriarty::engine::context;
using namespace moriarty::engine::transport;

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

std::string scratchRoot(const std::string& checkName)
{
    return "/tmp/moriarty-native-engine-agent-loop-test-" + checkName + "-" + std::to_string(getpid());
}

void cleanup(const std::string& root)
{
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
}

// ---------------------------------------------------------------------------
// The isolated local HTTP fixture server (verification fixture). It serves a
// queue of scripted SSE responses, one per connection, and records every
// request body so the check can assert the actual model input.
// ---------------------------------------------------------------------------

struct ResponseScript
{
    std::vector<std::string> chunks;
};

class FixtureHttpServer
{
public:
    FixtureHttpServer() = default;

    ~FixtureHttpServer()
    {
        stopping_.store(true);

        if (listener_ >= 0)
        {
            ::shutdown(listener_, SHUT_RDWR);
            ::close(listener_);
            listener_ = -1;
        }

        for (int socket : connectionSockets_)
        {
            ::shutdown(socket, SHUT_RDWR);
            ::close(socket);
        }

        if (acceptThread_.joinable())
            acceptThread_.join();

        for (std::thread& thread : connectionThreads_)
            if (thread.joinable())
                thread.join();
    }

    bool start(std::string& message)
    {
        message.clear();

        if (listener_ >= 0)
            return true;

        listener_ = ::socket(AF_INET, SOCK_STREAM, 0);

        if (listener_ < 0)
        {
            message = "the fixture server could not create a listening socket";
            return false;
        }

        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = 0;

        if (::bind(listener_, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0)
        {
            message = "the fixture server could not bind a loopback port";
            ::close(listener_);
            listener_ = -1;
            return false;
        }

        socklen_t length = sizeof(address);

        if (::getsockname(listener_, reinterpret_cast<sockaddr*>(&address), &length) != 0)
        {
            message = "the fixture server could not read its bound port";
            return false;
        }

        port_ = ntohs(address.sin_port);

        if (::listen(listener_, 16) != 0)
        {
            message = "the fixture server could not listen";
            return false;
        }

        acceptThread_ = std::thread([this] { acceptLoop(); });
        return true;
    }

    std::uint16_t port() const { return port_.load(); }

    void pushScript(ResponseScript script)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        scripts_.push_back(std::move(script));
    }

    std::size_t connectionsHandled() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return connectionsHandled_;
    }

    std::vector<std::string> requestBodies() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return requestBodies_;
    }

private:
    void acceptLoop()
    {
        while (!stopping_.load())
        {
            const int socket = ::accept(listener_, nullptr, nullptr);

            if (socket < 0)
                return;

            {
                std::lock_guard<std::mutex> lock(mutex_);
                connectionSockets_.push_back(socket);
                ++connectionsHandled_;
            }

            connectionThreads_.push_back(std::thread([this, socket] { handleConnection(socket); }));
        }
    }

    void handleConnection(int socket)
    {
        std::string head;
        std::size_t contentLength = 0;

        while (head.find("\r\n\r\n") == std::string::npos)
        {
            char buffer[1024];
            const ssize_t received = ::recv(socket, buffer, sizeof(buffer), 0);

            if (received <= 0)
            {
                ::close(socket);
                return;
            }

            head.append(buffer, static_cast<std::size_t>(received));
        }

        const std::size_t headEnd = head.find("\r\n\r\n");

        std::string lower = head;
        for (char& character : lower)
            character = static_cast<char>(std::tolower(static_cast<unsigned char>(character)));

        const std::size_t lengthPosition = lower.find("content-length:");

        if (lengthPosition != std::string::npos)
        {
            const std::size_t digits = lengthPosition + 15;
            std::size_t end = head.find("\r\n", digits);
            if (end == std::string::npos)
                end = head.size();
            contentLength = std::strtoul(head.substr(digits, end - digits).c_str(), nullptr, 10);
        }

        std::string body;

        if (headEnd != std::string::npos && headEnd + 4 < head.size())
            body = head.substr(headEnd + 4);

        while (body.size() < contentLength)
        {
            char buffer[4096];
            const ssize_t received = ::recv(socket, buffer, sizeof(buffer), 0);

            if (received <= 0)
                break;

            body.append(buffer, static_cast<std::size_t>(received));
        }

        ResponseScript script;

        {
            std::lock_guard<std::mutex> lock(mutex_);
            requestBodies_.push_back(body);

            if (!scripts_.empty())
            {
                script = scripts_.front();
                scripts_.erase(scripts_.begin());
            }
        }

        const std::string header =
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: text/event-stream\r\n"
            "Cache-Control: no-cache\r\n"
            "Connection: close\r\n\r\n";

        ::send(socket, header.data(), header.size(), 0);

        for (const std::string& chunk : script.chunks)
            ::send(socket, chunk.data(), chunk.size(), 0);

        ::close(socket);
    }

    int listener_ = -1;
    std::atomic<bool> stopping_{ false };
    std::atomic<std::uint16_t> port_{ 0 };
    std::thread acceptThread_;
    std::vector<std::thread> connectionThreads_;
    std::vector<int> connectionSockets_;

    mutable std::mutex mutex_;
    std::vector<ResponseScript> scripts_;
    std::vector<std::string> requestBodies_;
    std::size_t connectionsHandled_ = 0;
};

std::string sseRecord(const std::string& payload)
{
    return "data: " + payload + "\n\n";
}

// A fixture provider configuration that does NOT take a reasoning count: the
// llamacpp identity is reachable but is not recognised as budget-capable
// (no strata marker, no usual port). The session's budget setting must never
// reach this provider, and no different budget substitutes for it.
std::shared_ptr<const ProviderConfiguration> fixtureProvidersWithoutBudget(std::uint16_t port)
{
    const std::string text =
        "{"
        "\"fixture-intent\": {"
        "  \"id\": \"fixture-intent\","
        "  \"label\": \"Fixture Intent Server\","
        "  \"modelName\": \"fixture-model\","
        "  \"provider\": \"llamacpp\","
        "  \"type\": \"intent\","
        "  \"apiHostname\": \"127.0.0.1\","
        "  \"apiPort\": " + std::to_string(port) + ","
        "  \"apiProtocol\": \"http\","
        "  \"apiPath\": \"/v1\","
        "  \"apiKey\": \"\"}}";

    json::Document document;
    std::string message;

    if (!json::Document::parse(text, document, message))
        return nullptr;

    auto configuration = std::make_shared<ProviderConfiguration>();

    if (!ProviderConfiguration::fromDocument(document, *configuration, message))
        return nullptr;

    return configuration;
}

std::shared_ptr<const ProviderConfiguration> fixtureProviders(std::uint16_t port)
{
    const std::string text =
        "{"
        "\"fixture-intent\": {"
        "  \"id\": \"fixture-intent\","
        "  \"label\": \"Fixture Strata Intent Server\","
        "  \"modelName\": \"fixture-model\","
        "  \"provider\": \"llamacpp\","
        "  \"type\": \"intent\","
        "  \"apiHostname\": \"127.0.0.1\","
        "  \"apiPort\": " + std::to_string(port) + ","
        "  \"apiProtocol\": \"http\","
        "  \"apiPath\": \"/v1\","
        "  \"apiKey\": \"\""
        "}}";

    json::Document document;
    std::string message;

    if (!json::Document::parse(text, document, message))
        return nullptr;

    auto configuration = std::make_shared<ProviderConfiguration>();

    if (!ProviderConfiguration::fromDocument(document, *configuration, message))
        return nullptr;

    return configuration;
}

// A scripted response that requests one native filesystem tool call.
ResponseScript toolCallScript(const std::string& callId, const std::string& functionName,
                              const std::string& argumentsJson)
{
    ResponseScript script;

    script.chunks.push_back(sseRecord(
        "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"" + callId +
        "\",\"function\":{\"name\":\"" + functionName + "\",\"arguments\":\"" + argumentsJson + "\"}}]}}]}"));

    script.chunks.push_back(sseRecord("{\"choices\":[{\"finish_reason\":\"tool_calls\"}]}"));
    script.chunks.push_back(sseRecord("[DONE]"));

    return script;
}

// A scripted response that produces a final assistant text.
ResponseScript finalTextScript(const std::string& text)
{
    ResponseScript script;

    script.chunks.push_back(sseRecord(
        "{\"choices\":[{\"delta\":{\"content\":\"" + text + "\"},\"finish_reason\":\"stop\"}]}"));
    script.chunks.push_back(sseRecord("[DONE]"));

    return script;
}

// ---------------------------------------------------------------------------
// Mission 11.8 verification fixtures: the participant declaration builders and
// a connected capability-providing participant over raw TCP.
// ---------------------------------------------------------------------------

// A participant declaration advertising one operation under one namespace.
CapabilityDeclaration participantOperationDeclaration(const std::string& namespaceName,
                                                      const std::string& origin,
                                                      const std::string& operationName,
                                                      bool participantRequired)
{
    CapabilityDeclaration declaration;
    declaration.namespaceName = namespaceName;
    declaration.description = "SYNTHETIC verification capability registered by a connected participant.";
    declaration.origin = origin;
    declaration.participantRequired = participantRequired;

    OperationDeclaration operation;
    operation.name = operationName;
    operation.description = "Read the named path through the participant's own environment.";
    operation.resultType = "participant_text";

    ParameterDeclaration parameter;
    parameter.name = "path";
    parameter.type = "string";
    parameter.description = "The path to read.";
    parameter.required = true;

    operation.parameters.push_back(parameter);

    declaration.operations.push_back(operation);

    return declaration;
}

// Whether one catalog carries a declaration of a namespace from one origin.
bool catalogCarriesOrigin(const std::vector<CapabilityDeclaration>& catalog,
                          const std::string& namespaceName, const std::string& origin)
{
    for (const CapabilityDeclaration& declaration : catalog)
        if (declaration.namespaceName == namespaceName && declaration.origin == origin)
            return true;

    return false;
}

// A connected capability-providing participant over raw TCP (verification
// fixture). It announces itself with its declared workspace root, declares its
// capabilities and answers inbound invocations with a marker identifying the
// participant that actually executed. Framing state is retained across reads,
// exactly as the protocol requires: one receive need not contain exactly one
// message. Disconnecting closes the connection; reconnecting is a fresh instance
// announcing the same participant identity and workspace, so the established
// project association is unchanged.
class ProtocolParticipantClient
{
public:
    ~ProtocolParticipantClient()
    {
        disconnect();
    }

    bool connect(std::uint16_t port, std::string& message)
    {
        message.clear();

        descriptor_ = ::socket(AF_INET, SOCK_STREAM, 0);

        if (descriptor_ < 0)
        {
            message = "the participant could not create a socket";
            return false;
        }

        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(port);

        if (::connect(descriptor_, reinterpret_cast<struct sockaddr*>(&address), sizeof(address)) != 0)
        {
            message = "the participant could not connect";
            ::close(descriptor_);
            descriptor_ = -1;
            return false;
        }

        return true;
    }

    void announce(const std::string& participant, const std::string& workspace)
    {
        participant_ = participant;

        Message hello;
        hello.kind = MessageKind::Hello;
        hello.hasParticipant = true;
        hello.participant = participant;

        if (!workspace.empty())
        {
            hello.hasWorkspace = true;
            hello.workspace = workspace;
        }

        send(hello);
    }

    void declare(const std::string& participant, const std::string& workspace,
                 const std::vector<CapabilityDeclaration>& declarations)
    {
        participant_ = participant;

        Message registration;
        registration.kind = MessageKind::Register;
        registration.hasParticipant = true;
        registration.participant = participant;
        registration.declarations = declarations;

        if (!workspace.empty())
        {
            registration.hasWorkspace = true;
            registration.workspace = workspace;
        }

        send(registration);
    }

    void startServing()
    {
        serving_.store(true);
        serveThread_ = std::thread([this] { serveLoop(); });
    }

    void disconnect()
    {
        serving_.store(false);

        if (descriptor_ >= 0)
        {
            ::shutdown(descriptor_, SHUT_RDWR);
            ::close(descriptor_);
            descriptor_ = -1;
        }

        if (serveThread_.joinable())
            serveThread_.join();
    }

    std::vector<std::string> servedOperations() const
    {
        std::lock_guard<std::mutex> lock(mutex_);
        return served_;
    }

private:
    bool send(const Message& message)
    {
        if (descriptor_ < 0)
            return false;

        ProtocolError error;
        const std::string payload = encodeMessage(message, error);

        if (!error.isNone())
            return false;

        FrameEncoder encoder;
        std::string frame;

        if (!encoder.encode(payload, frame, error))
            return false;

        std::size_t written = 0;

        while (written < frame.size())
        {
            const ssize_t sent = ::send(descriptor_, frame.data() + written, frame.size() - written, 0);

            if (sent <= 0)
                return false;

            written += static_cast<std::size_t>(sent);
        }

        return true;
    }

    void serveLoop()
    {
        while (serving_.load())
        {
            if (descriptor_ < 0)
                return;

            struct pollfd watch
            {
            };
            watch.fd = descriptor_;
            watch.events = POLLIN;

            if (::poll(&watch, 1, 50) <= 0)
                continue;

            std::vector<char> received;
            received.resize(8192);

            const ssize_t count = ::recv(descriptor_, received.data(), received.size(), 0);

            if (count <= 0)
                return;

            decoder_.feed(received.data(), static_cast<std::size_t>(count));

            Frame frame;
            ProtocolError error;

            while (true)
            {
                const FrameDecodeStatus status = decoder_.takeFrame(frame, error);

                if (status == FrameDecodeStatus::Complete)
                {
                    Message message;

                    if (decodeMessage(frame.payload, message, error) &&
                        message.kind == MessageKind::Invoke)
                        answer(message);
                }
                else if (status == FrameDecodeStatus::Rejected)
                    return;
                else
                    break;
            }
        }
    }

    void answer(const Message& invoke)
    {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            served_.push_back(invoke.operation);
        }

        Message result;
        result.kind = MessageKind::Result;
        result.id = invoke.id;
        result.hasId = true;
        result.hasSettlement = true;
        result.succeeded = true;
        result.resultType = "participant_echo";

        Value content = Value::object();
        content.setMember("executedBy", Value::text(participant_));
        content.setMember("operation", Value::text(invoke.operation));

        result.content = content;

        send(result);
    }

    int descriptor_ = -1;
    std::string participant_;
    FrameDecoder decoder_{ 1u * 1024u * 1024u };
    std::atomic<bool> serving_{ false };
    std::thread serveThread_;
    mutable std::mutex mutex_;
    std::vector<std::string> served_;
};
// ---------------------------------------------------------------------------
// The assembled fixture: real subsystems over one isolated storage root. The
// AgentLoop and the ProviderConnection are admitted through the threaded
// registry and execute on their own independent OS threads. The capability
// executions run on the registered-instance list processor as their own
// existing infrastructure.
// ---------------------------------------------------------------------------

struct AgentFixture
{
    StateMachineList machines;
    ThreadedRegistry workers;
    // One outgoing inference queue per session, associated with that session's
    // agent loop and provider connection.
    std::unordered_map<std::string, std::shared_ptr<OutgoingInferenceQueue>> queues_;
    InferenceProviderRegistry providers;
    CapabilityRegistry capabilities;
    ConfigurationStore configuration;
    SessionReadinessStore sessionReadiness;
    NowTracker nowTracker;
    std::shared_ptr<DatabaseScope> scope;
    std::shared_ptr<SessionStore> store;
    // The context manager: the sole authority for session context. Every
    // session-backed inference request obtains its context from it.
    std::shared_ptr<ContextManager> contextManager;
    std::unique_ptr<NativeFilesystemCapability> filesystem;
    std::unique_ptr<NativeBashCapability> bashCapability;
    // Mission 11.9: the native source-editing capability, registered so its
    // operations reach the model-facing catalog for the autonomous cycle.
    std::unique_ptr<NativeSourceEditCapability> sourceEditCapability;
    // The project registry and the workspace resolution (Mission 11.7 defect
    // correction): the loop's persistent Bash session establishes a command's
    // working directory through the session's project association.
    projects::ProjectRegistry projectRegistry;
        projects::WorkspaceResolver workspaceResolver{&projectRegistry};
    // Mission 11.8: the protocol listener admitting remote participants over the
    // existing TCP transport and protocol session infrastructure. One protocol
    // context shares the fixture's single capability registry, so the local native
    // capabilities and the remotely registered participants live in the same
    // registry: no second registry or routing mechanism exists.
    std::shared_ptr<ProtocolContext> protocolContext;
    std::shared_ptr<ConnectionDirectory> protocolDirectory;
    ListenerReadinessStore protocolReadiness;
    std::shared_ptr<TcpListener> protocolListener;
    std::string scopeName = "agent-loop-test";
    std::string scratch;
    // Distinct observation identities so helper observations never consume
    // completions addressed to the engine's own state machines.
    std::uint64_t observationCounter_ = 0;

    // The session's outgoing inference queue, established with that session's
    // agent loop and provider connection (Mission 11.1, §6).
    OutgoingInferenceQueue* queueFor(const std::string& sessionId)
    {
        const auto found = queues_.find(sessionId);

        if (found != queues_.end())
            return found->second.get();

        auto queue = std::make_shared<OutgoingInferenceQueue>();
        queues_[sessionId] = queue;

        return queue.get();
    }

    std::size_t submittedCount(const std::string& sessionId) const
    {
        const auto found = queues_.find(sessionId);
        return found == queues_.end() ? 0 : found->second->submittedCount();
    }

    std::size_t deliveredCount(const std::string& sessionId) const
    {
        const auto found = queues_.find(sessionId);
        return found == queues_.end() ? 0 : found->second->deliveredCount();
    }

    bool makeStore(const std::string& root)
    {
        std::filesystem::create_directories(root);

        const std::string path = (std::filesystem::path(root) / (scopeName + ".db")).string();

        scope = std::make_shared<DatabaseScope>(scopeName, path, sqlite::ConnectionSettings(), 64, nullptr);

        std::uint64_t handleId = 0;
        SubmissionFailure failure;

        const bool submitted = scope->submit(
            [path](sqlite::Connection& connection, OperationResult& result)
            {
                sqlite::ErrorInfo error;

                if (!connection.open(path, error))
                {
                    result.succeeded = false;
                    result.sqliteCode = error.code;
                    result.message = error.describe();
                    return;
                }

                if (!connection.applySettings(sqlite::ConnectionSettings(), error))
                {
                    result.succeeded = false;
                    result.message = error.describe();
                    return;
                }

                SchemaOutcome outcome;

                if (!initializeSchema(connection, demonstrationSchemaVersion, outcome))
                {
                    result.message = outcome.message;
                    return;
                }

                std::string message;

                if (!initializeSessionSchema(connection, message))
                {
                    result.message = message;
                    return;
                }

                result.succeeded = true;
            },
                        handleId, failure, "fixture-schema");

        if (!submitted)
            return false;

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
                        if (scope->takeCompletedFor("fixture-schema", record) && record.id == handleId)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        if (record.status != OperationStatus::Succeeded)
            return false;

        store = std::make_shared<SessionStore>(scope, nullptr);
        sessionReadiness.publishReady(scopeName, store);

        return true;
    }

    bool assemble(FixtureHttpServer& server, const std::string& root)
    {
        scratch = root;
        std::filesystem::create_directories(root);

        if (!makeStore(root))
            return false;

        std::string message;

        if (!providers.addProvider(std::make_shared<OpenAiCompatibleProvider>(), message))
        {
            std::cout << "  provider registration failed: " << message << '\n';
            return false;
        }

        auto providerConfiguration = fixtureProviders(server.port());

        if (providerConfiguration == nullptr)
        {
            std::cout << "  the fixture provider configuration could not be built\n";
            return false;
        }

        configuration.publishProviders(providerConfiguration);
        configuration.publishSuccess();

        // The context manager over the existing session store readiness: the
        // sole authority for session context construction.
        contextManager = std::make_shared<ContextManager>(machines, nullptr, scopeName,
                                                           sessionReadiness, &nowTracker,
                                                           nullptr, ContextSelectionPolicy(),
                                                           &capabilities);
        machines.admit(contextManager);

        NativeCapabilitySettings filesystemSettings;
        filesystemSettings.baseDirectory = root;
        // Mission 11.7/11.8: workspace-relative paths resolve through the
        // originating session's project association, exactly as production does.
        filesystemSettings.workspaceResolver = &workspaceResolver;

        filesystem = std::make_unique<NativeFilesystemCapability>(machines, filesystemSettings);

        ProtocolError registrationError;

        if (!capabilities.registerLocal("native-engine", filesystem->declaration(), filesystem.get(),
                                        registrationError))
        {
            std::cout << "  filesystem registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        // The engine's own bash capability: its registration puts bash.run into the
        // model-facing catalog, so a model-originated bash_run call resolves against
        // the engine itself rather than depending on a bridged participant.
        bashCapability = std::make_unique<NativeBashCapability>(machines, NativeBashSettings());

        ProtocolError bashRegistrationError;

        if (!capabilities.registerLocal("native-engine", bashCapability->declaration(),
                                         bashCapability.get(), bashRegistrationError))
        {
            std::cout << "  bash registration failed: " << bashRegistrationError.describe() << '\n';
            return false;
        }
        // Mission 11.9: the native source-editing capability. Workspace-relative
        // paths resolve through the originating session's project association,
        // exactly as production does.
        SourceEditSettings sourceSettings;
        sourceSettings.baseDirectory = root;
        sourceSettings.workspaceResolver = &workspaceResolver;

        // Mission 20: the fixture's stale-fingerprint recovery resolves this
        // fixture's own published store, exactly as production resolves the
        // engine scope's published store.
        sourceSettings.sessionStoreResolver = [this](const std::string& sessionId)
        {
            (void)sessionId;
            return store;
        };

        sourceEditCapability = std::make_unique<NativeSourceEditCapability>(machines, sourceSettings);

        ProtocolError sourceRegistrationError;

        if (!capabilities.registerLocal("native-engine", sourceEditCapability->declaration(),
                                        sourceEditCapability.get(), sourceRegistrationError))
        {
            std::cout << "  source-editing registration failed: " << sourceRegistrationError.describe() << '\n';
            return false;
        }

        // Mission 11.8: one protocol context sharing the fixture's single
        // capability registry, with the established project authorities bound.
        protocolContext = std::make_shared<ProtocolContext>(ProtocolSessionSettings(), &capabilities);
        protocolContext->capabilities().setProjectAuthority(&projectRegistry);
        protocolContext->capabilities().setWorkspaceResolver(&workspaceResolver);

        protocolDirectory = std::make_shared<ConnectionDirectory>();

        TcpTransportSettings protocolTransport;
        protocolTransport.port = 0;
        protocolTransport.transferChunkBytes = 4096;

        protocolListener = machines.create<TcpListener>(protocolTransport, machines, protocolDirectory,
                                                        protocolReadiness,
            [this](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                   const std::shared_ptr<ConnectionDirectory>& connections,
                   const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
            {
                return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote,
                                                         connections, settings, protocolContext);
            });

        // The remote router: the registry established the routing target from the
        // originating session's project identity; the owning session routes the
        // invocation over the participant's connection.
        capabilities.setRemoteRouter([this](const InvocationRequest& request,
                                            InvocationOutcome& output,
                                            ProtocolError& error) {
            std::string owner = request.targetParticipant;

            if (owner.empty())
                owner = capabilities.participantForOperation(request.operation);

            if (owner.empty())
            {
                error.failure = ProtocolFailure::UnknownOperation;
                error.message = "no capability provides " + request.operation;
                error.executed = false;
                return false;
            }

            const std::shared_ptr<ProtocolSession> ownerSession =
                protocolContext->sessionForParticipant(owner);

            if (ownerSession == nullptr)
            {
                error.failure = ProtocolFailure::ParticipantGone;
                error.message = "the participant providing " + request.operation +
                                " is no longer connected";
                error.executed = false;
                error.retryable = true;
                return false;
            }

            if (!ownerSession->routeRemote(request, error))
                return false;

            output.deferred = true;
            return true;
        });
        return true;
    }

    // Mission 13.3: assemble the fixture engine with an explicitly chosen
    // provider configuration, so a check can exercise a provider that does
    // not take a reasoning count.
    bool assembleWith(const std::shared_ptr<const ProviderConfiguration>& providerConfiguration,
                      const std::string& root)
    {
        scratch = root;
        std::filesystem::create_directories(root);

        if (!makeStore(root))
            return false;

        std::string message;

        if (!providers.addProvider(std::make_shared<OpenAiCompatibleProvider>(), message))
        {
            std::cout << "  provider registration failed: " << message << '\n';
            return false;
        }

        configuration.publishProviders(providerConfiguration);
        configuration.publishSuccess();

        contextManager = std::make_shared<ContextManager>(machines, nullptr, scopeName,
                                                           sessionReadiness, &nowTracker,
                                                           nullptr, ContextSelectionPolicy(),
                                                           &capabilities);
        machines.admit(contextManager);

        NativeCapabilitySettings filesystemSettings;
        filesystemSettings.baseDirectory = root;
        filesystemSettings.workspaceResolver = &workspaceResolver;

        filesystem = std::make_unique<NativeFilesystemCapability>(machines, filesystemSettings);

        ProtocolError registrationError;

        if (!capabilities.registerLocal("native-engine", filesystem->declaration(), filesystem.get(),
                                        registrationError))
        {
            std::cout << "  filesystem registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        bashCapability = std::make_unique<NativeBashCapability>(machines, NativeBashSettings());

        ProtocolError bashRegistrationError;

        if (!capabilities.registerLocal("native-engine", bashCapability->declaration(),
                                        bashCapability.get(), bashRegistrationError))
        {
            std::cout << "  bash registration failed: " << bashRegistrationError.describe() << '\n';
            return false;
        }

        sourceEditCapability = std::make_unique<NativeSourceEditCapability>(machines, SourceEditSettings());

        ProtocolError sourceRegistrationError;

        if (!capabilities.registerLocal("native-engine", sourceEditCapability->declaration(),
                                        sourceEditCapability.get(), sourceRegistrationError))
        {
            std::cout << "  source-edit registration failed: " << sourceRegistrationError.describe() << '\n';
            return false;
        }

        protocolContext = std::make_shared<ProtocolContext>(ProtocolSessionSettings(), &capabilities);
        protocolContext->capabilities().setProjectAuthority(&projectRegistry);
        protocolContext->capabilities().setWorkspaceResolver(&workspaceResolver);

        protocolDirectory = std::make_shared<ConnectionDirectory>();

        TcpTransportSettings protocolTransport;
        protocolTransport.port = 0;
        protocolTransport.transferChunkBytes = 4096;

        protocolListener = machines.create<TcpListener>(protocolTransport, machines, protocolDirectory,
                                                        protocolReadiness,
            [this](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                   const std::shared_ptr<ConnectionDirectory>& connections,
                   const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
            {
                return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote,
                                                         connections, settings, protocolContext);
            });

        capabilities.setRemoteRouter([this](const InvocationRequest& request,
                                            InvocationOutcome& output,
                                            ProtocolError& error) {
            std::string owner = request.targetParticipant;

            if (owner.empty())
                owner = capabilities.participantForOperation(request.operation);

            if (owner.empty())
            {
                error.failure = ProtocolFailure::UnknownOperation;
                error.message = "no capability provides " + request.operation;
                error.executed = false;
                return false;
            }

            const std::shared_ptr<ProtocolSession> ownerSession =
                protocolContext->sessionForParticipant(owner);

            if (ownerSession == nullptr)
            {
                error.failure = ProtocolFailure::ParticipantGone;
                error.message = "the participant providing " + request.operation +
                    " is no longer connected";
                error.executed = false;
                error.retryable = true;
                return false;
            }

            if (!ownerSession->routeRemote(request, error))
                return false;

            output.deferred = true;
            return true;
        });

        return true;
    }

    // The agentic loop admitted for independent execution through the registry.
    // The repetition admission guard the loop hands to its dispatched tool
    // workers (the ported Twinny repeat guard). Null leaves admission
    // unguarded as before.
    std::shared_ptr<AgentLoop> makeLoop(const std::string& sessionId,
                                         moriarty::engine::workers::ToolRepetitionGuard* guard = nullptr,
                                         const AgentLoopSettings* settingsOverride = nullptr)
    {
        AgentLoopSettings settings;
        settings.pollingInterval = std::chrono::milliseconds(20);
        settings.observationTimeout = std::chrono::milliseconds(15000);

        if (settingsOverride != nullptr)
            settings = *settingsOverride;

        auto loop = std::make_shared<AgentLoop>(workers, settings, sessionId, store, &capabilities,
                                               queueFor(sessionId), &nowTracker, contextManager.get(),
                                               &workspaceResolver);

        // The repetition admission guard is established with the loop before
        // it is admitted for independent execution.
        if (guard != nullptr)
            loop->setToolRepetitionGuard(guard);

        workers.registerThread("agent-loop-" + sessionId, loop);

        return loop;
    }

    // The provider connection admitted for independent execution; it consumes
    // the outgoing inference queue through the production provider interface.
    // The session's Mission Commander registry is supplied when the check
    // exercises a recovery the connection notifies after its WAS commitment;
    // without one nothing is published and the connection stands alone.
    std::shared_ptr<ProviderConnection> makeConnection(const std::string& sessionId,
                                                        MissionCommanderRegistry* commanders = nullptr)
    {
        ProviderConnectionSettings settings;
        settings.pollInterval = std::chrono::milliseconds(20);
        settings.idleTimeout = std::chrono::milliseconds(5000);
        settings.totalTimeout = std::chrono::milliseconds(30000);

        auto connection = std::make_shared<ProviderConnection>(settings, sessionId, queueFor(sessionId),
                                           providers, &configuration, &capabilities, store,
                                           &nowTracker, commanders);

        workers.registerThread("provider-connection-" + sessionId, connection);

        return connection;
    }

    // Mission 13.3: the loop status reports the session's held setting.
    bool statusReports(std::shared_ptr<AgentLoop> loop, std::optional<std::int64_t> expected)
    {
        const AgentStatus status = loop->status();

        return status.reasoningBudgetTokens == expected;
    }

    bool createSession(const std::string& sessionId)
    {
        const std::string owner = "test-create-" + std::to_string(++observationCounter_);
        auto submitted = store->createSession(sessionId, scopeName, sessionId, std::string(), "{}", owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        return record.status == OperationStatus::Succeeded;
    }

    // A session explicitly associated with a registered project identity, and
    // its association recorded with the workspace resolution (Mission 11.7,
    // §4 and §5).
    bool createProjectSession(const std::string& sessionId, const std::string& projectScope)
    {
        const std::string owner = "test-create-" + std::to_string(++observationCounter_);
        auto submitted = store->createSession(sessionId, projectScope, sessionId, std::string(), "{}", owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        workspaceResolver.rememberSessionProject(sessionId, projectScope);

        return record.status == OperationStatus::Succeeded;
    }

    std::size_t countRecords(const std::string& sessionId, const std::string& kind)
    {
        // Owner-addressed observation: this helper must never consume a
        // completion addressed to another submitter.
        const std::string owner = "test-count-" + std::to_string(++observationCounter_);
        auto submitted = store->fetchHistory(sessionId, 0, kind, 1024, owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        if (record.status != OperationStatus::Succeeded || submitted.outcome == nullptr)
            return 0;

        return submitted.outcome->records.size();
    }

    bool waitForRecordCount(const std::string& sessionId, const std::string& kind,
                            std::size_t expected, int timeoutMs)
    {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (countRecords(sessionId, kind) >= expected)
                return true;

            // The capability executions progress on the registered-instance
            // processor; pumping it here keeps record waits honest.
            machines.processOnce();
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }

        return countRecords(sessionId, kind) >= expected;
    }

    // Commit one durable record directly through the existing persistence
    // boundary, exactly as an interrupted prior process would leave it.
    bool commitRecord(const std::string& sessionId, const std::string& recordId,
                      const std::string& kind, const std::string& role,
                      const std::string& requestId, const std::string& parentId,
                      const std::string& content, const std::string& payload)
    {
        const std::string owner = "test-commit-" + std::to_string(++observationCounter_);
        auto appended = store->appendRecord(sessionId, recordId, kind, role, requestId,
                                            parentId, content, payload, owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == appended.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        return record.status == OperationStatus::Succeeded;
    }

    // The committed records of one kind, read through the existing persistence
    // boundary with an owner-addressed observation.
    std::vector<SessionRecord> recordsOf(const std::string& sessionId,
                                                  const std::string& kind)
    {
        const std::string owner = "test-records-" + std::to_string(++observationCounter_);
        auto submitted = store->fetchHistory(sessionId, 0, kind, 1024, owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        if (record.status != OperationStatus::Succeeded || submitted.outcome == nullptr)
            return {};

        return submitted.outcome->records;
    }

    std::vector<std::string> toolResultPayloads(const std::string& sessionId)
    {
        // Owner-addressed observation: this helper must never consume a
        // completion addressed to another submitter.
        const std::string owner = "test-results-" + std::to_string(++observationCounter_);
        auto submitted = store->fetchHistory(sessionId, 0, recordToolResult, 16, owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        std::vector<std::string> payloads;

        if (record.status == OperationStatus::Succeeded && submitted.outcome != nullptr)
            for (const SessionRecord& entry : submitted.outcome->records)
                payloads.push_back(entry.payload);

        return payloads;
    }

    // Pump the registered-instance list processor while the independently
    // executing threads run on their own.
    bool drive(const std::function<bool()>& condition, int timeoutMs)
    {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (condition())
                return true;

            machines.processOnce();
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }

        return condition();
    }

    // Mission 11.8: the protocol listener's bound endpoint port.
    std::uint16_t protocolPort() const
    {
        return protocolListener != nullptr
            ? static_cast<std::uint16_t>(protocolListener->boundEndpoint().port)
            : static_cast<std::uint16_t>(0);
    }

    // Mission 11.8: the protocol listener becoming ready.
    bool protocolReady(int timeoutMs = 20000)
    {
        return drive([&] { return protocolReadiness.isReady(); }, timeoutMs);
    }

    // Mission 11.8: request settlement of the protocol listener and its admitted
    // sessions, then drive the registered instances until they settle, so no
    // session publishes against a released context during fixture teardown.
    bool settleProtocol(int timeoutMs = 20000)
    {
        if (protocolListener != nullptr)
            protocolListener->requestState(moriarty::engine::system::SHUTDOWN);

        for (const ConnectionStatus& status : protocolDirectory->statuses())
        {
            const std::shared_ptr<TcpConnection> connection = protocolDirectory->tryAcquire(status.id);

            if (connection)
                connection->requestState(moriarty::engine::system::SHUTDOWN);
        }

        return drive([&] { return protocolDirectory->liveCount() == 0; }, timeoutMs);
    }

    // An unassociated legacy session: its persisted scope is the established
    // absence value, and its association is recorded as that absence (Mission 11.8).
    bool createLegacySession(const std::string& sessionId)
    {
        const std::string owner = "test-create-" + std::to_string(++observationCounter_);
        auto submitted = store->createSession(sessionId, projects::unassociatedScope, sessionId,
                                             std::string(), "{}", owner);

        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
        CompletedOperation record;

        while (std::chrono::steady_clock::now() < deadline)
        {
            if (scope->takeCompletedFor(owner, record) && record.id == submitted.handle)
                break;

            std::this_thread::yield();
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        workspaceResolver.rememberSessionProject(sessionId, projects::unassociatedScope);

        return record.status == OperationStatus::Succeeded;
    }

    std::string readFileText(const std::string& path)
    {
        std::ifstream stream(path);
        std::string text;
        std::getline(stream, text);
        return text;
    }
};

// Shutdown protocol: request shutdown of the registered instances, let their
// own shutdown states execute, join their terminated execution threads and
// retire them safely.
void shutDown(AgentFixture& fixture)
{
    fixture.workers.requestShutdown();
    fixture.workers.joinAndRetire();
}

// Extract the messages array from a recorded OpenAI-compatible request body.
std::vector<Value> requestMessages(const std::string& body)
{
    json::Document document;
    std::string message;

    std::vector<Value> messages;

    if (!json::Document::parse(body, document, message))
        return messages;

    const json::Node& root = document.root();
    const json::Node* messageList = root.member("messages");

    if (messageList == nullptr || !messageList->isArray())
        return messages;

    // Convert through the protocol value tree for convenient inspection.
    for (const json::Node& entry : messageList->children())
    {
        Value value = Value::object();

        const json::Node* role = entry.member("role");
        const json::Node* content = entry.member("content");

        if (role != nullptr && role->isString())
        {
            std::string text;
            role->asString(text, message);
            value.setMember("role", Value::text(text));
        }

        if (content != nullptr && content->isString())
        {
            std::string text;
            content->asString(text, message);
            value.setMember("content", Value::text(text));
        }

        const json::Node* toolCallId = entry.member("tool_call_id");
        if (toolCallId != nullptr && toolCallId->isString())
        {
            std::string text;
            toolCallId->asString(text, message);
            value.setMember("tool_call_id", Value::text(text));
        }

        const json::Node* toolCalls = entry.member("tool_calls");
        if (toolCalls != nullptr && toolCalls->isArray() && !toolCalls->children().empty())
        {
            const json::Node& call = toolCalls->children().front();
            const json::Node* callId = call.member("id");
            const json::Node* function = call.member("function");

            if (callId != nullptr && callId->isString())
            {
                std::string text;
                callId->asString(text, message);
                value.setMember("tool_call_id", Value::text(text));
            }

            if (function != nullptr && function->isObject())
            {
                const json::Node* name = function->member("name");
                const json::Node* arguments = function->member("arguments");

                if (name != nullptr && name->isString())
                {
                    std::string text;
                    name->asString(text, message);
                    value.setMember("tool_name", Value::text(text));
                }

                if (arguments != nullptr && arguments->isString())
                {
                    std::string text;
                    arguments->asString(text, message);
                    value.setMember("tool_arguments", Value::text(text));
                }
            }
        }

        messages.push_back(std::move(value));
    }

    return messages;
}

bool hasAssistantToolCall(const std::vector<Value>& messages, const std::string& callId,
                          const std::string& functionName)
{
    for (const Value& message : messages)
    {
        std::string role;
        std::string id;
        std::string name;

        if (message.member("role") != nullptr)
            message.member("role")->asString(role);
        if (message.member("tool_call_id") != nullptr)
            message.member("tool_call_id")->asString(id);
        if (message.member("tool_name") != nullptr)
            message.member("tool_name")->asString(name);

        if (role == "assistant" && id == callId && name == functionName)
            return true;
    }

    return false;
}

bool hasToolResult(const std::vector<Value>& messages, const std::string& callId)
{
    for (const Value& message : messages)
    {
        std::string role;
        std::string id;

        if (message.member("role") != nullptr)
            message.member("role")->asString(role);
        if (message.member("tool_call_id") != nullptr)
            message.member("tool_call_id")->asString(id);

        if (role == "tool" && id == callId)
            return true;
    }

    return false;
}

bool hasUserMessage(const std::vector<Value>& messages, const std::string& content)
{
    for (const Value& message : messages)
    {
        std::string role;
        std::string text;

        if (message.member("role") != nullptr)
            message.member("role")->asString(role);
        if (message.member("content") != nullptr)
            message.member("content")->asString(text);

        if (role == "user" && text == content)
            return true;
    }

    return false;
}

// The trailing sequence of an arranged request identity, for asserting that a
// recreated loop's identities continue from the committed position.
std::int64_t identitySequence(const std::string& requestId, const std::string& prefix)
{
    if (requestId.rfind(prefix, 0) != 0)
        return -1;

    const std::string digits = requestId.substr(prefix.size());

    std::int64_t value = 0;
    for (char character : digits)
    {
        if (character < '0' || character > '9')
            return -1;
        value = value * 10 + (character - '0');
    }

    return value;
}

// Build one scripted model response requesting a single tool call through the
// engine's value serializer, so the argument text is carried as the JSON string
// the provider decodes and no hand-escaped quotation can corrupt the fixture.
ResponseScript toolCallFixtureScript(const std::string& callId, const std::string& functionName,
                                     const std::string& argumentsText)
{
    Value function = Value::object();
    function.setMember("name", Value::text(functionName));
    function.setMember("arguments", Value::text(argumentsText));

    Value call = Value::object();
    call.setMember("index", Value::integer(0));
    call.setMember("id", Value::text(callId));
    call.setMember("function", std::move(function));

    Value delta = Value::object();
    delta.setMember("tool_calls", Value::array(std::vector<Value>{ std::move(call) }));

    Value choice = Value::object();
    choice.setMember("delta", std::move(delta));

    Value root = Value::object();
    root.setMember("choices", Value::array(std::vector<Value>{ std::move(choice) }));

    ResponseScript script;
    script.chunks.push_back(sseRecord(root.serialize()));
    script.chunks.push_back(sseRecord("{\"choices\":[{\"finish_reason\":\"tool_calls\"}]}"));
    script.chunks.push_back(sseRecord("[DONE]"));

    return script;
}

// Build one committed tool-invocation payload through the engine's own value
// representation and serializer — never hand-escaped text — and validate the
// serialized fixture by parsing it back before it is submitted to the session
// database. A malformed fixture fails explicitly here, at fixture
// construction, and never masquerades as an agent-loop recovery failure.
std::string invocationFixturePayload(const std::string& callId, const std::string& functionName,
                                     const std::string& operation, const std::string& path,
                                     const std::string& content, std::string& message)
{
    message.clear();

    Value arguments = Value::object();
    arguments.setMember("path", Value::text(path));
    arguments.setMember("content", Value::text(content));

    Value payload = Value::object();
    payload.setMember("index", Value::integer(0));
    payload.setMember("callId", Value::text(callId));
    payload.setMember("functionName", Value::text(functionName));
    payload.setMember("operation", Value::text(operation));
    payload.setMember("operationResolved", Value::boolean(true));
    payload.setMember("receiver", Value::text(""));
    payload.setMember("arguments", std::move(arguments));
    payload.setMember("argumentsParsed", Value::boolean(true));
    payload.setMember("complete", Value::boolean(true));
    payload.setMember("problem", Value::text(""));

    const std::string text = payload.serialize();

    // The serialized fixture must parse back into the same coherent object the
    // agentic loop will read: a complete invocation carrying its identity,
    // operation and arguments.
    json::Document document;

    if (!json::Document::parse(text, document, message))
    {
        message = "the tool invocation fixture did not serialize into valid JSON: " + message;
        return std::string();
    }

    if (document.root().type() != json::Type::Object)
    {
        message = "the tool invocation fixture is not a JSON object";
        return std::string();
    }

    std::string operationValue;
    const json::Node* operationNode = document.root().member("operation");

    if (operationNode == nullptr || !operationNode->asString(operationValue, message) ||
        operationValue.empty())
    {
        message = "the tool invocation fixture carries no operation";
        return std::string();
    }

    bool complete = false;
    const json::Node* completeNode = document.root().member("complete");

    if (completeNode == nullptr || !completeNode->asBoolean(complete, message) || !complete)
    {
        message = "the tool invocation fixture does not carry a complete invocation";
        return std::string();
    }

    const json::Node* argumentsNode = document.root().member("arguments");

    if (argumentsNode == nullptr || !argumentsNode->isObject())
    {
        message = "the tool invocation fixture carries no argument object";
        return std::string();
    }

    return text;
}

}

// ---------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------

void checkEndToEnd()
{
    std::cout << "agent-loop-end-to-end\n";

    const std::string root = scratchRoot("end-to-end");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/note.txt";
    const std::string content = "hello from the agent";

    // Escape the arguments JSON for embedding inside the SSE delta string.
    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"" + content + "\\\"}";
    const std::string readArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\"}";

    server.pushScript(toolCallScript("call-write-1", "filesystem_write", writeArguments));
    server.pushScript(toolCallScript("call-read-1", "filesystem_read", readArguments));
    server.pushScript(finalTextScript("The file was written and read successfully."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-e2e";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<ProviderConnection> connection = fixture.makeConnection(sessionId);

    require(connection != nullptr, "the provider connection was admitted for independent execution");

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    // Submit before the loop's initial authoritative scan completes. The
    // committed record, rather than database submission, must trigger delivery.
    require(loop->submitUserMessage("Write the note, then read it back and confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted before the initial scan completed");
    require(fixture.drive([&]
    {
        return loop->initialScanComplete() && server.connectionsHandled() >= 1;
    }, 10000), "the loop observed the committed direction and submitted exactly one first inference");
    const std::vector<std::string> firstRequests = server.requestBodies();
    require(!firstRequests.empty(),
            "a first inference request was generated for the committed direction");
    require(firstRequests.front().find("Write the note, then read it back and confirm") != std::string::npos,
            "the first inference request contained the committed user message");

    // Drive the real agentic cycle on independent threads: inference -> write
    // -> result -> inference -> read -> result -> inference -> final response
    // -> waiting.
    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 3 &&
                   fixture.deliveredCount(sessionId) >= 3 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the agentic cycle completed and the loop returned to waiting");

    if (!reachedWaiting)
    {
        const AgentStatus diagnosticStatus = loop->status();
        std::cout << "  DIAG: state=" << loop->describeState(diagnosticStatus.state)
                  << " paused=" << diagnosticStatus.paused
                  << " stopped=" << diagnosticStatus.stopped
                  << " connections=" << server.connectionsHandled()
                  << " intervention=" << diagnosticStatus.interventionReason << '\n';
    }

    require(fixture.waitForRecordCount(sessionId, recordToolInvocation, 2, 10000),
            "tool invocations were committed during the cycle");
    require(fixture.countRecords(sessionId, recordToolInvocation) == 2,
            "exactly two tool invocations were committed, none duplicated");
    require(fixture.countRecords(sessionId, recordToolResult) == 2,
            "exactly two tool results were committed");
    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 3, 10000),
            "the resolved inference outcomes were committed as assistant responses");
    require(fixture.countRecords(sessionId, recordAssistantResponse) == 3,
            "the three resolved inference outcomes were committed as assistant responses");

    const std::vector<std::string> bodies = server.requestBodies();

    require(bodies.size() == 3, "exactly three inference requests were submitted");

    if (bodies.size() == 3)
    {
        const std::vector<Value> first = requestMessages(bodies[0]);
        require(hasUserMessage(first, "Write the note, then read it back and confirm."),
                "the first inference request carries the operator direction");

        const std::vector<Value> second = requestMessages(bodies[1]);
        require(hasAssistantToolCall(second, "call-write-1", "filesystem_write"),
                "the second inference request carries the model-generated write tool call");
        require(hasToolResult(second, "call-write-1"),
                "the second inference request carries the committed write tool result with its call identity");

        const std::vector<Value> third = requestMessages(bodies[2]);
        require(hasAssistantToolCall(third, "call-read-1", "filesystem_read"),
                "the third inference request carries the model-generated read tool call");
        require(hasToolResult(third, "call-read-1"),
                "the third inference request carries the committed read tool result with its call identity");
    }

    // Actual filesystem side effects.
    require(std::filesystem::exists(path), "the write produced a real file");

    const std::string actual = fixture.readFileText(path);
    require(actual == content, "the written file holds exactly the model-requested content");

    // No duplicate delivery: stable identities prevent double queuing.
    require(fixture.submittedCount(sessionId) == 3 && fixture.deliveredCount(sessionId) == 3,
            "no inference request was queued or delivered twice");

    require(loop->status().state == loop::WAIT, "the published state describes waiting");

    shutDown(fixture);
    cleanup(root);
}

void checkMultipleCycles()
{
    std::cout << "agent-loop-multiple-cycles\n";

    const std::string root = scratchRoot("multiple-cycles");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/multi.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"cycle\\\"}";
    const std::string statArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\"}";
    const std::string listArguments =
        std::string("{\\\"path\\\":\\\"") + root + "\\\"}";

    server.pushScript(toolCallScript("call-w", "filesystem_write", writeArguments));
    server.pushScript(toolCallScript("call-s", "filesystem_stat", statArguments));
    server.pushScript(toolCallScript("call-l", "filesystem_list", listArguments));
    server.pushScript(finalTextScript("Three operations completed."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-multi";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Write, stat and list, then confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 4 &&
                   fixture.deliveredCount(sessionId) >= 4 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "three successive tool cycles completed and the loop returned to waiting");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 3,
            "three tool invocations were committed across three cycles");
    require(fixture.countRecords(sessionId, recordToolResult) == 3,
            "three tool results were committed across three cycles");

    require(std::filesystem::exists(path), "the write produced a real file");

    shutDown(fixture);
    cleanup(root);
}

void checkFailedTool()
{
    std::cout << "agent-loop-failed-tool\n";

    const std::string root = scratchRoot("failed-tool");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // A read of a path that does not exist fails truthfully.
    const std::string readArguments =
        std::string("{\\\"path\\\":\\\"") + root + "/missing.txt\\\"}";

    server.pushScript(toolCallScript("call-missing", "filesystem_read", readArguments));
    server.pushScript(finalTextScript("The read failed; nothing was fabricated."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-failed";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Read the missing file.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the failed tool was committed truthfully and the loop continued to waiting");

    // The failure is recorded as a failed result, not invented as success.
    require(fixture.countRecords(sessionId, recordToolResult) == 1,
            "the failed tool result was committed exactly once");

    const std::vector<std::string> payloads = fixture.toolResultPayloads(sessionId);

    require(!payloads.empty() && payloads.front().find("\"status\":\"failed\"") != std::string::npos,
            "the failed result is committed truthfully as a failure");

    shutDown(fixture);
    cleanup(root);
}

void checkPauseResume()
{
    std::cout << "agent-loop-pause-resume\n";

    const std::string root = scratchRoot("pause-resume");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/paused.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"paused\\\"}";

    server.pushScript(toolCallScript("call-p", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("Done after resume."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-pause";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    loop->pause();

    require(loop->submitUserMessage("Write the file.", "fixture-intent", "fixture-model"),
            "the direction was submitted while paused");

    // Pause gates automatic inference delivery. It does not stop the other
    // independently executing state machines: the loop keeps examining the
    // authoritative information and no inference request is submitted.
    for (int pass = 0; pass < 30; ++pass)
    {
        fixture.machines.processOnce();
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    require(server.connectionsHandled() == 0, "pause gated automatic inference submission");
    require(loop->status().paused, "the loop reports paused");

    const StateValue loopState = static_cast<StateValue>(loop->currentState());
    require(loopState == loop::WAIT || loopState == loop::ARRANGE_DELIVERY,
            "pause did not stop the loop's own progression");

    loop->resume();

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "resume allowed the cycle to complete and return to waiting");

    shutDown(fixture);
    cleanup(root);
}

void checkPendingDispositions()
{
    std::cout << "agent-loop-pending-dispositions\n";

    const std::string root = scratchRoot("dispositions");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/held.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"held\\\"}";

    server.pushScript(toolCallScript("call-h", "filesystem_write", writeArguments));
    server.pushScript(toolCallScript("call-h2", "filesystem_write",
                                   std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"held-two\\\"}"));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-dispo";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Write the file.", "fixture-intent", "fixture-model"),
            "the direction was submitted");

    // The first inference request produces the model-generated invocation.
    const bool invocationServed = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 1;
        }, 30000);

    require(invocationServed, "the first inference request was served");

    // Pause gates automatic delivery; the worker already requested completes
    // its operation and commits its result while delivery is gated.
    loop->pause();

    // Drive until the write result is committed while delivery is gated.
    const bool resultCommitted = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordToolResult) >= 1;
        }, 30000);

    require(resultCommitted, "the committed write result became available while paused");

    // Drive until the loop has observed the committed result while delivery
    // is gated.
    const bool resultObserved = fixture.drive(
        [&]
        {
            return !loop->status().pendingResultIds.empty();
        }, 30000);

    require(resultObserved, "the committed result became a pending delivery");

    // The invocation record identity derives from the arranged request identity,
    // which continues from the session's committed record position. The identity
    // is taken from the engine's own authoritative report, never guessed.
    const std::string invocationId = loop->status().pendingResultIds.front();
    require(loop->withholdPendingResult(invocationId),
            "the pending result was withheld before any delivery");
    require(!loop->withholdPendingResult("infer-" + sessionId + "-0:tool:0"),
            "a disposition for an identity the engine does not know is refused");
    require(loop->status().pendingResultCount == 1,
            "the withheld result is reported as awaiting the operator's decision");

    // Resume: the withheld result gates automatic delivery, so no request is
    // arranged while the operator's decision is outstanding.
    loop->resume();

    for (int pass = 0; pass < 20; ++pass)
    {
        fixture.machines.processOnce();
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    require(server.connectionsHandled() == 1,
            "the withheld result caused no inference request");

    const std::vector<std::string> withheldBodies = server.requestBodies();

    bool withheldFromModel = true;

    for (const std::string& body : withheldBodies)
    {
        const std::vector<Value> messages = requestMessages(body);
        if (hasToolResult(messages, "call-h"))
            withheldFromModel = false;
    }

    require(withheldFromModel, "the withheld result did not reach any model input");

    // The operator's send decision delivers it through the one queue.
    require(loop->sendPendingResult(invocationId),
            "the withheld result was sent by the operator's decision");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the sent result was delivered and the loop returned to waiting");

    const std::vector<std::string> bodies = server.requestBodies();

    require(bodies.size() == 2, "the delivery was arranged exactly once after the decision");

    if (bodies.size() == 2)
    {
        const std::vector<Value> second = requestMessages(bodies[1]);
        require(hasToolResult(second, "call-h"),
                "the sent result reached the model with its call identity");
    }

    require(fixture.countRecords(sessionId, recordToolResult) == 1,
            "the result remains a truthful committed record");

    loop->pause();

    const bool secondResultObserved = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordToolResult) >= 2 &&
                   !loop->status().pendingResultIds.empty();
        }, 30000);

    require(secondResultObserved,
            "a second committed result became available for bulk deletion");

    loop->deleteAllPendingResults();

    require(loop->status().pendingResultIds.empty() &&
            loop->status().pendingResultCount == 0,
            "bulk deletion settled every outstanding result delivery obligation");

    shutDown(fixture);
    cleanup(root);
}

void checkCancellation()
{
    std::cout << "agent-loop-cancellation\n";

    const std::string root = scratchRoot("cancellation");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/cancelled.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"cancelled\\\"}";

    server.pushScript(toolCallScript("call-c", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("Stopped."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-cancel";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Write the file.", "fixture-intent", "fixture-model"),
            "the direction was submitted");

    // Wait until the invocation is committed and dispatched, then request
    // cancellation of the executing subsystem.
    require(fixture.waitForRecordCount(sessionId, recordToolInvocation, 1, 30000),
            "the tool invocation was committed");

    loop->requestCancellation();

    // The workers report what actually happened: the result is committed
    // truthfully either way.
    require(fixture.waitForRecordCount(sessionId, recordToolResult, 1, 30000),
            "the worker settled and committed its result truthfully");
    require(fixture.countRecords(sessionId, recordToolResult) == 1,
            "the worker's result was committed exactly once, never duplicated");

    loop->stop();

    const bool finished = fixture.drive([&]
    {
        return loop->isFinished();
    }, 30000);

    require(finished, "the loop settled and finished after cancellation and stop");

    shutDown(fixture);
    cleanup(root);
}

void checkGracefulShutdown()
{
    std::cout << "agent-loop-graceful-shutdown\n";

    const std::string root = scratchRoot("shutdown");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Shutting down."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-shutdown";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Produce a response.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 1;
    }, 30000), "the first inference request was served");

    loop->stop();

    const bool finished = fixture.drive([&]
    {
        return loop->isFinished();
    }, 30000);

    require(finished, "the loop reached the finished state through graceful shutdown");

    // Shutdown joins the terminated execution threads and retires safely.
    shutDown(fixture);

    require(fixture.workers.registeredCount() == 0 && fixture.workers.retiredCount() >= 2,
            "every registered instance was joined and retired");

    cleanup(root);
}

void checkMultipleSessions()
{
    std::cout << "agent-loop-multiple-sessions\n";

    const std::string root = scratchRoot("multiple-sessions");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string pathA = root + "/a.txt";
    const std::string pathB = root + "/b.txt";

    const std::string writeA =
        std::string("{\\\"path\\\":\\\"") + pathA + "\\\",\\\"content\\\":\\\"A\\\"}";
    const std::string writeB =
        std::string("{\\\"path\\\":\\\"") + pathB + "\\\",\\\"content\\\":\\\"B\\\"}";

    // Two independent sessions, each with its own loop, connection and scripted
    // cycle. Session A completes fully before session B is created, so the
    // fixture server's scripted responses correspond to the right session's
    // turns and the instances remain independently registered.
    server.pushScript(toolCallScript("call-a", "filesystem_write", writeA));
    server.pushScript(finalTextScript("A done."));
    server.pushScript(toolCallScript("call-b", "filesystem_write", writeB));
    server.pushScript(finalTextScript("B done."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionIdA = "mission-11-1-a";
    const std::string sessionIdB = "mission-11-1-b";

    require(fixture.createSession(sessionIdA), "session A was created");
    require(fixture.createSession(sessionIdB), "session B was created");

    fixture.makeConnection(sessionIdA);

    std::shared_ptr<AgentLoop> loopA = fixture.makeLoop(sessionIdA);

    require(loopA != nullptr, "the first independent agent loop was admitted");

    require(fixture.drive([&]
    {
        return loopA->initialScanComplete();
    }, 10000), "loop A completed its initial scan");

    require(loopA->submitUserMessage("Write A.", "fixture-intent", "fixture-model"),
            "direction A submitted");

    const bool aCompleted = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   static_cast<StateValue>(loopA->currentState()) == loop::WAIT;
        }, 60000);

    require(aCompleted, "session A completed its cycle and returned to waiting");

    fixture.makeConnection(sessionIdB);

    std::shared_ptr<AgentLoop> loopB = fixture.makeLoop(sessionIdB);

    require(loopB != nullptr, "the second independent agent loop was admitted");

    require(fixture.drive([&]
    {
        return loopB->initialScanComplete();
    }, 10000), "loop B completed its initial scan");

    require(loopB->submitUserMessage("Write B.", "fixture-intent", "fixture-model"),
            "direction B submitted");

    const bool bCompleted = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 4 &&
                   static_cast<StateValue>(loopB->currentState()) == loop::WAIT;
        }, 60000);

    require(bCompleted, "session B completed its cycle and returned to waiting");

    require(std::filesystem::exists(pathA) && std::filesystem::exists(pathB),
            "each session produced its own real file side effect");

    require(fixture.countRecords(sessionIdA, recordToolInvocation) == 1 &&
            fixture.countRecords(sessionIdB, recordToolInvocation) == 1,
            "each session committed its own invocation without cross-session duplication");

    shutDown(fixture);
    cleanup(root);
}

void checkRestartRecovery()
{
    std::cout << "agent-loop-restart-recovery\n";

    const std::string root = scratchRoot("restart-recovery");
    cleanup(root);

    // Phase one: commit a tool invocation with no result, as a prior process
    // would have left it, using the existing persistence boundary directly.
    AgentFixture fixture;
    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-1-recovery";

    require(fixture.createSession(sessionId), "the session was created");

    const std::string invocationId = sessionId + ":tool:0";

    // Commit a complete tool invocation record with no corresponding result,
    // exactly as an interrupted prior process would leave it.
    std::string fixtureMessage;
    const std::string payload = invocationFixturePayload(
        "call-recover", "filesystem_write", "filesystem.write",
        root + "/recovered.txt", "prior", fixtureMessage);

    if (payload.empty())
        std::cout << "  fixture construction failed: " << fixtureMessage << '\n';

    require(!payload.empty(), "the outstanding invocation fixture was constructed and validated");

    require(fixture.commitRecord(sessionId, invocationId, recordToolInvocation, "assistant",
                                 sessionId, "", "filesystem_write", payload),
            "the outstanding invocation was committed");

    // Phase two: a fresh loop over the same durable session. Runtime variables
    // are reset; recovery must be based on authoritative committed information.
    server.pushScript(finalTextScript("Recovered and executed."));
    server.pushScript(finalTextScript("Continued after recovery."));

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "a fresh agent loop was admitted over the durable session");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the fresh loop completed its initial authoritative scan");

    const AgentStatus statusAfterScan = loop->status();

    require(!statusAfterScan.interventionReason.empty(),
            "the outstanding invocation without a result is reported, never invented");

    require(loop->submitUserMessage("Continue the recovered session.", "fixture-intent", "fixture-model"),
            "a new direction was submitted to the recovered session");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 1 &&
                   fixture.deliveredCount(sessionId) >= 1 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the fresh loop examined committed information and returned to waiting");

    // Approved recovery semantics: an outstanding invocation lacking a committed
    // result is recovered and executed exactly once. Its side effect occurs once,
    // its result is committed once, and its record is never duplicated.
    require(std::filesystem::exists(root + "/recovered.txt"),
            "the outstanding invocation was recovered and executed exactly once");
    require(fixture.readFileText(root + "/recovered.txt") == "prior",
            "the recovered execution carries its committed arguments exactly");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 1,
            "the outstanding invocation was not duplicated by recovery");
    require(fixture.waitForRecordCount(sessionId, recordToolResult, 1, 10000),
            "the recovered execution committed its result");
    require(fixture.countRecords(sessionId, recordToolResult) == 1,
            "the recovered result was committed exactly once");

    // Unique request identity across recreation: the fresh loop's arranged
    // identities continue from the session's committed record position and never
    // reuse an identity the committed history already carries. The recovery
    // delivery and the direction may settle as one request or two depending on
    // when the direction becomes visible; either way every identity continues
    // from the committed position and stays unique.
    require(fixture.waitForRecordCount(sessionId, recordEvent, 1, 10000),
            "the fresh settlements committed their outcome events");

    const std::vector<SessionRecord> events = fixture.recordsOf(sessionId, recordEvent);

    const std::string prefix = "infer-" + sessionId + "-";

    for (const SessionRecord& event : events)
        require(event.requestId.rfind(prefix, 0) == 0 &&
                identitySequence(event.requestId, prefix) > 1,
                "each arranged request identity continues from the committed position");

    shutDown(fixture);
    cleanup(root);
}

// A fresh loop over an existing conversation never re-reports results its
// prior settled requests already carried as awaiting the operator's delivery
// decision: settled results are history. Only a result committed after the
// last settled position is an outstanding delivery obligation, and it is
// delivered automatically while the loop is not paused.
void checkSettledResultsAreHistory()
{
    std::cout << "agent-loop-settled-results-are-history\n";

    const std::string root = scratchRoot("settled-results-history");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-6-settled-history";

    require(fixture.createSession(sessionId), "the session was created");

    // An interrupted prior process left a committed tool result that a settled
    // request already carried, its outcome event, and a further result
    // committed after the settled position.
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-1:tool:0",
                                recordToolResult, "tool", "infer-" + sessionId + "-1",
                                sessionId + ":tool:0", "settled result",
                                "{\"status\":\"succeeded\"}"),
            "the carried tool result was committed");
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-1:event",
                                recordEvent, "", "infer-" + sessionId + "-1", "", "",
                                "{\"succeeded\":true,\"finishReason\":\"stop\","
                                "\"deliveredToolResultIds\":[\""
                                + sessionId + ":tool:0\"]}"),
            "the carrying request's outcome event was committed");
    require(fixture.commitRecord(sessionId, sessionId + ":tool:1",
                                recordToolInvocation, "assistant", "infer-" + sessionId + "-2",
                                "", "filesystem_read",
                                "{\"index\":1,\"callId\":\"call-1\",\"functionName\":\"filesystem_read\","
                                "\"operation\":\"filesystem.read\",\"operationResolved\":true,"
                                "\"receiver\":\"native-engine\",\"arguments\":{\"path\":\""
                                + root + "/note.txt\"},\"argumentsParsed\":true,"
                                "\"complete\":true,\"problem\":\"\"}"),
            "the uncarried result has a corresponding tool invocation");
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-2:tool:1",
                                recordToolResult, "tool", "infer-" + sessionId + "-2",
                                sessionId + ":tool:1", "uncarried result",
                                "{\"status\":\"succeeded\"}"),
            "the result after the settled position was committed");
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-2:event",
                                recordEvent, "", "infer-" + sessionId + "-2", "", "",
                                "{\"succeeded\":true,\"finishReason\":\"stop\","
                                "\"deliveredToolResultIds\":[]}"),
            "a later settled request explicitly names no tool result it carried");

    server.pushScript(finalTextScript("Continued over the existing conversation."));

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "a fresh agent loop was admitted over the existing conversation");

    // Pause gates automatic delivery, so the observation is inspected before
    // any arrangement can settle the outstanding result.
    loop->pause();

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the fresh loop completed its initial authoritative scan");

    const AgentStatus afterScan = loop->status();

    require(afterScan.pendingResultIds.size() == 1 &&
            afterScan.pendingResultIds.front() == sessionId + ":tool:1",
            "only the result after the settled position awaits a delivery decision;");

    require(afterScan.pendingResultCount == 0,
            "no withheld result is reported as awaiting the operator's decision");

    loop->resume();

    const bool reachedWaiting = fixture.drive(
    [&]
    {
        return server.connectionsHandled() >= 1 &&
               fixture.deliveredCount(sessionId) >= 1 &&
               static_cast<StateValue>(loop->currentState()) == loop::WAIT;
    }, 60000);

    require(reachedWaiting, "the outstanding result was delivered and the loop returned to waiting");

    require(loop->status().pendingResultIds.empty(),
            "the delivered result's obligation is settled; nothing remains awaiting decision");

    require(fixture.waitForRecordCount(sessionId, recordEvent, 3, 10000),
            "the resumed provider request committed its outcome event");

    const std::vector<SessionRecord> eventsAfterResume =
        fixture.recordsOf(sessionId, recordEvent);

    bool explicitDeliveryRecorded = false;
    for (const SessionRecord& event : eventsAfterResume)
        if (event.payload.find("\"deliveredToolResultIds\":[\""
                              + sessionId + ":tool:1\"]") != std::string::npos)
            explicitDeliveryRecorded = true;

    require(explicitDeliveryRecorded,
            "the settled provider request explicitly records the tool-result identity it carried");

    shutDown(fixture);
    cleanup(root);
}


// A model-generated invocation whose argument text never completes into valid
// JSON. It must be preserved in WAS as incomplete with its available
// arguments, identity and problem, and must never be executed.
void checkIncompleteToolCall()
{
    std::cout << "agent-loop-incomplete-tool-call\n";

    const std::string root = scratchRoot("incomplete-tool");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    ResponseScript script;

    script.chunks.push_back(sseRecord(
        "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-trunc\","
        "\"function\":{\"name\":\"filesystem_write\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}"));
    script.chunks.push_back(sseRecord("{\"choices\":[{\"finish_reason\":\"length\"}]}"));
    script.chunks.push_back(sseRecord("[DONE]"));

    server.pushScript(std::move(script));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-3-incomplete";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Write the file.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool settled = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordToolInvocation) >= 1 &&
                   fixture.countRecords(sessionId, recordEvent) >= 1 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(settled, "the incomplete invocation settled without execution");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 1,
            "the incomplete invocation was committed exactly once");

    const std::vector<SessionRecord> invocations =
        fixture.recordsOf(sessionId, recordToolInvocation);

    if (!invocations.empty())
    {
        const std::string& payload = invocations.front().payload;

        require(payload.find("\"complete\":false") != std::string::npos,
                "the incomplete invocation is recorded as incomplete, never executable");
        require(payload.find("not complete or well-formed JSON") != std::string::npos,
                "the failure reason is committed with the call");
        require(payload.find("\"callId\":\"call-trunc\"") != std::string::npos &&
                payload.find("\"functionName\":\"filesystem_write\"") != std::string::npos,
                "the call identity is preserved in the record");
        require(payload.find("availableArguments") != std::string::npos &&
                payload.find("{\\\"path\\\":") != std::string::npos,
                "the available argument text is preserved in the record");
    }

    require(fixture.countRecords(sessionId, recordToolResult) == 0,
            "an incomplete invocation is never executed: no result exists");

    require(fixture.countRecords(sessionId, recordEvent) == 1,
            "the request settled exactly once");

    require(fixture.submittedCount(sessionId) == 1 && fixture.deliveredCount(sessionId) == 1,
            "the request was queued and delivered exactly once");

    require(loop->status().state == loop::WAIT,
            "the loop settled and returned to waiting; the session remains recoverable");

    shutDown(fixture);
    cleanup(root);
}

// A request whose stream ends without a terminal event or finish reason.
// It settles as a truthful failure, leaves no impossible delivery obligation,
// and the session remains recoverable.
void checkFailedRequest()
{
    std::cout << "agent-loop-failed-request\n";

    const std::string root = scratchRoot("failed-request");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // An empty response: the stream ends with nothing received.
    server.pushScript(ResponseScript{});

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-3-failed";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Produce a response.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool settled = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordEvent) >= 1 &&
                   server.connectionsHandled() >= 1 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(settled, "the failed request settled and the loop returned to waiting");

    const std::vector<SessionRecord> events = fixture.recordsOf(sessionId, recordEvent);

    require(events.size() == 1, "the failed request settled exactly once");

    if (!events.empty())
        require(events.front().payload.find("\"succeeded\":false") != std::string::npos,
                "the failure is committed truthfully, never invented as success");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 0,
            "no tool invocation was committed for the failed request");

    require(fixture.submittedCount(sessionId) == 1 && fixture.deliveredCount(sessionId) == 1,
            "the failed request was queued and delivered exactly once, never duplicated");

    // The session remains recoverable: a subsequent direction progresses
    // autonomously to completion without further intervention.
    server.pushScript(finalTextScript("Recovered after failure."));

    require(loop->submitUserMessage("Continue after the failure.", "fixture-intent", "fixture-model"),
            "a new direction was submitted to the recovered session");

    const bool recovered = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(recovered, "normal autonomous progression continued after the failure");

    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 2, 10000),
            "the recovery settlement committed its records");
    bool recoveryResponse = false;

    for (const SessionRecord& record : fixture.recordsOf(sessionId, recordAssistantResponse))
        if (record.content == "Recovered after failure.")
            recoveryResponse = true;

    require(recoveryResponse, "the recovery produced its assistant response");

    shutDown(fixture);
    cleanup(root);
}

// Request identities stay unique across recreation, including interrupted
// sessions: a fresh loop never reuses an identity the committed history
// already carries.
void checkRequestIdentityUniqueness()
{
    std::cout << "agent-loop-request-identity-uniqueness\n";

    const std::string root = scratchRoot("identity-uniqueness");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-3-identity";

    require(fixture.createSession(sessionId), "the session was created");

    // An interrupted prior process left committed records carrying its own
    // request identity.
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-1:response",
                                 recordAssistantResponse, "assistant",
                                 "infer-" + sessionId + "-1", "", "prior response", "{}"),
            "the interrupted session's assistant response was committed");
    require(fixture.commitRecord(sessionId, "infer-" + sessionId + "-1:event",
                                 recordEvent, "", "infer-" + sessionId + "-1", "", "",
                                 "{\"succeeded\":true,\"finishReason\":\"stop\"}"),
            "the interrupted session's outcome event was committed");

    server.pushScript(finalTextScript("Unique identity after recreation."));

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the fresh loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Continue uniquely.", "fixture-intent", "fixture-model"),
            "a new direction was submitted to the recreated session");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 1 &&
                   fixture.deliveredCount(sessionId) >= 1 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the recreated loop progressed autonomously to waiting");

    require(fixture.waitForRecordCount(sessionId, recordEvent, 2, 10000),
            "the interrupted and the recreated settlements each committed");
    const std::vector<SessionRecord> events = fixture.recordsOf(sessionId, recordEvent);

    require(events.size() == 2, "the interrupted and the recreated settlements each committed once");

    const std::string prefix = "infer-" + sessionId + "-";

    bool interruptedFound = false;
    bool recreatedFound = false;

    for (const SessionRecord& event : events)
    {
        if (event.requestId == "infer-" + sessionId + "-1")
            interruptedFound = true;
        else if (identitySequence(event.requestId, prefix) > 1)
            recreatedFound = true;
    }

    require(interruptedFound && recreatedFound,
            "the interrupted identity and the recreated identity are distinct and both committed");

    require(fixture.submittedCount(sessionId) == 1,
            "the recreated request was queued exactly once; its identity was never reused");

    shutDown(fixture);
    cleanup(root);
}

// A new instruction submitted to an existing session initiates normal
// autonomous progression without repeated operator intervention.
void checkExistingSessionInstruction()
{
    std::cout << "agent-loop-existing-session-instruction\n";

    const std::string root = scratchRoot("existing-session");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("First cycle complete."));
    server.pushScript(finalTextScript("Second cycle complete."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-3-existing";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("First instruction.", "fixture-intent", "fixture-model"),
            "the first direction was submitted");

    const bool firstDone = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 1 &&
                   fixture.deliveredCount(sessionId) >= 1 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(firstDone, "the first instruction progressed autonomously to waiting");

    require(loop->submitUserMessage("Second instruction.", "fixture-intent", "fixture-model"),
            "the second direction was submitted to the existing session");

    const bool secondDone = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(secondDone, "the new instruction progressed autonomously without further intervention");

    require(fixture.submittedCount(sessionId) == 2 && fixture.deliveredCount(sessionId) == 2,
            "each instruction was queued and delivered exactly once");

    require(fixture.waitForRecordCount(sessionId, recordEvent, 2, 10000),
            "each instruction settlement committed its records");
    const std::vector<SessionRecord> events = fixture.recordsOf(sessionId, recordEvent);

    require(events.size() == 2, "each instruction settled exactly once");

    const std::string prefix = "infer-" + sessionId + "-";

    if (events.size() == 2)
        require(events.front().requestId != events.back().requestId &&
                identitySequence(events.front().requestId, prefix) > 0 &&
                identitySequence(events.back().requestId, prefix) > 0,
                "the successive request identities are unique");

    shutDown(fixture);
    cleanup(root);
}

// A complete autonomous multi-step tool cycle following recovery: the
// outstanding invocation is recovered and executed exactly once, and the
// cycle continues through the model-generated read and the final response
// without operator intervention.
void checkRecoveryCycle()
{
    std::cout << "agent-loop-recovery-cycle\n";

    const std::string root = scratchRoot("recovery-cycle");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-3-recovery-cycle";

    require(fixture.createSession(sessionId), "the session was created");

    // Phase one: an interrupted prior process left a complete tool invocation
    // with no committed result.
    const std::string invocationId = sessionId + ":tool:0";
    std::string fixtureMessage;
    const std::string payload = invocationFixturePayload(
        "call-recover", "filesystem_write", "filesystem.write",
        root + "/recovered-cycle.txt", "prior", fixtureMessage);

    if (payload.empty())
        std::cout << "  fixture construction failed: " << fixtureMessage << '\n';

    require(!payload.empty(), "the outstanding invocation fixture was constructed and validated");

    require(fixture.commitRecord(sessionId, invocationId, recordToolInvocation, "assistant",
                                 sessionId, "", "filesystem_write", payload),
            "the outstanding invocation was committed");

    // Phase two: a fresh loop recovers the outstanding work autonomously and
    // continues a complete multi-step tool cycle without operator intervention.
    // The scripted read invocation is built through the engine's value
    // serializer, so the argument text is carried as the JSON string the
    // provider decodes; no hand-escaped quotation can corrupt the fixture.
    Value readArguments = Value::object();
    readArguments.setMember("path", Value::text(root + "/recovered-cycle.txt"));

    server.pushScript(toolCallFixtureScript("call-read-1", "filesystem_read", readArguments.serialize()));
    server.pushScript(finalTextScript("Recovered multi-step cycle complete."));

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "a fresh agent loop was admitted over the durable session");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the fresh loop completed its initial authoritative scan");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting,
            "the recovered session completed its multi-step tool cycle and returned to waiting");

    require(std::filesystem::exists(root + "/recovered-cycle.txt"),
            "the recovered invocation was executed and produced its real side effect");
    require(fixture.readFileText(root + "/recovered-cycle.txt") == "prior",
            "the recovered execution carries its committed arguments exactly");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 2,
            "the recovered invocation and the model-generated read were each committed once");
    require(fixture.countRecords(sessionId, recordToolResult) == 2,
            "both tool results were committed exactly once");

    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 2, 10000),
            "both resolved inference outcomes were committed");
    require(fixture.countRecords(sessionId, recordAssistantResponse) == 2,
            "both resolved inference outcomes were committed");

    const std::vector<std::string> bodies = server.requestBodies();

    if (bodies.size() == 2)
    {
        const std::vector<Value> second = requestMessages(bodies[1]);

        require(hasAssistantToolCall(second, "call-read-1", "filesystem_read"),
                "the post-recovery cycle carried the model-generated read invocation");
        require(hasToolResult(second, "call-read-1"),
                "the post-recovery cycle carried the read result with its call identity");
    }

    const std::vector<SessionRecord> events = fixture.recordsOf(sessionId, recordEvent);

    require(events.size() == 2, "each request settled exactly once");

    const std::string prefix = "infer-" + sessionId + "-";

    for (const SessionRecord& event : events)
        require(identitySequence(event.requestId, prefix) > 0,
                "every arranged request identity continues from the committed position");

    require(fixture.submittedCount(sessionId) == 2 && fixture.deliveredCount(sessionId) == 2,
            "no inference request was queued or delivered twice");

    shutDown(fixture);
    cleanup(root);
}


// ---------------------------------------------------------------------------
// Mission 11.6 focused verification: ordinary conversations obtain their
// actual inference context from the context manager.
// ---------------------------------------------------------------------------

void checkContextAuthority()
{
    std::cout << "agent-loop-context-authority\n";

    const std::string root = scratchRoot("context-authority");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Plan acknowledged."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-6-authority";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    require(loop->submitUserMessage("Plan the work.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete() && server.connectionsHandled() >= 1;
    }, 15000), "the first inference was arranged and served");

    // The active context is established automatically by the context manager
    // for the newly created session, and the delivered request carries its
    // immutable revision.
    const std::shared_ptr<ContextManager> manager = fixture.contextManager;

    require(manager != nullptr, "the context manager is established with the fixture");

    const std::shared_ptr<InferenceContext> active = manager->activeContext(sessionId);

    require(active != nullptr && active->revision() > 0,
            "the active context was established automatically with a revision");

    const AgentStatus status = loop->status();

    require(status.lastDeliveredContextRevision == (active != nullptr ? active->revision() : -1),
            "the delivered request carries the active context's immutable revision");

    // The delivered request's messages are the context manager's projection.
    const std::vector<std::string> bodies = server.requestBodies();

    require(!bodies.empty(), "a first inference request was generated");

    if (!bodies.empty() && active != nullptr)
    {
        const std::vector<Value> first = requestMessages(bodies.front());

        require(hasUserMessage(first, "Plan the work."),
                "the first inference request carries the committed direction from the context");

        const std::vector<inference::CanonicalMessage> canonical = active->canonicalMessages();

        require(!canonical.empty(),
                "the active context projects canonical messages for the request");
    }

    // Context activity never rewrites authoritative history: the committed
    // direction remains exactly as it was committed.
    const std::vector<SessionRecord> userRecords =
        fixture.recordsOf(sessionId, recordUserMessage);

    bool directionRemains = false;

    for (const SessionRecord& record : userRecords)
        if (record.id.rfind("operator-", 0) == 0 && record.content == "Plan the work.")
            directionRemains = true;

    require(directionRemains,
            "the committed direction remains exactly as committed; context activity never rewrites WAS");


    // Incremental growth: the second direction is committed, the active
    // context is reconciled incrementally beyond its covered sequence, and the
    // subsequent request carries a newer immutable revision with both
    // directions. The entire context is not reconstructed and WAS is untouched.
    server.pushScript(finalTextScript("Second plan acknowledged."));

    require(loop->submitUserMessage("Second direction.", "fixture-intent", "fixture-model"),
            "the second operator direction was submitted");

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 2;
    }, 20000), "the second inference was arranged and served");

    const std::vector<std::string> allBodies = server.requestBodies();

    require(allBodies.size() == 2,
            "exactly two inference requests were generated (observed " +
            std::to_string(allBodies.size()) + ")");

    if (allBodies.size() == 2)
    {
        const std::vector<Value> second = requestMessages(allBodies[1]);

        require(hasUserMessage(second, "Plan the work."),
                "the second request retains the earlier committed direction: stable ordering preserves the prefix");
        require(hasUserMessage(second, "Second direction."),
                "the second request carries the newly committed direction");
    }

    const std::shared_ptr<InferenceContext> grown = manager->activeContext(sessionId);

    require(grown != nullptr && grown->revision() > (active != nullptr ? active->revision() : 0),
            "incremental reconciliation carries a newer immutable revision");
    require(grown != nullptr && grown->coveredSeq() > 0,
            "the active context's covered sequence advanced incrementally");

    const AgentStatus laterStatus = loop->status();

    require(laterStatus.lastDeliveredContextRevision == (grown != nullptr ? grown->revision() : -1),
            "the subsequent request used the reconciled context revision");

    const std::vector<SessionRecord> laterUserRecords =
        fixture.recordsOf(sessionId, recordUserMessage);

    std::size_t directionCount = 0;

    for (const SessionRecord& record : laterUserRecords)
        if (record.content == "Plan the work." || record.content == "Second direction.")
            ++directionCount;

    require(directionCount >= 2,
            "incremental context growth did not rewrite authoritative history");
    // Truthful accounting: capacity absence is reported as absence, estimates
    // are labelled estimates, and categories carry token and record counts.
    const ContextAccounting accounting = manager->accounting(sessionId, false);

    require(accounting.countingIsEstimate,
            "token accounting is identified as estimated");
    require(!accounting.capacityEstablished,
            "an unestablished provider/model capacity is reported as absence, never fabricated");
    require(accounting.contextTokens > 0,
            "the occupied projection tokens are accounted");
    require(!accounting.categories.empty(),
            "per-category token and record counts are published");

    shutDown(fixture);
    cleanup(root);
}
// Physical model capacity is established and communicated as its own quantity,
// distinct from the occupied tokens and from the effective admission budget.
void checkCapacityCommunication()
{
    std::cout << "agent-loop-capacity-communication\n";

    const std::string root = scratchRoot("capacity-communication");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Capacity acknowledged."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-6-capacity";

    require(fixture.createSession(sessionId), "the session was created");

    const std::shared_ptr<ContextManager> manager = fixture.contextManager;

    require(manager != nullptr, "the context manager is established with the fixture");

    // A discovered model's reported context limit is established through the
    // existing discovery mechanism, keyed by the model identity.
    manager->establishModelCapacity("fixture-model", 32768);

    const ContextBudget budget = manager->budgetFor(sessionId, "fixture-model");

    require(budget.capacityTokens.has_value() && *budget.capacityTokens == 32768,
            "the discovered model capacity is resolved for the session's model");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    require(loop->submitUserMessage("Check the capacity.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted with its model");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete() && server.connectionsHandled() >= 1;
    }, 15000), "the first inference was arranged and served");

    const ContextAccounting accounting = manager->accounting(sessionId, false);

    require(accounting.capacityEstablished,
            "the established physical capacity is reported as established");
    require(accounting.capacityTokens == 32768,
            "the physical context capacity is communicated as reported");
    require(accounting.occupiedTokens > 0,
            "the occupied tokens are accounted as their own quantity");
    require(accounting.effectiveAdmissionTokens > 0 &&
            accounting.effectiveAdmissionTokens <= accounting.capacityTokens,
            "the effective admission budget is reported and never exceeds the capacity");
    require(accounting.effectiveAdmissionTokens != accounting.occupiedTokens,
            "the admission budget is not conflated with the occupied tokens");
    require(accounting.capacityTokens != accounting.occupiedTokens,
            "the physical capacity is not conflated with the occupied tokens");

    // The established capacity survives into the projection's own budget, so the
    // context is built against the provider's actual limit rather than against
    // consumed tokens plus headroom.
    const std::shared_ptr<InferenceContext> active = manager->activeContext(sessionId);

    require(active != nullptr && active->budget().capacityTokens.has_value() &&
            *active->budget().capacityTokens == 32768,
            "the constructed context carries the established physical capacity");

    shutDown(fixture);
    cleanup(root);
}


// Every accepted user instruction must be committed exactly once and appear in
// WAS. A recreated loop instance — an engine restart or a session recovery —
// resets its runtime identity counters, so it must never re-emit an operator
// record identity the authoritative history already carries: commit-once would
// then suppress the instruction as a duplicate and it would never reach WAS,
// leaving no sequence-number gap to reveal it.
void checkInstructionCommitOnceAcrossRecreation()
{
    std::cout << "agent-loop-instruction-commit-once\n";

    const std::string root = scratchRoot("instruction-commit-once");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-6-instruction";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<AgentLoop> first = fixture.makeLoop(sessionId);

    require(first != nullptr, "the first agent loop was admitted");

    require(fixture.drive([&]
    {
        return first->initialScanComplete();
    }, 10000),
            "the first loop completed its initial authoritative scan");

    std::string failureMessage;

    require(first->submitUserMessage("First instruction.", "fixture-intent", "fixture-model",
                                     failureMessage),
            "the first direction was accepted: " + failureMessage);

    require(fixture.waitForRecordCount(sessionId, recordUserMessage, 1, 10000),
            "the first direction was committed exactly once");

    // Phase two: the loop instance is recreated over the same durable session.
    // Its runtime identity counters are reset, exactly as an engine restart or a
    // session recovery leaves them. The instruction submitted afterwards must
    // still be committed, never suppressed as a duplicate of an identity the
    // history already carries.
    std::shared_ptr<AgentLoop> recreated = fixture.makeLoop(sessionId);

    require(recreated != nullptr, "a recreated agent loop was admitted over the durable session");

    require(fixture.drive([&]
    {
        return recreated->initialScanComplete();
    }, 10000),
            "the recreated loop completed its initial authoritative scan");

    failureMessage.clear();

    require(recreated->submitUserMessage("Second instruction after recreation.",
                                         "fixture-intent", "fixture-model", failureMessage),
            "the direction submitted after recreation was accepted: " + failureMessage);

    require(fixture.waitForRecordCount(sessionId, recordUserMessage, 2, 10000),
            "the direction submitted after recreation was committed, never dropped silently");

    const std::vector<SessionRecord> instructions =
        fixture.recordsOf(sessionId, recordUserMessage);

    require(instructions.size() == 2,
            "every accepted user instruction is committed exactly once and appears in WAS");

    if (instructions.size() == 2)
    {
        require(instructions.front().id != instructions.back().id,
                "the recreated loop never re-emits an operator record identity the history carries");

        require(instructions.front().content == "First instruction." &&
                instructions.back().content == "Second instruction after recreation.",
                "both instructions are present in WAS with their own committed content");

        // Context optimization, projection promotion and session recovery never
        // remove historical user instructions.
        require(instructions.front().originAtMs > 0 && instructions.back().originAtMs > 0,
                "each instruction carries its own originating acceptance timestamp");
    }

    shutDown(fixture);
    cleanup(root);
}



// A model-originated bash_run call resolves against the engine's own bash capability,
// is dispatched to the persistent bash worker, its result is committed exactly once,
// and delivery continues to the model. This reproduces the stall in which a standalone
// engine offered no shell tool and every bash_run call was recorded incomplete and
// never executed, leaving the task unachievable.
void checkBashRunEndToEnd()
{
    std::cout << "agent-loop-bash-run\n";

    const std::string root = scratchRoot("bash-run");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string command = "echo agent-bash-result";
    const std::string bashArguments =
        std::string("{\\\"command\\\":\\\"") + command + "\\\"}";

    server.pushScript(toolCallScript("call-bash", "bash_run", bashArguments));
    server.pushScript(finalTextScript("Bash result acknowledged."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-6-bash";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&]
    {
        return loop->initialScanComplete();
    }, 10000), "the loop completed its initial authoritative scan");

    require(loop->submitUserMessage("Run a command and report its result.", "fixture-intent", "fixture-model"),
            "the direction was submitted");

    // The bash invocation resolves against the engine's own capability, is dispatched
    // to the persistent bash worker, and its result is committed.
    const bool resultCommitted = fixture.drive(
    [&]
    {
        return fixture.countRecords(sessionId, recordToolResult) >= 1;
    }, 30000);

    require(resultCommitted, "the bash command's result was committed");

    const bool reachedWaiting = fixture.drive(
    [&]
    {
        return server.connectionsHandled() >= 2 &&
               fixture.deliveredCount(sessionId) >= 2 &&
               static_cast<StateValue>(loop->currentState()) == loop::WAIT;
    }, 60000);

    require(reachedWaiting, "the bash result was delivered and the loop returned to waiting");

    const std::vector<SessionRecord> results = fixture.recordsOf(sessionId, recordToolResult);

    require(results.size() == 1, "the bash result was committed exactly once");

    if (results.size() == 1)
        require(results.front().content.find("agent-bash-result") != std::string::npos,
                "the committed result carries the command's output");

    shutDown(fixture);
    cleanup(root);
}

// Mission 11.7 defect correction: the agent loop's persistent Bash session
// executes each command in its session's resolved project workspace, not in the
// engine's working directory. The engine is launched from an unrelated working
// directory; two distinct project-associated sessions each run pwd through the
// real AgentLoop, and each reports its own project's canonical workspace. There
// is no cross-project contamination and the engine's process-wide working
// directory never changes.
void checkBashProjectWorkspace()
{
    std::cout << "agent-loop-bash-project-workspace\n";

    // The engine is launched from an unrelated working directory: the test
    // process's working directory is set to an isolated directory unrelated to
    // both projects, exactly as an engine launched elsewhere exercises.
    const std::string unrelatedRoot = scratchRoot("bash-unrelated-launch");
    cleanup(unrelatedRoot);
    std::filesystem::create_directories(unrelatedRoot);

    char savedDirectory[4096];

    require(::getcwd(savedDirectory, sizeof(savedDirectory)) != nullptr,
            "the working directory was readable before the launch simulation");

    require(::chdir(unrelatedRoot.c_str()) == 0,
            "the engine's working directory was set to an unrelated directory");

    const std::string root = scratchRoot("bash-project-workspace");
    cleanup(root);

    // Two distinct project workspaces.
    const std::string projectAlpha = root + "/project-alpha";
    const std::string projectBeta = root + "/project-beta";

    std::filesystem::create_directories(projectAlpha);
    std::filesystem::create_directories(projectBeta);

    std::error_code canonicalError;

    const std::string canonicalAlpha =
        std::filesystem::weakly_canonical(std::filesystem::path(projectAlpha), canonicalError).string();

    const std::string canonicalBeta =
        std::filesystem::weakly_canonical(std::filesystem::path(projectBeta), canonicalError).string();

    const std::string canonicalUnrelated =
        std::filesystem::weakly_canonical(std::filesystem::path(unrelatedRoot), canonicalError).string();

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // Scripted per session in arrival order: alpha's pwd, alpha's final text,
    // beta's pwd, beta's final text. Alpha is driven to waiting before beta's
    // loop is created, so the arrival order stays deterministic.
    // The tool-call arguments are embedded raw inside the scripted JSON string,
    // so they carry their own escaping -- exactly as the existing end-to-end
    // bash check constructs them.
    const std::string pwdArguments = std::string("{\\\"command\\\":\\\"pwd\\\"}");

    server.pushScript(toolCallScript("call-alpha", "bash_run", pwdArguments));
    server.pushScript(finalTextScript("Alpha workspace acknowledged."));
    server.pushScript(toolCallScript("call-beta", "bash_run", pwdArguments));
    server.pushScript(finalTextScript("Beta workspace acknowledged."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    // Two registered projects and their session associations.
    projects::ProjectInfo alpha;
    projects::ProjectInfo beta;
    std::string admitMessage;

    alpha.id = projects::projectIdForWorkspace(canonicalAlpha);
    alpha.name = "project-alpha";
    alpha.workspaceRoot = canonicalAlpha;
    projects::projectLocalPaths(canonicalAlpha, alpha.configPath, alpha.databasePath);
    alpha.createdAt = projects::currentTimestamp();

    beta.id = projects::projectIdForWorkspace(canonicalBeta);
    beta.name = "project-beta";
    beta.workspaceRoot = canonicalBeta;
    projects::projectLocalPaths(canonicalBeta, beta.configPath, beta.databasePath);
    beta.createdAt = alpha.createdAt;

    require(fixture.projectRegistry.admit(alpha, admitMessage),
            "the alpha project registered: " + admitMessage);
    require(fixture.projectRegistry.admit(beta, admitMessage),
            "the beta project registered: " + admitMessage);
    require(alpha.id != beta.id, "the two projects are distinct entities");

    const std::string sessionAlpha = "mission-11-7-bash-alpha";
    const std::string sessionBeta = "mission-11-7-bash-beta";

    require(fixture.createProjectSession(sessionAlpha, alpha.id),
            "the alpha session was created and associated");
    require(fixture.createProjectSession(sessionBeta, beta.id),
            "the beta session was created and associated");

    fixture.makeConnection(sessionAlpha);

    std::shared_ptr<AgentLoop> alphaLoop = fixture.makeLoop(sessionAlpha);

    require(fixture.drive([&]
    {
        return alphaLoop->initialScanComplete();
    }, 10000), "the alpha loop completed its initial authoritative scan");

    require(alphaLoop->submitUserMessage("Run pwd and report the directory.",
                                         "fixture-intent", "fixture-model"),
            "the alpha direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionAlpha, recordToolResult) >= 1;
    }, 30000), "the alpha bash command's result was committed");

    const std::vector<SessionRecord> alphaResults =
        fixture.recordsOf(sessionAlpha, recordToolResult);

    require(alphaResults.size() == 1, "the alpha bash result was committed exactly once");

    if (alphaResults.size() == 1)
        require(alphaResults.front().content.find(canonicalAlpha) != std::string::npos,
                "the alpha command executed in the alpha project's workspace");

    // Drive alpha to waiting so the scripted arrival order stays deterministic.
    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 2 &&
               fixture.deliveredCount(sessionAlpha) >= 2 &&
               static_cast<StateValue>(alphaLoop->currentState()) == loop::WAIT;
    }, 60000), "the alpha result was delivered and the loop returned to waiting");

    fixture.makeConnection(sessionBeta);

    std::shared_ptr<AgentLoop> betaLoop = fixture.makeLoop(sessionBeta);

    require(fixture.drive([&]
    {
        return betaLoop->initialScanComplete();
    }, 10000), "the beta loop completed its initial authoritative scan");

    require(betaLoop->submitUserMessage("Run pwd and report the directory.",
                                        "fixture-intent", "fixture-model"),
            "the beta direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionBeta, recordToolResult) >= 1;
    }, 30000), "the beta bash command's result was committed");

    const std::vector<SessionRecord> betaResults =
        fixture.recordsOf(sessionBeta, recordToolResult);

    require(betaResults.size() == 1, "the beta bash result was committed exactly once");

    if (betaResults.size() == 1)
    {
        require(betaResults.front().content.find(canonicalBeta) != std::string::npos,
                "the beta command executed in the beta project's workspace");
        require(betaResults.front().content.find(canonicalAlpha) == std::string::npos,
                "no cross-project working-directory contamination");
    }

    // The engine's process-wide working directory was never changed: it remains
    // the unrelated launch directory throughout both sessions.
    char currentDirectory[4096];

    require(::getcwd(currentDirectory, sizeof(currentDirectory)) != nullptr,
            "the working directory remained readable");
    require(std::string(currentDirectory) == canonicalUnrelated,
            "the engine's process-wide working directory was never changed");

    ::chdir(savedDirectory);

    shutDown(fixture);
    cleanup(root);
    cleanup(unrelatedRoot);
}

// Mission 11.8: project-aware capability discovery, registration and invocation
// routing through the real AgentLoop and the protocol invocation path. Two
// registered projects with distinct worktrees; two connected remote participants
// advertising the same capability for their respective projects; identical
// invocations from two sessions reaching the correct participants; project-
// specific model-facing catalogs with deterministic native/remote overlap
// resolution; disconnection of one participant without affecting the other
// project; explicit unavailability rather than wrong-project fallback;
// reconnection restoring eligibility; and execution provenance in the committed
// records. The participants are verification fixtures over the real TCP protocol
// path; no substitute loop, registry or router is involved.
void checkProjectCapabilityRouting()
{
    std::cout << "agent-loop-project-capability-routing\n";

    const std::string root = scratchRoot("project-capability-routing");
    cleanup(root);

    // Two registered projects with distinct worktrees.
    const std::string projectAlpha = root + "/project-alpha";
    const std::string projectBeta = root + "/project-beta";

    std::filesystem::create_directories(projectAlpha);
    std::filesystem::create_directories(projectBeta);

    std::error_code canonicalError;

    const std::string canonicalAlpha =
        std::filesystem::weakly_canonical(std::filesystem::path(projectAlpha), canonicalError).string();

    const std::string canonicalBeta =
        std::filesystem::weakly_canonical(std::filesystem::path(projectBeta), canonicalError).string();

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // Scripted per session in arrival order: alpha's routed call and its final
    // text, beta's routed call and its final text, alpha's still-routed call
    // after beta's disconnection and its final text, beta's re-established call
    // and its final text.
    const std::string readArguments = std::string("{\\\"path\\\":\\\"probe.txt\\\"}");

    server.pushScript(toolCallScript("call-alpha-1", "idefs_read", readArguments));
    server.pushScript(finalTextScript("Alpha acknowledged."));
    server.pushScript(toolCallScript("call-beta-1", "idefs_read", readArguments));
    server.pushScript(finalTextScript("Beta acknowledged."));
    server.pushScript(toolCallScript("call-alpha-2", "idefs_read", readArguments));
    server.pushScript(finalTextScript("Alpha unaffected."));
    server.pushScript(toolCallScript("call-beta-2", "idefs_read", readArguments));
    server.pushScript(finalTextScript("Beta re-established."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");
    require(fixture.protocolReady(), "the protocol listener is ready");

    projects::ProjectInfo alpha;
    projects::ProjectInfo beta;
    std::string admitMessage;

    alpha.id = projects::projectIdForWorkspace(canonicalAlpha);
    alpha.name = "project-alpha";
    alpha.workspaceRoot = canonicalAlpha;
    projects::projectLocalPaths(canonicalAlpha, alpha.configPath, alpha.databasePath);
    alpha.createdAt = projects::currentTimestamp();

    beta.id = projects::projectIdForWorkspace(canonicalBeta);
    beta.name = "project-beta";
    beta.workspaceRoot = canonicalBeta;
    projects::projectLocalPaths(canonicalBeta, beta.configPath, beta.databasePath);
    beta.createdAt = alpha.createdAt;

    require(fixture.projectRegistry.admit(alpha, admitMessage),
            "the alpha project registered: " + admitMessage);
    require(fixture.projectRegistry.admit(beta, admitMessage),
            "the beta project registered: " + admitMessage);
    require(alpha.id != beta.id, "the two projects are distinct entities");

    const std::string sessionAlpha = "mission-11-8-routing-alpha";
    const std::string sessionBeta = "mission-11-8-routing-beta";

    require(fixture.createProjectSession(sessionAlpha, alpha.id),
            "the alpha session was created and associated");
    require(fixture.createProjectSession(sessionBeta, beta.id),
            "the beta session was created and associated");

    // Two connected participants advertising the same capability for their
    // respective projects, over the real protocol path. The filesystem.read
    // declaration explicitly requires a project-bound participant, so the
    // native/remote overlap resolves deterministically to the participant.
    ProtocolParticipantClient alphaClient;
    ProtocolParticipantClient betaClient;

    require(alphaClient.connect(fixture.protocolPort(), message), "the alpha participant connected");

    alphaClient.announce("participant-alpha", canonicalAlpha);
    alphaClient.declare("participant-alpha", canonicalAlpha,
                        { participantOperationDeclaration("idefs", "participant-alpha-host", "read", false),
                          participantOperationDeclaration("filesystem", "participant-alpha-host", "read", true) });
    alphaClient.startServing();

    require(fixture.drive([&]
    {
        return fixture.protocolContext->sessionForParticipant("participant-alpha") != nullptr;
    }, 10000), "the alpha participant is attached for routing");

    require(betaClient.connect(fixture.protocolPort(), message), "the beta participant connected");

    betaClient.announce("participant-beta", canonicalBeta);
    betaClient.declare("participant-beta", canonicalBeta,
                       { participantOperationDeclaration("idefs", "participant-beta-host", "read", false),
                         participantOperationDeclaration("filesystem", "participant-beta-host", "read", true) });
    betaClient.startServing();

    require(fixture.drive([&]
    {
        return fixture.protocolContext->sessionForParticipant("participant-beta") != nullptr;
    }, 10000), "the beta participant is attached for routing");

    // Project-specific model-facing catalogs.
    const std::vector<CapabilityDeclaration> alphaCatalog = fixture.capabilities.catalogFor(sessionAlpha);
    const std::vector<CapabilityDeclaration> betaCatalog = fixture.capabilities.catalogFor(sessionBeta);

    require(catalogCarriesOrigin(alphaCatalog, "idefs", "participant-alpha-host"),
            "the alpha catalog carries the alpha participant's capability");
    require(!catalogCarriesOrigin(alphaCatalog, "idefs", "participant-beta-host"),
            "the alpha catalog never carries the unrelated project's capability");
    require(catalogCarriesOrigin(betaCatalog, "idefs", "participant-beta-host"),
            "the beta catalog carries the beta participant's capability");
    require(!catalogCarriesOrigin(betaCatalog, "idefs", "participant-alpha-host"),
            "the beta catalog never carries the unrelated project's capability");

    // Deterministic native/remote overlap: the participant-required remote
    // filesystem.read is chosen and the native one is not offered twice.
    bool remoteFilesystemReadChosen = false;
    bool nativeFilesystemReadOffered = false;

    for (const CapabilityDeclaration& declaration : alphaCatalog)
    {
        if (declaration.namespaceName != "filesystem")
            continue;

        for (const OperationDeclaration& operation : declaration.operations)
            if (operation.name == "read")
            {
                if (declaration.participantRequired)
                    remoteFilesystemReadChosen = true;
                else
                    nativeFilesystemReadOffered = true;
            }
    }

    require(remoteFilesystemReadChosen && !nativeFilesystemReadOffered,
            "the participant-required remote implementation is chosen deterministically");

    // Catalog selection, translation and the encoded request agree.
    ModelToolAdapter adapter;
    std::vector<Value> tools;
    std::string encodeMessage;

    const std::size_t alphaEncoded = adapter.encodeCatalog(alphaCatalog, tools, encodeMessage);

    require(encodeMessage.empty(), "the alpha catalog encodes for the model");
    require(alphaEncoded > 0, "the alpha catalog encodes at least one tool");
    require(tools.size() == alphaEncoded, "the encoded tools match the encoded count");

    ResolvedOperation resolved;
    std::string resolveMessage;

    require(adapter.resolveOperation("idefs_read", resolved, resolveMessage) &&
            resolved.operation == "idefs.read",
            "the model-facing name translates back to the canonical operation");

    // Alpha's routed invocation reaches the alpha participant.
    fixture.makeConnection(sessionAlpha);

    std::shared_ptr<AgentLoop> alphaLoop = fixture.makeLoop(sessionAlpha);

    require(fixture.drive([&]
    {
        return alphaLoop->initialScanComplete();
    }, 10000), "the alpha loop completed its initial authoritative scan");

    require(alphaLoop->submitUserMessage("Read probe.txt through the participant and report the result.",
                                         "fixture-intent", "fixture-model"),
            "the alpha direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionAlpha, recordToolResult) >= 1;
    }, 30000), "the alpha routed invocation's result was committed");

    const std::vector<SessionRecord> alphaResults = fixture.recordsOf(sessionAlpha, recordToolResult);

    require(alphaResults.size() == 1, "the alpha result was committed exactly once");

    if (alphaResults.size() == 1)
    {
        require(alphaResults.front().content.find("participant-alpha") != std::string::npos,
                "the alpha invocation reached the alpha participant");
        require(alphaResults.front().content.find("participant-beta") == std::string::npos,
                "no cross-project participant contamination");
        require(alphaResults.front().payload.find("\"executionOrigin\":\"participant-alpha\"") != std::string::npos,
                "the committed result records the execution origin");
        require(alphaResults.front().payload.find(alpha.id) != std::string::npos,
                "the committed result records the execution project");
    }

    require(alphaClient.servedOperations().size() == 1 &&
            alphaClient.servedOperations().front() == "idefs.read",
            "the alpha participant actually served the operation");

    // The alpha inference request carries the alpha catalog's tool: selection,
    // translation and the request agree.
    const std::vector<std::string> alphaBodies = server.requestBodies();

    require(!alphaBodies.empty() && alphaBodies.front().find("idefs_read") != std::string::npos,
            "the alpha inference request carries the alpha catalog's tool");

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 2 &&
               fixture.deliveredCount(sessionAlpha) >= 2 &&
               static_cast<StateValue>(alphaLoop->currentState()) == loop::WAIT;
    }, 60000), "the alpha result was delivered and the loop returned to waiting");

    // Catalog selection, translation and token accounting agree: the context
    // accounting encodes the same project-aware catalog the inference request
    // carries, so selection, translation and accounting are consistent.
    require(fixture.contextManager->accounting(sessionAlpha, false).toolDefinitionsReported,
            "the context accounting reports the project-aware tool catalog");

    // Beta's routed invocation reaches the beta participant.
    fixture.makeConnection(sessionBeta);

    std::shared_ptr<AgentLoop> betaLoop = fixture.makeLoop(sessionBeta);

    require(fixture.drive([&]
    {
        return betaLoop->initialScanComplete();
    }, 10000), "the beta loop completed its initial authoritative scan");

    require(betaLoop->submitUserMessage("Read probe.txt through the participant and report the result.",
                                        "fixture-intent", "fixture-model"),
            "the beta direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionBeta, recordToolResult) >= 1;
    }, 30000), "the beta routed invocation's result was committed");

    const std::vector<SessionRecord> betaResults = fixture.recordsOf(sessionBeta, recordToolResult);

    require(betaResults.size() == 1, "the beta result was committed exactly once");

    if (betaResults.size() == 1)
    {
        require(betaResults.front().content.find("participant-beta") != std::string::npos,
                "the beta invocation reached the beta participant");
        require(betaResults.front().payload.find("\"executionOrigin\":\"participant-beta\"") != std::string::npos,
                "the committed result records the beta execution origin");
    }

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 4 &&
               fixture.deliveredCount(sessionBeta) >= 2 &&
               static_cast<StateValue>(betaLoop->currentState()) == loop::WAIT;
    }, 60000), "the beta result was delivered and the loop returned to waiting");

    // Disconnecting one participant removes its capabilities from applicable
    // future catalogs without affecting the other project.
    betaClient.disconnect();

    require(fixture.drive([&]
    {
        return fixture.protocolContext->sessionForParticipant("participant-beta") == nullptr;
    }, 10000), "the beta participant's registration is retired on disconnection");

    require(!catalogCarriesOrigin(fixture.capabilities.catalogFor(sessionBeta), "idefs", "participant-beta-host"),
            "the disconnected participant's capability is removed from the beta catalog");
    require(catalogCarriesOrigin(fixture.capabilities.catalogFor(sessionAlpha), "idefs", "participant-alpha-host"),
            "the other project's catalog is unaffected by the disconnection");

    // Explicit unavailability rather than wrong-project fallback: the beta
    // session's project-bound operation is reported unavailable; it is never
    // routed through the alpha participant.
    bool local = false;
    ProtocolError error;

    require(!fixture.capabilities.hasOperationForSession("idefs.read", sessionBeta, local, error),
            "the project-bound operation is unavailable for the disconnected beta session");
    require(error.failure == ProtocolFailure::ParticipantGone,
            "the unavailability is reported as the participant being gone");

    InvocationRequest boundRequest;
    boundRequest.operation = "idefs.read";
    boundRequest.sessionId = sessionBeta;
    boundRequest.arguments = Value::object();

    InvocationOutcome boundOutcome;
    ProtocolError boundError;

    require(!fixture.capabilities.invoke(boundRequest, boundOutcome, boundError),
            "the invocation is refused explicitly rather than routed to the wrong project");
    require(boundOutcome.succeeded == false && boundOutcome.error.executed == false,
            "nothing is invented about an unexecuted operation");

    require(alphaClient.servedOperations().size() == 1,
            "the alpha participant served nothing for the beta session");

    // Alpha's session is unaffected: its invocation still routes to its own
    // participant after beta's disconnection.
    require(alphaLoop->submitUserMessage("Read probe.txt again and report the result.",
                                         "fixture-intent", "fixture-model"),
            "the second alpha direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionAlpha, recordToolResult) >= 2;
    }, 30000), "the alpha second invocation's result was committed");

    const std::vector<SessionRecord> alphaSecondResults = fixture.recordsOf(sessionAlpha, recordToolResult);

    require(alphaSecondResults.size() == 2, "the alpha results were committed exactly twice");

    if (alphaSecondResults.size() == 2)
    {
        require(alphaSecondResults.back().content.find("participant-alpha") != std::string::npos,
                "the alpha second invocation still reached the alpha participant");
        require(alphaSecondResults.back().content.find("participant-beta") == std::string::npos,
                "no cross-project participant contamination after disconnection");
    }

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 6 &&
               fixture.deliveredCount(sessionAlpha) >= 4 &&
               static_cast<StateValue>(alphaLoop->currentState()) == loop::WAIT;
    }, 60000), "the alpha second result was delivered and the loop returned to waiting");

    // Reconnection restores capability eligibility for the established project
    // without restarting the engine or recreating the agent session.
    ProtocolParticipantClient betaReconnect;

    require(betaReconnect.connect(fixture.protocolPort(), message), "the beta participant reconnected");

    betaReconnect.announce("participant-beta", canonicalBeta);
    betaReconnect.declare("participant-beta", canonicalBeta,
                          { participantOperationDeclaration("idefs", "participant-beta-host", "read", false),
                            participantOperationDeclaration("filesystem", "participant-beta-host", "read", true) });
    betaReconnect.startServing();

    require(fixture.drive([&]
    {
        return fixture.protocolContext->sessionForParticipant("participant-beta") != nullptr;
    }, 10000), "the reconnected beta participant is attached for routing");

    require(betaLoop->submitUserMessage("Read probe.txt once more and report the result.",
                                        "fixture-intent", "fixture-model"),
            "the beta direction after reconnection was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionBeta, recordToolResult) >= 2;
    }, 30000), "the beta re-established invocation's result was committed");

    const std::vector<SessionRecord> betaSecondResults = fixture.recordsOf(sessionBeta, recordToolResult);

    require(betaSecondResults.size() == 2, "the beta results were committed exactly twice");

    if (betaSecondResults.size() == 2)
    {
        require(betaSecondResults.back().content.find("participant-beta") != std::string::npos,
                "the re-established capability routes to the reconnecting participant");
        require(betaSecondResults.back().payload.find("\"executionOrigin\":\"participant-beta\"") != std::string::npos,
                "the re-established execution provenance is recorded");
    }

    require(betaReconnect.servedOperations().size() == 1 &&
            betaReconnect.servedOperations().front() == "idefs.read",
            "the reconnecting participant actually served the operation");

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 8 &&
               fixture.deliveredCount(sessionBeta) >= 4 &&
               static_cast<StateValue>(betaLoop->currentState()) == loop::WAIT;
    }, 60000), "the beta re-established result was delivered and the loop returned to waiting");

    // Settle the protocol sessions before the fixture's members are released,
    // so no session publishes against a released context during teardown.
    require(fixture.settleProtocol(), "the protocol sessions settled");

    shutDown(fixture);
    cleanup(root);
}

// Mission 11.8: standalone operation without any connected participant, native
// workspace-relative filesystem operations through the real AgentLoop, and
// unassociated legacy sessions. No VS Code instance or remote participant is
// connected for the standalone phase: the engine operates with engine-wide
// capabilities only. A project-associated session's native filesystem read of a
// relative path resolves through the session's project workspace. After a
// project-bound participant connects, an unassociated legacy session's catalog
// still carries engine-wide capabilities only, and a project-bound operation is
// explicitly unavailable rather than acquiring an arbitrary remote project
// association.
void checkLegacySessionRouting()
{
    std::cout << "agent-loop-legacy-session-routing\n";

    const std::string root = scratchRoot("legacy-session-routing");
    cleanup(root);

    const std::string projectAlpha = root + "/project-alpha";

    std::filesystem::create_directories(projectAlpha);

    std::error_code canonicalError;

    const std::string canonicalAlpha =
        std::filesystem::weakly_canonical(std::filesystem::path(projectAlpha), canonicalError).string();

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // Scripted per session in arrival order: alpha's workspace-relative read and
    // its final text, the legacy session's absolute-path read and its final text.
    const std::string relativeReadArguments = std::string("{\\\"path\\\":\\\"probe.txt\\\"}");
    const std::string absoluteReadArguments =
        std::string("{\\\"path\\\":\\\"") + projectAlpha + "/probe.txt\\\"}";

    server.pushScript(toolCallScript("call-alpha-read", "filesystem_read", relativeReadArguments));
    server.pushScript(finalTextScript("Alpha workspace read acknowledged."));
    server.pushScript(toolCallScript("call-legacy-read", "filesystem_read", absoluteReadArguments));
    server.pushScript(finalTextScript("Legacy session read acknowledged."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");
    require(fixture.protocolReady(), "the protocol listener is ready");

    projects::ProjectInfo alpha;
    std::string admitMessage;

    alpha.id = projects::projectIdForWorkspace(canonicalAlpha);
    alpha.name = "project-alpha";
    alpha.workspaceRoot = canonicalAlpha;
    projects::projectLocalPaths(canonicalAlpha, alpha.configPath, alpha.databasePath);
    alpha.createdAt = projects::currentTimestamp();

    require(fixture.projectRegistry.admit(alpha, admitMessage),
            "the alpha project registered: " + admitMessage);

    const std::string sessionAlpha = "mission-11-8-legacy-alpha";
    const std::string sessionLegacy = "mission-11-8-legacy-session";

    require(fixture.createProjectSession(sessionAlpha, alpha.id),
            "the alpha session was created and associated");
    require(fixture.createLegacySession(sessionLegacy),
            "the legacy session was created without a project association");

    // Standalone: no participant is connected at all. The session catalog is
    // engine-wide native capabilities only.
    require(fixture.capabilities.catalogFor(sessionAlpha).size() ==
            fixture.capabilities.catalog().size(),
            "with no participant connected, the session catalog is engine-wide native");

    // The file exists in the project workspace before the read.
    {
        std::ofstream stream(projectAlpha + "/probe.txt");
        stream << "legacy workspace probe";
    }

    fixture.makeConnection(sessionAlpha);

    std::shared_ptr<AgentLoop> alphaLoop = fixture.makeLoop(sessionAlpha);

    require(fixture.drive([&]
    {
        return alphaLoop->initialScanComplete();
    }, 10000), "the alpha loop completed its initial authoritative scan");

    require(alphaLoop->submitUserMessage("Read probe.txt and report its content.",
                                         "fixture-intent", "fixture-model"),
            "the alpha direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionAlpha, recordToolResult) >= 1;
    }, 30000), "the alpha workspace-relative read result was committed");

    const std::vector<SessionRecord> alphaResults = fixture.recordsOf(sessionAlpha, recordToolResult);

    require(alphaResults.size() == 1, "the alpha read result was committed exactly once");

    if (alphaResults.size() == 1)
    {
        require(alphaResults.front().content.find("legacy workspace probe") != std::string::npos,
                "the relative path resolved through the session's project workspace");
        require(alphaResults.front().payload.find("\"executionOrigin\":\"native-engine\"") != std::string::npos,
                "the native execution origin is recorded");
        require(alphaResults.front().payload.find(alpha.id) != std::string::npos,
                "the native execution acted against the session's project");
    }

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 2 &&
               fixture.deliveredCount(sessionAlpha) >= 2 &&
               static_cast<StateValue>(alphaLoop->currentState()) == loop::WAIT;
    }, 60000), "the alpha result was delivered and the loop returned to waiting");

    // A project-bound participant connects. The legacy session's catalog still
    // carries engine-wide capabilities only, and the project-bound operation is
    // explicitly unavailable: no arbitrary remote project association is acquired.
    ProtocolParticipantClient alphaClient;

    require(alphaClient.connect(fixture.protocolPort(), message), "the alpha participant connected");

    alphaClient.announce("participant-alpha", canonicalAlpha);
    alphaClient.declare("participant-alpha", canonicalAlpha,
                        { participantOperationDeclaration("idefs", "participant-alpha-host", "read", false) });
    alphaClient.startServing();

    require(fixture.drive([&]
    {
        return fixture.protocolContext->sessionForParticipant("participant-alpha") != nullptr;
    }, 10000), "the alpha participant is attached for routing");

    const std::vector<CapabilityDeclaration> legacyCatalog = fixture.capabilities.catalogFor(sessionLegacy);

    bool legacyProjectBoundOffered = false;

    for (const CapabilityDeclaration& declaration : legacyCatalog)
        if (declaration.origin != nativeHostingOrigin)
            legacyProjectBoundOffered = true;

    require(!legacyProjectBoundOffered,
            "the legacy session's catalog carries engine-wide capabilities only");

    InvocationRequest boundRequest;
    boundRequest.operation = "idefs.read";
    boundRequest.sessionId = sessionLegacy;
    boundRequest.arguments = Value::object();

    InvocationOutcome boundOutcome;
    ProtocolError boundError;

    require(!fixture.capabilities.invoke(boundRequest, boundOutcome, boundError),
            "the project-bound operation is explicitly unavailable for the legacy session");
    require(boundOutcome.succeeded == false && boundOutcome.error.executed == false,
            "nothing is invented about an unexecuted operation");

    // The legacy session remains accessible through its engine-wide capabilities:
    // an absolute-path read runs natively for it through the real AgentLoop.
    fixture.makeConnection(sessionLegacy);

    std::shared_ptr<AgentLoop> legacyLoop = fixture.makeLoop(sessionLegacy);

    require(fixture.drive([&]
    {
        return legacyLoop->initialScanComplete();
    }, 10000), "the legacy loop completed its initial authoritative scan");

    require(legacyLoop->submitUserMessage("Read the probe file and report its content.",
                                          "fixture-intent", "fixture-model"),
            "the legacy direction was submitted");

    require(fixture.drive([&]
    {
        return fixture.countRecords(sessionLegacy, recordToolResult) >= 1;
    }, 30000), "the legacy session's read result was committed");

    const std::vector<SessionRecord> legacyResults = fixture.recordsOf(sessionLegacy, recordToolResult);

    require(legacyResults.size() == 1, "the legacy read result was committed exactly once");

    if (legacyResults.size() == 1)
    {
        require(legacyResults.front().content.find("legacy workspace probe") != std::string::npos,
                "the legacy session executed its engine-wide native read");
        require(legacyResults.front().payload.find("\"executionOrigin\":\"native-engine\"") != std::string::npos,
                "the legacy execution origin is recorded natively");
    }

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 4 &&
               fixture.deliveredCount(sessionLegacy) >= 2 &&
               static_cast<StateValue>(legacyLoop->currentState()) == loop::WAIT;
    }, 60000), "the legacy result was delivered and the loop returned to waiting");

    // Settle the protocol sessions before the fixture's members are released,
    // so no session publishes against a released context during teardown.
    require(fixture.settleProtocol(), "the protocol sessions settled");

    shutDown(fixture);
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 11.9: the autonomous native agent cycle over the model-facing tool
// catalog. The real AgentLoop dispatches model-generated source operations
// through the registered native source-editing capability: create a real source
// file, edit it against a fingerprint, read it back, with correct result
// delivery and WAS commitment. No VS Code instance is connected or required,
// and the engine's process working directory is never consulted.
// ---------------------------------------------------------------------------

void checkSourceEditCycle()
{
    std::cout << "agent-loop-source-edit-cycle\n";

    const std::string root = scratchRoot("source-edit-cycle");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/edit-demo.txt";
    const std::string initial = "alpha\nbeta\n";
    const std::string expected = "alpha\nbeta revised\n";
    const std::string fingerprint = contentFingerprint(initial);

    // Scripted model responses built through the engine's own value serializer:
    // one create, one fingerprint-verified edit, one read, then a final text.
    Value createArguments = Value::object();
    createArguments.setMember("path", Value::text(path));
    createArguments.setMember("content", Value::text(initial));
    createArguments.setMember("purpose", Value::text("create the demo source file"));

    Value editArguments = Value::object();
    editArguments.setMember("path", Value::text(path));
    editArguments.setMember("expected_hash", Value::text(fingerprint));

    Value edit = Value::object();
    edit.setMember("operation", Value::text("replace"));
    edit.setMember("start_line", Value::integer(2));
    edit.setMember("end_line", Value::integer(2));
    edit.setMember("content", Value::array(std::vector<Value>{ Value::text("beta revised") }));

    Value edits = Value::array(std::vector<Value>{ std::move(edit) });
    editArguments.setMember("edits", std::move(edits));
    editArguments.setMember("purpose", Value::text("revise the second line"));

    Value readArguments = Value::object();
    readArguments.setMember("path", Value::text(path));

    server.pushScript(toolCallFixtureScript("call-create-1", "source_create",
                                           createArguments.serialize()));
    server.pushScript(toolCallFixtureScript("call-edit-1", "source_edit",
                                           editArguments.serialize()));
    server.pushScript(toolCallFixtureScript("call-read-1", "source_read",
                                           readArguments.serialize()));
    server.pushScript(finalTextScript("The source file was created, edited and read back."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-11-9-source-edit";

    require(fixture.createSession(sessionId), "the session was created");

    require(fixture.makeConnection(sessionId) != nullptr,
            "the provider connection was admitted for independent execution");

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    require(loop->submitUserMessage("Create the demo file, revise its second line, then read it back.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    // Drive the real agentic cycle on independent threads: inference -> create
    // -> result -> inference -> edit -> result -> inference -> read -> result
    // -> inference -> final response -> waiting.
    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 4 &&
                   fixture.deliveredCount(sessionId) >= 4 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the autonomous source-editing cycle completed and the loop returned to waiting");

    if (!reachedWaiting)
    {
        const AgentStatus diagnosticStatus = loop->status();
        std::cout << "  DIAG: state=" << loop->describeState(diagnosticStatus.state)
                  << " connections=" << server.connectionsHandled()
                  << " intervention=" << diagnosticStatus.interventionReason << '\n';
    }

    // The real file on disk holds exactly the edited content.
    require(std::filesystem::exists(path), "the create produced a real file");

    std::FILE* diskFile = std::fopen(path.c_str(), "rb");
    std::string diskText;

    if (diskFile != nullptr)
    {
        char buffer[4096];
        std::size_t diskRead = 0;

        while ((diskRead = std::fread(buffer, 1, sizeof(buffer), diskFile)) > 0)
            diskText.append(buffer, diskRead);

        std::fclose(diskFile);
    }

    require(diskText == expected, "the edited file holds exactly the model-requested content");

    // WAS commitment: three invocations, three results, four assistant responses.
    require(fixture.countRecords(sessionId, recordToolInvocation) == 3,
            "three tool invocations were committed, none duplicated");
    require(fixture.countRecords(sessionId, recordToolResult) == 3,
            "three tool results were committed");
    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 4, 10000),
            "the four resolved inference outcomes became committed");
    require(fixture.countRecords(sessionId, recordAssistantResponse) == 4,
            "the four resolved inference outcomes were committed as assistant responses");

    // The committed invocations carry the stated purposes: the universal
    // parameter is invocation metadata, never an operation argument.
    const std::vector<SessionRecord> invocations = fixture.recordsOf(sessionId, recordToolInvocation);

    require(invocations.size() == 3, "the three invocations are committed exactly once");

    if (invocations.size() == 3)
    {
        require(invocations[0].payload.find("create the demo source file") != std::string::npos,
                "the create invocation carries its stated purpose");
        require(invocations[1].payload.find("revise the second line") != std::string::npos,
                "the edit invocation carries its stated purpose");
    }

    // The committed results carry the execution provenance and the fingerprints.
    const std::vector<SessionRecord> results = fixture.recordsOf(sessionId, recordToolResult);

    require(results.size() == 3, "the three results are committed exactly once");

    if (results.size() == 3)
    {
        for (const SessionRecord& result : results)
            require(result.payload.find("\"executionOrigin\":\"native-engine\"") != std::string::npos,
                    "each result records its native execution origin");

        require(results[1].content.find(fingerprint) != std::string::npos &&
                results[1].content.find(contentFingerprint(expected)) != std::string::npos,
                "the edit result records the original and resulting fingerprints");
    }

    // Correct result delivery through the outgoing inference requests.
    const std::vector<std::string> bodies = server.requestBodies();

    require(bodies.size() == 4, "exactly four inference requests were submitted");

    if (bodies.size() == 4)
    {
        const std::vector<Value> second = requestMessages(bodies[1]);
        require(hasAssistantToolCall(second, "call-create-1", "source_create") &&
                hasToolResult(second, "call-create-1"),
                "the second request carries the create call and its committed result");

        const std::vector<Value> third = requestMessages(bodies[2]);
        require(hasAssistantToolCall(third, "call-edit-1", "source_edit") &&
                hasToolResult(third, "call-edit-1"),
                "the third request carries the edit call and its committed result");

        const std::vector<Value> fourth = requestMessages(bodies[3]);
        require(hasAssistantToolCall(fourth, "call-read-1", "source_read") &&
                hasToolResult(fourth, "call-read-1"),
                "the fourth request carries the read call and its committed result");
    }

    require(fixture.submittedCount(sessionId) == 4 && fixture.deliveredCount(sessionId) == 4,
            "no inference request was queued or delivered twice");

    // No connected VS Code instance is involved: only the native capabilities.
    require(fixture.protocolDirectory->liveCount() == 0,
            "no participant is connected during the cycle");

    shutDown(fixture);
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Tool repetition intervention end to end.
//
// The model requests one tool call four consecutive times with unchanged
// output. The first three execute through the real capability and return
// equivalent results; the fourth is intercepted before execution; the
// corrective warning reaches the model through the ordinary tool-result
// delivery path, and the model then settles. The guard is established with
// the loop: the loop itself contains no repetition detection logic.
// ---------------------------------------------------------------------------

void checkToolRepetitionInterception()
{
    std::cout << "agent-loop-tool-repetition-interception\n";

    const std::string root = scratchRoot("tool-repetition");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/note.txt";

    {
        std::ofstream file(path);
        file << "hello from the agent";
    }

    Value readArgumentsValue = Value::object();
    readArgumentsValue.setMember("path", Value::text(path));

    // The argument text serialized through the engine's own value serializer,
    // exactly as the working fixture checks build it: the serializer escapes
    // for the wire and the adapter decodes it once into valid JSON.
    const std::string readArguments = readArgumentsValue.serialize();

    // Four consecutive identical calls, then the model settles.
    server.pushScript(toolCallFixtureScript("call-read-1", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-2", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-3", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-4", "filesystem_read", readArguments));
    server.pushScript(finalTextScript("The redundant call was intercepted."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-repetition-e2e";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<ProviderConnection> connection = fixture.makeConnection(sessionId);

    require(connection != nullptr, "the provider connection was admitted for independent execution");

    // The repetition guard is established with the loop.
    moriarty::engine::workers::ToolRepetitionGuard guard(nullptr);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId, &guard);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    require(loop->submitUserMessage("Read the note four times and then confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete() && server.connectionsHandled() >= 1;
    }, 10000), "the loop observed the committed direction and submitted the first inference");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 5 &&
                   fixture.deliveredCount(sessionId) >= 5 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the agentic cycle completed and the loop returned to waiting");

    if (!reachedWaiting)
    {
        const AgentStatus diagnosticStatus = loop->status();
        std::cout << "  DIAG: state=" << loop->describeState(diagnosticStatus.state)
                  << " paused=" << diagnosticStatus.paused
                  << " stopped=" << diagnosticStatus.stopped
                  << " connections=" << server.connectionsHandled()
                  << " delivered=" << fixture.deliveredCount(sessionId)
                  << " submitted=" << fixture.submittedCount(sessionId)
                  << " invocations=" << fixture.countRecords(sessionId, recordToolInvocation)
                  << " results=" << fixture.countRecords(sessionId, recordToolResult)
                  << " capabilityInvocations=" << fixture.filesystem->invocationCount()
                  << " pendingResults=" << diagnosticStatus.pendingResultIds.size()
                  << " pendingInvocations=" << diagnosticStatus.pendingInvocationIds.size()
                  << " intervention=" << diagnosticStatus.interventionReason << '\n';
        const std::vector<SessionRecord> diagnosticInvocations =
            fixture.recordsOf(sessionId, recordToolInvocation);

        for (const SessionRecord& invocation : diagnosticInvocations)
            std::cout << "  DIAG invocation: id=" << invocation.id
                      << " payload=" << invocation.payload << '\n';
    }

    // Three equivalent calls executed; the fourth was intercepted without execution.
    require(fixture.filesystem->invocationCount() == 3,
            "exactly three capability invocations were executed; the fourth was not");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 4,
            "all four invocations were committed, including the refused one");

    require(fixture.waitForRecordCount(sessionId, recordToolResult, 4, 10000),
            "four results were committed");

    const std::vector<SessionRecord> results = fixture.recordsOf(sessionId, recordToolResult);

    require(results.size() == 4, "four tool results are committed exactly once");

    if (results.size() == 4)
    {
        bool refusedFound = false;
        bool warningFound = false;

        for (const SessionRecord& result : results)
            if (result.payload.find("\"status\":\"refused\"") != std::string::npos &&
                result.content.find("WARNING: You have performed the same tool call three times within the repetition lookback window")
                    != std::string::npos)
            {
                refusedFound = true;
                warningFound = true;
            }

        require(refusedFound, "the fourth result was committed as a truthful refusal");
        require(warningFound, "the corrective warning stands as the fourth result's content");
    }

    // The corrective warning reached the model through normal result delivery.
    const std::vector<std::string> bodies = server.requestBodies();

    require(bodies.size() == 5, "exactly five inference requests were submitted");

    if (bodies.size() == 5)
    {
        const std::vector<Value> fifth = requestMessages(bodies[4]);

        bool warningDelivered = false;

        for (const Value& requestMessage : fifth)
        {
            std::string content;

            if (requestMessage.member("content") != nullptr &&
                requestMessage.member("content")->asString(content) &&
                content.find("WARNING: You have performed the same tool call three times within the repetition lookback window")
                    != std::string::npos)
                warningDelivered = true;
        }

        require(warningDelivered,
                "the fifth inference request carries the corrective warning through the ordinary tool-result path");
    }

    // The last outcome's commitment is observed within its bounded window
    // before the durable count is asserted: the connection settles and commits
    // asynchronously, so the loop's waiting state alone does not establish that
    // every resolved outcome has become a durable record.
    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 5, 10000),
            "the five resolved inference outcomes were committed as assistant responses");

    require(fixture.submittedCount(sessionId) == 5 && fixture.deliveredCount(sessionId) == 5,
            "no inference request was queued or delivered twice");

    require(loop->status().state == loop::WAIT, "the published state describes waiting");

    shutDown(fixture);
    cleanup(root);
}

// Three matching calls interleaved with an unrelated execution still trigger
// the lookback-window guard: matching executions need not be consecutive.
// The fifth matching call is intercepted before execution; every earlier call
// executed and the model then settles.
void checkToolRepetitionInterleaved()
{
    std::cout << "agent-loop-tool-repetition-interleaved\n";

    const std::string root = scratchRoot("tool-repetition-interleaved");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string notePath = root + "/note.txt";
    const std::string otherPath = root + "/other.txt";

    {
        std::ofstream noteFile(notePath);
        noteFile << "note content";
        std::ofstream otherFile(otherPath);
        otherFile << "other content";
    }

    Value noteArgumentsValue = Value::object();
    noteArgumentsValue.setMember("path", Value::text(notePath));
    Value otherArgumentsValue = Value::object();
    otherArgumentsValue.setMember("path", Value::text(otherPath));

    const std::string noteArguments = noteArgumentsValue.serialize();
    const std::string otherArguments = otherArgumentsValue.serialize();

    // note, other, note, note, note — the fifth call matches the three most
    // recent note reads within the window even though they are not consecutive.
    server.pushScript(toolCallFixtureScript("call-1", "filesystem_read", noteArguments));
    server.pushScript(toolCallFixtureScript("call-2", "filesystem_read", otherArguments));
    server.pushScript(toolCallFixtureScript("call-3", "filesystem_read", noteArguments));
    server.pushScript(toolCallFixtureScript("call-4", "filesystem_read", noteArguments));
    server.pushScript(toolCallFixtureScript("call-5", "filesystem_read", noteArguments));
    server.pushScript(finalTextScript("The redundant call was intercepted."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-repetition-interleaved";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<ProviderConnection> connection = fixture.makeConnection(sessionId);

    require(connection != nullptr, "the provider connection was admitted for independent execution");

    moriarty::engine::workers::ToolRepetitionGuard guard(nullptr);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId, &guard);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    require(loop->submitUserMessage("Read the note and the other file, then confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    require(fixture.drive([&]
    {
        return loop->initialScanComplete() && server.connectionsHandled() >= 1;
    }, 10000), "the loop observed the committed direction and submitted the first inference");

    const bool reachedWaiting = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 6 &&
                   fixture.deliveredCount(sessionId) >= 6 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the agentic cycle completed and the loop returned to waiting");

    // Four calls executed; the fifth matching call was intercepted before
    // execution: its three most recent matches lie inside the window.
    require(fixture.filesystem->invocationCount() == 4,
            "exactly four capability invocations were executed; the fifth was not");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 5,
            "all five invocations were committed, including the refused one");

    require(fixture.waitForRecordCount(sessionId, recordToolResult, 5, 10000),
            "five results were committed");

    const std::vector<SessionRecord> results = fixture.recordsOf(sessionId, recordToolResult);

    require(results.size() == 5, "five tool results are committed exactly once");

    if (results.size() == 5)
    {
        bool refusedFound = false;
        bool warningFound = false;

        for (const SessionRecord& result : results)
            if (result.payload.find("\"status\":\"refused\"") != std::string::npos &&
                result.content.find("WARNING: You have performed the same tool call three times within the repetition lookback window")
                    != std::string::npos)
            {
                refusedFound = true;
                warningFound = true;
            }

        require(refusedFound, "the fifth result was committed as a truthful refusal");
        require(warningFound, "the corrective warning stands as the fifth result's content");
    }

    // The corrective warning reached the model through normal result delivery.
    const std::vector<std::string> bodies = server.requestBodies();

    require(bodies.size() == 6, "exactly six inference requests were submitted");

    if (bodies.size() == 6)
    {
        const std::vector<Value> sixth = requestMessages(bodies[5]);

        bool warningDelivered = false;

        for (const Value& requestMessage : sixth)
        {
            std::string content;

            if (requestMessage.member("content") != nullptr &&
                requestMessage.member("content")->asString(content) &&
                content.find("WARNING: You have performed the same tool call three times within the repetition lookback window")
                    != std::string::npos)
                warningDelivered = true;
        }

        require(warningDelivered,
                "the sixth inference request carries the corrective warning through the ordinary tool-result path");
    }

    // The last outcome's commitment is observed within its bounded window
    // before the durable count is asserted: the connection settles and commits
    // asynchronously, so the loop's waiting state alone does not establish that
    // every resolved outcome has become a durable record.
    require(fixture.waitForRecordCount(sessionId, recordAssistantResponse, 6, 10000),
            "the six resolved inference outcomes were committed as assistant responses");

    require(fixture.submittedCount(sessionId) == 6 && fixture.deliveredCount(sessionId) == 6,
            "no inference request was queued or delivered twice");

    require(loop->status().state == loop::WAIT, "the published state describes waiting");

    shutDown(fixture);
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 15: end-to-end delivery of the corrective repetition intervention.
//
// The model requests one tool call four consecutive times with unchanged
// output. The first three execute; the fourth is intercepted before execution
// and its corrective warning is committed as the refusal result. The Mission
// Commander responds to the intervention occurrence by committing a
// supervisor-authored corrective mission instruction, which reaches the model
// through the ordinary eligible-information delivery path alongside the
// settled tool result — with the Auto-continue setting both enabled and
// disabled. The intervention never gates on the setting, never requires an
// operator message or a terminal assistant response, and duplicate
// notifications never generate multiple corrective instructions.
// ---------------------------------------------------------------------------

void checkRepetitionCorrectiveInstruction(bool autoContinue)
{
    std::cout << (autoContinue ? "agent-loop-repetition-corrective-auto-continue\n"
                               : "agent-loop-repetition-corrective-disabled\n");

    const std::string root = scratchRoot(autoContinue ? "tool-repetition-corrective-auto"
                                                      : "tool-repetition-corrective-disabled");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/note.txt";

    {
        std::ofstream file(path);
        file << "hello from the agent";
    }

    Value readArgumentsValue = Value::object();
    readArgumentsValue.setMember("path", Value::text(path));

    const std::string readArguments = readArgumentsValue.serialize();

    // Four consecutive identical calls, then the model settles. The extra
    // terminal scripts cover the auto-continue enabled case, where the
    // commander may establish ordinary continuation obligations after the
    // terminal settlement; the corrective intervention itself is asserted
    // exactly once regardless.
    server.pushScript(toolCallFixtureScript("call-read-1", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-2", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-3", "filesystem_read", readArguments));
    server.pushScript(toolCallFixtureScript("call-read-4", "filesystem_read", readArguments));
    server.pushScript(finalTextScript("The redundant call was intercepted."));
    server.pushScript(finalTextScript("Confirmed."));
    server.pushScript(finalTextScript("Confirmed again."));
    server.pushScript(finalTextScript("Done."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-repetition-corrective";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    // The Mission Commander of the session and its registry: the repetition
    // guard publishes the intervention occurrence through it.
    MissionCommanderRegistry commanders;

    std::mutex notificationMutex;
    std::vector<Value> notifications;

    auto notifier = [&](const Value& content) {
        std::lock_guard<std::mutex> lock(notificationMutex);
        notifications.push_back(content);
    };

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    MissionCommanderSettings commanderSettings;
    commanderSettings.observationInterval = std::chrono::milliseconds(20);

    std::shared_ptr<MissionCommander> commander =
        std::make_shared<MissionCommander>(sessionId, fixture.store, commanderSettings,
                                           loop, fixture.queueFor(sessionId),
                                           &fixture.nowTracker, nullptr, std::move(notifier));

    commanders.publish(sessionId, commander);

    fixture.workers.registerThread("mission-commander-" + sessionId, commander);

    // The Auto-continue setting under test. The corrective intervention is
    // independent of it: it never gates on the setting. Mission 21: Auto-continue
    // is enabled by default for new sessions, so the disabled variant persists
    // its preference explicitly.
    if (autoContinue)
        require(commander->setAutoContinue(true), "auto-continue was enabled and persisted");
    else
        require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

    // The repetition guard is established with the loop, publishing the
    // intervention occurrence to the session's commander.
    moriarty::engine::workers::ToolRepetitionGuard guard(&commanders);

    loop->setToolRepetitionGuard(&guard);

    require(loop->submitUserMessage("Read the note four times and then confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    // The corrective instruction reaches the model through the ordinary
    // eligible-information delivery path: some delivered inference request
    // carries the supervisor instruction alongside the settled refusal
    // tool result.
    const bool correctiveDelivered = fixture.drive([&]
    {
        for (const std::string& body : server.requestBodies())
        {
            const std::vector<Value> messages = requestMessages(body);

            bool warningDelivered = false;
            bool instructionDelivered = false;

            for (const Value& requestMessage : messages)
            {
                std::string role;
                std::string content;

                if (requestMessage.member("role") != nullptr)
                    requestMessage.member("role")->asString(role);
                if (requestMessage.member("content") != nullptr)
                    requestMessage.member("content")->asString(content);

                if (role == "tool" &&
                    content.find("WARNING: You have performed the same tool call three times within the repetition lookback window")
                        != std::string::npos)
                    warningDelivered = true;

                if (role == "system" &&
                    content.find("You are stuck in a repetitive tool execution loop")
                        != std::string::npos)
                    instructionDelivered = true;
            }

            if (warningDelivered && instructionDelivered)
                return true;
        }

        return false;
    }, 60000);

    require(correctiveDelivered,
            "the corrective supervisor instruction reached the model alongside the settled tool result in an inference request");

    if (!correctiveDelivered)
    {
        const AgentStatus diagnosticStatus = loop->status();
        std::cout << "  DIAG: state=" << loop->describeState(diagnosticStatus.state)
                  << " connections=" << server.connectionsHandled()
                  << " delivered=" << fixture.deliveredCount(sessionId)
                  << " intervention=" << diagnosticStatus.interventionReason << '\n';
    }

    // Three equivalent calls executed; the fourth was intercepted without execution.
    require(fixture.filesystem->invocationCount() == 3,
            "exactly three capability invocations were executed; the fourth was not");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 4,
            "all four invocations were committed, including the refused one");

    // Exactly one corrective instruction was committed for the intervention,
    // never duplicated, and it carries the supervisor role and provenance.
    const std::vector<SessionRecord> instructions = fixture.recordsOf(sessionId, recordMissionInstruction);

    std::size_t correctiveCount = 0;

    for (const SessionRecord& record : instructions)
        if (record.payload.find("\"provenance\":\"repetition-intervention\"") != std::string::npos)
            ++correctiveCount;

    require(correctiveCount == 1, "exactly one corrective instruction was committed for the intervention, none duplicated");

    for (const SessionRecord& record : instructions)
        if (record.payload.find("\"provenance\":\"repetition-intervention\"") != std::string::npos)
        {
            require(record.role == supervisorRole,
                    "the corrective instruction carries the supervisor role, never user authorship");
            require(record.id.rfind(obligationPrefix, 0) == 0,
                    "the corrective instruction identity carries the commander prefix");
            require(record.content == repetitionCorrectiveInstruction,
                    "the corrective instruction states the supervisor-authored corrective text");
        }

    // The occurrence was published through the existing notification
    // infrastructure and the establishment is accounted exactly once.
    std::size_t establishmentNotifications = 0;

    {
        std::lock_guard<std::mutex> lock(notificationMutex);
        for (const Value& content : notifications)
        {
            std::string kind;
            if (const Value* member = content.member("kind"))
                member->asString(kind);
            if (kind == "corrective-instruction-established")
                ++establishmentNotifications;
        }
    }

    require(establishmentNotifications == 1,
            "exactly one corrective-instruction-established notification was published");

    const CommanderStatus status = commander->status();

    bool establishedRecordFound = false;

    for (const CommanderRecord& record : status.records)
        if (record.decision == "corrective instruction established" &&
            record.provenance == "repetition-intervention")
            establishedRecordFound = true;

    require(establishedRecordFound, "the commander records the corrective establishment");

    if (!autoContinue)
    {
        // The intervention is independent of the disabled setting: no
        // unattended continuation obligation was established around it.
        require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
                "no unattended continuation obligation was established while auto-continue is disabled");
        require(!status.autoContinue, "the setting stays disabled for this session");
    }

    require(fixture.submittedCount(sessionId) == fixture.deliveredCount(sessionId),
            "no inference request was queued or delivered twice");

    shutDown(fixture);
    cleanup(root);
}

// Build one scripted response in which the provider reports a rejected tool
// invocation through its own response metadata and settles with ordinary text.
// The rejection is built through the engine's own value serializer, so no
// hand-escaped quotation can corrupt the fixture.
ResponseScript rejectedToolCallFixtureScript(const std::string& callId, const std::string& functionName,
                                             const std::string& reason, const std::string& argumentsText)
{
    Value rejection = Value::object();

    rejection.setMember("id", Value::text(callId));
    rejection.setMember("name", Value::text(functionName));
    rejection.setMember("reason", Value::text(reason));
    rejection.setMember("arguments", Value::text(argumentsText));

    Value delta = Value::object();
    delta.setMember("content", Value::text("I attempted an undeclared tool."));

    Value choice = Value::object();
    choice.setMember("delta", std::move(delta));
    choice.setMember("finish_reason", Value::text("stop"));

    Value root = Value::object();

    root.setMember("strata_rejected_tool_calls",
                   Value::array(std::vector<Value>{ std::move(rejection) }));
    root.setMember("choices", Value::array(std::vector<Value>{ std::move(choice) }));

    ResponseScript script;
    script.chunks.push_back(sseRecord(root.serialize()));
    script.chunks.push_back(sseRecord("[DONE]"));

    return script;
}

// ---------------------------------------------------------------------------
// Mission 21: end-to-end recovery from a provider-rejected tool invocation.
//
// The provider refuses one model-generated tool call and reports that refusal
// through its response metadata. The provider connection preserves the
// rejection as provider-independent evidence in WAS, then notifies the session's
// Mission Commander, which commits a supervisor-authored corrective mission
// instruction naming the rejected tool and its reported reason. The instruction
// reaches the model through the ordinary eligible-information delivery path.
// The rejected call is never executed and never dispatchable, the recovery is
// independent of the Auto-continue setting, and duplicate notifications never
// generate multiple corrective instructions.
// ---------------------------------------------------------------------------

void checkRejectedToolCallRecovery()
{
    std::cout << "agent-loop-rejected-tool-corrective\n";

    const std::string root = scratchRoot("rejected-tool-corrective");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(rejectedToolCallFixtureScript("call-rej", "undeclared_tool",
                                                   "the function is not declared",
                                                   "{\"path\":\"notes.txt\"}"));
    server.pushScript(finalTextScript("Recovered with a valid declared capability."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-rejected-tool-recovery";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(loop != nullptr, "the agent loop was admitted for independent execution");

    MissionCommanderRegistry commanders;

    std::mutex notificationMutex;
    std::vector<Value> notifications;

    auto notifier = [&](const Value& content) {
        std::lock_guard<std::mutex> lock(notificationMutex);
        notifications.push_back(content);
    };

    MissionCommanderSettings commanderSettings;
    commanderSettings.observationInterval = std::chrono::milliseconds(20);

    std::shared_ptr<MissionCommander> commander =
        std::make_shared<MissionCommander>(sessionId, fixture.store, commanderSettings,
                                           loop, fixture.queueFor(sessionId),
                                           &fixture.nowTracker, nullptr, std::move(notifier));

    commanders.publish(sessionId, commander);

    fixture.workers.registerThread("mission-commander-" + sessionId, commander);

    // The connection notifies the commander only after the rejection evidence
    // is committed, so it is admitted with the session's registry.
    fixture.makeConnection(sessionId, &commanders);

    // Mission 21: Auto-continue is enabled by default for new sessions; this
    // check persists the disabled preference explicitly so the recovery is
    // asserted independent of the setting and free of continuation churn.
    require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

    require(loop->submitUserMessage("Attempt the undeclared tool and recover.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    // The corrective instruction reaches the model through the ordinary
    // eligible-information delivery path: a delivered request carries the
    // The corrective instruction reaches the model through the ordinary
    // eligible-information delivery path, and the committed rejection evidence
    // names the rejected tool to the model in the same delivered context.
    const bool correctiveDelivered = fixture.drive([&]
    {
        bool instructionDelivered = false;
        bool evidenceDelivered = false;

        for (const std::string& body : server.requestBodies())
        {
            const std::vector<Value> messages = requestMessages(body);

            for (const Value& requestMessage : messages)
            {
                std::string role;
                std::string content;

                if (requestMessage.member("role") != nullptr)
                    requestMessage.member("role")->asString(role);

                if (requestMessage.member("content") != nullptr)
                    requestMessage.member("content")->asString(content);

                if (role != "system")
                    continue;

                if (content.find("Retry the intended operation using a valid declared capability")
                    != std::string::npos)
                    instructionDelivered = true;

                if (content.find("undeclared_tool") != std::string::npos)
                    evidenceDelivered = true;
            }

            if (instructionDelivered && evidenceDelivered)
                return true;
        }

        return false;
    }, 60000);

    require(correctiveDelivered,
            "the corrective supervisor instruction and the rejected tool's reported facts reached the model in one delivered inference request");

    if (!correctiveDelivered)
    {
        const AgentStatus diagnosticStatus = loop->status();
        std::cout << "  DIAG: state=" << loop->describeState(diagnosticStatus.state)
                  << " connections=" << server.connectionsHandled()
                  << " delivered=" << fixture.deliveredCount(sessionId) << '\n';
    }

    // The rejection is committed WAS evidence exactly once, carrying the
    // provider's own reported facts.
    const std::vector<SessionRecord> rejections =
        fixture.recordsOf(sessionId, recordRejectedToolInvocation);

    require(rejections.size() == 1, "the rejected invocation is preserved as exactly one WAS evidence record");

    for (const SessionRecord& record : rejections)
    {
        require(record.payload.find("\"functionName\":\"undeclared_tool\"") != std::string::npos,
                "the evidence names the rejected tool exactly as the provider reported it");
        require(record.payload.find("\"reason\":\"the function is not declared\"") != std::string::npos,
                "the evidence carries the provider's own reported reason");
        require(record.payload.find("\"eventId\":\"call-rej\"") != std::string::npos,
                "the evidence carries the stable rejection event identity");
    }

    // The rejected invocation was never executed and never committed as a
    // dispatchable invocation.
    require(fixture.countRecords(sessionId, recordToolInvocation) == 0,
            "the rejected invocation was never committed as an executable invocation");
    require(fixture.filesystem->invocationCount() == 0,
            "no capability was executed for the rejected invocation");

    // Exactly one corrective instruction, carrying the supervisor role and its
    // own provenance, never duplicated and never labelled as another
    // intervention.
    const std::vector<SessionRecord> instructions = fixture.recordsOf(sessionId, recordMissionInstruction);

    std::size_t correctiveCount = 0;

    for (const SessionRecord& record : instructions)
        if (record.payload.find("\"provenance\":\"rejected-tool-call\"") != std::string::npos)
            ++correctiveCount;

    require(correctiveCount == 1,
            "exactly one corrective instruction was committed for the rejection, none duplicated");

    for (const SessionRecord& record : instructions)
        if (record.payload.find("\"provenance\":\"rejected-tool-call\"") != std::string::npos)
        {
            require(record.role == supervisorRole,
                    "the corrective instruction carries the supervisor role, never user authorship");
            require(record.content == rejectedToolCorrectiveInstruction,
                    "the corrective instruction states the supervisor-authored recovery direction");
        }

    // The occurrence was published through the existing notification
    // infrastructure and the establishment is accounted exactly once.
    std::size_t occurrenceNotifications = 0;
    std::size_t establishmentNotifications = 0;

    {
        std::lock_guard<std::mutex> lock(notificationMutex);

        for (const Value& content : notifications)
        {
            std::string kind;

            if (const Value* member = content.member("kind"))
                member->asString(kind);

            if (kind == "rejected-tool-call")
                ++occurrenceNotifications;
            else if (kind == "corrective-instruction-established")
                ++establishmentNotifications;
        }
    }

    require(occurrenceNotifications == 1, "the rejection occurrence was published once");
    require(establishmentNotifications == 1, "exactly one establishment notification was published");

    const CommanderStatus status = commander->status();

    bool establishedRecordFound = false;

    for (const CommanderRecord& record : status.records)
        if (record.decision == "corrective instruction established" &&
            record.provenance == "rejected-tool-call")
            establishedRecordFound = true;

    require(establishedRecordFound, "the commander records the corrective establishment under its own provenance");

    // The recovery establishes no continuation obligation while Auto-continue
    // is disabled, and no inference request was queued or delivered twice.
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "no unattended continuation obligation was established while auto-continue is disabled");
    require(!status.autoContinue, "the persisted disabled preference is respected");

    require(fixture.submittedCount(sessionId) == fixture.deliveredCount(sessionId),
            "no inference request was queued or delivered twice");

    shutDown(fixture);
    cleanup(root);
}

// ---------------------------------------------------------------------------
// Mission 13.3: session-level reasoning budget regression checks.
// ---------------------------------------------------------------------------

// The session's budget setting travels with every arranged request, is
// validated against the ladder, is applied without an engine restart, and is
// honoured only by a provider that actually takes a count.

void checkReasoningBudgetRequestParameters()
{
    std::cout << "agent-loop-reasoning-budget-request-parameters\n";

    const std::string root = scratchRoot("reasoning-budget-parameters");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("First response."));
    server.pushScript(finalTextScript("Second response."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-13-3-budget-parameters";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&] { return loop->initialScanComplete(); }, 10000),
            "the loop completed its initial authoritative scan");

    // No budget selected: Auto. No budget is asked for.
    require(loop->submitUserMessage("First request under Auto.", "fixture-intent", "fixture-model"),
            "the first operator direction was submitted");

    // The connection is counted at accept time, before its request body is
    // read, so the wait also requires the recorded body: the check must never
    // observe a served connection whose body has not landed yet.
    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 1 &&
               !server.requestBodies().empty() &&
               static_cast<StateValue>(loop->currentState()) == loop::WAIT;
    }, 30000), "the first request was served");

    const std::vector<std::string> bodies = server.requestBodies();

    require(!bodies.empty(), "the first inference request was recorded");

    if (!bodies.empty())
    {
        json::Document document;
        std::string parseMessage;

        require(json::Document::parse(bodies[0], document, parseMessage),
                "the first request body parses");

        const json::Node* budget = document.root().member("reasoning_budget_tokens");

        require(budget == nullptr,
                "no budget is asked for under Auto: the request carries no reasoning_budget_tokens");
    }

    // Set the ladder rung Medium (4096). Applied immediately, no restart.
    std::string refusal;

    require(loop->setReasoningBudgetTokens(provider::reasoningBudgetMedium, refusal),
            "the Medium rung was accepted");

    require(loop->submitUserMessage("Second request under Medium.", "fixture-intent", "fixture-model"),
            "the second operator direction was submitted");

    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 2 &&
               server.requestBodies().size() >= 2 &&
               static_cast<StateValue>(loop->currentState()) == loop::WAIT;
    }, 30000), "the second request was served");

    const std::vector<std::string> after = server.requestBodies();

    require(after.size() >= 2, "the second inference request was recorded");

    if (after.size() >= 2)
    {
        json::Document document;
        std::string parseMessage;

        require(json::Document::parse(after[1], document, parseMessage),
                "the second request body parses");

        const json::Node* budget = document.root().member("reasoning_budget_tokens");

        std::int64_t budgetTokens = 0;
        std::string nodeMessage;

        require(budget != nullptr && budget->asInteger(budgetTokens, nodeMessage)
                && budgetTokens == provider::reasoningBudgetMedium,
                "the request carries reasoning_budget_tokens=4096 for the Medium rung");
    }

    // The status reports the setting as held.
    require(fixture.statusReports(loop, provider::reasoningBudgetMedium),
            "the loop status reports the Medium rung");

    shutDown(fixture);
    cleanup(root);
}

void checkReasoningBudgetOffLadderRefused()
{
    std::cout << "agent-loop-reasoning-budget-off-ladder-refused\n";

    const std::string root = scratchRoot("reasoning-budget-off-ladder");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Response."));

    AgentFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "mission-13-3-budget-off-ladder";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&] { return loop->initialScanComplete(); }, 10000),
            "the loop completed its initial authoritative scan");

    // A value off the ladder is refused with its reason, never coerced and
    // never substituted; the setting stays Auto.
    std::string refusal;

    require(!loop->setReasoningBudgetTokens(5000, refusal),
            "an off-ladder value is refused");
    require(!refusal.empty(), "the refusal carries its reason");
    require(!loop->reasoningBudgetTokens().has_value(),
            "the refused value left the setting at Auto");

    require(fixture.statusReports(loop, std::nullopt),
            "the status reports Auto after the refusal");

    shutDown(fixture);
    cleanup(root);
}

void checkReasoningBudgetUnsupportedProvider()
{
    std::cout << "agent-loop-reasoning-budget-unsupported-provider\n";

    const std::string root = scratchRoot("reasoning-budget-unsupported");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Response."));

    AgentFixture fixture;

    require(fixture.assembleWith(fixtureProvidersWithoutBudget(server.port()), root),
            "the fixture engine assembled with a provider that takes no count");

    const std::string sessionId = "mission-13-3-budget-unsupported";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);

    require(fixture.drive([&] { return loop->initialScanComplete(); }, 10000),
            "the loop completed its initial authoritative scan");

    std::string refusal;

    require(loop->setReasoningBudgetTokens(provider::reasoningBudgetHigh, refusal),
            "the High rung was accepted for the session");

    require(loop->submitUserMessage("Request under a provider that takes no count.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    // The connection is counted at accept time, before its request body is
    // read, so the wait also requires the recorded body.
    require(fixture.drive([&]
    {
        return server.connectionsHandled() >= 1 &&
               !server.requestBodies().empty() &&
               static_cast<StateValue>(loop->currentState()) == loop::WAIT;
    }, 30000), "the request was served");

    const std::vector<std::string> bodies = server.requestBodies();

    require(!bodies.empty(), "the inference request was recorded");

    if (!bodies.empty())
    {
        json::Document document;
        std::string parseMessage;

        require(json::Document::parse(bodies[0], document, parseMessage),
                "the request body parses");

        const json::Node* budget = document.root().member("reasoning_budget_tokens");

        require(budget == nullptr,
                "a provider that takes no count is never sent a budget");
    }

    shutDown(fixture);
    cleanup(root);
}

int main(int argc, char** argv)
{
    const std::string check = argc > 1 ? argv[1] : std::string();

    if (check == "agent-loop-end-to-end")
        checkEndToEnd();
    else if (check == "agent-loop-multiple-cycles")
        checkMultipleCycles();
    else if (check == "agent-loop-failed-tool")
        checkFailedTool();
    else if (check == "agent-loop-pause-resume")
        checkPauseResume();
    else if (check == "agent-loop-pending-dispositions")
        checkPendingDispositions();
    else if (check == "agent-loop-cancellation")
        checkCancellation();
    else if (check == "agent-loop-graceful-shutdown")
        checkGracefulShutdown();
    else if (check == "agent-loop-multiple-sessions")
        checkMultipleSessions();
    else if (check == "agent-loop-restart-recovery")
        checkRestartRecovery();
    else if (check == "agent-loop-incomplete-tool-call")
        checkIncompleteToolCall();
    else if (check == "agent-loop-failed-request")
        checkFailedRequest();
    else if (check == "agent-loop-request-identity-uniqueness")
        checkRequestIdentityUniqueness();
    else if (check == "agent-loop-existing-session-instruction")
        checkExistingSessionInstruction();
    else if (check == "agent-loop-recovery-cycle")
        checkRecoveryCycle();
    else if (check == "agent-loop-context-authority")
        checkContextAuthority();
    else if (check == "agent-loop-instruction-commit-once")
        checkInstructionCommitOnceAcrossRecreation();
    else if (check == "agent-loop-settled-results-are-history")
        checkSettledResultsAreHistory();
    else if (check == "agent-loop-capacity-communication")
        checkCapacityCommunication();
    else if (check == "agent-loop-bash-run")
        checkBashRunEndToEnd();
    else if (check == "agent-loop-bash-project-workspace")
        checkBashProjectWorkspace();
    else if (check == "agent-loop-project-capability-routing")
        checkProjectCapabilityRouting();
    else if (check == "agent-loop-legacy-session-routing")
        checkLegacySessionRouting();
    else if (check == "agent-loop-source-edit-cycle")
        checkSourceEditCycle();
    else if (check == "agent-loop-tool-repetition-interception")
        checkToolRepetitionInterception();
    else if (check == "agent-loop-tool-repetition-interleaved")
        checkToolRepetitionInterleaved();
    else if (check == "agent-loop-repetition-corrective-disabled")
        checkRepetitionCorrectiveInstruction(false);
    else if (check == "agent-loop-repetition-corrective-auto-continue")
        checkRepetitionCorrectiveInstruction(true);
    else if (check == "agent-loop-rejected-tool-corrective")
        checkRejectedToolCallRecovery();
    else if (check == "agent-loop-reasoning-budget-request-parameters")
        checkReasoningBudgetRequestParameters();
    else if (check == "agent-loop-reasoning-budget-off-ladder-refused")
        checkReasoningBudgetOffLadderRefused();
    else if (check == "agent-loop-reasoning-budget-unsupported-provider")
        checkReasoningBudgetUnsupportedProvider();
    else
    {
        std::cerr << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "failures: " << failures << '\n';
        return 1;
    }

    std::cout << "PASS\n";
    return 0;
}