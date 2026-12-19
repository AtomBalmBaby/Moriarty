#include "moriarty/engine/outgoing_inference.h"

namespace moriarty::engine::queue
{

QueueSubmission OutgoingInferenceQueue::submit(OutgoingInferenceRequest request)
{
    if (request.requestId.empty())
        return QueueSubmission::Refused;

    std::lock_guard<std::mutex> lock(mutex_);

    if (closed_)
        return QueueSubmission::Refused;

    // Stable identities prevent duplicate delivery: a repeated identity is
    // reported, never queued twice.
    if (identities_.count(request.requestId) != 0)
        return QueueSubmission::Duplicate;

    identities_.insert(request.requestId);
    requests_.push_back(std::move(request));
    ++submittedCount_;

    condition_.notify_one();

    return QueueSubmission::Accepted;
}

std::optional<OutgoingInferenceRequest> OutgoingInferenceQueue::acquire(std::chrono::milliseconds timeout)
{
    std::unique_lock<std::mutex> lock(mutex_);

    condition_.wait_for(lock, timeout, [this] { return closed_ || !requests_.empty(); });

    if (requests_.empty())
        return std::nullopt;

    OutgoingInferenceRequest request = std::move(requests_.front());
    requests_.erase(requests_.begin());
    ++deliveredCount_;

    return request;
}

std::size_t OutgoingInferenceQueue::pendingCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return requests_.size();
}

std::size_t OutgoingInferenceQueue::submittedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return submittedCount_;
}

std::size_t OutgoingInferenceQueue::deliveredCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return deliveredCount_;
}

void OutgoingInferenceQueue::close()
{
    std::lock_guard<std::mutex> lock(mutex_);
    closed_ = true;
    condition_.notify_all();
}

bool OutgoingInferenceQueue::closed() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return closed_;
}

}