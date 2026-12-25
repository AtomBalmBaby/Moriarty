//
// Focused native verification for the Mission 13.2 Mission Commander
// continuation foundation.
//
// Every check runs the actual production state machines through the production
// interfaces: the Mission Commander runs in its own independently executing
// thread admitted through the threaded registry; the AgentLoop and its
// ProviderConnection consume the outgoing inference queue over an isolated
// scripted fixture server; tool workers execute through the real native
// capabilities against real temporary files inside an isolated storage root.
// No substitute commanger loop, no directly invoked tools standing in for
// model-generated invocations, and no manual forcing of subsequent inference
// states.
//
// The Mission 13.1 failure is reproduced with a scripted provider: the model
// requests and consumes tool results, then returns a successful terminal
// response without tool calls while outstanding mission work remains. The
// Mission Commander establishes a continuation obligation and resumes
// progression without an operator message.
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
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/agent_loop.h"
#include "moriarty/engine/change_notification.h"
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
#include "moriarty/engine/project_registry.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/provider_connection.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/session_capabilities.h"
#include "moriarty/engine/session_context.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/threaded_registry.h"

using namespace moriarty::engine;
using namespace moriarty::engine::agent;
using namespace moriarty::engine::commander;
using namespace moriarty::engine::connection;
using namespace moriarty::engine::queue;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::inference;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::configuration;
using namespace moriarty::engine::provider;
using namespace moriarty::engine::database;
using namespace moriarty::engine::session;
using namespace moriarty::engine::context;
using namespace moriarty::engine::notifications;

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
    return "/tmp/moriarty-native-engine-commander-test-" + checkName + "-" + std::to_string(getpid());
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
            ::close(listener_);
            listener_ = -1;
            return false;
        }

        port_ = ntohs(address.sin_port);

        if (::listen(listener_, 16) != 0)
        {
            message = "the fixture server could not listen";
            ::close(listener_);
            listener_ = -1;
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
            std::size_t digits = lengthPosition + 15;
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

std::shared_ptr<const ProviderConfiguration> fixtureProviders(std::uint16_t port)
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

// A fixture provider configuration carrying one intent entry per named
// fixture server, so independent sessions resolve independent providers and
// scripted responses never land on another session's connection.
std::shared_ptr<const ProviderConfiguration> fixtureProvidersMulti(
    const std::vector<std::pair<std::string, std::uint16_t>>& entries)
{
    std::string text = "{";

    bool first = true;

    for (const std::pair<std::string, std::uint16_t>& entry : entries)
    {
        if (!first)
            text += ",";
        first = false;

        text += "\"" + entry.first + "\": {"
                + "\"id\": \"" + entry.first + "\","
                + "\"label\": \"Fixture Intent Server\","
                + "\"modelName\": \"fixture-model\","
                + "\"provider\": \"llamacpp\","
                + "\"type\": \"intent\","
                + "\"apiHostname\": \"127.0.0.1\","
                + "\"apiPort\": " + std::to_string(entry.second) + ","
                + "\"apiProtocol\": \"http\","
                + "\"apiPath\": \"/v1\","
                + "\"apiKey\": \"\""
                + "}";
    }

    text += "}";

    json::Document document;
    std::string message;

    if (!json::Document::parse(text, document, message))
        return nullptr;

    auto configuration = std::make_shared<ProviderConfiguration>();

    if (!ProviderConfiguration::fromDocument(document, *configuration, message))
        return nullptr;

    return configuration;
}

// A scripted response that requests one native tool call.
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

// A scripted response requesting the model's explicit mission disposition.
ResponseScript dispositionScript(const std::string& callId, const std::string& disposition)
{
    Value arguments = Value::object();
    arguments.setMember("disposition", Value::text(disposition));

    Value function = Value::object();
    function.setMember("name", Value::text("mission_disposition"));
    function.setMember("arguments", Value::text(arguments.serialize()));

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

// A scripted response adding a session task through the existing TODO capability.
ResponseScript todoAddScript(const std::string& callId, const std::string& todoId,
                             const std::string& title)
{
    Value arguments = Value::object();
    arguments.setMember("todoId", Value::text(todoId));
    arguments.setMember("title", Value::text(title));

    Value function = Value::object();
    function.setMember("name", Value::text("session_todo_add"));
    function.setMember("arguments", Value::text(arguments.serialize()));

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

// A scripted response transitioning a session task's status.
ResponseScript todoUpdateScript(const std::string& callId, const std::string& todoId,
                                const std::string& status)
{
    Value arguments = Value::object();
    arguments.setMember("todoId", Value::text(todoId));
    arguments.setMember("status", Value::text(status));

    Value function = Value::object();
    function.setMember("name", Value::text("session_todo_update"));
    function.setMember("arguments", Value::text(arguments.serialize()));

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

// A scripted response renaming the session the model executes in. No session
// identity is supplied: the originating session is the default target.
ResponseScript sessionRenameScript(const std::string& callId, const std::string& title)
{
    Value arguments = Value::object();
    arguments.setMember("title", Value::text(title));

    Value function = Value::object();
    function.setMember("name", Value::text("session_rename"));
    function.setMember("arguments", Value::text(arguments.serialize()));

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

// ---------------------------------------------------------------------------
// The assembled fixture: real subsystems over one isolated storage root. The
// Mission Commander, the AgentLoop and the ProviderConnection are admitted
// through the threaded registry and execute on their own independent OS
// threads. Capability executions run on the registered-instance list
// processor as their own existing infrastructure.
// ---------------------------------------------------------------------------

struct CommanderFixture
{
    StateMachineList machines;
    ThreadedRegistry workers;

    // The existing committed-change notification infrastructure: the database
    // scope publishes committed changes through it, and the notification
    // state machine drains them for subscribed consumers. The Mission
    // Commander subscribes to the session's task records through it.
    ChangeDispatcher changeDispatcher;

    std::unordered_map<std::string, std::shared_ptr<OutgoingInferenceQueue>> queues_;
    InferenceProviderRegistry providers;
    CapabilityRegistry capabilities;
    ConfigurationStore configuration;
    SessionReadinessStore sessionReadiness;
    NowTracker nowTracker;
    MissionCommanderRegistry commangerRegistry;

    std::shared_ptr<DatabaseScope> scope;
    std::shared_ptr<SessionStore> store;
    std::shared_ptr<ContextManager> contextManager;

    std::unique_ptr<NativeFilesystemCapability> filesystem;
    std::unique_ptr<NativeSessionCapability> sessionCapability;
    std::unique_ptr<NativeMissionCapability> missionCapability;

    projects::ProjectRegistry projectRegistry;
    projects::WorkspaceResolver workspaceResolver{ &projectRegistry };

    std::string scopeName = "commander-test";
    std::string scratch;
    std::uint64_t observationCounter_ = 0;

    mutable std::mutex notificationMutex_;
    std::vector<Value> notifications_;

    std::function<void(const Value&)> makeNotifier()
    {
        return [this](const Value& content) {
            std::lock_guard<std::mutex> lock(notificationMutex_);
            notifications_.push_back(content);
        };
    }

    std::size_t notifyCount(const std::string& kind) const
    {
        std::lock_guard<std::mutex> lock(notificationMutex_);

        std::size_t count = 0;

        for (const Value& content : notifications_)
        {
            std::string value;

            if (const Value* member = content.member("kind"))
                member->asString(value);

            if (value == kind)
                ++count;
        }

        return count;
    }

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

        scope = std::make_shared<DatabaseScope>(scopeName, path, sqlite::ConnectionSettings(), 64,
                                               &changeDispatcher);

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

        store = std::make_shared<SessionStore>(scope, &changeDispatcher);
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

        // The notification state machine drains committed-change indications
        // for subscribed consumers, exactly as production does.
        machines.create<ChangeNotifier>(changeDispatcher);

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

        if (!capabilities.registerLocal("native-engine", filesystem->declaration(),
                                        filesystem.get(), registrationError))
        {
            std::cout << "  filesystem registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        // The native session capability: the existing TODO operations the model
        // issues are served through it. Its commanger registry is the single
        // published commanger collection; no second registry exists.
        sessionCapability = std::make_unique<NativeSessionCapability>(
            machines, sessionReadiness, scopeName, &nowTracker, contextManager.get(),
            &capabilities, &workers, &providers, &configuration,
            ProviderConnectionSettings(), &workspaceResolver, &projectRegistry,
            &commangerRegistry, makeNotifier());

        if (!capabilities.registerLocal("native-engine", sessionCapability->declaration(),
                                        sessionCapability.get(), registrationError))
        {
            std::cout << "  session capability registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        // The model-facing mission capability: the model's explicit disposition.
        missionCapability = std::make_unique<NativeMissionCapability>(&commangerRegistry);

        if (!capabilities.registerLocal("native-engine", missionCapability->declaration(),
                                        missionCapability.get(), registrationError))
        {
            std::cout << "  mission capability registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        return true;
    }

    // The same assembly over several named fixture servers: each session
    // resolves its own provider entry, so scripted responses never land on
    // another session's connection.
    bool assembleMulti(const std::vector<std::pair<std::string, std::uint16_t>>& entries,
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

        auto providerConfiguration = fixtureProvidersMulti(entries);

        if (providerConfiguration == nullptr)
        {
            std::cout << "  the fixture provider configuration could not be built\n";
            return false;
        }

        configuration.publishProviders(providerConfiguration);
        configuration.publishSuccess();

        // The notification state machine drains committed-change indications
        // for subscribed consumers, exactly as production does.
        machines.create<ChangeNotifier>(changeDispatcher);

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

        if (!capabilities.registerLocal("native-engine", filesystem->declaration(),
                                        filesystem.get(), registrationError))
        {
            std::cout << "  filesystem registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        sessionCapability = std::make_unique<NativeSessionCapability>(
            machines, sessionReadiness, scopeName, &nowTracker, contextManager.get(),
            &capabilities, &workers, &providers, &configuration,
            ProviderConnectionSettings(), &workspaceResolver, &projectRegistry,
            &commangerRegistry, makeNotifier());

        if (!capabilities.registerLocal("native-engine", sessionCapability->declaration(),
                                        sessionCapability.get(), registrationError))
        {
            std::cout << "  session capability registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        missionCapability = std::make_unique<NativeMissionCapability>(&commangerRegistry);

        if (!capabilities.registerLocal("native-engine", missionCapability->declaration(),
                                        missionCapability.get(), registrationError))
        {
            std::cout << "  mission capability registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        return true;
    }

    std::shared_ptr<AgentLoop> makeLoop(const std::string& sessionId)
    {
        AgentLoopSettings settings;
        settings.pollingInterval = std::chrono::milliseconds(20);
        settings.observationTimeout = std::chrono::milliseconds(15000);

        auto loop = std::make_shared<AgentLoop>(workers, settings, sessionId, store, &capabilities,
                                               queueFor(sessionId), &nowTracker, contextManager.get(),
                                               &workspaceResolver);

        workers.registerThread("agent-loop-" + sessionId, loop);

        return loop;
    }

    std::shared_ptr<ProviderConnection> makeConnection(const std::string& sessionId)
    {
        ProviderConnectionSettings settings;
        settings.pollInterval = std::chrono::milliseconds(20);
        settings.idleTimeout = std::chrono::milliseconds(5000);
        settings.totalTimeout = std::chrono::milliseconds(30000);

        auto connection = std::make_shared<ProviderConnection>(settings, sessionId, queueFor(sessionId),
                                           providers, &configuration, &capabilities, store,
                                           &nowTracker);

        workers.registerThread("provider-connection-" + sessionId, connection);

        return connection;
    }

    std::shared_ptr<MissionCommander> makeCommander(const std::string& sessionId,
                                                    const std::shared_ptr<AgentLoop>& loop)
    {
        MissionCommanderSettings settings;
        settings.observationInterval = std::chrono::milliseconds(20);

        auto commander = std::make_shared<MissionCommander>(
            sessionId, store, settings, loop, queueFor(sessionId), &nowTracker,
            &changeDispatcher, makeNotifier());

        workers.registerThread("mission-commander-" + sessionId, commander);
        commangerRegistry.publish(sessionId, commander);

        return commander;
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

    std::size_t countRecords(const std::string& sessionId, const std::string& kind)
    {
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

            machines.processOnce();
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }

        return countRecords(sessionId, kind) >= expected;
    }

    std::vector<SessionRecord> recordsOf(const std::string& sessionId, const std::string& kind)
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

    std::vector<TodoRecord> todosOf(const std::string& sessionId)
    {
        const std::string owner = "test-todos-" + std::to_string(++observationCounter_);
        auto submitted = store->listTodos(sessionId, owner);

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

        return submitted.outcome->todos;
    }

    std::string titleOf(const std::string& sessionId)
    {
        const std::string owner = "test-title-" + std::to_string(++observationCounter_);
        auto submitted = store->getSession(sessionId, owner);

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
            return std::string();

        return submitted.outcome->session.title;
    }

    std::size_t sessionCount()
    {
        const std::string owner = "test-count-sessions-" + std::to_string(++observationCounter_);
        auto submitted = store->listSessions(owner);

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

        return submitted.outcome->sessions.size();
    }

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
};

// Shutdown protocol: request shutdown of the registered instances, let their
// own shutdown states execute, join their terminated execution threads and
// retire them safely.
void shutDown(CommanderFixture& fixture)
{
    fixture.workers.requestShutdown();
    fixture.workers.joinAndRetire();
}

}

// ---------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------

// The Mission 13.1 reproduction: the model requests and consumes tool results,
// then returns a successful terminal response without tool calls while
// outstanding mission work remains. The Mission Commander establishes a
// continuation obligation and resumes progression without an operator message.
void checkPrematureTermination()
{
    std::cout << "commander-premature-termination\n";

    const std::string root = scratchRoot("premature-termination");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/note.txt";
    const std::string content = "hello from the agent";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"" + content + "\\\"}";
    const std::string statArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\"}";

    server.pushScript(toolCallScript("call-write-1", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("The file was written successfully."));
    server.pushScript(toolCallScript("call-stat-1", "filesystem_stat", statArguments));
    server.pushScript(dispositionScript("call-done-1", "complete"));
    server.pushScript(finalTextScript("Mission complete."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-repro";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander != nullptr, "the mission commander was admitted for independent execution");

    // The operator's Auto-continue setting: owned by the session, persisted.
    require(commander->setAutoContinue(true), "auto-continue was enabled and persisted");

    require(loop->submitUserMessage("Write the note and verify it.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 5 &&
                   fixture.deliveredCount(sessionId) >= 5 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT &&
                   commander->status().missionComplete;
        }, 60000);

    require(reachedEnd, "the cycle completed: terminal response, continuation obligation, resumed work, explicit completion");
    if (!reachedEnd)
    {
        const CommanderStatus diagnostic = commander->status();
        std::cout << "  DIAG: connections=" << server.connectionsHandled()
                  << " delivered=" << fixture.deliveredCount(sessionId)
                  << " termination=" << diagnostic.lastTerminationCondition
                  << " disposition=" << diagnostic.lastDisposition
                  << " decision=" << diagnostic.lastDecision
                  << " refusal=" << diagnostic.refusalReason
                  << " attempts=" << diagnostic.unsuccessfulAttempts
                  << " outstanding=" << diagnostic.outstandingObligationId
                  << " missionComplete=" << diagnostic.missionComplete << '\n';

        for (const CommanderRecord& record : diagnostic.records)
            std::cout << "  DIAG-REC: decision=" << record.decision
                      << " provenance=" << record.provenance
                      << " reason=" << record.reason
                      << " obligation=" << record.obligationId << '\n';

        for (const SessionRecord& obligation : fixture.recordsOf(sessionId, recordMissionInstruction))
            std::cout << "  DIAG-OBL: id=" << obligation.id << " seq=" << obligation.seq
                      << " role=" << obligation.role << " payload=" << obligation.payload << '\n';
        for (const SessionRecord& invocation : fixture.recordsOf(sessionId, recordToolInvocation))
            std::cout << "  DIAG-INV: id=" << invocation.id << " seq=" << invocation.seq
                      << " requestId=" << invocation.requestId << " payload=" << invocation.payload << '\n';

        for (const SessionRecord& result : fixture.recordsOf(sessionId, recordToolResult))
            std::cout << "  DIAG-RES: id=" << result.id << " seq=" << result.seq
                      << " parentId=" << result.parentId << " content=" << result.content << '\n';
    }

    // The continuation obligation was committed exactly once, as a supervisor
    // record distinguishable from genuine operator messages.
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "exactly one continuation obligation was committed, none duplicated");

    const std::vector<SessionRecord> obligations = fixture.recordsOf(sessionId, recordMissionInstruction);

    if (!obligations.empty())
    {
        require(obligations.front().role == supervisorRole,
                "the obligation carries the supervisor role, never user authorship");
        require(obligations.front().id.rfind(obligationPrefix, 0) == 0,
                "the obligation identity carries the commander prefix");
        require(obligations.front().payload.find("\"provenance\":\"automatic\"") != std::string::npos,
                "the obligation payload records automatic provenance");
    }

    // Progression resumed without an operator message: the obligation-driven
    // request carried the supervisor record, and the work continued.
    require(fixture.countRecords(sessionId, recordToolInvocation) == 3,
            "the resumed work executed through tool invocations (write, stat, disposition), none duplicated");
    require(std::filesystem::exists(path), "the write produced a real file");

    // No duplicate delivery and no inference churn.
    require(fixture.submittedCount(sessionId) == fixture.deliveredCount(sessionId),
            "no inference request was queued or delivered twice");

    // Duplicate notifications: exactly one establishment notification.
    require(fixture.notifyCount("continuation-established") == 1,
            "exactly one continuation-established notification was published");

    const CommanderStatus status = commander->status();

    require(status.autoContinue, "auto-continue stands enabled for the session");
    require(status.missionComplete, "the explicit mission completion was interpreted");
    require(status.unsuccessfulAttempts == 0,
            "demonstrated progress kept the non-progress counter at zero");
    require(status.outstandingObligationId.empty(),
            "the obligation settled; none stands outstanding");

    shutDown(fixture);
    cleanup(root);
}

// Explicit self-continuation: the model requests continuation through its
// disposition; the obligation is fulfilled through the ordinary delivery path.
void checkSelfContinuation()
{
    std::cout << "commander-self-continuation\n";

    const std::string root = scratchRoot("self-continuation");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(dispositionScript("call-continue-1", "continue"));
    server.pushScript(finalTextScript("Continued and finished."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-self";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    // Mission 21: Auto-continue is enabled by default for new sessions; this
    // check persists the disabled preference explicitly so it isolates
    // model-requested continuation.
    require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

    require(loop->submitUserMessage("Continue the work and confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   fixture.deliveredCount(sessionId) >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedEnd, "the self-continuation cycle completed through the ordinary delivery path");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "no supervisor obligation was duplicated for a model-requested continuation");

    const CommanderStatus status = commander->status();

    require(status.lastDisposition == dispositionContinue,
            "the model's explicit continuation disposition was interpreted");
    require(status.lastDecision.find("ordinary delivery path") != std::string::npos,
            "the continuation was fulfilled through the ordinary delivery path");
    const bool refusalObserved = fixture.drive(
        [&]
        {
            return commander->status().refusalReason.find("auto-continue is disabled") != std::string::npos;
        }, 20000);
    require(refusalObserved,
            "the terminal response was not automatically continued while auto-continue is disabled");

    shutDown(fixture);
    cleanup(root);
}

// Explicit mission completion: automatic continuation is never established
// afterwards.
void checkMissionComplete()
{
    std::cout << "commander-mission-complete\n";

    const std::string root = scratchRoot("mission-complete");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(dispositionScript("call-complete-1", "complete"));
    server.pushScript(finalTextScript("Done."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-complete";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander->setAutoContinue(true), "auto-continue was enabled");

    require(loop->submitUserMessage("Finish the mission.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT &&
                   commander->status().missionComplete;
        }, 60000);

    require(reachedEnd, "the completion disposition was interpreted");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "no continuation obligation was established after explicit completion");

    const CommanderStatus status = commander->status();

    require(status.missionComplete, "the mission is explicitly complete");
    const bool refusalObserved = fixture.drive(
        [&]
        {
            return commander->status().refusalReason.find("explicitly complete") != std::string::npos;
        }, 20000);
    require(refusalObserved,
            "the terminal response was refused continuation with the completion reason");

    shutDown(fixture);
    cleanup(root);
}

// Awaiting operator input: automatic continuation is withheld until the
// operator responds; the operator's direction resumes progression.
void checkAwaitOperator()
{
    std::cout << "commander-await-operator\n";

    const std::string root = scratchRoot("await-operator");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(dispositionScript("call-await-1", "await_operator"));
    server.pushScript(finalTextScript("Awaiting operator input."));
    server.pushScript(finalTextScript("Verified."));
    server.pushScript(dispositionScript("call-done-2", "complete"));
    server.pushScript(finalTextScript("Done."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-await";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander->setAutoContinue(true), "auto-continue was enabled");

    require(loop->submitUserMessage("Begin, then wait for my input.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    // The awaiting-operator state withholds automatic continuation.
    const bool awaited = fixture.drive(
        [&]
        {
            return commander->status().awaitingOperator &&
                   commander->status().refusalReason.find("operator input") != std::string::npos;
        }, 30000);

    require(awaited, "the explicit await-operator disposition withheld automatic continuation");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "no continuation obligation was established while awaiting operator input");

    // The operator's direction resumes progression; the mission then completes.
    require(loop->submitUserMessage("Proceed with the verification.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 5 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT &&
                   commander->status().missionComplete;
        }, 60000);

    require(reachedEnd, "progression resumed after the operator responded");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "one continuation obligation was established after the operator responded");

    const CommanderStatus status = commander->status();

    require(!status.awaitingOperator, "the operator's direction ended awaiting-operator state");
    require(status.missionComplete, "the mission completed explicitly");

    shutDown(fixture);
    cleanup(root);
}

// Auto-continue disabled: an otherwise terminal response is never continued
// unattended; ordinary tool execution and result delivery are untouched.
void checkAutoContinueDisabled()
{
    std::cout << "commander-auto-continue-disabled\n";

    const std::string root = scratchRoot("auto-continue-disabled");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/disabled.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"cycle\\\"}";

    server.pushScript(toolCallScript("call-w", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("Written."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-disabled";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    // Mission 21: Auto-continue is enabled by default for new sessions; this
    // check asserts the disabled preference explicitly.
    require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

    require(loop->submitUserMessage("Write the file and confirm.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 2 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedEnd, "the ordinary tool cycle completed");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "no unattended continuation obligation was established while auto-continue is disabled");
    require(std::filesystem::exists(path), "ordinary tool execution was untouched");

    const CommanderStatus status = commander->status();

    require(!status.autoContinue, "the setting stays disabled for this session");
    const bool refusalObserved = fixture.drive(
        [&]
        {
            return commander->status().refusalReason.find("auto-continue is disabled") != std::string::npos;
        }, 20000);
    require(refusalObserved, "the refusal reason is reported");

    shutDown(fixture);
    cleanup(root);
}

// Operator pause: establishment is deferred while paused and honoured on
// resume. Operator stop: establishment is refused.
void checkOperatorPauseStop()
{
    std::cout << "commander-operator-continue-pause\n";

    const std::string root = scratchRoot("operator-pause");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Continued."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-pause";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(fixture.drive([&] { return loop->initialScanComplete(); }, 10000),
            "the loop completed its initial authoritative scan");

    loop->pause();

    // An explicit operator continuation request while paused is deferred, not
    // delivered around the operator's pause.
    commander->requestOperatorContinuation();

    require(fixture.drive([] { return false; }, 500) || true, "a bounded wait while paused");
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "the continuation obligation was deferred while the operator paused");

    loop->resume();

    const bool established = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordMissionInstruction) >= 1 &&
                   server.connectionsHandled() >= 1;
        }, 30000);

    require(established, "the continuation obligation was established and delivered on resume");

    // Operator stop: the obligation is never established around a stop.
    std::cout << "commander-operator-continue-stop\n";

    loop->stop();

    commander->requestOperatorContinuation();

    require(fixture.drive([] { return false; }, 500) || true, "a bounded wait after stop");

    // The stop refusal is read from the durable diagnostic records: the
    // summary refusal field may be superseded by a later observation, and
    // the records keep every decision truthfully.
    const bool stopRefusalObserved = fixture.drive(
        [&]
        {
            for (const CommanderRecord& record : commander->status().records)
                if (record.reason.find("the agent loop is stopped") != std::string::npos)
                    return true;
            return false;
        }, 20000);
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "no obligation was established after the operator stopped");
    require(stopRefusalObserved, "the stop refusal is reported with its reason");
    if (!stopRefusalObserved)
    {
        const CommanderStatus diagnostic = commander->status();
        std::cout << "  DIAG: state=" << commander->describeState(commander->currentState())
                  << " refusal=" << diagnostic.refusalReason
                  << " attempts=" << diagnostic.unsuccessfulAttempts
                  << " outstanding=" << diagnostic.outstandingObligationId
                  << " termination=" << diagnostic.lastTerminationCondition << '\n';

        for (const CommanderRecord& record : diagnostic.records)
            std::cout << "  DIAG-REC: decision=" << record.decision
                      << " provenance=" << record.provenance
                      << " reason=" << record.reason << '\n';
    }

    shutDown(fixture);
    cleanup(root);
}

// Outstanding inference requests gate establishment: the obligation is
// established only once the outstanding request settles.
void checkOutstandingRequest()
{
    std::cout << "commander-outstanding-request\n";

    const std::string root = scratchRoot("outstanding-request");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(finalTextScript("Settled."));
    server.pushScript(finalTextScript("Continued."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-outstanding";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    // No provider connection yet: the operator's direction remains an
    // outstanding inference request.
    require(loop->submitUserMessage("Proceed.", "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    require(fixture.drive([&] { return fixture.submittedCount(sessionId) >= 1; }, 10000),
            "the operator direction was arranged as an outstanding request");

    commander->requestOperatorContinuation();

    require(fixture.drive([] { return false; }, 500) || true, "a bounded wait while the request is outstanding");
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "no simultaneous continuation obligation was established for the outstanding request");

    // The connection settles the outstanding request; the deferred operator
    // request is then established through the authoritative boundary.
    fixture.makeConnection(sessionId);

    const bool established = fixture.drive(
        [&]
        {
            return fixture.countRecords(sessionId, recordMissionInstruction) >= 1 &&
                   server.connectionsHandled() >= 2;
        }, 30000);

    require(established, "the continuation obligation was established after the outstanding request settled");

    shutDown(fixture);
    cleanup(root);
}

// Repeated premature termination: bounded suspension when no demonstrated
// progress occurs. Automatic continuation never continues indefinitely.
void checkRepeatedTermination()
{
    std::cout << "commander-repeated-termination\n";

    const std::string root = scratchRoot("repeated-termination");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/repeat.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"cycle\\\"}";

    server.pushScript(toolCallScript("call-w", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("First terminal response."));
    server.pushScript(finalTextScript("Second terminal response."));
    server.pushScript(finalTextScript("Third terminal response."));
    server.pushScript(finalTextScript("Fourth terminal response."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-repeat";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander->setAutoContinue(true), "auto-continue was enabled");

    require(loop->submitUserMessage("Work through the mission.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool suspended = fixture.drive(
        [&]
        {
            return !commander->status().suspensionReason.empty() &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(suspended, "automatic continuation suspended at the configured safety bound");

    const CommanderStatus status = commander->status();

    require(status.unsuccessfulAttempts == 3,
            "three consecutive unsuccessful continuation attempts were counted");
    require(status.suspensionReason.find("safety bound") != std::string::npos,
            "the suspension reason is clear and diagnostic");
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 3,
            "exactly three obligations were attempted; continuation never ran indefinitely");
    require(server.connectionsHandled() == 5,
            "no further inference churn occurred after suspension");

    shutDown(fixture);
    cleanup(root);
}

// Two sessions: independent settings and independent decisions. Each session
// resolves its own fixture server and provider entry, so scripted responses
// never land on another session's connection.
void checkTwoSessions()
{
    std::cout << "commander-two-sessions\n";

    const std::string root = scratchRoot("two-sessions");
    cleanup(root);

    FixtureHttpServer serverA;
    FixtureHttpServer serverB;
    std::string message;

    require(serverA.start(message), "fixture server A started");
    require(serverB.start(message), "fixture server B started");

    if (!serverA.start(message) || !serverB.start(message))
        return;

    const std::string pathA = root + "/session-a.txt";
    const std::string pathB = root + "/session-b.txt";

    const std::string writeArgumentsA =
        std::string("{\\\"path\\\":\\\"") + pathA + "\\\",\\\"content\\\":\\\"a\\\"}";
    const std::string writeArgumentsB =
        std::string("{\\\"path\\\":\\\"") + pathB + "\\\",\\\"content\\\":\\\"b\\\"}";

    // Session A continues through three obligations and suspends; session B
    // never continues. Each server serves only its own session's scripts.
    serverA.pushScript(toolCallScript("call-a-w", "filesystem_write", writeArgumentsA));
    serverA.pushScript(finalTextScript("A terminal 1."));
    serverA.pushScript(finalTextScript("A terminal 2."));
    serverA.pushScript(finalTextScript("A terminal 3."));
    serverA.pushScript(finalTextScript("A terminal 4."));

    serverB.pushScript(toolCallScript("call-b-w", "filesystem_write", writeArgumentsB));
    serverB.pushScript(finalTextScript("B terminal 1."));

    CommanderFixture fixture;

    require(fixture.assembleMulti({ { "intent-a", serverA.port() }, { "intent-b", serverB.port() } }, root),
            "the fixture engine assembled over two fixture servers");

    const std::string sessionIdA = "m13-2-a";
    const std::string sessionIdB = "m13-2-b";

    require(fixture.createSession(sessionIdA), "session A was created");
    require(fixture.createSession(sessionIdB), "session B was created");

    fixture.makeConnection(sessionIdA);
    fixture.makeConnection(sessionIdB);

    std::shared_ptr<AgentLoop> loopA = fixture.makeLoop(sessionIdA);
    std::shared_ptr<MissionCommander> commanderA = fixture.makeCommander(sessionIdA, loopA);

    std::shared_ptr<AgentLoop> loopB = fixture.makeLoop(sessionIdB);
    std::shared_ptr<MissionCommander> commanderB = fixture.makeCommander(sessionIdB, loopB);

    require(commanderA->setAutoContinue(true), "session A auto-continue was enabled");
    require(commanderB->setAutoContinue(false), "session B's auto-continue setting was persisted as disabled");

    require(loopA->submitUserMessage("A: work through the mission.",
                                     "intent-a", "fixture-model"),
            "session A's direction was submitted");
    require(loopB->submitUserMessage("B: work through the mission.",
                                     "intent-b", "fixture-model"),
            "session B's direction was submitted");

    const bool settled = fixture.drive(
        [&]
        {
            return !commanderA->status().suspensionReason.empty() &&
                   commanderB->status().refusalReason.find("auto-continue is disabled")
                       != std::string::npos &&
                   static_cast<StateValue>(loopA->currentState()) == loop::WAIT &&
                   static_cast<StateValue>(loopB->currentState()) == loop::WAIT;
        }, 60000);

    require(settled, "both sessions settled independently");

    require(commanderA->status().autoContinue, "session A's setting is independent and enabled");
    require(!commanderB->status().autoContinue, "session B's setting is independent and disabled");
    require(fixture.countRecords(sessionIdA, recordMissionInstruction) == 3,
            "session A established exactly three obligations");
    require(fixture.countRecords(sessionIdB, recordMissionInstruction) == 0,
            "session B established no obligation");
    require(serverA.connectionsHandled() == 5,
            "session A served exactly five responses; no churn beyond the bound");
    require(serverB.connectionsHandled() == 2,
            "session B served exactly two responses; it never continued");

    shutDown(fixture);
    cleanup(root);
}

// Restart and reconnection: the persisted setting survives the restart and
// progression resumes without an operator message.
void checkRestartRecovery()
{
    std::cout << "commander-restart-recovery\n";

    const std::string root = scratchRoot("restart-recovery");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string path = root + "/restart.txt";

    const std::string writeArguments =
        std::string("{\\\"path\\\":\\\"") + path + "\\\",\\\"content\\\":\\\"restart\\\"}";

    // Phase one: the mission settles terminally with work outstanding.
    server.pushScript(toolCallScript("call-w", "filesystem_write", writeArguments));
    server.pushScript(finalTextScript("Phase one settled."));

    {
        CommanderFixture fixture;

        require(fixture.assemble(server, root), "the first fixture engine assembled");

        const std::string sessionId = "m13-2-restart";

        require(fixture.createSession(sessionId), "the session was created");

        fixture.makeConnection(sessionId);

        std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
        std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

        // Mission 21: Auto-continue is enabled by default for new sessions, so
        // phase one persists the disabled preference explicitly to keep its
        // original semantics: the mission settles terminally with work
        // outstanding and no obligation is established. The setting is then
        // enabled and persisted, and its persistence completion is observed
        // before the engine is torn down.
        require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

        require(loop->submitUserMessage("Write the note and verify it.",
                                        "fixture-intent", "fixture-model"),
                "the operator direction was submitted");

        const bool phaseOneSettled = fixture.drive(
            [&]
            {
                return server.connectionsHandled() >= 2 &&
                       static_cast<StateValue>(loop->currentState()) == loop::WAIT;
            }, 30000);

        require(phaseOneSettled, "the first phase settled terminally");

        require(commander->setAutoContinue(true), "auto-continue was enabled and persisted");

        require(fixture.drive(
            [&]
            {
                return commander->status().autoContinuePersisted;
            }, 10000),
            "the setting persistence was observed");

        shutDown(fixture);
    }

    // Phase two: a fresh engine instance over the same durable storage.
    server.pushScript(finalTextScript("Resumed after restart."));

    {
        CommanderFixture fixture;

        require(fixture.assemble(server, root), "the second fixture engine assembled over the same storage");

        const std::string sessionId = "m13-2-restart";

        require(fixture.createSession(sessionId), "the session was recovered idempotently");

        fixture.makeConnection(sessionId);

        std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
        std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

        // The persisted setting is observed on the commanger's own opportunity.
        // Phase one ends by enabling and persisting Auto-continue, so the
        // persisted value is "true": it survives the restart over Mission 21's
        // enabled default, and the outstanding work is continued.
        const bool settingObserved = fixture.drive(
            [&]
            {
                return commander->autoContinue();
            }, 20000);

        require(settingObserved, "the persisted auto-continue setting survived the restart");

        if (!settingObserved)
        {
            const CommanderStatus diagnostic = commander->status();
            std::cout << "  DIAG-P2: connections=" << server.connectionsHandled()
                      << " autoContinue=" << diagnostic.autoContinue
                      << " decision=" << diagnostic.lastDecision
                      << " refusal=" << diagnostic.refusalReason << '\n';
        }

        // Progression resumes without an operator message: the outstanding
        // mission work is continued through the authoritative boundary.
        const bool resumed = fixture.drive(
            [&]
            {
                return fixture.countRecords(sessionId, recordMissionInstruction) >= 1 &&
                       server.connectionsHandled() >= 3;
            }, 30000);

        require(resumed, "progression resumed after restart without an operator message");

        require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
                "exactly one continuation obligation was committed after the restart");

        shutDown(fixture);
    }

    cleanup(root);
}

// Task observation through the existing authoritative infrastructure: the
// model creates a task, transitions it to in-progress and completes it; the
// Mission Commander observes those changes. Arbitrary task mutations alone
// are never demonstrated mission progress.
void checkTaskObservation()
{
    std::cout << "commander-task-observation\n";

    const std::string root = scratchRoot("task-observation");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.pushScript(todoAddScript("call-t1", "task-1", "Implement the feature"));
    server.pushScript(todoUpdateScript("call-t2", "task-1", "in_progress"));
    server.pushScript(todoUpdateScript("call-t3", "task-1", "completed"));
    server.pushScript(finalTextScript("Task lifecycle complete."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-tasks";

    require(fixture.createSession(sessionId), "the session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(loop->submitUserMessage("Track the work as a task and complete it.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 4 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedEnd, "the model-issued task lifecycle completed through the existing capabilities");

    // The model-issued operations are correctly persisted in the session.
    const std::vector<TodoRecord> todos = fixture.todosOf(sessionId);

    require(todos.size() == 1, "exactly one task was persisted in the selected session");
    if (todos.size() != 1)
    {
        for (const SessionRecord& result : fixture.recordsOf(sessionId, recordToolResult))
            std::cout << "  DIAG-RES: id=" << result.id << " content=" << result.content << '\n';

        for (const SessionRecord& invocation : fixture.recordsOf(sessionId, recordToolInvocation))
            std::cout << "  DIAG-INV: id=" << invocation.id << " payload=" << invocation.payload << '\n';
    }

    if (!todos.empty())
        require(todos.front().status == "completed",
                "the task transitioned to completed in the authoritative records");

    require(fixture.countRecords(sessionId, recordToolResult) == 3,
            "the three model-issued task operations committed their results");

    // The Mission Commander observes the transitions through the existing
    // committed-change notification infrastructure.
    const bool observed = fixture.drive(
        [&]
        {
            const CommanderStatus status = commander->status();
            return status.outstandingTaskCount == 0 &&
                   status.lastTaskTransition.find("completed") != std::string::npos;
        }, 30000);

    require(observed, "the Mission Commander observed the task transitions");

    bool transitionRecorded = false;

    for (const CommanderRecord& record : commander->status().records)
        if (record.decision == "task transition observed")
            transitionRecorded = true;

    require(transitionRecorded, "the task transitions were recorded as commander diagnostics");

    // Arbitrary task mutations alone are not continuation progress: no
    // obligation was established (auto-continue is disabled here).
    require(fixture.countRecords(sessionId, recordMissionInstruction) == 0,
            "task mutations alone established no continuation obligation");

    shutDown(fixture);
    cleanup(root);
}

// The disposition contract: an invalid disposition is refused, a valid one is
// accepted, and an unestablished commanger is reported as absence.
void checkDispositionValidation()
{
    std::cout << "commander-disposition-validation\n";

    const std::string root = scratchRoot("disposition-validation");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-2-validation";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander != nullptr, "the mission commander was established");

    // An invalid disposition is refused with its real reason.
    {
        InvocationRequest request;
        request.operation = dispositionOperation;
        request.sessionId = sessionId;

        Value arguments = Value::object();
        arguments.setMember("disposition", Value::text("bogus"));
        request.arguments = std::move(arguments);

        InvocationOutcome outcome;
        ProtocolError error;

        const bool invoked = fixture.capabilities.invoke(request, outcome, error);

        require(!invoked && !outcome.succeeded &&
                    error.failure == ProtocolFailure::InvalidArgument,
                "an invalid disposition is refused, never accommodated");
    }

    // A valid disposition is accepted and echoed.
    {
        InvocationRequest request;
        request.operation = dispositionOperation;
        request.sessionId = sessionId;

        Value arguments = Value::object();
        arguments.setMember("disposition", Value::text(dispositionComplete));
        arguments.setMember("reason", Value::text("all work finished"));
        request.arguments = std::move(arguments);

        InvocationOutcome outcome;
        ProtocolError error;

        const bool invoked = fixture.capabilities.invoke(request, outcome, error);

        require(invoked && outcome.succeeded, "a valid disposition is accepted");

        std::string disposition;

        if (const Value* member = outcome.result.member("disposition"))
            member->asString(disposition);

        require(disposition == dispositionComplete,
                "the accepted disposition is echoed exactly as given");
    }

    // An unestablished commanger is reported as absence, never invented.
    {
        InvocationRequest request;
        request.operation = dispositionOperation;
        request.sessionId = "m13-2-no-such-session";

        Value arguments = Value::object();
        arguments.setMember("disposition", Value::text(dispositionContinue));
        request.arguments = std::move(arguments);

        InvocationOutcome outcome;
        ProtocolError error;

        const bool invoked = fixture.capabilities.invoke(request, outcome, error);

        require(!invoked && !outcome.succeeded &&
                    error.failure == ProtocolFailure::NotFound,
                "an unestablished commanger is reported as absence");
    }

    require(fixture.missionCapability->refusedInvocationCount() == 2,
            "refusals are accounted truthfully");

    shutDown(fixture);
    cleanup(root);
}

// Mission 13.3 regression: a model-facing agent-loop exercise. The model renames
// its current session, creates and completes a TODO and states its mission
// disposition — all through the existing capabilities, all without supplying a
// session identifier and without creating another session. Every session-scoped
// operation defaults to the originating session through the serving tool
// worker's authoritative request identity; the Mission Commander of that session
// observes the TODO transitions.
void checkOriginSessionCycle()
{
    std::cout << "commander-origin-session-cycle\n";

    const std::string root = scratchRoot("origin-session-cycle");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // The model's scripted cycle: rename the current session, create a TODO,
    // complete it, state the mission disposition, then a terminal response.
    // None of the operations carries a session identifier.
    server.pushScript(sessionRenameScript("call-rename-1", "Mission 13.3 origin session"));
    server.pushScript(todoAddScript("call-t1", "task-1", "Implement the feature"));
    server.pushScript(todoUpdateScript("call-t2", "task-1", "completed"));
    server.pushScript(dispositionScript("call-done-1", "complete"));
    server.pushScript(finalTextScript("Mission complete."));

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m13-3-origin";

    require(fixture.createSession(sessionId), "the originating session was created");

    fixture.makeConnection(sessionId);

    std::shared_ptr<AgentLoop> loop = fixture.makeLoop(sessionId);
    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, loop);

    require(commander != nullptr,
            "the mission commander of the originating session was established");

    require(loop->submitUserMessage("Name the session, track the work as a task and complete it.",
                                    "fixture-intent", "fixture-model"),
            "the operator direction was submitted");

    const bool reachedEnd = fixture.drive(
        [&]
        {
            return server.connectionsHandled() >= 5 &&
                   fixture.deliveredCount(sessionId) >= 5 &&
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT &&
                   commander->status().missionComplete;
        }, 60000);

    require(reachedEnd, "the model-facing cycle completed without creating another session");

    if (!reachedEnd)
    {
        const CommanderStatus diagnostic = commander->status();
        std::cout << "  DIAG: connections=" << server.connectionsHandled()
                  << " delivered=" << fixture.deliveredCount(sessionId)
                  << " termination=" << diagnostic.lastTerminationCondition
                  << " disposition=" << diagnostic.lastDisposition
                  << " decision=" << diagnostic.lastDecision
                  << " refusal=" << diagnostic.refusalReason
                  << " missionComplete=" << diagnostic.missionComplete << '\n';

        for (const SessionRecord& result : fixture.recordsOf(sessionId, recordToolResult))
            std::cout << "  DIAG-RES: id=" << result.id << " content=" << result.content << '\n';
    }

    // The rename changed the title of the originating session itself.
    require(fixture.titleOf(sessionId) == "Mission 13.3 origin session",
            "the model renamed its current session through the existing capability");

    // The TODO belongs to the originating session and reached completed.
    const std::vector<TodoRecord> todos = fixture.todosOf(sessionId);

    require(todos.size() == 1, "exactly one task was persisted in the originating session");

    if (!todos.empty())
        require(todos.front().status == "completed",
                "the task transitioned to completed in the authoritative records");

    // No separate session was created: the engine holds only the originating one.
    require(fixture.sessionCount() == 1,
            "the model did not create another session; the engine holds only the originating one");

    // The mission disposition was stated and interpreted by this session's commander.
    const CommanderStatus status = commander->status();

    require(status.lastDisposition == dispositionComplete,
            "the model communicated its mission disposition without another session");
    require(status.missionComplete, "the mission completion disposition was interpreted");

    // The Mission Commander of the originating session observed the TODO
    // transitions through the existing committed-change infrastructure.
    const bool observed = fixture.drive(
        [&]
        {
            const CommanderStatus observed = commander->status();
            return observed.outstandingTaskCount == 0 &&
                   observed.lastTaskTransition.find("completed") != std::string::npos;
        }, 30000);

    require(observed, "the Mission Commander of the correct session observed the task transitions");

    // The four model-issued operations committed their results in this session.
    require(fixture.countRecords(sessionId, recordToolResult) == 4,
            "the rename, task creation, task completion and disposition committed their results");

    shutDown(fixture);
    cleanup(root);
}

// Mission 15: the corrective repetition intervention at the commander level.
// The occurrence is recorded, published, and a supervisor-authored corrective
// mission instruction is committed through the existing instruction delivery
// mechanism. Duplicate notifications are coalesced so a single intervention
// never generates multiple corrective instructions; the intervention is
// independent of the Auto-continue setting and establishes no continuation
// obligation, no suspension and no separate inference request.
void checkRepetitionCorrective()
{
    std::cout << "commander-repetition-corrective\n";

    const std::string root = scratchRoot("repetition-corrective");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m15-repetition-corrective";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, nullptr);

    require(commander != nullptr, "the mission commander was admitted for independent execution");

    // Mission 21: Auto-continue is now enabled by default for new sessions;
    // this check persists the disabled preference explicitly so the
    // intervention is still asserted independent of the setting.
    require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");
    require(!commander->autoContinue(), "the persisted disabled preference is respected");

    const std::string reason =
        "the same tool call was performed three times within the repetition lookback window and the output has not changed";

    auto occurrenceFor = [&sessionId, &reason](const std::string& invocationId,
                                               const std::vector<std::string>& precedingIds,
                                               std::int64_t occurredAtMs)
    {
        Value occurrence = Value::object();
        occurrence.setMember("sessionId", Value::text(sessionId));
        occurrence.setMember("invocationId", Value::text(invocationId));
        occurrence.setMember("operation", Value::text("filesystem_read"));
        occurrence.setMember("capability", Value::text("filesystem"));
        occurrence.setMember("repetitionCount", Value::integer(3));

        Value preceding = Value::array(std::vector<Value>());
        for (const std::string& id : precedingIds)
            preceding.push(Value::text(id));

        occurrence.setMember("precedingInvocationIds", std::move(preceding));
        occurrence.setMember("reason", Value::text(reason));
        occurrence.setMember("occurredAtMs", Value::integer(occurredAtMs));

        return occurrence;
    };

    // The first intervention occurrence: a corrective supervisor instruction
    // is committed through the existing instruction delivery mechanism.
    commander->observeRepetitionIntervention(
        occurrenceFor("inv-a4", { "inv-a1", "inv-a2", "inv-a3" }, 1000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 1, 10000),
            "the corrective supervisor instruction was committed for the intervention");

    const std::vector<SessionRecord> instructions = fixture.recordsOf(sessionId, recordMissionInstruction);

    require(instructions.size() == 1, "exactly one corrective instruction was committed, none duplicated");

    if (instructions.size() == 1)
    {
        require(instructions.front().role == supervisorRole,
                "the corrective instruction carries the supervisor role, never user authorship");
        require(instructions.front().id.rfind(obligationPrefix, 0) == 0,
                "the corrective instruction identity carries the commander prefix");
        require(instructions.front().content == repetitionCorrectiveInstruction,
                "the corrective instruction states the supervisor-authored corrective text");
        require(instructions.front().payload.find("\"provenance\":\"repetition-intervention\"") != std::string::npos,
                "the corrective instruction payload records the repetition-intervention provenance");
    }

    // Duplicate notifications of the same intervention: the occurrence is
    // recorded and published, but no second corrective instruction is
    // generated — even when the duplicate carries a different timestamp or a
    // different intercepted invocation identity for the same evidence.
    commander->observeRepetitionIntervention(
        occurrenceFor("inv-a4", { "inv-a1", "inv-a2", "inv-a3" }, 2000));
    commander->observeRepetitionIntervention(
        occurrenceFor("inv-a5", { "inv-a1", "inv-a2", "inv-a3" }, 3000));

    require(fixture.drive([] { return false; }, 500) || true, "a bounded wait for the duplicate notifications");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "the duplicate notifications generated no second corrective instruction");

    // A different intervention (different evidence identity) establishes its
    // own corrective instruction.
    commander->observeRepetitionIntervention(
        occurrenceFor("inv-b4", { "inv-b1", "inv-b2", "inv-b3" }, 4000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 2, 10000),
            "a different intervention establishes its own corrective instruction");

    // The Auto-continue setting enabled: the intervention remains independent
    // of the setting and still establishes exactly one corrective instruction.
    require(commander->setAutoContinue(true), "auto-continue was enabled and persisted");

    commander->observeRepetitionIntervention(
        occurrenceFor("inv-c4", { "inv-c1", "inv-c2", "inv-c3" }, 5000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 3, 10000),
            "the corrective instruction is established with auto-continue enabled");

    // The occurrence notifications and the establishment notifications.
    require(fixture.notifyCount("repetition-intervention") == 5,
            "every occurrence was published through the existing notification infrastructure");
    require(fixture.notifyCount("corrective-instruction-established") == 3,
            "exactly one establishment notification per intervention");

    // The diagnostic records: each distinct occurrence, each coalesced
    // duplicate and each establishment.
    const CommanderStatus status = commander->status();

    std::size_t observedCount = 0;
    std::size_t coalescedCount = 0;
    std::size_t establishedCount = 0;

    for (const CommanderRecord& record : status.records)
    {
        if (record.decision == "repetition-intervention-observed")
            ++observedCount;
        else if (record.decision == "repetition-intervention-coalesced")
            ++coalescedCount;
        else if (record.decision == "corrective instruction established")
            ++establishedCount;
    }

    require(observedCount == 3, "each distinct intervention occurrence is recorded");
    require(coalescedCount == 2, "each duplicate notification is recorded as coalesced");
    require(establishedCount == 3, "each establishment is recorded");

    // The intervention establishes no continuation obligation: none stands
    // outstanding and no disposition state arises from it.
    require(status.outstandingObligationId.empty(),
            "no continuation obligation stands outstanding for the intervention");
    require(!status.missionComplete && !status.awaitingOperator,
            "the intervention establishes no disposition state");

    shutDown(fixture);
    cleanup(root);
}

// Mission 21: the corrective intervention for a provider-rejected tool
// invocation at the commander level. The occurrence is recorded and published,
// and a supervisor-authored corrective mission instruction is committed through
// the existing instruction delivery mechanism, carrying the rejected tool's own
// reported facts. Duplicate notifications of the same rejection event are
// coalesced, so one rejection never generates multiple corrective
// instructions. The recovery is independent of the Auto-continue setting and
// establishes no continuation obligation, no suspension and no separate
// inference request.
void checkRejectedToolCorrective()
{
    std::cout << "commander-rejected-tool-corrective\n";

    const std::string root = scratchRoot("rejected-tool-corrective");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    CommanderFixture fixture;

    require(fixture.assemble(server, root), "the fixture engine assembled");

    const std::string sessionId = "m21-rejected-tool-corrective";

    require(fixture.createSession(sessionId), "the session was created");

    std::shared_ptr<MissionCommander> commander = fixture.makeCommander(sessionId, nullptr);

    require(commander != nullptr, "the mission commander was admitted for independent execution");

    // Mission 21: Auto-continue is enabled by default for new sessions; this
    // check persists the disabled preference explicitly so the recovery is
    // still asserted independent of the setting.
    require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");
    require(!commander->autoContinue(), "the persisted disabled preference is respected");

    auto occurrenceFor = [&sessionId](const std::string& eventId, const std::string& functionName,
                                      const std::string& callId, const std::string& reason,
                                      const std::string& arguments, std::int64_t occurredAtMs)
    {
        Value occurrence = Value::object();

        occurrence.setMember("sessionId", Value::text(sessionId));
        occurrence.setMember("requestId", Value::text("req-rejected"));
        occurrence.setMember("eventId", Value::text(eventId));
        occurrence.setMember("callId", Value::text(callId));
        occurrence.setMember("functionName", Value::text(functionName));

        if (!reason.empty())
            occurrence.setMember("reason", Value::text(reason));

        if (!arguments.empty())
            occurrence.setMember("arguments", Value::text(arguments));

        occurrence.setMember("index", Value::integer(0));
        occurrence.setMember("occurredAtMs", Value::integer(occurredAtMs));

        return occurrence;
    };

    // The first rejection occurrence: a corrective supervisor instruction is
    // committed through the existing instruction delivery mechanism.
    commander->observeRejectedToolCall(occurrenceFor("call-rej", "undeclared_tool", "call-rej",
                                                    "the function is not declared",
                                                    "{\"path\":\"notes.txt\"}", 1000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 1, 10000),
            "the corrective supervisor instruction was committed for the rejection");

    const std::vector<SessionRecord> instructions = fixture.recordsOf(sessionId, recordMissionInstruction);

    require(instructions.size() == 1, "exactly one corrective instruction was committed, none duplicated");

    if (instructions.size() == 1)
    {
        require(instructions.front().role == supervisorRole,
                "the corrective instruction carries the supervisor role, never user authorship");
        require(instructions.front().id.rfind(obligationPrefix, 0) == 0,
                "the corrective instruction identity carries the commander prefix");
        require(instructions.front().content == rejectedToolCorrectiveInstruction,
                "the corrective instruction states the supervisor-authored recovery direction");
        require(instructions.front().payload.find("\"provenance\":\"rejected-tool-call\"") != std::string::npos,
                "the corrective instruction payload records the rejected-tool-call provenance");
        require(instructions.front().payload.find("undeclared_tool") != std::string::npos,
                "the corrective instruction payload names the rejected tool");
        require(instructions.front().payload.find("the function is not declared") != std::string::npos,
                "the corrective instruction payload carries the provider's reported reason");
    }

    // Duplicate notifications of the same rejection event: recorded and
    // published, but never a second corrective instruction — even when the
    // duplicate carries a different timestamp or reports no reason.
    commander->observeRejectedToolCall(occurrenceFor("call-rej", "undeclared_tool", "call-rej",
                                                    "the function is not declared",
                                                    "{\"path\":\"notes.txt\"}", 2000));

    commander->observeRejectedToolCall(occurrenceFor("call-rej", "undeclared_tool", "call-rej",
                                                    "", "", 3000));

    require(fixture.drive([] { return false; }, 500) || true, "a bounded wait for the duplicate notifications");

    require(fixture.countRecords(sessionId, recordMissionInstruction) == 1,
            "the duplicate notifications generated no second corrective instruction");

    // A different rejection event establishes its own corrective instruction.
    commander->observeRejectedToolCall(occurrenceFor("call-rej-2", "other_undeclared", "call-rej-2",
                                                    "the function is not declared", "", 4000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 2, 10000),
            "a different rejection establishes its own corrective instruction");

    // The recovery is independent of the Auto-continue setting: with the
    // setting enabled the intervention still establishes exactly one
    // corrective instruction and no continuation obligation.
    require(commander->setAutoContinue(true), "auto-continue was enabled and persisted");

    commander->observeRejectedToolCall(occurrenceFor("call-rej-3", "third_undeclared", "call-rej-3",
                                                    "the function is not declared", "", 5000));

    require(fixture.waitForRecordCount(sessionId, recordMissionInstruction, 3, 10000),
            "the corrective instruction is established with auto-continue enabled");

    require(fixture.notifyCount("rejected-tool-call") == 5,
            "every occurrence — including each coalesced duplicate — was published");
    require(fixture.notifyCount("corrective-instruction-established") == 3,
            "exactly one establishment notification per rejection event");

    const CommanderStatus status = commander->status();

    std::size_t observedCount = 0;
    std::size_t coalescedCount = 0;
    std::size_t establishedCount = 0;
    std::size_t rejectedProvenanceCount = 0;

    for (const CommanderRecord& record : status.records)
    {
        if (record.decision == "rejected-tool-call-observed")
            ++observedCount;
        else if (record.decision == "rejected-tool-call-coalesced")
            ++coalescedCount;
        else if (record.decision == "corrective instruction established")
        {
            ++establishedCount;

            if (record.provenance == "rejected-tool-call")
                ++rejectedProvenanceCount;
        }
    }

    require(observedCount == 3, "each distinct rejection occurrence is recorded");
    require(coalescedCount == 2, "each duplicate notification is recorded as coalesced");
    require(establishedCount == 3, "each establishment is recorded");
    require(rejectedProvenanceCount == 3,
            "each establishment is recorded under its own rejected-tool-call provenance");

    // The intervention establishes no continuation obligation and no
    // disposition state: nothing stands outstanding and no separate inference
    // request is arranged by the commander.
    require(status.outstandingObligationId.empty(),
            "no continuation obligation stands outstanding for the rejection");
    require(!status.missionComplete && !status.awaitingOperator,
            "the rejection establishes no disposition state");

    shutDown(fixture);
    cleanup(root);
}

// Mission 21: Auto-continue is enabled by default for new sessions while a
// persisted operator preference is respected over the documented default. A
// session that never persisted a preference keeps the default across an engine
// restart; a session whose operator disabled it stays disabled across the same
// restart. Pause, stop and mission disposition semantics are untouched.
void checkAutoContinueDefault()
{
    std::cout << "commander-auto-continue-default\n";

    const std::string root = scratchRoot("auto-continue-default");
    cleanup(root);

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    const std::string persistedSession = "m21-auto-continue-persisted";
    const std::string freshSession = "m21-auto-continue-fresh";

    // Phase one: a new session with no persisted preference takes the
    // documented default, and the operator's disabled preference is persisted.
    {
        CommanderFixture fixture;

        require(fixture.assemble(server, root), "the first fixture engine assembled");

        require(fixture.createSession(persistedSession), "the session was created");

        std::shared_ptr<MissionCommander> commander = fixture.makeCommander(persistedSession, nullptr);

        require(commander != nullptr, "the mission commander was admitted for independent execution");

        require(commander->autoContinue(),
                "a new session takes the enabled default before any preference is persisted");

        require(commander->setAutoContinue(false), "the operator's disabled preference was persisted");

        require(fixture.drive([&commander] { return commander->status().autoContinuePersisted; }, 10000),
                "the disabled preference persistence was observed");

        require(!commander->autoContinue(), "the persisted disabled preference is applied");

        shutDown(fixture);
    }

    // Phase two: a fresh engine instance over the same durable storage. The
    // persisted disabled preference survives the restart over the enabled
    // default, and a session that never persisted a preference keeps it.
    {
        CommanderFixture fixture;

        require(fixture.assemble(server, root), "the second fixture engine assembled over the same storage");

        require(fixture.createSession(persistedSession), "the session was recovered idempotently");
        require(fixture.createSession(freshSession), "the second session was created");

        std::shared_ptr<MissionCommander> recovered = fixture.makeCommander(persistedSession, nullptr);
        std::shared_ptr<MissionCommander> fresh = fixture.makeCommander(freshSession, nullptr);

        require(recovered != nullptr && fresh != nullptr,
                "both mission commanders were admitted for independent execution");

        // The persisted setting is observed on the commander's own opportunity.
        const bool disabledObserved = fixture.drive([&recovered] { return !recovered->autoContinue(); }, 20000);

        require(disabledObserved,
                "the persisted disabled preference survived the restart over the enabled default");

        // Absence stays absence: the fresh session never persisted a
        // preference, so the documented default stands after the same
        // observation opportunity has run.
        require(fresh->autoContinue(), "a session without a persisted preference keeps the enabled default");

        require(fresh->status().autoContinuePersisted == false,
                "no persistence is invented for a session that never persisted a preference");

        shutDown(fixture);
    }

    cleanup(root);
}

int main(int argc, char** argv)
{
    const std::string check = argc > 1 ? argv[1] : std::string();

    if (check == "commander-premature-termination")
        checkPrematureTermination();
    else if (check == "commander-self-continuation")
        checkSelfContinuation();
    else if (check == "commander-mission-complete")
        checkMissionComplete();
    else if (check == "commander-await-operator")
        checkAwaitOperator();
    else if (check == "commander-auto-continue-disabled")
        checkAutoContinueDisabled();
    else if (check == "commander-operator-continue-pause")
        checkOperatorPauseStop();
    else if (check == "commander-outstanding-request")
        checkOutstandingRequest();
    else if (check == "commander-repeated-termination")
        checkRepeatedTermination();
    else if (check == "commander-two-sessions")
        checkTwoSessions();
    else if (check == "commander-restart-recovery")
        checkRestartRecovery();
    else if (check == "commander-task-observation")
        checkTaskObservation();
    else if (check == "commander-disposition-validation")
        checkDispositionValidation();
    else if (check == "commander-origin-session-cycle") checkOriginSessionCycle();
    else if (check == "commander-repetition-corrective") checkRepetitionCorrective();
    else if (check == "commander-rejected-tool-corrective") checkRejectedToolCorrective();
    else if (check == "commander-auto-continue-default") checkAutoContinueDefault();
    else
    {
        std::cerr << "unknown check: " << check << '\n';
        return 1;
    }

    if (failures != 0)
    {
        std::cout << failures << " check(s) failed.\n";
        return 1;
    }

    std::cout << "all checks passed.\n";
    return 0;
}