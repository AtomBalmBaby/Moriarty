#ifndef MORIARTY_ENGINE_EXECUTION_DEADLINES_H
#define MORIARTY_ENGINE_EXECUTION_DEADLINES_H

//
// execution_deadlines.h — the one authoritative execution deadline policy.
//
// One policy, shared by both consumers of an execution deadline: the execution
// subsystem takes each execution's deadline from it, and the independent
// deadline monitor measures dispatched invocations against the same deadlines.
// Neither derives a bound of its own, so a legitimate long-running operation is
// never cut short by an invented limit, and an execution whose worker never
// enforces its own deadline is still bounded.
//
// Deadlines are durable wall-clock deadlines. An outstanding invocation's origin
// is its committed record's own originating time in epoch milliseconds, which
// survives a restart. A process-local monotonic timestamp is not a durable
// wall-clock deadline and is never used as one; elapsed measurement inside an
// execution uses the monotonic clock that execution owns.
//

#include <chrono>
#include <cstdint>
#include <string>
#include <unordered_map>

namespace moriarty::engine::configuration
{
class Configuration;
}

namespace moriarty::engine::execution
{

// The explicit deadline policy of dispatched executions.
struct DeadlinePolicy
{
    // The default deadline every dispatched execution is given. Generous, so a
    // legitimate long-running operation is never cut short. Zero removes the
    // default bound entirely.
    std::chrono::milliseconds defaultDeadline{ std::chrono::minutes(30) };

    // Operation-specific overrides for operations whose executions are known to
    // be short. An operation without an override yields the default.
    std::unordered_map<std::string, std::chrono::milliseconds> operationDeadlines;

    // After a cancellation request, this bounded grace elapses before a
    // settlement that never arrives is reported as a failure rather than waited
    // for indefinitely.
    std::chrono::milliseconds settlementGrace{ std::chrono::seconds(15) };

    bool validate(std::string& message) const;

    // The deadline one operation is given. Absence yields the default.
    std::chrono::milliseconds deadlineFor(const std::string& operation) const;

    // Whether this policy carries an operation-specific override.
    bool hasOverride(const std::string& operation) const;

    // Set one operation-specific override.
    void setOverride(const std::string& operation, std::chrono::milliseconds deadline);

    // Load from the engine configuration: execution.defaultDeadlineMs,
    // execution.settlementGraceMs and execution.overrides.<operation>. An absent
    // section keeps the documented defaults; a present value of the wrong kind is
    // reported with its path, never accommodated.
    bool loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                               DeadlinePolicy& output, std::string& message);
};

// The wall-clock time in epoch milliseconds. Used only for durable comparisons
// against a committed record's own originating time.
std::int64_t wallClockMillis();

}

#endif // MORIARTY_ENGINE_EXECUTION_DEADLINES_H