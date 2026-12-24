#ifndef MORIARTY_ENGINE_PROCESS_EXECUTION_H
#define MORIARTY_ENGINE_PROCESS_EXECUTION_H

//
// process_execution.h — the one bounded, cancellable child process execution.
//
// Every shell execution in the engine runs through this single infrastructure:
// an independent child in its own process group, non-interactive stdin,
// non-blocking output capture through a pipe, an execution deadline the
// execution enforces itself, cancellation that reaches the child's whole
// process group, and reaping. The native bash capability's per-invocation
// execution and the persistent Bash session worker's command execution both use
// it, so there is exactly one implementation of process execution in the engine.
//
// This component owns only the operating system's process, its output and its
// timing. Each owning state machine keeps its own lifecycle, validation and
// settlement responsibilities; nothing here decides an invocation's disposition
// beyond reporting what actually happened.
//
//  - The child leads its own process group. Its descendants are therefore
//    terminable as a group, and terminating that group never reaches the
//    engine's own process group.
//  - The child's stdin is /dev/null. A command that reads stdin receives
//    end-of-file instead of inheriting an interactive stdin that never ends.
//    That inheritance is how a command could block an output read forever.
//  - Output is read non-blocking in bounded increments, so pumping never
//    obstructs the processing context and never blocks the execution.
//  - The deadline is enforced by the execution itself. Zero removes it, so a
//    legitimate long-running operation is never cut short by an invented bound.
//  - A descendant that survives its command holds the output pipe open. It is
//    given a bounded grace, then the group is terminated, so the read never
//    waits indefinitely for output that never arrives.
//

#include <atomic>
#include <chrono>
#include <cstdint>
#include <string>

namespace moriarty::engine::execution
{

// Explicit resource boundaries of one child execution.
struct ProcessSettings
{
    // Bounded increment of output read per pumping opportunity.
    std::size_t transferChunkBytes = 64u * 1024u;

    // Bound on the output accumulated and reported. Output beyond it is drained
    // so the command is never obstructed, but it is not accumulated, and the
    // outcome states that the reported output was bounded.
    std::size_t maximumOutputBytes = 1u * 1024u * 1024u;

    // The execution's own deadline, enforced by the execution itself. Zero
    // removes the deadline.
    std::chrono::milliseconds deadline{ 0 };

    // After the command itself has ended, its surviving descendants are given
    // this bounded grace before the group is terminated. Zero terminates them
    // immediately.
    std::chrono::milliseconds descendantGrace{ 5000 };

    bool validate(std::string& message) const;
};

// What actually happened to one execution. Every member states an observed
// fact; nothing is estimated and nothing is inferred from absence.
struct ProcessOutcome
{
    // Whether a child was actually started.
    bool started = false;

    // Whether the child was reaped.
    bool reaped = false;

    // Whether it exited normally, and the status it reported.
    bool exitedNormally = false;
    int exitStatus = 0;

    // Whether the reported output was bounded by the bound.
    bool bounded = false;

    // Whether a cancellation was requested and applied.
    bool cancelled = false;

    // Whether a termination signal was actually delivered. Cancellation
    // requested, cancellation accepted and termination confirmed are three
    // distinct facts: a signal that could not be delivered is not a
    // termination, and reporting it as one would assert what did not happen.
    bool signalled = false;

    // Whether the group signal specifically was delivered, so the command's
    // descendants were reached rather than only the command itself.
    bool groupSignalled = false;

    // Whether the execution's own deadline expired.
    bool timedOut = false;

    // Whether the command ended while its descendants still held the output
    // open, so the reported output may be incomplete.
    bool incompleteOutput = false;

    // Whether the output pipe closed at all.
    bool outputClosed = false;

    // An infrastructure failure in words a consumer can report. Empty when
    // there was none.
    std::string failure;

    // The accumulated command output.
    std::string output;
};

// One child execution. It owns its own process, output, timing and cleanup.
class ProcessExecution final
{
public:
    ProcessExecution(ProcessSettings settings, std::string workingDirectory);

    ~ProcessExecution();

    ProcessExecution(const ProcessExecution&) = delete;
    ProcessExecution& operator=(const ProcessExecution&) = delete;

    // Start the command as an independent child in its own process group with
    // non-interactive stdin and returns promptly after submission. The command
    // belongs to the execution being started, so one persistent session can run
    // many commands through one instance. Reports what actually happened: a

    // The deadline this execution is given, taken from the one authoritative
    // deadline policy. Applied before starting; zero removes it. The settings'
    // own deadline is the default when none is set here.
    void setDeadline(std::chrono::milliseconds deadline);
    // failure names itself and leaves nothing running.
    bool start(const std::string& command, std::string& failureMessage);

    // One bounded, non-blocking pumping opportunity: it reads the output now
    // available, reaps without blocking, applies a cancellation request and
    // enforces the deadline. Returns whether the outcome is now known.
    bool pump();

    // Request termination of the child's whole process group. It requests
    // termination; it does not assert it, and the execution reports what
    // actually happened.
    void requestCancellation();

    bool cancellationRequested() const;

    // Whether the outcome is known and the owned descriptor released.
    bool settled() const;

    // Whether a child is running and has not yet been reaped.
    bool running() const;

    // The child's process identity while one is running; zero when none is.
    int childProcessId() const;

    // The child's own process group, which termination reaches. Zero when none
    // is running.
    int childProcessGroup() const;

    // How long this execution has been running, in milliseconds. Negative when
    // it never started.
    std::int64_t elapsedMillis() const;

    // How much output has actually been read, bounded or not. Accounting for
    // verification only; never an estimate.
    std::size_t bytesRead() const;

    // What actually happened, composed from the observed facts.
    ProcessOutcome outcome() const;

    // Terminate the child's whole process group and reap it. This is what both
    // a cancellation and an expired deadline apply: the command's descendants
    // hold its output open, so terminating the command alone would leave the
    // read waiting for output that never arrives.
    void terminate();

private:
    // Ends the child's group, reaps it and drains the output. Idempotent.
    void endChild();

    // One bounded read of the output now available.
    void readOutput();

    // Composes the outcome from the observed facts.
    void compose();

    ProcessSettings settings_;
    std::string workingDirectory_;

    int childPid_ = 0;
    int childGroup_ = 0;
    int outputFd_ = -1;

    std::atomic<bool> cancellationRequested_{ false };
    std::atomic<bool> started_{ false };
    std::atomic<bool> reaped_{ false };
    std::atomic<bool> settled_{ false };
    std::atomic<bool> pipeClosed_{ false };

    bool exitedNormally_ = false;
    int exitStatus_ = 0;
    bool bounded_ = false;
    bool cancelled_ = false;
    bool signalled_ = false;
    bool groupSignalled_ = false;
    bool timedOut_ = false;
    bool incompleteOutput_ = false;

    std::chrono::steady_clock::time_point startedAt_{};
    std::chrono::steady_clock::time_point reapedAt_{};

    std::size_t bytesRead_ = 0;
    std::string output_;
    std::string failure_;

    ProcessOutcome outcome_;
};


// Close every descriptor a forked child inherited beyond the explicitly
// required standard streams. A spawned command must never hold the engine's
// descriptors — a listening socket, a database handle — across its exec: a
// surviving descendant could keep an engine resource open and reachable
// after the engine exited.
void closeInheritedDescriptors();

}

#endif // MORIARTY_ENGINE_PROCESS_EXECUTION_H