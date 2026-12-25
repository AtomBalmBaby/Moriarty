#ifndef MORIARTY_ENGINE_INFERENCE_PROVIDER_H
#define MORIARTY_ENGINE_INFERENCE_PROVIDER_H

//
// The common inference provider contract and the canonical inference result
// representation (the inference provider communication mission, §1 and §6).
//
// Providers are drivers, not architectural dependencies of the engine:
//
//  - The engine depends only on the interfaces below. No provider's message
//    format, tool-call syntax or transport leaks above this boundary.
//  - Providers are independently registered in an InferenceProviderRegistry.
//    Adding another provider does not require changes to any consumer: the
//    state-machine execution, the capability implementation, the protocol and
//    the dashboard are unchanged.
//  - The existing TypeScript inference engine was examined for compatibility
//    knowledge only (its OpenAI-compatible streaming field vocabulary, the
//    Strata/llama.cpp `prompt_progress` contract and its reasoning-field
//    aliases). It is not ported here and the extension's active provider
//    assignments are untouched.
//
// The separation maintained here:
//
//  1. Provider configuration and discovery come from the existing provider
//     configuration interpretation (Assignment 3.1); nothing is invented.
//  2. Provider-specific request and response representation lives inside each
//     provider implementation.
//  3. Network communication lives in the HTTP boundary (http_stream.h).
//  4. Streaming response interpretation lives in the SSE boundary
//     (sse_parser.h) and inside the provider's chunk interpretation.
//  5. Canonical inference events and results are the vocabulary below; they
//     name no provider and no transport.
//  6. Model-specific tool-call encoding and decoding live in the model tool
//     adapter (model_tool_adapter.h), over the universal capability contract.
//
// Information actually reported by the provider is distinguished from
// information estimated locally throughout: provider usage, provider progress
// and provider finish reasons carry their own reported flags; nothing here
// fabricates a counter that the provider did not send.
//

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "moriarty/engine/protocol.h"
#include "moriarty/engine/provider_configuration.h"

namespace moriarty::engine::inference
{

// ---------------------------------------------------------------------------
// Canonical request representation.
// ---------------------------------------------------------------------------

enum class MessageRole
{
    System,
    User,
    Assistant,
    Tool
};

struct CanonicalMessage
{
    MessageRole role = MessageRole::User;
    std::string content;
    std::string toolCallId;
    std::string toolName;
    std::string toolArguments;
};

struct SamplingParameters
{
    std::optional<double> temperature;
    std::optional<std::int64_t> maxTokens;
    std::optional<double> topP;

    // The configured reasoning effort, when the provider entry carries one.
    std::optional<std::string> reasoningEffort;

    // The reasoning token budget the request is asked for, when the provider
    // entry is one that takes a count rather than an effort (Mission 13.1).
    // Absence means Auto: no budget is asked for and the server decides.
    std::optional<std::int64_t> reasoningBudgetTokens;

    // Whether the provider entry this request resolved to actually supports
    // reasoning-budget control. A provider that does not is reported truthfully;
    // no different budget is silently substituted in its place.
    bool reasoningBudgetSupported = false;
};

// ---------------------------------------------------------------------------
// Canonical tool-call representation.
// ---------------------------------------------------------------------------
//
// A completed model tool call, translated into canonical capability form. A
// call is executable only when `complete` is true: fully assembled from the
// stream, with arguments parsed into a coherent object, and with its model
// function name resolved to a registered capability operation. Incomplete or
// malformed calls are reported as such and are never dispatched.
//
struct CanonicalToolCall
{
    // The provider's own position index within the streamed call sequence.
    std::int64_t index = 0;

    // The provider-assigned call identity, when the provider supplied one.
    std::string callId;

    // The model-facing function name exactly as the provider reported it.
    std::string functionName;

    // The canonical dotted capability operation after adapter translation.
    std::string operation;
    bool operationResolved = false;

    // The receiver discriminator when the operation is receiver-dependent.
    std::string receiver;

    // The model's own statement of the intended operation, extracted from the
    // call when it supplied one. Empty when the model supplied none: absence is
    // reported as absence, never fabricated. Descriptive metadata only, never an
    // execution prerequisite, and never carried as an operation argument.
    std::string purpose;

    // Canonical parsed arguments.
    protocol::Value arguments;

    // Whether the arguments were fully assembled and parsed as an object.
    bool argumentsParsed = false;

    // The argument text as accumulated from the stream, preserved exactly as
    // available regardless of whether it parsed into a coherent object. An
    // incomplete call keeps its available arguments in its committed record.
    std::string rawArguments;

    // Whether this call is a coherent, complete invocation. True only when the
    // call finished, its arguments parsed and its operation resolved.
    bool complete = false;

    // Why the call is not complete, when it is not. Reported, never inferred.
    std::string problem;
};

// ---------------------------------------------------------------------------
// Provider-reported measurements.
// ---------------------------------------------------------------------------

// Token usage, when the provider supplied it. `reported` distinguishes real
// provider information from the absence of it; zero is never substituted for
// an absent counter.
struct ProviderUsage
{
    bool reported = false;
    std::int64_t promptTokens = 0;
    std::int64_t completionTokens = 0;
    std::int64_t totalTokens = 0;
};

// Prefill progress reported by the provider (the Strata/llama.cpp-compatible
// `prompt_progress` event). `cache` is the reused prefix; meaningful progress
// is (processed - cache) / (total - cache), per the established contract. The
// raw counters are carried as reported.
struct ProviderProgress
{
    bool reported = false;
    std::int64_t total = 0;
    std::int64_t cache = 0;
    std::int64_t processed = 0;
    std::int64_t timeMs = 0;
};

// ---------------------------------------------------------------------------
// Canonical incremental events (NOW) and the completed result.
// ---------------------------------------------------------------------------

enum class InferenceEventKind
{
    // The request was submitted to the provider.
    Submitted,

    // Provider-reported prefill progress.
    PrefillProgress,

    // One increment of thinking/reasoning content.
    Thinking,

    // One increment of assistant response content.
    Content,

    // A tool call started: its identity and model function name became known.
    ToolCallStarted,

    // One increment of a tool call's argument text.
    ToolCallArguments,

    // A tool call settled into a coherent object, complete or reported
    // incomplete; `complete` states which.
    ToolCallSettled,

    // A tool invocation the provider itself rejected and reported through its
    // response metadata (Mission 21). Provider-independent canonical form; the
    // rejection is evidence and a recovery direction, never an execution.
    ToolCallRejected,

    // Provider-reported usage counters.
    Usage,

    // The provider's finish reason.
    FinishReason
};

// A provider-rejected tool invocation (Mission 21): the provider itself
// refused a model-generated tool call and reported that refusal through its
// response metadata. This is provider-independent canonical form: the driver
// interprets the provider's own report inside its boundary and names no
// provider format above it. Nothing here executes or translates the call;
// the rejection is reported evidence and the recovery direction it implies.
struct RejectedToolCall
{
    // The provider-assigned call identity, when the provider supplied one.
    std::string callId;

    // The model-facing function name exactly as the provider reported it.
    std::string functionName;

    // The provider's own reported reason for the rejection, when supplied.
    // Absence stays absence and is never invented.
    std::string reason;

    // The call's available argument text, exactly as the provider streamed it.
    std::string arguments;

    // The provider-reported index of the call within the streamed sequence.
    std::int64_t index = 0;

    // The stable identity of this rejection event: the provider's own call
    // identity when it supplied one, otherwise the function name together
    // with the provider-reported index. Duplicate notifications of the same
    // rejection event carry the same identity and are coalesced.
    std::string eventId;

    // When the provider reported the rejection, in epoch milliseconds.
    // Zero when the provider never reported a time; nothing is estimated.
    std::int64_t reportedAtMs = 0;
};

struct InferenceEvent
{
    InferenceEventKind kind = InferenceEventKind::Submitted;

    // Text for Thinking and Content increments, and for the finish reason.
    std::string text;

    ProviderProgress progress;
    ProviderUsage usage;

    CanonicalToolCall toolCall;

    // The provider-rejected tool invocation when this event reports one.
    RejectedToolCall rejectedCall;
};

// The coherent completed result of one inference request. Live increments are
// observable separately while the request runs; this object is independent of
// the live stream and available after it ends. It prepares the contract for
// the authoritative NOW/WAS storage architecture; durable session persistence
// itself belongs to Mission 10 and is not implemented here.
struct InferenceResult
{
    bool succeeded = false;

    // Assistant response content, accumulated from the stream.
    std::string text;

    // Thinking/reasoning content, accumulated separately.
    std::string thinking;

    // Every tool call the provider produced, each with its own completeness.
    std::vector<CanonicalToolCall> toolCalls;

    // The provider's finish reason as reported. Empty when none was reported.
    std::string finishReason;

    ProviderUsage usage;
    ProviderProgress lastProgress;

    // Chunk payloads the provider sent that could not be interpreted. Counted
    // and reported, never silently discarded and never coerced into content.
    std::size_t malformedChunkCount = 0;

    // Every tool invocation the provider rejected and reported through its
    // response metadata, each with its own reported facts. Preserved as
    // evidence and preserved in WAS; never dispatchable from anywhere.
    std::vector<RejectedToolCall> rejectedCalls;

    protocol::ProtocolError error;
};

// ---------------------------------------------------------------------------
// Session configuration derived from an existing provider configuration entry.
// ---------------------------------------------------------------------------

struct ProviderSessionConfig
{
    // Endpoint composition from the provider entry.
    std::string protocol;
    std::string hostname;
    std::int64_t port = 0;
    std::string path;

    std::string model;

    // The configured credential, when one is actually available. It is used
    // only for the outgoing request header; it is never stored, printed or
    // echoed. The existing configuration normally carries no credential, so
    // this is normally empty and credential resolution remains the documented
    // host boundary.
    std::string apiKey;

    // Whether to request provider progress reporting (`return_progress`),
    // which the Strata/llama.cpp-compatible contract supports.
    bool returnProgress = false;

    // Pre-encoded model-facing tool descriptors, produced by the model tool
    // adapter from the registered capability catalog. Empty when no tools.
    std::vector<protocol::Value> tools;

    SamplingParameters sampling;

    // The known context limit in tokens, when discovery or configuration
    // established one. Used only for reported context utilization; absence is
    // reported as absence.
    std::optional<std::int64_t> contextLimitTokens;
};

// ---------------------------------------------------------------------------
// One streaming inference session.
// ---------------------------------------------------------------------------

// One raw assembled tool call, exactly as the provider streamed it: the
// model-facing function name and the accumulated argument text. This is the
// provider's own report, not a canonical invocation; the model tool adapter
// above translates it. Multiple independent sessions coexist; none of them is
// global state.
struct RawToolCall
{
    std::int64_t index = 0;
    std::string callId;
    std::string functionName;
    std::string arguments;
    bool started = false;
};

enum class SessionStatus
{
    // Submitted but the transfer has not started or not produced a response yet.
    Submitted,

    // The transfer is running and bytes may be received.
    Running,

    // The stream ended with a terminal interpretation. Check the error.
    Completed,

    // The stream failed. The reported cause is in errorDescription.
    Failed,

    // Cancellation aborted the transfer.
    Aborted
};

class InferenceSession
{
public:
    virtual ~InferenceSession() = default;

    InferenceSession() = default;

    InferenceSession(const InferenceSession&) = delete;
    InferenceSession& operator=(const InferenceSession&) = delete;

    // Request cancellation. It establishes nothing about the outcome; the
    // status and the settled result report what actually happened.
    virtual void cancel() = 0;

    // Interpret received bytes into canonical events within a bounded increment.
    // Returns promptly; the network worker runs in its own context.
    virtual void poll(std::vector<InferenceEvent>& events) = 0;

    virtual SessionStatus status() const = 0;

    // The reported cause of a failure, abort or non-2xx response. Empty when none.
    virtual std::string errorDescription() const = 0;

    // The HTTP response code, or 0 when no response was received.
    virtual long httpStatus() const = 0;

    // Bytes received by the transport, whether interpreted or not.
    virtual std::size_t bytesReceived() const = 0;

    // Provider-reported usage and progress as accumulated so far.
    virtual ProviderUsage usage() const = 0;
    virtual ProviderProgress progress() const = 0;

    // Every tool call the provider streamed, assembled exactly as reported.
    // Empty for a provider that reported none.
    virtual std::vector<RawToolCall> rawToolCalls() const { return {}; }

    // Every tool invocation the provider rejected and reported through its
    // response metadata, interpreted into canonical form inside the driver.
    // Empty for a provider that reported none.
    virtual std::vector<RejectedToolCall> rejectedToolCalls() const { return {}; }

    // Chunk payloads the provider sent that could not be interpreted.
    virtual std::size_t malformedChunkCount() const { return 0; }
};

// ---------------------------------------------------------------------------
// Model discovery.
// ---------------------------------------------------------------------------

struct DiscoveredModel
{
    std::string id;

    // The context limit in tokens when the provider's listing reported one.
    std::optional<std::int64_t> contextTokens;

    // The provider's own ownership label when reported.
    std::string ownedBy;
};

// ---------------------------------------------------------------------------
// The provider implementation contract.
// ---------------------------------------------------------------------------

class InferenceProvider
{
public:
    virtual ~InferenceProvider() = default;

    InferenceProvider() = default;

    InferenceProvider(const InferenceProvider&) = delete;
    InferenceProvider& operator=(const InferenceProvider&) = delete;

    // The driver's name, for reporting.
    virtual std::string name() const = 0;

    // Whether this driver can communicate with the configured entry. A
    // sign-in, Copilot, gateway or unknown-kind entry is not supported by an
    // endpoint driver, and that is reported rather than accommodated.
    virtual bool supports(const provider::ProviderEntry& entry) const = 0;

    // Discover the models the configured endpoint serves. This performs a
    // blocking network operation, so the caller must isolate it in its own
    // execution context; it never runs inside a scheduling opportunity.
    virtual std::vector<DiscoveredModel> discoverModels(const provider::ProviderEntry& entry,
                                                        std::string& message) = 0;

    // Begin one streaming request. Non-blocking: the network work runs in the
    // session's own isolated context. Returns null when the request could not
    // be started, with the reported cause in `message`.
    virtual std::shared_ptr<InferenceSession> startSession(const ProviderSessionConfig& config,
                                                            const std::vector<CanonicalMessage>& messages,
                                                            std::string& message) = 0;
};

// ---------------------------------------------------------------------------
// Independently registered providers.
// ---------------------------------------------------------------------------

class InferenceProviderRegistry
{
public:
    InferenceProviderRegistry() = default;

    InferenceProviderRegistry(const InferenceProviderRegistry&) = delete;
    InferenceProviderRegistry& operator=(const InferenceProviderRegistry&) = delete;

    // Register one driver. Registration beyond the bound is refused explicitly.
    bool addProvider(std::shared_ptr<InferenceProvider> provider, std::string& message);

    // The first registered driver that can communicate with the entry. Null
    // when none can: an absent or unsupported provider is reported by its
    // absence here, and the engine and every other subsystem still operate.
    std::shared_ptr<InferenceProvider> selectFor(const provider::ProviderEntry& entry) const;

    std::size_t size() const;

    std::vector<std::string> names() const;

    std::size_t refusedRegistrationCount() const;

    static constexpr std::size_t maximumProviders = 16;

private:
    std::vector<std::shared_ptr<InferenceProvider>> providers_;
    std::size_t refusedRegistrationCount_ = 0;
};

}

#endif // MORIARTY_ENGINE_INFERENCE_PROVIDER_H