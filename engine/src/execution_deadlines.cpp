//
// execution_deadlines.cpp — the one authoritative execution deadline policy.
//
// The policy is loaded through the existing configuration vocabulary: one
// retrieval mechanism, no framework, and a value is never coerced into a type it
// does not have. An absent section keeps the documented defaults.
//

#include "moriarty/engine/execution_deadlines.h"
#include "moriarty/engine/configuration.h"
#include "moriarty/engine/json.h"

#include <chrono>

namespace moriarty::engine::execution
{

bool DeadlinePolicy::validate(std::string& message) const
{
    if (defaultDeadline.count() < 0)
    {
        message = "the default execution deadline must not be negative; zero removes it";
        return false;
    }

    if (settlementGrace.count() < 0)
    {
        message = "the settlement grace must not be negative";
        return false;
    }

    for (const auto& entry : operationDeadlines)
        if (entry.second.count() < 0)
        {
            message = "the override for operation '" + entry.first
                      + "' must not be negative; zero removes it";
            return false;
        }

    return true;
}

std::chrono::milliseconds DeadlinePolicy::deadlineFor(const std::string& operation) const
{
    const auto found = operationDeadlines.find(operation);

    return found != operationDeadlines.end() ? found->second : defaultDeadline;
}

bool DeadlinePolicy::hasOverride(const std::string& operation) const
{
    return operationDeadlines.count(operation) != 0;
}

void DeadlinePolicy::setOverride(const std::string& operation, std::chrono::milliseconds deadline)
{
    operationDeadlines[operation] = deadline;
}

std::int64_t wallClockMillis()
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

bool DeadlinePolicy::loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                           DeadlinePolicy& output, std::string& message)
{
    // An absent execution section is not an error: every value keeps its
    // documented default. A present section of the wrong kind is reported.
    if (!engineConfiguration.has("execution"))
    {
        message.clear();
        return output.validate(message);
    }

    configuration::Configuration section;
    std::string sectionMessage;

    if (!engineConfiguration.section("execution", section, sectionMessage))
    {
        message = sectionMessage;
        return false;
    }

    std::string valueMessage;

    std::int64_t defaultMs = output.defaultDeadline.count();

    if (!section.optionalInteger("defaultDeadlineMs", defaultMs, defaultMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    std::int64_t graceMs = output.settlementGrace.count();

    if (!section.optionalInteger("settlementGraceMs", graceMs, graceMs, valueMessage))
    {
        message = valueMessage;
        return false;
    }

    output.defaultDeadline = std::chrono::milliseconds(defaultMs);
    output.settlementGrace = std::chrono::milliseconds(graceMs);

    // Operation-specific overrides. The overrides section is read through the
    // document's own object access: each key is an operation address and its
    // value a deadline in milliseconds. An operation whose override is not an
    // integer is reported, never accommodated.
    const json::Node* overrides = section.root().member("overrides");

    if (overrides != nullptr && overrides->isObject())
    {
        for (const std::string& key : overrides->keys())
        {
            const json::Node* value = overrides->member(key);

            if (value == nullptr)
                continue;

            std::int64_t overrideMs = 0;
            std::string overrideMessage;

            if (!value->asInteger(overrideMs, overrideMessage))
            {
                message = "execution.overrides." + key + ": " + overrideMessage;
                return false;
            }

            output.setOverride(key, std::chrono::milliseconds(overrideMs));
        }
    }

    return output.validate(message);
}

}