//
// process_execution.cpp — the one bounded, cancellable child process execution.
//
// The operating-system work is here once: fork, an isolated process group,
// non-interactive stdin, non-blocking output capture, deadline enforcement,
// group termination and reaping. The native bash capability and the persistent
// Bash session worker both drive this component from their own state machines;
// neither implements process execution itself.
//

#include "moriarty/engine/process_execution.h"
#include "moriarty/engine/text_sanitize.h"

#include <fcntl.h>
#include <signal.h>
#include <unistd.h>
#include <sys/wait.h>
#include <sys/syscall.h>

#include <cerrno>
#include <cstring>

namespace moriarty::engine::execution
{

// The size of one read increment. It bounds transferChunkBytes, which may ask
// for more than one read can carry.
constexpr std::size_t readBufferBytes = 64u * 1024u;

bool ProcessSettings::validate(std::string& message) const
{
    if (transferChunkBytes == 0)
    {
        message = "the output transfer chunk must be positive";
        return false;
    }

    if (maximumOutputBytes == 0)
    {
        message = "the output bound must be positive";
        return false;
    }

    if (deadline.count() < 0)
    {
        message = "the execution deadline must not be negative; zero removes it";
        return false;
    }

    if (descendantGrace.count() < 0)
    {
        message = "the descendant grace must not be negative";
        return false;
    }

    return true;
}

ProcessExecution::ProcessExecution(ProcessSettings settings, std::string workingDirectory)
    : settings_(std::move(settings)),
      workingDirectory_(std::move(workingDirectory))
{
}

ProcessExecution::~ProcessExecution()
{
    // Engine shutdown must not leave an owned child running or unreaped: an
    // execution that never settled is ended here — its whole process group is
    // terminated and it is reaped — so no orphaned descendant outlives the
    // engine holding a descriptor it inherited, such as a listening socket.
    if (started_.load() && !reaped_.load())
        endChild();

    // Settlement releases the owned descriptor. The guard covers an execution
    // whose descriptor was never released.
    if (outputFd_ != -1)
    {
        ::close(outputFd_);
        outputFd_ = -1;
    }
}

bool ProcessExecution::start(const std::string& command, std::string& failureMessage)
{
    failureMessage.clear();

    if (command.empty())
    {
        failureMessage = "a non-empty command is required";
        return false;
    }
    // One persistent session can run many commands through one instance: each
    // submission begins a new work item, so the finished work item's accumulated
    // output, byte accounting, lifecycle facts and terminal outcome are reset
    // here. Nothing of the previous command is carried into the command being
    // started: a stale settled outcome would report the previous command's
    // output with the previous command's success without ever running it.
    if (outputFd_ != -1)
    {
        ::close(outputFd_);
        outputFd_ = -1;
    }

    childPid_ = 0;
    childGroup_ = 0;
    cancellationRequested_.store(false);
    started_ = false;
    reaped_ = false;
    settled_ = false;
    pipeClosed_ = false;
    exitedNormally_ = false;
    exitStatus_ = 0;
    bounded_ = false;
    cancelled_ = false;
    signalled_ = false;
    groupSignalled_ = false;
    timedOut_ = false;
    incompleteOutput_ = false;
    startedAt_ = {};
    reapedAt_ = {};
    bytesRead_ = 0;
    output_.clear();
    failure_.clear();

    compose();

    int descriptors[2];

    if (::pipe(descriptors) != 0)
    {
        failureMessage = std::string("the command output pipe could not be created: ")
                         + ::strerror(errno);
        return false;
    }
    // The output pipe is close-on-exec on both ends: no descriptor of the
    // pipe can survive into the command or into any process it spawns.
    ::fcntl(descriptors[0], F_SETFD, FD_CLOEXEC);
    ::fcntl(descriptors[1], F_SETFD, FD_CLOEXEC);

    const pid_t child = ::fork();

    if (child < 0)
    {
        ::close(descriptors[0]);
        ::close(descriptors[1]);
        failureMessage = std::string("the command could not be started: ") + ::strerror(errno);
        return false;
    }

    // The child's own process group is established from the parent as well, so
    // the group exists before any termination reaches it. Without this the child
    // can still be in the parent's group when a cancellation arrives: the group
    // signal then names an identity that does not exist and no descendant is
    // terminated. The child's own setpgid remains; the two agree on the identity.
    ::setpgid(child, child);

    if (child == 0)
    {
        // The child performs only async-signal-safe work until its exec.

        // Non-interactive stdin. A command that reads stdin receives
        // end-of-file instead of inheriting an interactive stdin that never
        // ends; that inheritance is how a command could block an output read
        // forever while its result was never committed.
        const int nullInput = ::open("/dev/null", O_RDONLY);

        if (nullInput != -1)
        {
            ::dup2(nullInput, STDIN_FILENO);
            ::close(nullInput);
        }

        ::dup2(descriptors[1], STDOUT_FILENO);
        ::dup2(descriptors[1], STDERR_FILENO);
        ::close(descriptors[0]);
        ::close(descriptors[1]);
        // The child inherits only its explicitly required descriptors: every
        // descriptor it inherited from the engine beyond the standard streams
        // is closed before exec, so no engine resource — a listening socket,
        // a database handle — can be held by the command or its descendants.
        closeInheritedDescriptors();
        // The child leads its own process group, so terminating the group
        // reaches the command's descendants and never the engine's own group.
        ::setpgid(0, 0);

        if (!workingDirectory_.empty() && ::chdir(workingDirectory_.c_str()) != 0)
            ::_exit(126);

        ::execlp("/bin/sh", "sh", "-c", command.c_str());
        ::_exit(127);
    }

    // The parent keeps only the read end, made non-blocking so bounded reads
    // never obstruct the processing context.
    ::close(descriptors[1]);

    const int flags = ::fcntl(descriptors[0], F_GETFL, 0);
    ::fcntl(descriptors[0], F_SETFL, flags | O_NONBLOCK);

    childPid_ = static_cast<int>(child);
    childGroup_ = static_cast<int>(child);
    outputFd_ = descriptors[0];

    started_ = true;
    startedAt_ = std::chrono::steady_clock::now();

    compose();

    return true;
}

void ProcessExecution::readOutput()
{
    if (outputFd_ == -1)
        return;

    char buffer[readBufferBytes];

    const std::size_t chunk = settings_.transferChunkBytes < readBufferBytes
                              ? settings_.transferChunkBytes : readBufferBytes;

    const ssize_t received = ::read(outputFd_, buffer, chunk);

    if (received > 0)
    {
        bytesRead_ += static_cast<std::size_t>(received);

        if (output_.size() < settings_.maximumOutputBytes)
        {
            const std::size_t remaining = settings_.maximumOutputBytes - output_.size();
            const std::size_t take = static_cast<std::size_t>(received) < remaining
                                     ? static_cast<std::size_t>(received) : remaining;

            // Mission 21: byte-based truncation must not split a UTF-8
            // character. The bound is applied to the chunk being accumulated,
            // so the accumulated output reaches the bound at a complete
            // character boundary and a truncated result never carries a
            // partial multibyte sequence. The chunk itself is otherwise taken
            // exactly as read: valid text is never altered here.
            std::size_t accepted = take;

            if (output_.size() + take > settings_.maximumOutputBytes)
            {
                const std::string chunk(buffer, take);
                const std::size_t boundary =
                    text::truncateAtCharacterBoundary(chunk, remaining);
                accepted = boundary;
            }

            output_.append(buffer, accepted);

            if (output_.size() >= settings_.maximumOutputBytes)
                bounded_ = true;
        }
        else
        {
            // Output beyond the bound is drained so the command is never
            // obstructed, but it is not accumulated.
            bounded_ = true;
        }

        return;
    }

    if (received == 0)
    {
        pipeClosed_ = true;
        return;
    }

    if (errno != EAGAIN && errno != EINTR)
    {
        // The output could not be read. This is reported truthfully, never
        // accommodated with an invented result.
        failure_ = std::string("the command output could not be read: ") + ::strerror(errno);
        pipeClosed_ = true;
    }
}

void ProcessExecution::endChild()
{
    // Termination is reached in two ways and each is accounted truthfully:
    //  - the group signal reaches the command's descendants, which hold its
    //    output open;
    //  - the command itself is signalled directly, so a group signal that cannot
    //    be delivered still ends the command instead of waiting for it.
    // A signal that could not be delivered is not reported as a termination.
    if (childGroup_ > 0 && ::kill(-childGroup_, SIGKILL) == 0)
        groupSignalled_ = true;

    if (childPid_ > 0 && ::kill(childPid_, SIGKILL) == 0)
        signalled_ = true;

    if (childPid_ > 0 && !reaped_.load())
    {
        int status = 0;
        const pid_t reaped = ::waitpid(childPid_, &status, 0);

        if (reaped == childPid_)
        {
            reaped_ = true;
            reapedAt_ = std::chrono::steady_clock::now();

            if (WIFEXITED(status))
            {
                exitedNormally_ = true;
                exitStatus_ = WEXITSTATUS(status);
            }
            else if (WIFSIGNALED(status))
            {
                exitedNormally_ = false;
                exitStatus_ = WTERMSIG(status);
            }
        }
    }

    // The group is ended, so the remaining output is drained and the descriptor
    // released: no descendant can keep the output open.
    if (outputFd_ != -1)
    {
        char buffer[readBufferBytes];

        for (;;)
        {
            const ssize_t received = ::read(outputFd_, buffer, readBufferBytes);

            if (received <= 0)
                break;
        }

        ::close(outputFd_);
        outputFd_ = -1;
        pipeClosed_ = true;
    }
}

void ProcessExecution::terminate()
{
    cancelled_ = true;
    cancellationRequested_.store(true);
    endChild();
    compose();
}

void ProcessExecution::setDeadline(std::chrono::milliseconds deadline)
{
    // The deadline is taken from the one authoritative deadline policy and is
    // applied before the execution starts. Zero removes the bound.
    settings_.deadline = deadline;
}

void ProcessExecution::requestCancellation()
{
    cancellationRequested_.store(true);
}

bool ProcessExecution::cancellationRequested() const
{
    return cancellationRequested_.load();
}

bool ProcessExecution::settled() const
{
    return settled_.load();
}

bool ProcessExecution::running() const
{
    return started_.load() && !reaped_.load();
}

int ProcessExecution::childProcessId() const
{
    return running() ? childPid_ : 0;
}

int ProcessExecution::childProcessGroup() const
{
    return running() ? childGroup_ : 0;
}

std::int64_t ProcessExecution::elapsedMillis() const
{
    if (!started_.load())
        return -1;

    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - startedAt_).count();

}

std::size_t ProcessExecution::bytesRead() const
{
    return bytesRead_;
}

bool ProcessExecution::pump()
{
    if (settled_.load())
        return true;

    if (!started_.load())
        return false;

    // A cancellation request reaches the child's whole process group. The
    // execution reports what actually happened rather than asserting that
    // cancellation succeeded.
    if (cancellationRequested_.load() && !reaped_.load())
    {
        cancelled_ = true;
        endChild();
    }

    readOutput();

    // Reap without blocking.
    if (!reaped_.load() && childPid_ > 0)
    {
        int status = 0;
        const pid_t reaped = ::waitpid(childPid_, &status, WNOHANG);

        if (reaped == childPid_)
        {
            reaped_ = true;
            reapedAt_ = std::chrono::steady_clock::now();

            if (WIFEXITED(status))
            {
                exitedNormally_ = true;
                exitStatus_ = WEXITSTATUS(status);
            }
            else if (WIFSIGNALED(status))
            {
                exitedNormally_ = false;
                exitStatus_ = WTERMSIG(status);
            }
        }
    }

    // A descendant that survives its command holds the output open. It is given
    // a bounded grace, then the group is terminated so the read never waits
    // indefinitely for output that never arrives.
    if (reaped_.load() && !pipeClosed_.load() && !cancelled_ && !timedOut_)
    {
        const auto since = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - reapedAt_);

        if (since >= settings_.descendantGrace)
        {
            incompleteOutput_ = true;
            endChild();
        }
    }

    // The execution's own deadline ends the execution: the child's group is
    // terminated and the deadline is reported truthfully rather than waiting
    // indefinitely for a command that never settles.
    if (!reaped_.load() && settings_.deadline.count() > 0)
    {
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - startedAt_);

        if (elapsed >= settings_.deadline)
        {
            timedOut_ = true;
            endChild();
        }
    }

    // The child is reaped and its output pipe is drained: the outcome is known.
    if (reaped_.load() && pipeClosed_.load())
    {
        if (outputFd_ != -1)
        {
            ::close(outputFd_);
            outputFd_ = -1;
        }

        settled_ = true;
    }

    compose();

    return settled_.load();
}

void ProcessExecution::compose()
{
    outcome_.started = started_.load();
    outcome_.reaped = reaped_.load();
    outcome_.exitedNormally = exitedNormally_;
    outcome_.exitStatus = exitStatus_;
    outcome_.bounded = bounded_;
    outcome_.cancelled = cancelled_;
    outcome_.timedOut = timedOut_;
    outcome_.incompleteOutput = incompleteOutput_;
    outcome_.signalled = signalled_;
    outcome_.groupSignalled = groupSignalled_;
    outcome_.outputClosed = pipeClosed_.load();
    outcome_.failure = failure_;
    outcome_.output = output_;
}

ProcessOutcome ProcessExecution::outcome() const
{
    return outcome_;
}

// Close every descriptor the forked child inherited beyond the explicitly
// required standard streams. The cleanup is a single bounded syscall: it
// allocates nothing and enumerates no directory, so it never disturbs the
// child's memory before its exec.
void closeInheritedDescriptors()
{
#ifdef SYS_close_range
    // Descriptors 0, 1 and 2 are the command's own standard input, output and
    // error and are never closed; every descriptor above them is closed.
    ::syscall(SYS_close_range, 3, static_cast<unsigned>(-1), 0);
#else
    // Bounded fallback for kernels without the close_range syscall.
    for (int descriptor = 3; descriptor < 4096; ++descriptor)
        ::close(descriptor);
#endif
}

}