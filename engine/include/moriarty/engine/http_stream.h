#ifndef MORIARTY_ENGINE_HTTP_STREAM_H
#define MORIARTY_ENGINE_HTTP_STREAM_H

//
// Incremental HTTP streaming over the system libcurl library.
//
// Dependency selection: libcurl is the mature, lightweight HTTP client available
// on the build host (found through pkg-config, like the system SQLite library).
// HTTP and TLS are not implemented here; libcurl provides them. The existing
// engine dependencies were reviewed first: the engine already links a system C
// library through pkg-config, and no HTTP or TLS code exists anywhere in the
// engine or its vendored third-party tree.
//
// This boundary is transport only. It performs no SSE parsing, no JSON and no
// provider interpretation; those belong above it. It never blocks a caller:
//
//  - start() spawns one isolated worker thread that runs the transfer. The
//    network operation never runs inside a scheduling opportunity, so unrelated
//    state machines are never obstructed (invariants A3, A16, A18).
//  - Received bytes accumulate in a bounded buffer. The buffer is bounded by the
//    configured maximum; exceeding it aborts the transfer explicitly rather than
//    accumulating without bound.
//  - drain() moves buffered bytes to the caller in bounded increments and
//    returns promptly.
//  - cancel() requests an abort through libcurl's own abort mechanism. The
//    request establishes nothing about the outcome; the status reports what
//    actually happened.
//  - The destructor requests cancellation and joins the worker, so no transfer
//    outlives its owner.
//
// The Moriarty internal TCP protocol is not reused or distorted here: this is
// ordinary HTTP over libcurl, independent of the engine control protocol.
//
// Governing requirements: the inference provider communication mission §3.
//

#include <atomic>
#include <chrono>
#include <cstddef>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>
#include <curl/curl.h>

namespace moriarty::engine::http
{

struct HttpRequest
{
    std::string url;
    std::vector<std::pair<std::string, std::string>> headers;
    std::string body;

    // Total transfer bound owned by the transport itself. The idle-timeout
    // policy belongs to the consumer above, not here.
    std::chrono::milliseconds totalTimeout{ 600000 };
};

// What actually happened to the transfer. Reported, never inferred.
enum class TransferStatus
{
    // Not started.
    Idle,

    // The worker is running the transfer.
    Running,

    // The transfer finished on its own. httpStatus carries the response code.
    Completed,

    // The transfer failed at the transport level.
    Failed,

    // Cancellation aborted the transfer.
    Aborted
};

class HttpStreamTransfer
{
public:
    explicit HttpStreamTransfer(std::size_t maximumBufferedBytes = 1u * 1024u * 1024u);

    ~HttpStreamTransfer();

    HttpStreamTransfer(const HttpStreamTransfer&) = delete;
    HttpStreamTransfer& operator=(const HttpStreamTransfer&) = delete;

    // Start one isolated transfer. Returns false when the request is not
    // usable or a worker cannot be started; the reason is reported.
    bool start(const HttpRequest& request, std::string& message);

    // Request cancellation. It does not assert that cancellation succeeded.
    void cancel();

    bool started() const;
    TransferStatus status() const;

    // The HTTP response code, or 0 when no response was received.
    long httpStatus() const;

    // The reported cause of a failure or an abort. Empty when none.
    std::string errorDescription() const;

    // Move up to `maximumBytes` buffered bytes into `output`. Bounded and prompt.
    std::size_t drain(std::string& output, std::size_t maximumBytes);

    // Total bytes received by the worker, whether drained or not.
    std::size_t bytesReceived() const;

    std::size_t maximumBufferedBytes() const;

    // Bytes currently buffered and not yet drained.
    std::size_t bufferedBytes() const;

private:
    void run(HttpRequest request);

    // The libcurl write callback. It is a private static member, so the bounded
    // buffer and the cancellation flag are reachable from it and no external
    // code can manipulate them directly.
    static std::size_t writeCallback(char* data, std::size_t size, std::size_t count, void* context);
    // The libcurl sockopt callback. It records the established socket so
    // cancellation can shut it down and interrupt a transfer that is blocked
    // waiting for a response, instead of waiting indefinitely.
    static int socketCallback(void* context, curl_socket_t descriptor, curlsocktype purpose);

    std::size_t maximumBufferedBytes_;
    std::atomic<bool> started_{ false };
    std::atomic<bool> cancelRequested_{ false };
    std::atomic<TransferStatus> status_{ TransferStatus::Idle };
    std::atomic<long> httpStatus_{ 0 };
    std::atomic<std::size_t> bytesReceived_{ 0 };
    // The established socket descriptor, or -1 when none is held.
    std::atomic<int> socketFd_{ -1 };

    std::string errorDescription_;

    // Guards the buffered bytes and the error description. Never held across
    // any blocking work, so draining never obstructs the worker.
    mutable std::mutex mutex_;
    std::vector<char> buffer_;

    std::thread worker_;
};

}

#endif // MORIARTY_ENGINE_HTTP_STREAM_H