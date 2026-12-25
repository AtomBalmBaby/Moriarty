#ifndef MORIARTY_ENGINE_OUTGOING_INFERENCE_H
#define MORIARTY_ENGINE_OUTGOING_INFERENCE_H

//
// The outgoing inference queue (Mission 11.1, §6).
//
// The engine provides an outgoing inference queue associated with the
// appropriate session and provider connection. An inference request contains
// the information the provider connection needs to perform that request.
//
// Both a new user message and an eligible completed tool result cause an
// outgoing inference request through this one queue. There is no separate,
// special continuation implementation for tool results: a tool result is
// ordinary eligible information arranged into an ordinary request.
//
// Queue and durable record identities preserve session ordering and prevent
// duplicate delivery: every request carries a stable producer-assigned
// identity, and re-submitting the same identity is reported as a duplicate
// rather than queued twice merely because several observers saw it.
//
// Acquisition blocks with a bounded wait, so an idle provider connection
// thread does not consume an entire CPU core. The queue performs no
// scheduling, owns no provider and executes nothing.
//

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_set>
#include <vector>

#include "moriarty/engine/inference_provider.h"

namespace moriarty::engine::queue
{

// One outgoing inference request: the information the provider connection
// needs to perform that request.
struct OutgoingInferenceRequest
{
    // Stable producer-assigned identity. Duplicate identities are never
    // delivered twice.
    std::string requestId;

    // The session this request belongs to.
    std::string sessionId;

    // The configured provider entry selection. Empty selects the intent role.
    std::string provider;

    // The model override, when one is selected. Empty uses the entry's model.
    std::string model;

    // The human prompt recorded with the committed outcome.
    std::string prompt;

    // The model-facing message projection, in session order.
    std::vector<inference::CanonicalMessage> messages;

    // The immutable context revision this request's messages came from, when
    // the context manager is the authority for the session context. Zero means
    // no context revision was established for the request.

    std::int64_t contextRevision = 0;

    // Invocation identities whose committed tool-result records were included
    // in this provider request. Delivery accounting uses these identities, not
    // a guessed committed-sequence position.
    std::vector<std::string> deliveredToolResultIds;

    // Whether model tool descriptors are encoded for the request.
    bool includeTools = true;

    inference::SamplingParameters sampling;

    std::chrono::steady_clock::time_point createdAt{};
};

// The truthful submission result of one request.
enum class QueueSubmission
{
    Accepted,
    Duplicate,
    Refused
};

class OutgoingInferenceQueue
{
public:
    OutgoingInferenceQueue() = default;

    OutgoingInferenceQueue(const OutgoingInferenceQueue&) = delete;
    OutgoingInferenceQueue& operator=(const OutgoingInferenceQueue&) = delete;

    // Submit one request. A repeated identity is reported as Duplicate and is
    // never queued twice. Submission never blocks.
    QueueSubmission submit(OutgoingInferenceRequest request);

    // Acquire the next request with a bounded blocking wait. Returns empty on
    // timeout or when the queue is closed. Ordering is submission order, so
    // session order is preserved.
    std::optional<OutgoingInferenceRequest> acquire(std::chrono::milliseconds timeout);

    std::size_t pendingCount() const;
    std::size_t submittedCount() const;
    std::size_t deliveredCount() const;

    // Wake every waiting acquirer and refuse further submissions.
    void close();
    bool closed() const;

private:
    mutable std::mutex mutex_;
    std::condition_variable condition_;
    std::vector<OutgoingInferenceRequest> requests_;
    std::unordered_set<std::string> identities_;
    bool closed_ = false;
    std::size_t submittedCount_ = 0;
    std::size_t deliveredCount_ = 0;
};

}

#endif // MORIARTY_ENGINE_OUTGOING_INFERENCE_H