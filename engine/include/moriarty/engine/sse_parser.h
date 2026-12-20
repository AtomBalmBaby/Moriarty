#ifndef MORIARTY_ENGINE_SSE_PARSER_H
#define MORIARTY_ENGINE_SSE_PARSER_H

//
// Incremental Server-Sent Events parsing for inference provider streams.
//
// This is a transport-interpretation component only: it segments a byte stream
// into complete SSE records and their data payloads. It handles records split
// across any receive boundary, several records arriving in one receive, comment
// lines, CRLF line endings and the terminal `[DONE]` marker. It never assumes
// one receive contains one record, and its pending buffer is bounded: bytes are
// retained only while the pending size stays within the configured maximum, and
// an oversized pending record is refused explicitly rather than accommodated.
//
// It performs no HTTP, no TLS and no JSON. The data payload it emits is opaque
// text; interpretation belongs to the provider above it.
//
// Governing requirements: the inference provider communication mission §3.
//

#include <cstddef>
#include <string>
#include <vector>

namespace moriarty::engine::sse
{

// The outcome of one incremental feed attempt.
enum class FeedStatus
{
    // Bytes were accepted and parsed. Zero or more complete payloads were produced.
    Accepted,

    // The pending record exceeded the configured bound. Nothing more can be
    // produced from this parser; the condition is reported, not accommodated.
    Rejected
};

class SseParser
{
public:
    explicit SseParser(std::size_t maximumPendingBytes = 1u * 1024u * 1024u);

    // Append received bytes. Complete records are parsed and their data payloads
    // appended to `payloads`. Partial records remain pending without loss.
    FeedStatus feed(const char* bytes, std::size_t length, std::vector<std::string>& payloads);

    // The stream has ended. A record still pending is terminated by the end of
    // the stream rather than by a blank line, so its data payload is produced
    // instead of being abandoned. Call this before interpreting the end of the
    // transfer as the end of the inference.
    void endOfStream(std::vector<std::string>& payloads);

    // True once the terminal `[DONE]` payload was observed.
    bool done() const;

    // Complete records observed and payloads produced. Counts only.
    std::size_t recordCount() const;
    std::size_t payloadCount() const;

    // Records that carried no data payload (comments and keepalives). Counts only.
    std::size_t emptyRecordCount() const;

    // Bytes currently pending in an incomplete record.
    std::size_t pendingBytes() const;

    // True once the pending record exceeded the configured bound.
    bool rejected() const;

    std::size_t maximumPendingBytes() const;

private:
    // Parse every complete record currently pending.
    void parsePending(std::vector<std::string>& payloads);

    // Produce one record's data payload. A record with no data payload is
    // counted as an empty record.
    void emitRecord(const std::string& record, std::vector<std::string>& payloads);

    std::size_t maximumPendingBytes_;
    std::string pending_;
    bool done_ = false;
    std::size_t recordCount_ = 0;
    std::size_t payloadCount_ = 0;
    std::size_t emptyRecordCount_ = 0;
    bool rejected_ = false;
};

}

#endif // MORIARTY_ENGINE_SSE_PARSER_H