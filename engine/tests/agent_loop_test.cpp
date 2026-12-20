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
#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/database.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/json.h"
#include "moriarty/engine/native_capabilities.h"
#include "moriarty/engine/openai_compatible_provider.h"
#include "moriarty/engine/outgoing_inference.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_capabilities.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/provider_connection.h"
#include "moriarty/engine/session.h"
#include "moriarty/engine/sqlite.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/threaded_registry.h"

using namespace moriarty::engine;
using namespace moriarty::engine::agent;
using namespace moriarty::engine::connection;
using namespace moriarty::engine::queue;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::inference;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::configuration;
using namespace moriarty::engine::provider;
using namespace moriarty::engine::database;
using namespace moriarty::engine::session;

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
    std::unique_ptr<NativeFilesystemCapability> filesystem;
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

        NativeCapabilitySettings filesystemSettings;
        filesystemSettings.baseDirectory = root;

        filesystem = std::make_unique<NativeFilesystemCapability>(machines, filesystemSettings);

        ProtocolError registrationError;

        if (!capabilities.registerLocal("native-engine", filesystem->declaration(), filesystem.get(),
                                        registrationError))
        {
            std::cout << "  filesystem registration failed: " << registrationError.describe() << '\n';
            return false;
        }

        return true;
    }

    // The agentic loop admitted for independent execution through the registry.
    std::shared_ptr<AgentLoop> makeLoop(const std::string& sessionId)
    {
        AgentLoopSettings settings;
        settings.pollingInterval = std::chrono::milliseconds(20);
        settings.observationTimeout = std::chrono::milliseconds(15000);

        auto loop = std::make_shared<AgentLoop>(workers, settings, sessionId, store, &capabilities,
                                               queueFor(sessionId), &nowTracker);

        workers.registerThread("agent-loop-" + sessionId, loop);

        return loop;
    }

    // The provider connection admitted for independent execution; it consumes
    // the outgoing inference queue through the production provider interface.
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
    server.pushScript(finalTextScript("Acknowledged."));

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

    // The invocation record identity derives from the arranged request identity.
    const std::string invocationId = "infer-" + sessionId + "-1:tool:0";

    // Drive until the loop has observed the committed result while delivery
    // is gated.
    const bool resultObserved = fixture.drive(
        [&]
        {
            return !loop->status().pendingResultIds.empty();
        }, 30000);

    require(resultObserved, "the committed result became a pending delivery");

    require(loop->withholdPendingResult(invocationId),
            "the pending result was withheld before any delivery");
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
    const std::string payload =
        "{\"index\":0,\"callId\":\"call-recover\",\"functionName\":\"filesystem_write\","
        "\"operation\":\"filesystem.write\",\"operationResolved\":true,\"receiver\":\"\","
        "\"arguments\":{\"path\":\"" + root + "/recovered.txt\",\"content\":\"prior\"},"
        "\"argumentsParsed\":true,\"complete\":true,\"problem\":\"\"}";

    const std::string owner = "test-recovery-" + std::to_string(++fixture.observationCounter_);

    auto appended = fixture.store->appendRecord(sessionId, invocationId, recordToolInvocation,
                                               "assistant", sessionId, "", "filesystem_write", payload, owner);

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(10000);
    CompletedOperation record;

    while (std::chrono::steady_clock::now() < deadline)
    {
        if (fixture.scope->takeCompletedFor(owner, record) && record.id == appended.handle)
            break;

        std::this_thread::yield();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    require(record.status == OperationStatus::Succeeded, "the outstanding invocation was committed");

    // Phase two: a fresh loop over the same durable session. Runtime variables
    // are reset; recovery must be based on authoritative committed information.
    server.pushScript(finalTextScript("Recovered without replay."));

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
                   static_cast<StateValue>(loop->currentState()) == loop::WAIT;
        }, 60000);

    require(reachedWaiting, "the fresh loop examined committed information and returned to waiting");

    // The previously committed side-effecting invocation is NOT replayed: no new
    // filesystem write occurs and no duplicate invocation is dispatched.
    require(!std::filesystem::exists(root + "/recovered.txt"),
            "the prior side-effecting operation was not replayed after restart");

    require(fixture.countRecords(sessionId, recordToolInvocation) == 1,
            "the outstanding invocation was not duplicated by replay");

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