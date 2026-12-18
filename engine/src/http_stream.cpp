//
// Incremental HTTP streaming over the system libcurl library.
//
// The transfer runs on one isolated worker thread per request. The libcurl
// write callback appends received bytes into the bounded buffer and requests an
// abort when cancellation was requested or the bound is exhausted, so neither
// an unresponsive server nor an unbounded stream can accumulate without bound
// or obstruct any other state machine.
//

#include "moriarty/engine/http_stream.h"

#include <curl/curl.h>
#include <sys/socket.h>

namespace moriarty::engine::http
{

HttpStreamTransfer::HttpStreamTransfer(std::size_t maximumBufferedBytes)
    : maximumBufferedBytes_(maximumBufferedBytes)
{
}

HttpStreamTransfer::~HttpStreamTransfer()
{
    // Cancellation is requested before the join, and the established socket
    // is shut down, so an established transfer aborts through libcurl's own
    // error path instead of the destructor waiting for a server that may
    // never finish.
    cancel();

    if (worker_.joinable())
        worker_.join();
}

std::size_t HttpStreamTransfer::writeCallback(char* data, std::size_t size, std::size_t count, void* context)
{
    auto* transfer = static_cast<HttpStreamTransfer*>(context);

    if (transfer == nullptr)
        return 0;

    if (transfer->cancelRequested_.load())
        return 0;

    const std::size_t length = size * count;

    std::size_t accepted = 0;

    {
        std::lock_guard<std::mutex> lock(transfer->mutex_);

        if (transfer->buffer_.size() + length > transfer->maximumBufferedBytes_)
        {
            // The bound is reported by aborting the transfer explicitly rather
            // than accommodating unbounded accumulation.
            transfer->cancelRequested_.store(true);

            return 0;
        }

        transfer->buffer_.insert(transfer->buffer_.end(), data, data + length);
        accepted = length;
    }

    transfer->bytesReceived_.fetch_add(length);

    return accepted;
}

int HttpStreamTransfer::socketCallback(void* context, curl_socket_t descriptor, curlsocktype /*purpose*/)
{
    auto* transfer = static_cast<HttpStreamTransfer*>(context);

    if (transfer == nullptr)
        return 0;

    transfer->socketFd_.store(static_cast<int>(descriptor));

    return 0;
}

bool HttpStreamTransfer::start(const HttpRequest& request, std::string& message)
{
    message.clear();

    if (request.url.empty())
    {
        message = "the HTTP request carries no URL";
        return false;
    }

    bool expected = false;

    if (!started_.compare_exchange_strong(expected, true))
    {
        message = "the transfer was already started";
        return false;
    }

    if (worker_.joinable())
        worker_.join();

    status_.store(TransferStatus::Running);

    worker_ = std::thread([this, request] { run(request); });

    return true;
}

void HttpStreamTransfer::run(HttpRequest request)
{
    CURL* handle = curl_easy_init();

    if (handle == nullptr)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        errorDescription_ = "the HTTP client could not be initialized";

        status_.store(TransferStatus::Failed);
        return;
    }

    struct curl_slist* headerList = nullptr;

    for (const auto& header : request.headers)
    {
        const std::string line = header.first + ": " + header.second;

        headerList = curl_slist_append(headerList, line.c_str());
    }

    curl_easy_setopt(handle, CURLOPT_URL, request.url.c_str());
    curl_easy_setopt(handle, CURLOPT_POST, 1L);
    curl_easy_setopt(handle, CURLOPT_POSTFIELDS, request.body.data());
    curl_easy_setopt(handle, CURLOPT_POSTFIELDSIZE, static_cast<long>(request.body.size()));
    curl_easy_setopt(handle, CURLOPT_WRITEFUNCTION, &HttpStreamTransfer::writeCallback);
    curl_easy_setopt(handle, CURLOPT_WRITEDATA, this);
    curl_easy_setopt(handle, CURLOPT_NOSIGNAL, 1L);

    // The established socket is recorded so cancellation can shut it down and
    // interrupt a transfer blocked waiting for a response.
    curl_easy_setopt(handle, CURLOPT_SOCKOPTFUNCTION, &HttpStreamTransfer::socketCallback);
    curl_easy_setopt(handle, CURLOPT_SOCKOPTDATA, this);

    // Streaming responses are incremental. A configured total bound applies
    // only when it is positive.
    if (request.totalTimeout.count() > 0)
        curl_easy_setopt(handle, CURLOPT_TIMEOUT, static_cast<long>(request.totalTimeout.count() / 1000));

    if (headerList != nullptr)
        curl_easy_setopt(handle, CURLOPT_HTTPHEADER, headerList);

    const CURLcode result = curl_easy_perform(handle);

    // The transfer no longer owns a live socket once the perform returned.
    socketFd_.store(-1);

    long responseCode = 0;
    curl_easy_getinfo(handle, CURLINFO_RESPONSE_CODE, &responseCode);
    httpStatus_.store(responseCode);

    if (headerList != nullptr)
        curl_slist_free_all(headerList);

    curl_easy_cleanup(handle);

    if (cancelRequested_.load())
    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (errorDescription_.empty())
            errorDescription_ = "the transfer was cancelled";

        status_.store(TransferStatus::Aborted);
        return;
    }

    if (result != CURLE_OK)
    {
        std::lock_guard<std::mutex> lock(mutex_);
        errorDescription_ = std::string("the HTTP transfer failed: ") + curl_easy_strerror(result);

        status_.store(TransferStatus::Failed);
        return;
    }

    status_.store(TransferStatus::Completed);
}

void HttpStreamTransfer::cancel()
{
    // A request, not an assertion. The status reports what actually happened.
    cancelRequested_.store(true);

    // Shutting the established socket down interrupts a transfer that is
    // blocked waiting for a response: libcurl notices the closed connection
    // and the perform returns on its own error path.
    const int descriptor = socketFd_.load();

    if (descriptor >= 0)
        ::shutdown(descriptor, SHUT_RDWR);
}

bool HttpStreamTransfer::started() const
{
    return started_.load();
}

TransferStatus HttpStreamTransfer::status() const
{
    return status_.load();
}

long HttpStreamTransfer::httpStatus() const
{
    return httpStatus_.load();
}

std::string HttpStreamTransfer::errorDescription() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return errorDescription_;
}

std::size_t HttpStreamTransfer::drain(std::string& output, std::size_t maximumBytes)
{
    std::lock_guard<std::mutex> lock(mutex_);

    const std::size_t available = buffer_.size() < maximumBytes ? buffer_.size() : maximumBytes;

    if (available == 0)
        return 0;

    output.append(buffer_.data(), available);
    buffer_.erase(buffer_.begin(), buffer_.begin() + static_cast<std::ptrdiff_t>(available));

    return available;
}

std::size_t HttpStreamTransfer::bytesReceived() const
{
    return bytesReceived_.load();
}

std::size_t HttpStreamTransfer::maximumBufferedBytes() const
{
    return maximumBufferedBytes_;
}

std::size_t HttpStreamTransfer::bufferedBytes() const
{
    std::lock_guard<std::mutex> lock(mutex_);

    return buffer_.size();
}

}