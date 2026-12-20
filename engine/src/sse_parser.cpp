//
// Incremental Server-Sent Events parsing.
//
// Records are separated by a blank line. Line endings may be "\n" or "\r\n";
// a line that is empty after an optional carriage return terminates the record.
// Field lines are "field: value" with one optional leading space after the
// colon. Comment lines begin with ":" and are skipped. A record's payload is
// the concatenation of its data fields joined with "\n", which is the SSE
// specification's own multi-line data rule.
//

#include "moriarty/engine/sse_parser.h"

#include <string_view>

namespace moriarty::engine::sse
{

SseParser::SseParser(std::size_t maximumPendingBytes)
    : maximumPendingBytes_(maximumPendingBytes)
{
}

FeedStatus SseParser::feed(const char* bytes, std::size_t length, std::vector<std::string>& payloads)
{
    if (rejected_)
        return FeedStatus::Rejected;

    pending_.append(bytes, length);

    if (pending_.size() > maximumPendingBytes_)
    {
        // The bound is reported rather than accommodated: the pending record is
        // discarded and no further record is produced from this parser.
        rejected_ = true;
        pending_.clear();

        return FeedStatus::Rejected;
    }

    parsePending(payloads);

    return FeedStatus::Accepted;
}

void SseParser::parsePending(std::vector<std::string>& payloads)
{
    std::size_t separator = 0;
    std::size_t recordStart = 0;

    while (true)
    {
        const std::size_t position = pending_.find('\n', separator);

        if (position == std::string::npos)
            break;

        // One line ends at this newline. A line that is empty (after an optional
        // carriage return) is the blank line that terminates the record; the
        // record spans from the record start through this newline inclusive.
        std::string_view line(pending_.data() + separator, position - separator);

        if (!line.empty() && line.back() == '\r')
            line.remove_suffix(1);

        if (!line.empty())
        {
            separator = position + 1;
            continue;
        }

        const std::size_t recordLength = position - recordStart + 1;
        const std::string record = pending_.substr(recordStart, recordLength);

        pending_.erase(recordStart, recordLength);
        separator = 0;
        recordStart = 0;

        ++recordCount_;

        emitRecord(record, payloads);
    }
}

void SseParser::endOfStream(std::vector<std::string>& payloads)
{
    if (rejected_ || pending_.empty())
        return;

    // The stream ended, so the record still pending is terminated by the end of
    // the stream. Its data payload is produced rather than abandoned, which is
    // where a final finish reason or terminal marker would otherwise disappear.
    const std::string record = pending_;
    pending_.clear();

    ++recordCount_;

    emitRecord(record, payloads);
}

void SseParser::emitRecord(const std::string& record, std::vector<std::string>& payloads)
{
    std::string payload;
    bool hasData = false;

    std::size_t lineStart = 0;

    while (lineStart < record.size())
    {
        std::size_t lineEnd = record.find('\n', lineStart);

        if (lineEnd == std::string::npos)
            lineEnd = record.size();

        std::string line = record.substr(lineStart, lineEnd - lineStart);

        if (!line.empty() && line.back() == '\r')
            line.pop_back();

        lineStart = lineEnd + 1;

        if (line.empty())
            continue;

        if (line[0] == ':')
            continue;

        if (line.rfind("data:", 0) == 0)
        {
            std::string value = line.substr(5);

            if (!value.empty() && value[0] == ' ')
                value.erase(0, 1);

            if (hasData)
                payload += '\n';

            payload += value;
            hasData = true;
        }
    }

    if (!hasData)
    {
        ++emptyRecordCount_;
        return;
    }

    if (payload == "[DONE]")
        done_ = true;

    ++payloadCount_;

    payloads.push_back(std::move(payload));
}

bool SseParser::done() const
{
    return done_;
}

std::size_t SseParser::recordCount() const
{
    return recordCount_;
}

std::size_t SseParser::payloadCount() const
{
    return payloadCount_;
}

std::size_t SseParser::emptyRecordCount() const
{
    return emptyRecordCount_;
}

std::size_t SseParser::pendingBytes() const
{
    return pending_.size();
}

bool SseParser::rejected() const
{
    return rejected_;
}

std::size_t SseParser::maximumPendingBytes() const
{
    return maximumPendingBytes_;
}

}