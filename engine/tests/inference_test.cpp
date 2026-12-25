//
// Focused inference provider verification for the Moriarty native engine.
//
// Every check runs against an isolated local HTTP test server on an
// operating-system-assigned loopback port, serving scripted SSE responses. No
// production network service, provider configuration, credential or live
// inference is involved; the fixture server is a verification fixture, labelled
// as such, and the synthetic progression counters are verification fixtures
// too, not capability implementations.
//
// Coverage: incremental and fragmented SSE delivery, thinking and assistant
// content, multiple tool calls, malformed and incomplete tool calls, provider
// errors, connection loss, timeouts, cancellation, independent concurrent
// requests, continued progression of unrelated state machines, clean shutdown,
// model discovery, tool-call translation, provider absence, instance
// independence, frame-reader retention, and end-to-end delivery over a real protocol session.
//

#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <functional>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "moriarty/engine/configuration_loader.h"
#include "moriarty/engine/inference_capabilities.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/json.h"
#include "moriarty/engine/model_tool_adapter.h"
#include "moriarty/engine/openai_compatible_provider.h"
#include "moriarty/engine/protocol.h"
#include "moriarty/engine/protocol_session.h"
#include "moriarty/engine/provider_configuration.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/tcp_transport.h"
#include "moriarty/engine/text_sanitize.h"

using namespace moriarty::engine;
using namespace moriarty::engine::protocol;
using namespace moriarty::engine::inference;
using namespace moriarty::engine::capabilities;
using namespace moriarty::engine::configuration;
using namespace moriarty::engine::transport;
using namespace moriarty::engine::provider;

namespace
{

std::size_t failedAssertions = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  ok   " << description << '\n';
        return;
    }

    ++failedAssertions;
    std::cout << "  FAIL " << description << '\n';
}

void settlePasses(StateMachineList& machines, std::size_t passes)
{
    for (std::size_t pass = 0; pass < passes; ++pass)
    {
        machines.processOnce();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
}

bool driveUntil(StateMachineList& machines, const std::function<bool()>& condition, std::size_t maxPasses)
{
    for (std::size_t pass = 0; pass < maxPasses; ++pass)
    {
        if (condition())
            return true;

        machines.processOnce();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    return condition();
}

// ---------------------------------------------------------------------------
// The isolated local HTTP test server (verification fixture).
// ---------------------------------------------------------------------------

struct ResponseScript
{
    long httpStatus = 200;

    // Raw byte groups, each written as its own send operation.
    std::vector<std::string> chunks;

    // When positive, every chunk is split into fragments of this size, so a
    // single logical record can be delivered fragmented across receives.
    std::size_t fragmentBytes = 0;

    std::chrono::milliseconds interChunkDelay{ 0 };

    // True when the connection is closed after the chunks are written without
    // any terminal stream event: a genuine mid-stream connection loss.
    bool abruptClose = false;

    // True when the request is accepted and read but nothing is written: a
    // genuine stall used for timeout verification.
    bool stall = false;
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

        // Unblock any stalled connection reader.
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

        // Idempotent: the checks assert start() once and guard it once; the
        // second call must not reassign the already-running accept thread.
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

    std::uint16_t port() const
    {
        return port_.load();
    }

    void setScript(ResponseScript script)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        script_ = std::move(script);
    }

    std::size_t connectionsHandled() const
    {
        std::lock_guard<std::mutex> lock(mutex_);

        return connectionsHandled_;
    }

    std::string lastRequestLine() const
    {
        std::lock_guard<std::mutex> lock(mutex_);

        return lastRequestLine_;
    }

    std::string lastRequestBody() const
    {
        std::lock_guard<std::mutex> lock(mutex_);

        return lastRequestBody_;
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

    // Read the request head and its declared body, then serve the script.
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
        const std::string requestLine = head.substr(0, head.find('\n'));

        // The declared body length, so the request is read completely.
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

        // The client can send the whole request in one packet, so body bytes
        // may already be inside head past the header terminator. Counting them
        // keeps the declared-body loop from waiting for bytes that already
        // arrived, which would deadlock the fixture connection handler.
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

        {
            std::lock_guard<std::mutex> lock(mutex_);
            lastRequestLine_ = requestLine;
            lastRequestBody_ = body;
        }

        ResponseScript script;

        {
            std::lock_guard<std::mutex> lock(mutex_);
            script = script_;
        }

        if (script.stall)
        {
            // Accept and read, write nothing. The connection is closed by the
            // client's cancellation or by the server's disposal.
            char buffer[1024];

            while (::recv(socket, buffer, sizeof(buffer), 0) > 0)
            {
            }

            ::close(socket);
            return;
        }

        const std::string statusLine = "HTTP/1.1 " + std::to_string(script.httpStatus) + " OK\r\n";

        const std::string header =
            statusLine +
            "Content-Type: text/event-stream\r\n"
            "Cache-Control: no-cache\r\n"
            "Connection: close\r\n\r\n";

        ::send(socket, header.data(), header.size(), 0);

        for (const std::string& chunk : script.chunks)
        {
            std::size_t offset = 0;

            while (offset < chunk.size())
            {
                const std::size_t fragment = script.fragmentBytes > 0
                    ? (script.fragmentBytes < chunk.size() - offset ? script.fragmentBytes : chunk.size() - offset)
                    : chunk.size() - offset;

                ::send(socket, chunk.data() + offset, fragment, 0);
                offset += fragment;

                if (script.interChunkDelay.count() > 0)
                    std::this_thread::sleep_for(script.interChunkDelay);
            }
        }

        ::close(socket);
    }

    int listener_ = -1;
    std::atomic<bool> stopping_{ false };
    std::atomic<std::uint16_t> port_{ 0 };
    std::thread acceptThread_;
    std::vector<std::thread> connectionThreads_;
    std::vector<int> connectionSockets_;

    mutable std::mutex mutex_;
    ResponseScript script_;
    std::size_t connectionsHandled_ = 0;
    std::string lastRequestLine_;
    std::string lastRequestBody_;
};

// ---------------------------------------------------------------------------
// Recording emitter (verification fixture).
// ---------------------------------------------------------------------------

class RecordingEmitter final : public InvocationEmitter
{
public:
    struct StreamRecord
    {
        std::string streamId;
        std::string topic;
        StreamPhase phase = StreamPhase::Unknown;
        Value content;
    };

    std::vector<StreamRecord> streams;
    std::unordered_map<std::string, InvocationOutcome> settlements;
    std::unordered_map<std::string, InvocationCancellation> cancellations;

    bool defer(std::string_view correlationId, const InvocationCancellation& cancellation) override
    {
        if (settlements.contains(std::string(correlationId)))
            return false;

        claimed_.insert(std::string(correlationId));
        cancellations[std::string(correlationId)] = cancellation;

        return true;
    }

    void emit(std::string_view streamId, std::string_view topic, StreamPhase phase, const Value& content) override
    {
        StreamRecord record;

        record.streamId = std::string(streamId);
        record.topic = std::string(topic);
        record.phase = phase;
        record.content = content;

        streams.push_back(std::move(record));
    }

    void settle(std::string_view correlationId, const InvocationOutcome& outcome) override
    {
        settlements[std::string(correlationId)] = outcome;
    }

    bool settled(std::string_view correlationId) const
    {
        return settlements.contains(std::string(correlationId));
    }

    bool claimed(std::string_view correlationId) const
    {
        return claimed_.contains(std::string(correlationId));
    }

    // The chunk contents whose "kind" member equals the given kind.
    std::vector<Value> chunksOf(const std::string& kind) const
    {
        std::vector<Value> found;

        for (const StreamRecord& record : streams)
        {
            if (record.phase != StreamPhase::Chunk)
                continue;

            const Value* member = record.content.member("kind");

            if (member == nullptr || !member->isString())
                continue;

            std::string text;

            if (member->asString(text) && text == kind)
                found.push_back(record.content);
        }

        return found;
    }

    bool hasPhase(StreamPhase phase) const
    {
        for (const StreamRecord& record : streams)
            if (record.phase == phase)
                return true;

        return false;
    }

private:
    std::unordered_set<std::string> claimed_;
};

// ---------------------------------------------------------------------------
// Fixture provider configuration and engine assembly.
// ---------------------------------------------------------------------------

std::shared_ptr<const ProviderConfiguration> fixtureProviders(std::uint16_t port,
                                                             const std::string& path = "/v1")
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
        "  \"apiPath\": \"" + path + "\","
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

std::string sseRecord(const std::string& payload)
{
    return "data: " + payload + "\n\n";
}

// ---------------------------------------------------------------------------
// A verification-fixture state machine: progression counts, not a capability.
// ---------------------------------------------------------------------------

class ProgressCounter final : public StateMachine
{
public:
    ProgressCounter() { state = RUNNING; }

    std::string implementationName() const override { return "progress-counter-fixture"; }

    std::size_t count() const { return count_; }

protected:
    void execute() override
    {
        switch (state)
        {
            case RUNNING:
            {
                ++count_;
            }

            break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

            break;

            default:
            {
                state = system::ERROR;
            }

            break;
        }
    }

private:
    enum State : StateValue
    {
        RUNNING = 0x0100
    };

    std::size_t count_ = 0;
};

// ---------------------------------------------------------------------------
// A minimal registered capability for tool-encoding verification.
// ---------------------------------------------------------------------------

class DemoEchoCapability final : public CapabilityImplementation
{
public:
    const CapabilityDeclaration& declaration() const override
    {
        static const CapabilityDeclaration declared = [] {
            CapabilityDeclaration declaration;

            declaration.namespaceName = "demo";
            declaration.description = "Verification fixture capability for tool encoding.";
            declaration.origin = "native-engine-c++";

            OperationDeclaration echo;
            echo.name = "echo";
            echo.description = "Echo the supplied text.";
            echo.resultType = "demo_echo";

            ParameterDeclaration text;
            text.name = "text";
            text.type = "string";
            text.description = "The text to echo.";
            text.required = true;

            echo.parameters.push_back(text);

            declaration.operations.push_back(echo);

            OperationDeclaration greet;
            greet.name = "greet";
            greet.description = "Greet a name.";
            greet.resultType = "demo_greet";

            ParameterDeclaration name;
            name.name = "name";
            name.type = "string";
            name.required = true;

            ParameterDeclaration loud;
            loud.name = "loud";
            loud.type = "boolean";
            loud.required = false;
            loud.hasDefault = true;
            loud.defaultValue = Value::boolean(false);

            greet.parameters.push_back(name);
            greet.parameters.push_back(loud);

            declaration.operations.push_back(greet);

            return declaration;
        }();

        return declared;
    }

    InvocationOutcome invoke(const InvocationRequest& request, ProtocolError& error)
    {
        (void)request;
        (void)error;

        InvocationOutcome outcome;

        outcome.succeeded = true;
        outcome.resultType = "demo_echo";

        return outcome;
    }
};

// ---------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------

// Assemble the fixture engine around one server and one provider configuration.
struct FixtureEngine
{
    StateMachineList machines;
    InferenceProviderRegistry providers;
    CapabilityRegistry capabilities;
    ConfigurationStore store;
    InferenceCapabilitySettings settings;
    std::unique_ptr<NativeInferenceCapability> capability;
    // Session persistence targets for the fixture. Absent readiness means the
    // engine operates normally without session persistence; these existing
    // inference checks are unchanged by it.
        moriarty::engine::session::SessionReadinessStore sessionReadiness;
        moriarty::engine::session::NowTracker nowTracker;
    DemoEchoCapability echo;

    bool assemble(FixtureHttpServer& server, bool publishProviders = true, bool registerProvider = true,
                 std::chrono::milliseconds idleTimeout = std::chrono::milliseconds(2000))
    {
        settings.idleTimeout = idleTimeout;
        settings.totalTimeout = std::chrono::milliseconds(20000);

        std::string message;

        if (!settings.validate(message))
        {
            std::cout << "  settings invalid: " << message << '\n';
            return false;
        }

        if (registerProvider)
        {
            if (!providers.addProvider(std::make_shared<OpenAiCompatibleProvider>(), message))
            {
                std::cout << "  provider registration failed: " << message << '\n';
                return false;
            }
        }

        if (publishProviders)
        {
            auto configuration = fixtureProviders(server.port());

            if (configuration == nullptr)
            {
                std::cout << "  the fixture provider configuration could not be built\n";
                return false;
            }

            store.publishProviders(configuration);
            store.publishSuccess();
        }

        capability = std::make_unique<NativeInferenceCapability>(
            machines, settings, providers, &capabilities, &store,
            sessionReadiness, std::string(), &nowTracker);

        ProtocolError registrationError;

        capabilities.registerLocal("native-engine", echo.declaration(), &echo, registrationError);

        return true;
    }
};

void checkSseFragmentedDelivery()
{
    std::cout << "inference-sse-fragmented-delivery\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\" world\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        5,
        std::chrono::milliseconds(2)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("fragmented test"));
    request.correlationId = "fixture:fragmented";
    request.emitter = &emitter;

    ProtocolError error;

    InvocationOutcome outcome = engine.capability->invoke(request, error);

    require(outcome.deferred, "the chat invocation is claimed for deferred settlement");
    require(emitter.claimed("fixture:fragmented"), "the correlation identity was claimed");

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:fragmented"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:fragmented");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the request settled successfully");

    require(emitter.hasPhase(StreamPhase::Begin), "the stream began");
    require(emitter.hasPhase(StreamPhase::End), "the stream completed terminally");

    const auto contents = emitter.chunksOf("content");

    require(contents.size() == 2, "two content increments were published");

    if (settled != emitter.settlements.end())
    {
        const Value* text = settled->second.result.member("text");
        std::string textValue;

        require(text != nullptr && text->asString(textValue), "the settled result carries its text");
        require(textValue == "Hello world", "fragmented content reconstructs exactly");

        const Value* finish = settled->second.result.member("finishReason");
        std::string finishValue;

        require(finish != nullptr && finish->asString(finishValue) && finishValue == "stop",
                "the provider finish reason is reported");
    }

    require(server.connectionsHandled() == 1, "exactly one fixture connection was served");
}

void checkThinkingAndContent()
{
    std::cout << "inference-thinking-and-content\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"reasoning_content\":\"Hmm, let me think\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"The answer\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("thinking test"));
    request.correlationId = "fixture:thinking";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:thinking"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:thinking");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the request settled successfully");

    require(!emitter.chunksOf("thinking").empty(), "thinking increments were published separately");

    const auto contents = emitter.chunksOf("content");
    require(contents.size() == 1, "assistant content was published");

    if (settled != emitter.settlements.end())
    {
        std::string thinking;
        std::string text;

        const Value* thinkingValue = settled->second.result.member("thinking");
        const Value* textValue = settled->second.result.member("text");

        require(thinkingValue != nullptr && thinkingValue->asString(thinking),
                "thinking content is retained");
        require(textValue != nullptr && textValue->asString(text), "response content is retained");

        require(thinking == "Hmm, let me think", "thinking content is preserved exactly");
        require(text == "The answer", "response content is preserved exactly");
        require(thinking != text, "thinking and response are distinct representations");
    }
}

void checkMultipleToolCalls()
{
    std::cout << "inference-multiple-tool-calls\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\","
                       "\"function\":{\"name\":\"demo_echo\",\"arguments\":\"{\\\"te\"}}]}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,"
                       "\"function\":{\"arguments\":\"xt\\\":\\\"hi\\\"}\"}}]}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_b\","
                       "\"function\":{\"name\":\"demo_greet\",\"arguments\":\"{\\\"name\\\":\\\"Bob\\\"}\"}}]}}]}"),
            sseRecord("{\"choices\":[{\"finish_reason\":\"tool_calls\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("tool call test"));
    request.correlationId = "fixture:tools";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:tools"); }, 4000),
            "the request settled");

    const auto started = emitter.chunksOf("tool-start");
    require(started.size() == 2, "both tool calls were announced as they started");

    const auto settled = emitter.settlements.find("fixture:tools");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the request settled successfully");

    require(settled != emitter.settlements.end(), "a settlement was recorded");

    if (settled != emitter.settlements.end())
    {
        const Value* toolCalls = settled->second.result.member("toolCalls");

        require(toolCalls != nullptr && toolCalls->isArray() && toolCalls->size() == 2,
                "two coherent tool calls are reported");

        if (toolCalls != nullptr && toolCalls->isArray() && toolCalls->size() == 2)
        {
            const Value* first = toolCalls->element(0);
            const Value* second = toolCalls->element(1);

            std::string firstOperation;
            std::string secondOperation;

            require(first != nullptr && first->member("operation") != nullptr
                        && first->member("operation")->asString(firstOperation)
                        && firstOperation == "demo.echo",
                    "the first call translated to its canonical operation");

            require(second != nullptr && second->member("operation") != nullptr
                        && second->member("operation")->asString(secondOperation)
                        && secondOperation == "demo.greet",
                    "the second call translated to its canonical operation");


            bool firstComplete = false;
            bool secondComplete = false;

            if (first != nullptr && first->member("complete") != nullptr)
                first->member("complete")->asBoolean(firstComplete);

            if (second != nullptr && second->member("complete") != nullptr)
                second->member("complete")->asBoolean(secondComplete);

            require(firstComplete && secondComplete, "both fragmented calls assembled completely");

            // The fragmented arguments of the first call reconstruct exactly.
            const Value* arguments = first != nullptr ? first->member("arguments") : nullptr;
            const Value* text = arguments != nullptr ? arguments->member("text") : nullptr;

            std::string textValue;

            require(text != nullptr && text->asString(textValue) && textValue == "hi",
                    "fragmented arguments reconstruct exactly");
        }

        const Value* completeCount = settled->second.result.member("completeToolCallCount");
        std::int64_t count = 0;

        require(completeCount != nullptr && completeCount->asInteger(count) && count == 2,
                "the complete tool call count is reported");
    }
}

void checkMalformedToolCall()
{
    std::cout << "inference-malformed-tool-call\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // A call whose argument text never completes into valid JSON, cut by a
    // length finish. It must be reported incomplete and never dispatchable.
    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_x\","
                       "\"function\":{\"name\":\"demo_echo\",\"arguments\":\"{\\\"text\\\":\"}}]}}]}"),
            sseRecord("{\"choices\":[{\"finish_reason\":\"length\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("malformed tool call test"));
    request.correlationId = "fixture:malformed";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:malformed"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:malformed");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the stream itself completed");

    if (settled != emitter.settlements.end())
    {
        const Value* toolCalls = settled->second.result.member("toolCalls");

        require(toolCalls != nullptr && toolCalls->isArray() && toolCalls->size() == 1,
                "the incomplete call is reported rather than dropped");

        if (toolCalls != nullptr && toolCalls->isArray() && toolCalls->size() == 1)
        {
            const Value* call = toolCalls->element(0);

            bool complete = true;

            if (call != nullptr && call->member("complete") != nullptr)
                call->member("complete")->asBoolean(complete);

            require(!complete, "the malformed call is not complete and is never dispatchable");

            require(call != nullptr && call->member("problem") != nullptr,
                    "the incompleteness is reported with its cause");
        }

        const Value* completeCount = settled->second.result.member("completeToolCallCount");
        std::int64_t count = 1;

        require(completeCount != nullptr && completeCount->asInteger(count) && count == 0,
                "no complete tool call is reported");
    }
}

// The stream's final record is never terminated by a blank line and the
// connection closes on it. Its finish reason must still be produced rather
// than abandoned, and every buffered byte must be drained before the transfer's
// completion is interpreted as the end of the inference.
void checkFinalSseRecordAndDrainage()
{
    std::cout << "inference-final-sse-record-and-drainage\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // The stream's final record is never terminated by a blank line. Its
    // payload is built through the engine's value serializer, so the record is
    // valid JSON by construction and no hand-escaped bracket can corrupt it.
    Value firstDelta = Value::object();
    firstDelta.setMember("content", Value::text("Hello"));

    Value firstChoice = Value::object();
    firstChoice.setMember("delta", std::move(firstDelta));

    Value firstRoot = Value::object();
    firstRoot.setMember("choices", Value::array(std::vector<Value>{ std::move(firstChoice) }));

    Value finalDelta = Value::object();
    finalDelta.setMember("content", Value::text(" world"));

    Value finalChoice = Value::object();
    finalChoice.setMember("delta", std::move(finalDelta));
    finalChoice.setMember("finish_reason", Value::text("stop"));

    Value finalRoot = Value::object();
    finalRoot.setMember("choices", Value::array(std::vector<Value>{ std::move(finalChoice) }));

    server.setScript(ResponseScript{
        200,
        {
            sseRecord(firstRoot.serialize()),
            "data: " + finalRoot.serialize() + "\n"
        },
        3,
        std::chrono::milliseconds(1)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("final record test"));
    request.correlationId = "fixture:final-record";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:final-record"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:final-record");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the request settled successfully");

    if (settled != emitter.settlements.end())
    {
        const Value* text = settled->second.result.member("text");
        std::string textValue;

        require(text != nullptr && text->asString(textValue) && textValue == "Hello world",
                "the complete receive buffer was drained: all content arrived");

        const Value* finish = settled->second.result.member("finishReason");
        std::string finishValue;

        require(finish != nullptr && finish->asString(finishValue) && finishValue == "stop",
                "the final unterminated record's finish reason is reported");
    }

    require(emitter.hasPhase(StreamPhase::End), "the stream completed terminally");
    require(server.connectionsHandled() == 1, "exactly one fixture connection was served");
}

void checkProviderError()
{
    std::cout << "inference-provider-error\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        500,
        { "{\"error\":{\"message\":\"the fixture exploded\"}}" },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("provider error test"));
    request.correlationId = "fixture:error";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:error"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:error");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the provider error settles as a failure");

    if (settled != emitter.settlements.end())
    {
        require(settled->second.error.message.find("500") != std::string::npos,
                "the failure names the HTTP status the provider actually returned");

        require(emitter.hasPhase(StreamPhase::Fail), "the stream failed terminally");
    }
}

void checkConnectionLoss()
{
    std::cout << "inference-connection-loss\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // One content increment, then the connection is closed with no terminal
    // event: a genuine mid-stream loss.
    server.setScript(ResponseScript{
        200,
        { sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Partial\"}}]}") },
        0,
        std::chrono::milliseconds(0),
        true,
        false
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("connection loss test"));
    request.correlationId = "fixture:loss";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:loss"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:loss");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the lost connection settles as a failure");

    if (settled != emitter.settlements.end())
    {
        require(settled->second.error.message.find("terminal") != std::string::npos,
                "the failure reports the absence of a terminal event rather than assuming one");

        require(emitter.hasPhase(StreamPhase::Fail), "the stream failed terminally");
    }
}

void checkTimeout()
{
    std::cout << "inference-timeout\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // Accepted and read, nothing written: a genuine stall.
    server.setScript(ResponseScript{ 200, {}, 0, std::chrono::milliseconds(0), false, true });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    engine.settings.idleTimeout = std::chrono::milliseconds(300);

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("timeout test"));
    request.correlationId = "fixture:timeout";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:timeout"); }, 4000),
            "the stalled request settled through its own timeout");

    const auto settled = emitter.settlements.find("fixture:timeout");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the timeout settles as a failure");

    if (settled != emitter.settlements.end())
    {
        require(settled->second.error.message.find("timeout") != std::string::npos,
                "the failure names the timeout bound the execution itself checked");

        require(settled->second.error.executed == false,
                "nothing was executed: no response was received");
    }
}

void checkCancellation()
{
    std::cout << "inference-cancellation\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"First\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Second\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Third\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(40)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    // The execution is created directly so its cancellation can be requested
    // mid-stream. The capability path is covered by the session check.
    auto execution = engine.machines.create<InferenceRequestExecution>(
        engine.machines, engine.settings, engine.capability.get(), engine.providers,
        &engine.capabilities, &engine.store, std::string(), "cancel test", std::string(),
                std::string(), SamplingParameters(), false, std::nullopt, "fixture:cancel", &emitter, std::string(), nullptr, nullptr);

    require(driveUntil(engine.machines,
                       [&emitter] { return !emitter.chunksOf("content").empty(); }, 4000),
            "the first content increment was published");

    execution->requestCancellation();

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:cancel"); }, 4000),
            "the cancelled request settled");

    const auto settled = emitter.settlements.find("fixture:cancel");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the cancellation settles as a failure");

    if (settled != emitter.settlements.end())
        require(settled->second.error.failure == ProtocolFailure::Cancelled,
                "the settlement reports cancellation specifically");

    require(execution->settled(), "the execution settled and released its resources");
}

void checkConcurrentRequests()
{
    std::cout << "inference-concurrent-requests\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Alpha\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Beta\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(10)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter first;
    RecordingEmitter second;

    InvocationRequest firstRequest;
    firstRequest.operation = "inference.chat";
    firstRequest.arguments = Value::object();
    firstRequest.arguments.setMember("prompt", Value::text("first"));
    firstRequest.correlationId = "fixture:first";
    firstRequest.emitter = &first;

    InvocationRequest secondRequest;
    secondRequest.operation = "inference.chat";
    secondRequest.arguments = Value::object();
    secondRequest.arguments.setMember("prompt", Value::text("second"));
    secondRequest.correlationId = "fixture:second";
    secondRequest.emitter = &second;

    ProtocolError error;

    engine.capability->invoke(firstRequest, error);
    engine.capability->invoke(secondRequest, error);

    require(driveUntil(engine.machines,
                       [&first, &second] {
                           return first.settled("fixture:first") && second.settled("fixture:second");
                       }, 6000),
            "both concurrent requests settled independently");

    require(first.settlements.count("fixture:first") == 1 && second.settlements.count("fixture:second") == 1,
            "each request settled to its own emitter");

    const auto firstSettled = first.settlements.find("fixture:first");
    const auto secondSettled = second.settlements.find("fixture:second");

    require(firstSettled != first.settlements.end() && firstSettled->second.succeeded,
            "the first request succeeded");
    require(secondSettled != second.settlements.end() && secondSettled->second.succeeded,
            "the second request succeeded");

    if (firstSettled != first.settlements.end() && secondSettled != second.settlements.end())
    {
        std::string firstText;
        std::string secondText;

        const Value* firstValue = firstSettled->second.result.member("text");
        const Value* secondValue = secondSettled->second.result.member("text");

        require(firstValue != nullptr && firstValue->asString(firstText), "the first result carries its text");
        require(secondValue != nullptr && secondValue->asString(secondText), "the second result carries its text");

        require(firstText == "AlphaBeta" && secondText == "AlphaBeta",
                "each concurrent request received its own coherent result");
    }

    require(server.connectionsHandled() == 2, "two independent fixture connections were served");
}

void checkIndependentProgression()
{
    std::cout << "inference-independent-progression\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Slow\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\" stream\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\" complete\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(30)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    // A verification-fixture machine unrelated to inference. Its progression
    // must continue while the inference request streams.
    auto counter = engine.machines.create<ProgressCounter>();

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("independence test"));
    request.correlationId = "fixture:independence";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    const std::size_t countWhenStreaming = [&]() {
        // Observe the counter while the request is still in flight.
        for (std::size_t pass = 0; pass < 20; ++pass)
        {
            engine.machines.processOnce();

            if (emitter.settled("fixture:independence"))
                break;

            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }

        return counter->count();
    }();

    require(countWhenStreaming > 0, "the unrelated state machine progressed during streaming");

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:independence"); }, 6000),
            "the inference request settled");

    require(counter->count() > countWhenStreaming, "the unrelated state machine continued afterwards");

    const std::size_t settledCount = counter->count();
    settlePasses(engine.machines, 5);

    require(counter->count() >= settledCount, "the counter retains its accumulated progression");
}

void checkCleanShutdown()
{
    std::cout << "inference-clean-shutdown\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"One\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Two\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(50)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    auto execution = engine.machines.create<InferenceRequestExecution>(
        engine.machines, engine.settings, engine.capability.get(), engine.providers,
        &engine.capabilities, &engine.store, std::string(), "shutdown test", std::string(),
                std::string(), SamplingParameters(), false, std::nullopt, "fixture:shutdown", &emitter, std::string(), nullptr, nullptr);

    const std::size_t registeredBefore = engine.machines.registeredCount();

    execution->requestState(system::SHUTDOWN);

    require(driveUntil(engine.machines, [execution] { return execution->isFinished(); }, 4000),
            "the execution finished through its own shutdown handling");

    require(execution->settled(), "shutdown did not relieve the execution of settling");

    const auto settled = emitter.settlements.find("fixture:shutdown");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the shutdown settlement reports the absence of an outcome honestly");

    require(engine.machines.registeredCount() < registeredBefore,
            "the finished instance was retired by the processor");

    // The engine list keeps operating: the counter is admitted and progresses.
    auto counter = engine.machines.create<ProgressCounter>();

    settlePasses(engine.machines, 5);

    require(counter->count() > 0, "the list processor continues to operate after shutdown settlement");
}

void checkModelDiscovery()
{
    std::cout << "inference-model-discovery\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        { "{\"object\":\"list\",\"data\":[{\"id\":\"fixture-model\",\"context_length\":32768,"
           "\"owned_by\":\"fixture\"}]}" },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.models";
    request.arguments = Value::object();
    request.correlationId = "fixture:discovery";
    request.emitter = &emitter;

    ProtocolError error;

    InvocationOutcome outcome = engine.capability->invoke(request, error);

    require(outcome.deferred, "the discovery invocation is claimed for deferred settlement");

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:discovery"); }, 6000),
            "the discovery settled from its own isolated context");

    const auto settled = emitter.settlements.find("fixture:discovery");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the discovery settled successfully");

    if (settled != emitter.settlements.end())
    {
        const Value* models = settled->second.result.member("models");

        require(models != nullptr && models->isArray() && models->size() == 1,
                "one discovered model is reported");

        if (models != nullptr && models->isArray() && models->size() == 1)
        {
            const Value* model = models->element(0);

            std::string id;
            std::int64_t contextTokens = 0;
            std::string ownedBy;

            require(model != nullptr && model->member("id") != nullptr
                        && model->member("id")->asString(id) && id == "fixture-model",
                    "the discovered model identity is reported");

            require(model != nullptr && model->member("contextTokens") != nullptr
                        && model->member("contextTokens")->asInteger(contextTokens)
                        && contextTokens == 32768,
                    "the reported context metadata is carried");

            require(model != nullptr && model->member("ownedBy") != nullptr
                        && model->member("ownedBy")->asString(ownedBy) && ownedBy == "fixture",
                    "the provider ownership label is carried when reported");
        }
    }

    require(server.lastRequestLine().find("GET") != std::string::npos,
            "the discovery performed a real GET request");
    require(server.lastRequestLine().find("/v1/models") != std::string::npos,
            "the discovery requested the configured models path");
}

void checkToolAdapterTranslation()
{
    std::cout << "inference-tool-adapter-translation\n";

    // The catalog: an ordinary namespace plus a receiver-dependent resource,
    // so hierarchical semantics are exercised without flattening.
    std::vector<CapabilityDeclaration> catalog;

    CapabilityDeclaration declaration;
    declaration.namespaceName = "demo";

    OperationDeclaration echo;
    echo.name = "echo";
    echo.description = "Echo text.";

    ParameterDeclaration text;
    text.name = "text";
    text.type = "string";
    text.required = true;

    echo.parameters.push_back(text);
    declaration.operations.push_back(echo);

    ResourceDeclaration resource;
    resource.name = "session";
    resource.description = "A session resource.";
    resource.selectorParameter = "sessionId";

    OperationDeclaration read;
    read.name = "read";
    read.description = "Read a session.";
    read.receiverDependent = true;

    resource.operations.push_back(read);
    declaration.resources.push_back(resource);

    catalog.push_back(declaration);

    ModelToolAdapter adapter;
    std::vector<Value> tools;
    std::string message;

    const std::size_t encoded = adapter.encodeCatalog(catalog, tools, message);

    require(message.empty(), "the catalog encoded without a reported problem");
    require(encoded == 2 && tools.size() == 2, "both the operation and the resource operation were encoded");

    require(tools.size() == 2 && tools[0].isObject(), "the encoded tools are objects");

    if (tools.size() == 2)
    {
        const Value* function = tools[0].member("function");

        require(function != nullptr && function->isObject(), "the tool carries a function descriptor");

        if (function != nullptr)
        {
            std::string name;

            require(function->member("name") != nullptr && function->member("name")->asString(name)
                        && name == "demo_echo",
                    "the model-facing name presents the hierarchical address safely");

            const Value* parameters = function->member("parameters");

            require(parameters != nullptr && parameters->isObject()
                        && parameters->member("properties") != nullptr,
                    "the full parameter schema is carried through");
        }
    }

    ResolvedOperation resolved;

    require(adapter.resolveOperation("demo_echo", resolved, message)
                && resolved.operation == "demo.echo",
            "the model-facing name resolves back to the canonical dotted operation");

    require(adapter.resolveOperation("demo_session_read", resolved, message)
                && resolved.operation == "demo.session.read"
                && resolved.receiverDependent
                && resolved.receiverSelector == "sessionId",
            "the resource operation resolves with its receiver requirements");

    const CanonicalToolCall complete = adapter.translateCall(0, "call_1", "demo_echo", "{\"text\":\"hi\"}");

    require(complete.complete && complete.operationResolved && complete.operation == "demo.echo"
                && complete.argumentsParsed,
            "a coherent call translates into a canonical invocation");

    const CanonicalToolCall malformed = adapter.translateCall(1, "call_2", "demo_echo", "{\"text\":");

    require(!malformed.complete && !malformed.problem.empty(),
            "a malformed call is reported incomplete and never dispatchable");

    const CanonicalToolCall unknown = adapter.translateCall(2, "call_3", "demo.not_registered", "{}");

    require(!unknown.complete && !unknown.operationResolved,
            "an unregistered function name is reported rather than accommodated");

    const CanonicalToolCall missingReceiver =
        adapter.translateCall(3, "call_4", "demo_session_read", "{}");

    require(!missingReceiver.complete && missingReceiver.problem.find("sessionId") != std::string::npos,
            "a receiver-dependent call without its discriminator is reported incomplete");
}

void checkProviderAbsence()
{
    std::cout << "inference-provider-absence\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    // No provider driver registered: the engine and unrelated machines still
    // operate, and the absence is reported per request.
    FixtureEngine engine;

    require(engine.assemble(server, true, false), "the fixture engine assembled without any provider");

    auto counter = engine.machines.create<ProgressCounter>();

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("absence test"));
    request.correlationId = "fixture:absence";
    request.emitter = &emitter;

    ProtocolError error;

    InvocationOutcome outcome = engine.capability->invoke(request, error);

    require(outcome.deferred, "the invocation was accepted despite the absent provider");

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:absence"); }, 4000),
            "the request settled with the reported absence");

    const auto settled = emitter.settlements.find("fixture:absence");

    require(settled != emitter.settlements.end() && !settled->second.succeeded,
            "the absence is reported as a failure");

    if (settled != emitter.settlements.end())
        require(settled->second.error.message.find("provider") != std::string::npos,
                "the failure names the absent provider");

    settlePasses(engine.machines, 10);

    require(counter->count() > 0, "unrelated state machines progressed with no provider at all");

    // No provider configuration published: the same honest reporting.
    FixtureEngine empty;

    require(empty.assemble(server, false, true), "the fixture engine assembled without configuration");

    RecordingEmitter second;

    InvocationRequest secondRequest;
    secondRequest.operation = "inference.chat";
    secondRequest.arguments = Value::object();
    secondRequest.arguments.setMember("prompt", Value::text("no configuration"));
    secondRequest.correlationId = "fixture:noconfig";
    secondRequest.emitter = &second;

    ProtocolError secondError;

    empty.capability->invoke(secondRequest, secondError);

    require(driveUntil(empty.machines, [&second] { return second.settled("fixture:noconfig"); }, 4000),
            "the request settled with the reported missing configuration");

    const auto secondSettled = second.settlements.find("fixture:noconfig");

    require(secondSettled != second.settlements.end() && !secondSettled->second.succeeded
                && secondSettled->second.error.message.find("configuration") != std::string::npos,
            "the missing configuration is reported by its own cause");
}

void checkNoGlobalState()
{
    std::cout << "inference-no-global-state\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Independent\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(10)
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter first;
    RecordingEmitter second;

    // Two executions created independently: each owns its identity, state and
    // resources. No global inference state exists between them.
    auto firstExecution = engine.machines.create<InferenceRequestExecution>(
        engine.machines, engine.settings, engine.capability.get(), engine.providers,
        &engine.capabilities, &engine.store, std::string(), "first", std::string(),
                std::string(), SamplingParameters(), false, std::nullopt, "fixture:independent-1", &first, std::string(), nullptr, nullptr);

    auto secondExecution = engine.machines.create<InferenceRequestExecution>(
        engine.machines, engine.settings, engine.capability.get(), engine.providers,
        &engine.capabilities, &engine.store, std::string(), "second", std::string(),
                std::string(), SamplingParameters(), false, std::nullopt, "fixture:independent-2", &second, std::string(), nullptr, nullptr);

    require(firstExecution->id() != secondExecution->id(), "each execution has its own instance identity");

    require(driveUntil(engine.machines,
                       [&first, &second] {
                           return first.settled("fixture:independent-1") && second.settled("fixture:independent-2");
                       }, 6000),
            "both independent executions settled");

    require(firstExecution->settled() && secondExecution->settled(),
            "each execution settled its own responsibilities");

    require(firstExecution->requestId() == "fixture:independent-1"
                && secondExecution->requestId() == "fixture:independent-2",
            "stable request identities remain distinct");

    require(server.connectionsHandled() == 2, "two independent fixture connections were served");
}

// ---------------------------------------------------------------------------
// End-to-end delivery over a real protocol session.
// ---------------------------------------------------------------------------

bool writeFrame(int descriptor, const std::string& payload)
{
    FrameEncoder encoder;
    std::string frame;
    ProtocolError error;

    if (!encoder.encode(payload, frame, error))
        return false;

    const ssize_t sent = ::send(descriptor, frame.data(), static_cast<ssize_t>(frame.size()), 0);

    return sent == static_cast<ssize_t>(frame.size());
}

//
// Connection-lifetime frame reader for a test peer over a real socket.
//
// One decoder spans every call, so partial frames survive across receives and
// frames that arrive coalesced in a single receive are drained on later calls
// instead of being discarded. Each pass drives the registered instances first,
// because a response can only be produced by processing opportunities, and
// timeout, peer close and framing loss are handled explicitly within a bounded
// pass limit.
//
class FrameReader
{
public:
    explicit FrameReader(int descriptor)
        : descriptor_(descriptor), decoder_(1u * 1024u * 1024u)
    {
    }

    // The next complete frame, or false when none arrives within the bound, the
    // peer closed, or the framing integrity is lost.
    bool next(StateMachineList& machines, std::string& payload, std::size_t passLimit = 200)
    {
        for (std::size_t pass = 0; pass < passLimit; ++pass)
        {
            // Frames already buffered from an earlier receive are drained first.
            // Polling alone would leave them undiscovered once the socket falls
            // silent, so answers that arrived coalesced with an earlier one would
            // be lost silently.
            Frame buffered;
            ProtocolError bufferedError;

            const FrameDecodeStatus bufferedStatus = decoder_.takeFrame(buffered, bufferedError);

            if (bufferedStatus == FrameDecodeStatus::Complete)
            {
                payload = buffered.payload;
                return true;
            }

            if (bufferedStatus == FrameDecodeStatus::Rejected || decoder_.framingLost())
                return false;

            // Drive the registered instances: a response can only be produced by
            // processing opportunities, and a silent socket would never advance
            // the engine that owes the answer.
            machines.processOnce();

            pollfd watch{};
            watch.fd = descriptor_;
            watch.events = POLLIN;

            const int ready = ::poll(&watch, 1, 20);

            if (ready < 0)
                return false;

            if (ready > 0)
            {
                std::vector<char> received(4096);

                const ssize_t count = ::recv(descriptor_, received.data(), received.size(), 0);

                if (count < 0)
                    return false;

                if (count == 0)
                    return false;  // The peer closed; no further frame can arrive.

                decoder_.feed(received.data(), static_cast<std::size_t>(count));
            }

            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }

        return false;
    }

private:
    int descriptor_;
    FrameDecoder decoder_;
};

//
// Deterministic regression check for the reader itself. Several encoded frames
// written as one block arrive coalesced in a single receive; one frame split
// across two writes arrives fragmented. Every message must survive with its own
// payload, so no frame is silently discarded between calls.
//
void checkFrameReaderRetention()
{
    std::cout << "inference-frame-reader-retention\n";

    int endpoints[2] = { -1, -1 };

    require(::socketpair(AF_UNIX, SOCK_STREAM, 0, endpoints) == 0,
            "the loopback byte pair was created");

    if (endpoints[0] < 0)
        return;

    FrameEncoder encoder;
    ProtocolError error;

    std::string firstFrame;
    std::string secondFrame;
    std::string fragmentedFrame;

    require(encoder.encode("retention:coalesced-1", firstFrame, error), "the first frame encoded");
    require(encoder.encode("retention:coalesced-2", secondFrame, error), "the second frame encoded");
    require(encoder.encode("retention:fragmented", fragmentedFrame, error), "the fragmented frame encoded");

    // One write carrying two complete frames, which TCP may deliver in a single
    // receive block. Both must survive on successive reader calls.
    const std::string block = firstFrame + secondFrame;

    require(::send(endpoints[1], block.data(), static_cast<ssize_t>(block.size()), 0)
                == static_cast<ssize_t>(block.size()),
            "two frames were written as one block");

    // The same frame split across two writes: the partial half must be retained
    // across receives until the remainder arrives.
    const std::size_t split = fragmentedFrame.size() / 2;

    require(::send(endpoints[1], fragmentedFrame.data(), static_cast<ssize_t>(split), 0)
                == static_cast<ssize_t>(split),
            "the first half of the fragmented frame was written");

    require(::send(endpoints[1], fragmentedFrame.data() + split,
                    static_cast<ssize_t>(fragmentedFrame.size() - split), 0)
                == static_cast<ssize_t>(fragmentedFrame.size() - split),
            "the second half of the fragmented frame was written");

    StateMachineList machines;
    FrameReader reader(endpoints[0]);

    std::string receivedFirst;
    std::string receivedSecond;
    std::string receivedFragmented;

    require(reader.next(machines, receivedFirst, 50), "the first coalesced frame arrived");
    require(receivedFirst == "retention:coalesced-1", "the first coalesced payload survived whole");
    require(reader.next(machines, receivedSecond, 50), "the second coalesced frame arrived");
    require(receivedSecond == "retention:coalesced-2", "the second coalesced payload survived whole");
    require(reader.next(machines, receivedFragmented, 50), "the fragmented frame arrived");
    require(receivedFragmented == "retention:fragmented", "the fragmented payload survived across receives");

    ::close(endpoints[0]);
    ::close(endpoints[1]);
}


void checkSessionIntegration()
{
    std::cout << "inference-session-integration\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"reasoning_content\":\"Deliberating\"}}]}"),
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"Over the wire\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0,
        std::chrono::milliseconds(5)
    });

    StateMachineList machines;
    ListenerReadinessStore readiness;
    auto directory = std::make_shared<ConnectionDirectory>();
    auto context = std::make_shared<ProtocolContext>();

    TcpTransportSettings transportSettings;
    transportSettings.port = 0;
    transportSettings.transferChunkBytes = 4096;

    auto listener = machines.create<TcpListener>(transportSettings, machines, directory, readiness,
        [context](ConnectionId id, Socket socket, Endpoint local, Endpoint remote,
                  const std::shared_ptr<ConnectionDirectory>& connections,
                  const TcpTransportSettings& settings) -> std::shared_ptr<TcpConnection>
        {
            return std::make_shared<ProtocolSession>(id, std::move(socket), local, remote, connections,
                                                    settings, context);
        });

    require(driveUntil(machines, [&readiness] { return readiness.isReady(); }, 400),
            "the listening endpoint reaches readiness");

    // The inference subsystem is assembled against the same registered
    // collection that serves the protocol sessions, so spawned executions
    // receive their own ordinary execution opportunities.
    InferenceProviderRegistry inferenceProviders;
    ConfigurationStore configurationStore;
    InferenceCapabilitySettings inferenceSettings;

    std::string assemblyMessage;

    require(inferenceProviders.addProvider(std::make_shared<OpenAiCompatibleProvider>(), assemblyMessage),
            "the inference provider registered");

    auto configuration = fixtureProviders(server.port());

    require(configuration != nullptr, "the fixture provider configuration was built");

    if (configuration != nullptr)
    {
        configurationStore.publishProviders(configuration);
        configurationStore.publishSuccess();
    }

    inferenceSettings.idleTimeout = std::chrono::milliseconds(2000);
    inferenceSettings.totalTimeout = std::chrono::milliseconds(20000);

        moriarty::engine::session::SessionReadinessStore sessionReadiness;
        moriarty::engine::session::NowTracker nowTracker;

    NativeInferenceCapability inferenceCapability(
        machines, inferenceSettings, inferenceProviders, &context->capabilities(), &configurationStore,
        sessionReadiness, std::string(), &nowTracker);

    // The inference capability is registered on the session context so a
    // participant can invoke it over real TCP.
    ProtocolError registrationError;

    require(context->capabilities().registerLocal("native-engine", inferenceCapability.declaration(),
                                                  &inferenceCapability, registrationError),
            "the inference capability registers on the engine side");

    // A client peer over real TCP.
    const int descriptor = ::socket(AF_INET, SOCK_STREAM, 0);

    require(descriptor >= 0, "the client peer socket was created");

    if (descriptor < 0)
        return;

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<std::uint16_t>(listener->boundEndpoint().port));

    require(::connect(descriptor, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0,
            "the client peer connected over real TCP");

    require(writeFrame(descriptor, R"({"kind":"hello","participant":"verifier-peer"})"),
            "the peer announces its participant");

    require(driveUntil(machines, [&directory] { return directory->liveCount() > 0; }, 400),
            "the transport admitted the connection");

    const std::string payload =
        R"({"kind":"invoke","id":"verifier-peer:1","operation":"inference.chat",)"
        R"("content":{"prompt":"over the wire"}})";

    std::cout << "    transmitted payload: " << payload << '\n';

    require(writeFrame(descriptor, payload), "the inference invocation is transmitted");

    // Collect streamed information and the correlated terminal response.
    std::vector<Message> received;
    bool gotResult = false;
    FrameReader reader(descriptor);

    for (std::size_t pass = 0; pass < 3000 && !gotResult; ++pass)
    {
        std::string framePayload;

        if (!reader.next(machines, framePayload, 200))
            break;

        Message message;
        ProtocolError decodeError;

        if (!decodeMessage(framePayload, message, decodeError))
        {
            std::cout << "    decode failed: " << decodeError.message << '\n';
            continue;
        }

        std::cout << "    received: kind=" << static_cast<int>(message.kind)
                  << " id=" << message.id << " phase=" << static_cast<int>(message.phase) << '\n';

        received.push_back(message);

        if (message.kind == MessageKind::Result && message.id == "verifier-peer:1")
            gotResult = true;
    }

    require(gotResult, "the correlated terminal response arrived over the connection");

    std::size_t streamBegin = 0;
    std::size_t streamChunks = 0;
    std::size_t streamEnd = 0;

    for (const Message& message : received)
    {
        if (message.kind != MessageKind::Stream)
            continue;

        if (message.phase == StreamPhase::Begin)
            ++streamBegin;
        else if (message.phase == StreamPhase::Chunk)
            ++streamChunks;
        else if (isTerminalPhase(message.phase))
            ++streamEnd;
    }

    require(streamBegin >= 1, "the inference stream began over the protocol");
    require(streamChunks >= 2, "incremental inference information was delivered over the protocol");
    require(streamEnd >= 1, "the stream settled terminally over the protocol");

    for (const Message& message : received)
    {
        if (message.kind != MessageKind::Result || message.id != "verifier-peer:1")
            continue;

        require(message.succeeded, "the inference invocation succeeded through the session");

        std::string text;
        const Value* textValue = message.content.member("text");

        require(textValue != nullptr && textValue->asString(text) && text == "Over the wire",
                "the coherent result arrived correlated to its own request");

        std::string thinking;
        const Value* thinkingValue = message.content.member("thinking");

        require(thinkingValue != nullptr && thinkingValue->asString(thinking) && thinking == "Deliberating",
                "thinking content arrived distinctly from response content");
    }

    require(inferenceCapability.spawnedExecutionCount() >= 1,
            "the engine session spawned one independent execution for the invocation");
    require(inferenceCapability.settledExecutionCount() >= 1,
            "that execution settled");

    ::close(descriptor);
}

}

// The catalog fixture for the universal common parameters: one ordinary
// operation and one receiver-dependent resource operation, so the augmentation
// is exercised over both presentation forms.
std::vector<CapabilityDeclaration> purposeCatalog()
{
    std::vector<CapabilityDeclaration> catalog;

    CapabilityDeclaration declaration;
    declaration.namespaceName = "demo";

    OperationDeclaration echo;
    echo.name = "echo";
    echo.description = "Echo text.";

    ParameterDeclaration text;
    text.name = "text";
    text.type = "string";
    text.required = true;

    echo.parameters.push_back(text);
    declaration.operations.push_back(echo);

    ResourceDeclaration resource;
    resource.name = "session";
    resource.description = "A session resource.";
    resource.selectorParameter = "sessionId";

    OperationDeclaration read;
    read.name = "read";
    read.description = "Read a session.";
    read.receiverDependent = true;

    resource.operations.push_back(read);
    declaration.resources.push_back(resource);

    catalog.push_back(declaration);

    // A capability declared by the remotely bridged host: the augmentation is
    // implementation-language independent, so a bridged operation is offered the
    // same universal parameters as a native one.
    CapabilityDeclaration bridged;
    bridged.namespaceName = "bridge";
    bridged.description = "A remotely bridged capability.";
    bridged.origin = "typescript-extension-host";

    OperationDeclaration invoke;
    invoke.name = "invoke";
    invoke.description = "Invoke a bridged operation.";

    ParameterDeclaration expression;
    expression.name = "expression";
    expression.type = "string";
    expression.required = true;

    invoke.parameters.push_back(expression);
    bridged.operations.push_back(invoke);

    catalog.push_back(bridged);

    return catalog;
}

// The model-facing encoding of the universal common parameters: every applicable
// schema carries the purpose property, it is never a required property, and the
// common instruction is declared exactly once.
void checkCommonToolParameters()
{
    std::cout << "inference-common-tool-parameters\n";

    const std::vector<CapabilityDeclaration> catalog = purposeCatalog();
    const std::vector<CommonParameterDeclaration> offered = universalCommonParameters();

    ModelToolAdapter adapter;
    std::vector<Value> tools;
    std::string message;

    const std::size_t encoded = adapter.encodeCatalog(catalog, tools, message, offered);

    require(message.empty(), "the catalog encoded without a reported problem");
    require(encoded == 3 && tools.size() == 3,
            "the native operation, the resource operation and the bridged operation were encoded");

    const std::string instruction =
        "purpose: Provide for all tool calls. Describe the intended operation in 8 words or less.";

    for (std::size_t position = 0; position < tools.size(); ++position)
    {
        const Value* function = tools[position].member("function");

        require(function != nullptr && function->isObject(),
                "the encoded tool carries its function descriptor");

        if (function == nullptr || !function->isObject())
            continue;

        const Value* parameters = function->member("parameters");

        require(parameters != nullptr && parameters->isObject(),
                "the operation carries its parameter schema");

        if (parameters == nullptr || !parameters->isObject())
            continue;

        const Value* properties = parameters->member("properties");
        const Value* purpose = properties != nullptr ? properties->member("purpose") : nullptr;

        require(purpose != nullptr && purpose->isObject(),
                "every applicable model-facing schema carries the universal purpose parameter");

        if (purpose != nullptr && purpose->isObject())
        {
            const Value* declaredType = purpose->member("type");
            std::string type;

            require(declaredType != nullptr && declaredType->asString(type) && type == "string",
                    "the universal purpose parameter is declared as a string");
        }

        // Purpose is required by instruction, never by validation.
        const Value* required = parameters->member("required");
        bool purposeRequired = false;

        if (required != nullptr && required->isArray())
            for (std::size_t index = 0; index < required->size(); ++index)
            {
                const Value* entry = required->element(index);
                std::string name;

                if (entry != nullptr && entry->asString(name) && name == "purpose")
                    purposeRequired = true;
            }

        require(!purposeRequired, "the universal purpose parameter is never a required property");

        // The instruction is never duplicated into an individual declaration.
        const Value* description = function->member("description");
        std::string described;

        require(description == nullptr || !description->asString(described)
                    || described.find("Provide for all tool calls") == std::string::npos,
                "no individual tool declaration repeats the common instruction");
    }

    // One declaration site: the instruction is stated exactly once.
    const std::string section = adapter.commonParameterSection();

    std::size_t declarations = 0;
    std::size_t found = section.find(instruction);

    while (found != std::string::npos)
    {
        ++declarations;
        found = section.find(instruction, found + instruction.size());
    }

    require(declarations == 1, "the common instruction is declared exactly once");

    // Disabled configuration: neither the parameter nor the instruction is
    // offered to the model.
    ModelToolAdapter disabled;
    std::vector<Value> plainTools;
    std::string plainMessage;

    disabled.encodeCatalog(catalog, plainTools, plainMessage, std::vector<CommonParameterDeclaration>());

    require(plainMessage.empty() && plainTools.size() == 3,
            "the catalog still encodes when nothing is offered");

    bool purposeOffered = false;

    for (const Value& tool : plainTools)
    {
        const Value* function = tool.member("function");
        const Value* parameters = function != nullptr ? function->member("parameters") : nullptr;
        const Value* properties = parameters != nullptr ? parameters->member("properties") : nullptr;

        if (properties != nullptr && properties->member("purpose") != nullptr)
            purposeOffered = true;
    }

    require(!purposeOffered, "a disabled configuration omits the purpose parameter");
    require(disabled.commonParameterSection().empty(),
            "a disabled configuration states no common instruction to the model");
}

// Purpose is descriptive metadata: it never gates execution and is never
// forwarded as an operation-specific argument.
void checkPurposeMetadata()
{
    std::cout << "inference-purpose-metadata\n";

    const std::vector<CapabilityDeclaration> catalog = purposeCatalog();

    ModelToolAdapter adapter;
    std::vector<Value> tools;
    std::string message;

    adapter.encodeCatalog(catalog, tools, message, universalCommonParameters());

    require(message.empty(), "the catalog encoded without a reported problem");

    // The argument set is assembled through the engine value representation,
    // exactly as the provider's stream produces it.
    Value statedArguments = Value::object();
    statedArguments.setMember("purpose", Value::text("Read the configuration file"));
    statedArguments.setMember("text", Value::text("config.json"));

    const CanonicalToolCall stated =
        adapter.translateCall(0, "call_1", "demo_echo", statedArguments.serialize());

    require(stated.complete && stated.operationResolved && stated.operation == "demo.echo"
                && stated.argumentsParsed && stated.problem.empty(),
            "a call carrying a purpose remains a complete coherent invocation");
    require(stated.purpose == "Read the configuration file",
            "the stated purpose is carried as canonical invocation metadata");
    require(stated.arguments.member("purpose") == nullptr,
            "the purpose is not forwarded as an operation-specific argument");

    std::string text;

    require(stated.arguments.member("text") != nullptr
                && stated.arguments.member("text")->asString(text) && text == "config.json",
            "the operation's own arguments are carried unchanged");

    // A missing purpose is reported as absence and is never fabricated.
    Value plainArguments = Value::object();
    plainArguments.setMember("text", Value::text("config.json"));

    const CanonicalToolCall absent =
        adapter.translateCall(1, "call_2", "demo_echo", plainArguments.serialize());

    require(absent.complete && absent.purpose.empty(),
            "a call without a purpose stays complete with no purpose stated");

    // Empty, excessive and malformed purpose metadata never prevent execution.
    Value emptyPurpose = Value::object();
    emptyPurpose.setMember("purpose", Value::text(""));
    emptyPurpose.setMember("text", Value::text("config.json"));

    const CanonicalToolCall empty =
        adapter.translateCall(2, "call_3", "demo_echo", emptyPurpose.serialize());

    require(empty.complete && empty.problem.empty(),
            "an empty purpose does not make the invocation incomplete");

    Value excessivePurpose = Value::object();
    excessivePurpose.setMember("purpose", Value::text(
        "Read the configuration file at the workspace root and report every setting it carries in full detail"));
    excessivePurpose.setMember("text", Value::text("config.json"));

    const CanonicalToolCall excessive =
        adapter.translateCall(3, "call_4", "demo_echo", excessivePurpose.serialize());

    require(excessive.complete && excessive.problem.empty(),
            "the eight-word limit is not enforced and does not make the invocation incomplete");

    Value malformedPurpose = Value::object();
    malformedPurpose.setMember("purpose", Value::integer(42));
    malformedPurpose.setMember("text", Value::text("config.json"));

    const CanonicalToolCall malformed =
        adapter.translateCall(4, "call_5", "demo_echo", malformedPurpose.serialize());

    require(malformed.complete && malformed.problem.empty() && malformed.purpose.empty()
                && malformed.arguments.member("purpose") == nullptr,
            "malformed purpose metadata is reported as absence and never blocks the operation");

    // A fragment that never completed reports its incompleteness; no purpose is
    // invented from argument text that never parsed.
    const CanonicalToolCall fragment =
        adapter.translateCall(5, "call_6", "demo_echo", "{\"purpose\":\"Reading");

    require(!fragment.complete && fragment.purpose.empty(),
            "an incomplete call reports its incompleteness and states no purpose");

    // The common instruction leads the request exactly once.
    std::vector<CanonicalMessage> messages;
    messages.push_back(CanonicalMessage{ MessageRole::User, "Do the work", "", "", "" });

    adapter.applyCommonParameterInstruction(messages);

    require(messages.size() == 2 && messages.front().role == MessageRole::System
                && messages.front().content == adapter.commonParameterSection(),
            "the common instruction leads the request exactly once");

    ModelToolAdapter disabled;
    std::vector<Value> plainTools;
    std::string plainMessage;

    disabled.encodeCatalog(catalog, plainTools, plainMessage);

    std::vector<CanonicalMessage> plainMessages;
    plainMessages.push_back(CanonicalMessage{ MessageRole::User, "Do the work", "", "", "" });

    disabled.applyCommonParameterInstruction(plainMessages);

    require(plainMessages.size() == 1,
            "a disabled configuration adds no instruction to the request");
}

// The engine setting: enabled by default, read through the existing engine
// configuration infrastructure, and a value of another kind is reported.
void checkInvocationPurposeSetting()
{
    std::cout << "inference-invocation-purpose-setting\n";

    ModelToolSettings settings;

    require(settings.invocationPurpose,
            "the setting is enabled by default");
    require(settings.offeredParameters().size() == 1
                && settings.offeredParameters().front().name == "purpose",
            "the enabled setting offers the universal purpose parameter");

    std::string message;
    LoadDiagnostic diagnostic;

    // An absent configuration states the documented default, never an error.
    Configuration absent;

    require(ModelToolSettings::loadFromConfiguration(absent, settings, message) && message.empty(),
            "an absent configuration states the documented default");
    require(settings.invocationPurpose && settings.offeredParameters().size() == 1,
            "the default-enabled setting still offers the parameter");

    Configuration disabled;

    require(loadText("{\"tools\":{\"invocationPurpose\":false}}", "fixture", disabled, diagnostic)
                && diagnostic.succeeded(),
            "the configuration text loaded");

    require(ModelToolSettings::loadFromConfiguration(disabled, settings, message) && message.empty(),
            "the configured value was read");
    require(!settings.invocationPurpose && settings.offeredParameters().empty(),
            "a disabled configuration offers no universal parameter");

    Configuration wrongKind;

    require(loadText("{\"tools\":{\"invocationPurpose\":\"yes\"}}", "fixture", wrongKind, diagnostic)
                && diagnostic.succeeded(),
            "the configuration text loaded");

    require(!ModelToolSettings::loadFromConfiguration(wrongKind, settings, message) && !message.empty(),
            "a value of the wrong kind is reported rather than coerced");
}

// Mission 21: the provider-reported rejected tool invocation is interpreted
// at the provider adapter boundary into canonical form. The Strata contract
// reports it through the `strata_rejected_tool_calls` response member; the
// driver names that report here and produces canonical facts only, naming no
// provider format above the boundary. The rejection is reported evidence and
// the recovery direction it implies: nothing is executed or translated, absence
// stays absence, and every reported element yields exactly one canonical
// rejection with a stable identity.
void checkRejectedToolCallsInterpretation()
{
    std::cout << "inference-rejected-tool-calls-interpretation\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"strata_rejected_tool_calls\":["
                      "{\"id\":\"call-rej\",\"name\":\"undeclared_tool\","
                      "\"reason\":\"the function is not declared\","
                      "\"arguments\":\"{\\\"path\\\":\\\"notes.txt\\\"}\","
                      "\"rejected_at_ms\":1700000000000},"
                      "{\"name\":\"another_undeclared\"}],"
                      "\"choices\":[{\"delta\":{\"content\":\"I attempted an undeclared tool.\"},"
                      "\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text("attempt the undeclared tool"));
    request.correlationId = "fixture:rejected-calls";
    request.emitter = &emitter;

    ProtocolError error;

    InvocationOutcome outcome = engine.capability->invoke(request, error);

    require(outcome.deferred, "the chat invocation is claimed for deferred settlement");

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:rejected-calls"); }, 4000),
            "the request settled");

    const auto settled = emitter.settlements.find("fixture:rejected-calls");

    require(settled != emitter.settlements.end() && settled->second.succeeded,
            "the request settled successfully");

    // Every reported rejection is published as its own canonical event.
    const std::vector<Value> rejectionChunks = emitter.chunksOf("tool-rejected");

    require(rejectionChunks.size() == 2, "each reported rejection is published as its own event");

    if (rejectionChunks.size() == 2)
    {
        const Value& first = rejectionChunks[0];
        const Value& second = rejectionChunks[1];

        std::string name;
        std::string reason;
        std::string callId;
        std::string eventId;
        std::string arguments;
        std::int64_t index = -1;

        require(first.member("functionName") != nullptr &&
                first.member("functionName")->asString(name) && name == "undeclared_tool",
                "the rejected tool is named exactly as the provider reported it");

        require(first.member("reason") != nullptr &&
                first.member("reason")->asString(reason) &&
                reason == "the function is not declared",
                "the provider's own reported reason is preserved exactly");

        require(first.member("callId") != nullptr &&
                first.member("callId")->asString(callId) && callId == "call-rej",
                "the provider-assigned call identity is preserved");

        require(first.member("eventId") != nullptr &&
                first.member("eventId")->asString(eventId) && eventId == "call-rej",
                "the rejection event identity is the provider call identity");

        require(first.member("arguments") != nullptr &&
                first.member("arguments")->asString(arguments) &&
                arguments == "{\"path\":\"notes.txt\"}",
                "the available argument text is preserved exactly as streamed");

        require(first.member("callIndex") != nullptr &&
                first.member("callIndex")->asInteger(index) && index == 0,
                "the reported index of the first rejection is carried");

        // The second element supplies no call identity, no reason and no
        // arguments: absence stays absence and is never invented, and the
        // identity derives from the function name with its reported index.
        require(second.member("functionName") != nullptr &&
                second.member("functionName")->asString(name) &&
                name == "another_undeclared",
                "the second rejection names its tool exactly as reported");

        require(second.member("reason") == nullptr,
                "an unreported reason stays absent and is never invented");

        require(second.member("callId") != nullptr &&
                second.member("callId")->asString(callId) && callId.empty(),
                "an unreported call identity stays absent and is never invented");

        require(second.member("eventId") != nullptr &&
                second.member("eventId")->asString(eventId) &&
                eventId == "another_undeclared|1",
                "the derived event identity carries the function name with its reported index");

        require(second.member("callIndex") != nullptr &&
                second.member("callIndex")->asInteger(index) && index == 1,
                "the reported index of the second rejection is carried");
    }

    // The settled outcome reports the rejections as evidence, never as
    // dispatchable invocations.
    if (settled != emitter.settlements.end())
    {
        const Value* count = settled->second.result.member("rejectedToolCallCount");
        std::int64_t rejectedCount = -1;

        require(count != nullptr && count->asInteger(rejectedCount) && rejectedCount == 2,
                "the settled outcome reports every rejection the provider reported");

        const Value* rejected = settled->second.result.member("rejectedToolCalls");

        require(rejected != nullptr && rejected->isArray() && rejected->size() == 2,
                "the settled outcome carries each rejection as its own reported fact");

        const Value* toolCalls = settled->second.result.member("toolCalls");

        require(toolCalls != nullptr && toolCalls->isArray() && toolCalls->size() == 0,
                "a rejected invocation is never translated into a dispatchable call");
    }

    require(server.connectionsHandled() == 1, "exactly one fixture connection was served");
}

// Mission 21: the provider-facing serialization boundary guarantees valid
// UTF-8 in every outgoing request. Committed evidence stays byte-exact and
// only the outgoing serialization is repaired, so a session whose committed
// history carries invalid sequences becomes usable again without its history
// being modified or deleted.
void checkInvalidUtf8RequestRepaired()
{
    std::cout << "inference-invalid-utf8-request-repaired\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    // The observed failure shape: a lead byte with an invalid continuation byte.
    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt", Value::text(std::string("read \xc3\x41 file")));
    request.correlationId = "fixture:invalid-utf8";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:invalid-utf8"); }, 4000),
            "the request settled");

    const std::string body = server.lastRequestBody();

    require(!body.empty(), "the outgoing request body was received");

    if (!body.empty())
    {
        require(text::isValidUtf8(body), "the outgoing request body carries valid UTF-8");
        require(body.find("\xc3\x41") == std::string::npos,
                "the invalid sequence does not reach the provider");
        require(body.find("\xef\xbf\xbd") != std::string::npos,
                "the invalid sequence is replaced with the Unicode replacement character");
        require(body.find("read ") != std::string::npos && body.find(" file") != std::string::npos,
                "the valid neighbours of the invalid sequence are preserved exactly");
        require(body.find("\"model\"") != std::string::npos,
                "the request remains a coherent provider request after repair");
    }
}

// Mission 21: valid UTF-8 is preserved exactly at the serialization boundary.
// Nothing valid is altered, replaced or counted as repaired, so a healthy
// session's requests stay byte-exact.
void checkValidUtf8RequestPreserved()
{
    std::cout << "inference-valid-utf8-request-preserved\n";

    FixtureHttpServer server;
    std::string message;

    require(server.start(message), "the fixture server started");

    if (!server.start(message))
        return;

    server.setScript(ResponseScript{
        200,
        {
            sseRecord("{\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}"),
            sseRecord("[DONE]")
        },
        0
    });

    FixtureEngine engine;

    require(engine.assemble(server), "the fixture engine assembled");

    RecordingEmitter emitter;

    InvocationRequest request;
    request.operation = "inference.chat";
    request.arguments = Value::object();
    request.arguments.setMember("prompt",
                                Value::text(std::string("caf\xc3\xa9 \xe2\x9c\x93 \xf0\x9f\x8c\x8d")));
    request.correlationId = "fixture:valid-utf8";
    request.emitter = &emitter;

    ProtocolError error;

    engine.capability->invoke(request, error);

    require(driveUntil(engine.machines, [&emitter] { return emitter.settled("fixture:valid-utf8"); }, 4000),
            "the request settled");

    const std::string body = server.lastRequestBody();

    require(!body.empty(), "the outgoing request body was received");

    if (!body.empty())
    {
        require(text::isValidUtf8(body), "the outgoing request body carries valid UTF-8");
        require(body.find("caf\xc3\xa9") != std::string::npos,
                "a two-byte character is preserved exactly, never altered");
        require(body.find("\xe2\x9c\x93") != std::string::npos,
                "a three-byte character is preserved exactly, never altered");
        require(body.find("\xf0\x9f\x8c\x8d") != std::string::npos,
                "a four-byte character is preserved exactly, never altered");
        require(body.find("\xef\xbf\xbd") == std::string::npos,
                "valid text introduces no replacement character");
    }
}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cerr << "usage: engine_inference_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "inference-sse-fragmented-delivery")
        checkSseFragmentedDelivery();
    else if (check == "inference-thinking-and-content")
        checkThinkingAndContent();
    else if (check == "inference-multiple-tool-calls")
        checkMultipleToolCalls();
    else if (check == "inference-malformed-tool-call")
        checkMalformedToolCall();
    else if (check == "inference-provider-error")
        checkProviderError();
    else if (check == "inference-connection-loss")
        checkConnectionLoss();
    else if (check == "inference-timeout")
        checkTimeout();
    else if (check == "inference-cancellation")
        checkCancellation();
    else if (check == "inference-concurrent-requests")
        checkConcurrentRequests();
    else if (check == "inference-independent-progression")
        checkIndependentProgression();
    else if (check == "inference-clean-shutdown")
        checkCleanShutdown();
    else if (check == "inference-model-discovery")
        checkModelDiscovery();
    else if (check == "inference-tool-adapter-translation")
        checkToolAdapterTranslation();
    else if (check == "inference-provider-absence")
        checkProviderAbsence();
    else if (check == "inference-no-global-state")
        checkNoGlobalState();
    else if (check == "inference-frame-reader-retention")
        checkFrameReaderRetention();
    else if (check == "inference-session-integration")
        checkSessionIntegration();
    else if (check == "inference-final-sse-record-and-drainage")
        checkFinalSseRecordAndDrainage();
    else if (check == "inference-common-tool-parameters")
        checkCommonToolParameters();
    else if (check == "inference-purpose-metadata")
        checkPurposeMetadata();
    else if (check == "inference-invocation-purpose-setting")
        checkInvocationPurposeSetting();
    else if (check == "inference-rejected-tool-calls-interpretation")
        checkRejectedToolCallsInterpretation();
    else if (check == "inference-invalid-utf8-request-repaired")
        checkInvalidUtf8RequestRepaired();
    else if (check == "inference-valid-utf8-request-preserved")
        checkValidUtf8RequestPreserved();
    else
    {
        std::cerr << "unknown check: " << check << '\n';
        return 2;
    }

    if (failedAssertions > 0)
    {
        std::cout << check << ": " << failedAssertions << " assertion(s) failed\n";
        return 1;
    }

    std::cout << check << ": all assertions passed\n";
    return 0;
}