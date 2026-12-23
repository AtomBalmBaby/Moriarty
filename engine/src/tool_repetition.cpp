//
// Tool repetition intervention implementation.
//
// One bounded retrieval over the existing session database and one
// deterministic admission decision. The guard owns no history of its own: the
// repetition evidence is the authoritative committed records, and the refusal
// is committed truthfully through the workers' existing persistence path.
//

#include "moriarty/engine/tool_repetition.h"
#include "moriarty/engine/json.h"

#include <algorithm>
#include <chrono>
#include <iomanip>
#include <sstream>

namespace moriarty::engine::workers
{

namespace
{

std::uint64_t currentMillis()
{
    return static_cast<std::uint64_t>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count());
}

// One numeric value in canonical form: an integral value prints as an integer,
// so 3 and 3.0 are the same identity; otherwise full-precision text.
std::string canonicalNumber(double value)
{
    constexpr double integralBound = 9.2e18;

    if (value >= -integralBound && value <= integralBound &&
        value == static_cast<double>(static_cast<std::int64_t>(value)))
        return std::to_string(static_cast<std::int64_t>(value));

    std::ostringstream out;
    out << std::setprecision(17) << value;
    return out.str();
}

// The canonical identity of one protocol value: compact JSON with object keys
// in lexicographic order. Incidental order and spacing never differ here.
std::string canonicalValue(const protocol::Value& value)
{
    switch (value.kind())
    {
        case protocol::Value::Kind::Null:
            return "null";

        case protocol::Value::Kind::Boolean:
        {
            bool boolean = false;
            value.asBoolean(boolean);
            return boolean ? "true" : "false";
        }

        case protocol::Value::Kind::Integer:
        {
            std::int64_t integer = 0;
            value.asInteger(integer);
            return std::to_string(integer);
        }

        case protocol::Value::Kind::Double:
        {
            double number = 0.0;
            value.asNumber(number);
            return canonicalNumber(number);
        }

        case protocol::Value::Kind::String:
        {
            std::string text;
            value.asString(text);
            return "\"" + escapeJsonString(text) + "\"";
        }

        case protocol::Value::Kind::Array:
        {
            std::ostringstream out;
            out << '[';

            const std::vector<protocol::Value>& elements = value.elements();

            for (std::size_t index = 0; index < elements.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                out << canonicalValue(elements[index]);
            }

            out << ']';
            return out.str();
        }

        case protocol::Value::Kind::Object:
        {
            std::vector<std::string> keys = value.keys();
            std::sort(keys.begin(), keys.end());

            std::ostringstream out;
            out << '{';

            for (std::size_t index = 0; index < keys.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                const protocol::Value* member = value.member(keys[index]);

                out << '"' << escapeJsonString(keys[index]) << "\":"
                    << (member != nullptr ? canonicalValue(*member) : std::string("null"));
            }

            out << '}';
            return out.str();
        }

        default:
            return "null";
    }
}

// The canonical identity of one committed JSON text, through the existing JSON
// boundary. Unparseable text stays absence and is never repaired.
std::string canonicalNode(const json::Node& node, std::string& message)
{
    switch (node.type())
    {
        case json::Type::Null:
            return "null";

        case json::Type::Boolean:
        {
            bool boolean = false;

            if (!node.asBoolean(boolean, message))
                return "null";

            return boolean ? "true" : "false";
        }

        case json::Type::Number:
        {
            double number = 0.0;

            if (!node.asNumber(number, message))
                return "null";

            return canonicalNumber(number);
        }

        case json::Type::String:
        {
            std::string text;

            if (!node.asString(text, message))
                return "\"\"";

            return "\"" + escapeJsonString(text) + "\"";
        }

        case json::Type::Array:
        {
            std::ostringstream out;
            out << '[';

            for (std::size_t index = 0; index < node.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                const json::Node* element = node.element(index);

                out << (element != nullptr ? canonicalNode(*element, message) : std::string("null"));
            }

            out << ']';
            return out.str();
        }

        case json::Type::Object:
        {
            std::vector<std::string> keys = node.keys();
            std::sort(keys.begin(), keys.end());

            std::ostringstream out;
            out << '{';

            for (std::size_t index = 0; index < keys.size(); ++index)
            {
                if (index != 0)
                    out << ',';

                const json::Node* member = node.member(keys[index]);

                out << '"' << escapeJsonString(keys[index]) << "\":"
                    << (member != nullptr ? canonicalNode(*member, message) : std::string("null"));
            }

            out << '}';
            return out.str();
        }

        default:
            return "";
    }
}

}

ToolRepetitionGuard::ToolRepetitionGuard(commander::MissionCommanderRegistry* commanders)
    : commanders_(commanders)
{
}

commander::MissionCommanderRegistry* ToolRepetitionGuard::commanders() const
{
    return commanders_;
}

std::int64_t ToolRepetitionGuard::lookback(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(lookbackMutex_);

    const auto found = lookbackBySession_.find(sessionId);

    return found != lookbackBySession_.end() ? found->second.value
                                             : session::defaultRepetitionLookback;
}

bool ToolRepetitionGuard::lookbackPersisted(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(lookbackMutex_);

    const auto found = lookbackBySession_.find(sessionId);

    return found != lookbackBySession_.end() && found->second.persisted;
}

void ToolRepetitionGuard::rememberLookback(const std::string& sessionId, std::int64_t value, bool persisted)
{
    std::lock_guard<std::mutex> lock(lookbackMutex_);

    LookbackSetting& setting = lookbackBySession_[sessionId];
    setting.value = value < session::minimumRepetitionLookback
                        ? session::minimumRepetitionLookback : value;
    setting.persisted = persisted;
}

bool ToolRepetitionGuard::holdsLookback(const std::string& sessionId) const
{
    std::lock_guard<std::mutex> lock(lookbackMutex_);

    return lookbackBySession_.find(sessionId) != lookbackBySession_.end();
}

session::Submitted<session::RecentExecutionsOutcome> ToolRepetitionGuard::observe(
    session::SessionStore& store, const std::string& sessionId, const std::string& owner)
{
    return store.fetchRepetitionWindow(sessionId, owner);
}

std::string ToolRepetitionGuard::canonicalArguments(const protocol::Value& arguments)
{
    return canonicalValue(arguments);
}

std::string ToolRepetitionGuard::canonicalArgumentsJson(const std::string& committedJson)
{
    json::Document document;
    std::string message;

    if (!json::Document::parse(committedJson, document, message) ||
        document.root().type() == json::Type::Invalid)
        return std::string();

    return canonicalNode(document.root(), message);
}

RepetitionDecision ToolRepetitionGuard::decide(const std::string& operation,
                                              const protocol::Value& arguments,
                                              const std::vector<session::RecentExecution>& recent)
{
    RepetitionDecision decision;

    const std::string proposed = canonicalArguments(arguments);

    // Within the retrieved window the three most recent executions whose
    // effective operation and canonical argument identity match the proposal
    // are selected, newest first. They need not be consecutive: unrelated
    // executions between matches do not break the matching sequence.
    std::vector<const session::RecentExecution*> matching;

    for (std::size_t index = recent.size();
         index > 0 && matching.size() < static_cast<std::size_t>(repetitionThreshold);)
    {
        --index;

        const session::RecentExecution& execution = recent[index];

        if (execution.operation == operation &&
            canonicalArgumentsJson(execution.arguments) == proposed)
            matching.push_back(&execution);
    }

    // Fewer than three matching executions within the window never intercept.
    if (matching.size() != static_cast<std::size_t>(repetitionThreshold))
        return decision;

    // The three correlated results must be equivalent, excluding incidental
    // execution metadata: the truthful status and the result content only. A
    // genuinely changed result among them prevents interception.
    const session::RecentExecution& first = *matching.front();

    for (std::size_t index = 1; index < matching.size(); ++index)
    {
        if (matching[index]->status != first.status ||
            matching[index]->content != first.content)
            return decision;
    }

    decision.intercepted = true;
    decision.repetitionCount = repetitionThreshold;

    // The three matching executions are referenced oldest first.
    for (auto it = matching.rbegin(); it != matching.rend(); ++it)
    {
        decision.precedingInvocationIds.push_back((*it)->invocationId);
        decision.precedingSeqs.push_back((*it)->seq);
    }

    decision.reason = "the same tool call was performed three times within the "
                      "repetition lookback window and the output has not changed";

    return decision;
}

void ToolRepetitionGuard::publishIntervention(const std::string& sessionId,
                                              const std::string& invocationRecordId,
                                              const std::string& operation,
                                              const RepetitionDecision& decision) const
{
    protocol::Value occurrence = protocol::Value::object();

    occurrence.setMember("sessionId", protocol::Value::text(sessionId));
    occurrence.setMember("invocationId", protocol::Value::text(invocationRecordId));
    occurrence.setMember("operation", protocol::Value::text(operation));

    // The capability namespace the operation address belongs to.
    std::string capability = operation;
    const std::size_t separator = operation.find('.');

    if (separator != std::string::npos)
        capability = operation.substr(0, separator);

    occurrence.setMember("capability", protocol::Value::text(capability));
    occurrence.setMember("repetitionCount", protocol::Value::integer(decision.repetitionCount));

    protocol::Value invocationIds = protocol::Value::array(std::vector<protocol::Value>());

    for (const std::string& invocationId : decision.precedingInvocationIds)
        invocationIds.push(protocol::Value::text(invocationId));

    occurrence.setMember("precedingInvocationIds", std::move(invocationIds));

    protocol::Value seqs = protocol::Value::array(std::vector<protocol::Value>());

    for (std::int64_t seq : decision.precedingSeqs)
        seqs.push(protocol::Value::integer(seq));

    occurrence.setMember("precedingSeqs", std::move(seqs));
    occurrence.setMember("reason", protocol::Value::text(decision.reason));
    occurrence.setMember("occurredAtMs",
                         protocol::Value::integer(static_cast<std::int64_t>(currentMillis())));

    // Absence stays absence: with no registry or no commander for this session
    // the occurrence is not published anywhere, and the intervention itself
    // still proceeds.
    if (commanders_ == nullptr)
        return;

    std::shared_ptr<commander::MissionCommander> commander = commanders_->tryAcquire(sessionId);

    if (commander == nullptr)
        return;

    commander->observeRepetitionIntervention(occurrence);
}

}