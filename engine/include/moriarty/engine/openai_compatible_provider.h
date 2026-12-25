#ifndef MORIARTY_ENGINE_OPENAI_COMPATIBLE_PROVIDER_H
#define MORIARTY_ENGINE_OPENAI_COMPATIBLE_PROVIDER_H

//
// The OpenAI-compatible streaming inference provider (the inference provider
// communication mission, §2): the driver required to communicate with Strata
// and the other servers that serve the conventional OpenAI-compatible chat
// completions interface.
//
// Compatibility knowledge examined from the existing TypeScript inference
// engine, not ported:
//
//  - The streaming request asks for usage with `stream_options.include_usage`.
//  - The Strata/llama.cpp-compatible contract accepts `return_progress: true`
//    and emits a top-level `prompt_progress` event with total, cache, processed
//    and time_ms counters, where cache is the reused prefix.
//  - Thinking content may arrive as `reasoning_content`, `reasoning` or
//    `thinking`; all three aliases are recognized and reported distinctly from
//    assistant content.
//  - Tool calls arrive as incremental `tool_calls` deltas keyed by index, with
//    `function.name` and fragmented `function.arguments`.
//  - The terminal marker is the `data: [DONE]` payload.
//
// Provider-specific request and response representation, SSE interpretation
// and tool-call assembly live inside this driver. The HTTP transport and the
// SSE boundary are separate components below it. The canonical events above it
// name no provider format. Canonical translation of tool calls belongs to the
// model tool adapter held above the provider, so this driver reports raw
// assembled calls exactly as the provider streamed them.
//

#include <cstddef>
#include <chrono>
#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/http_stream.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/sse_parser.h"

namespace moriarty::engine::inference
{

struct OpenAiCompatibleSettings
{
    // Bounded receive buffering owned by the HTTP transport.
    std::size_t maximumBufferedStreamBytes = 1u * 1024u * 1024u;

    // Bounded bytes interpreted per streaming opportunity.
    std::size_t interpretationChunkBytes = 64u * 1024u;

    // The transport's own total bound. Zero leaves the transport default.
    std::chrono::milliseconds totalTimeout{ 0 };

    bool validate(std::string& message) const;
};

// One streaming session against an OpenAI-compatible endpoint. It owns its
// transfer and its incremental SSE parser. Multiple independent sessions
// coexist; none of them is global state.
class OpenAiSession final : public InferenceSession
{
public:
    OpenAiSession(const ProviderSessionConfig& config,
                  const std::vector<CanonicalMessage>& messages,
                  OpenAiCompatibleSettings settings);

    ~OpenAiSession() override;

    OpenAiSession(const OpenAiSession&) = delete;
    OpenAiSession& operator=(const OpenAiSession&) = delete;

    void cancel() override;
    void poll(std::vector<InferenceEvent>& events) override;
    SessionStatus status() const override;
    std::string errorDescription() const override;
    long httpStatus() const override;
    std::size_t bytesReceived() const override;
    ProviderUsage usage() const override;
    ProviderProgress progress() const override;

    // The finish reason as reported by the provider, empty when none.
    std::string finishReason() const;

    // Every tool call the provider streamed, assembled by index, exactly as
    // reported. Translation into canonical form belongs to the adapter above.
    std::vector<RawToolCall> rawToolCalls() const;

    // Every tool invocation the provider rejected and reported through its
    // response metadata (the Strata `strata_rejected_tool_calls` contract and
    // the equivalent reports of other servers), interpreted here at the
    // provider adapter boundary into canonical form. These are reported
    // rejections, never executions; the consumer preserves them as evidence
    // and arranges the recovery direction.
    std::vector<RejectedToolCall> rejectedToolCalls() const override;

    // The number of invalid UTF-8 sequences repaired at this provider-facing
    // serialization boundary. A truthful repair fact: the committed evidence
    // stays byte-exact and only the outgoing request serialization was
    // repaired, so a previously affected session recovers without its
    // committed history being modified. Zero when nothing was repaired;
    // nothing is estimated.
    std::size_t sanitizedSequenceCount() const;

    // Chunk payloads the provider sent that could not be interpreted.
    std::size_t malformedChunkCount() const override;

private:
    struct ToolCallAssembly
    {
        std::string callId;
        std::string functionName;
        std::string arguments;
        bool started = false;
    };

    // Interpret one SSE data payload into events. Reports malformed payloads
    // by count rather than discarding them silently.
    void interpretPayload(const std::string& payload, std::vector<InferenceEvent>& events);

    // Finalize when the transfer ended.
    void finalize();

    ProviderSessionConfig config_;
    OpenAiCompatibleSettings settings_;

    std::unique_ptr<http::HttpStreamTransfer> transfer_;
    sse::SseParser parser_;

    std::unordered_map<std::int64_t, ToolCallAssembly> toolCalls_;
    std::vector<std::int64_t> toolCallOrder_;

    ProviderUsage usage_;
    ProviderProgress progress_;
    std::string finishReason_;

    std::size_t malformedChunkCount_ = 0;
    std::vector<RejectedToolCall> rejectedToolCalls_;
    std::size_t sanitizedSequences_ = 0;
    SessionStatus status_ = SessionStatus::Submitted;
    std::string errorDescription_;
    bool finalized_ = false;
};

class OpenAiCompatibleProvider final : public InferenceProvider
{
public:
    explicit OpenAiCompatibleProvider(OpenAiCompatibleSettings settings = OpenAiCompatibleSettings());

    std::string name() const override;
    bool supports(const provider::ProviderEntry& entry) const override;
    std::vector<DiscoveredModel> discoverModels(const provider::ProviderEntry& entry,
                                                std::string& message) override;
    std::shared_ptr<InferenceSession> startSession(const ProviderSessionConfig& config,
                                                  const std::vector<CanonicalMessage>& messages,
                                                  std::string& message) override;

    const OpenAiCompatibleSettings& settings() const;

private:
    OpenAiCompatibleSettings settings_;
};

}

#endif // MORIARTY_ENGINE_OPENAI_COMPATIBLE_PROVIDER_H