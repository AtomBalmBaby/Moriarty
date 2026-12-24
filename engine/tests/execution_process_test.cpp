//
// execution_process_test — focused regression coverage for the one bounded,
// cancellable child process execution (engine/src/process_execution.cpp).
//
// The checks reproduce the original stdin-blocking failure through the shared
// execution: a command that reads stdin used to inherit an interactive stdin
// that never ends, so its output read blocked forever and its result was never
// committed. They also cover normal execution, a long-running execution held to
// its deadline, cancellation reaching the child's whole process group, and a
// surviving descendant that holds the output open after its command ends.
//
// Every assertion states an observed fact. Nothing is estimated, and an outcome
// that is unknown stays unknown rather than being reported as a success.
//

#include "moriarty/engine/process_execution.h"

#include <chrono>
#include <iostream>
#include <string>
#include <thread>
#include <cctype>
#include <cstdint>
#include <dirent.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

using namespace moriarty::engine::execution;

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  OK: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

// Pump one execution until its outcome is known or a bounded number of
// opportunities is exhausted. The bound keeps a genuinely stuck execution from
// hanging the test rather than hiding it.
bool pumpUntilSettled(ProcessExecution& execution, int opportunities = 400)
{
    for (int index = 0; index < opportunities && !execution.settled(); ++index)
    {
        execution.pump();
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }

    return execution.settled();
}

// A command that reads its stdin. With an interactive stdin this blocks forever;
// with non-interactive stdin it receives end-of-file and settles.
void checkStdinBlockingIsRemoved()
{
    std::cout << "execution-stdin-blocking-removed\n";

    ProcessSettings settings;
    settings.deadline = std::chrono::milliseconds(2000);

    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("cat", failureMessage), "the stdin-reading command starts");
    require(failureMessage.empty(), "starting it reports no failure");

    // This is the original failure: the command blocked on stdin forever. It now
    // settles because its stdin is end-of-file.
    require(pumpUntilSettled(execution), "the stdin-reading command settles instead of blocking");

    const ProcessOutcome outcome = execution.outcome();

    require(outcome.reaped, "the command was reaped");
    require(outcome.started, "a child was actually started");
    require(!outcome.timedOut, "it settled before any deadline expired");
    require(outcome.exitedNormally && outcome.exitStatus == 0,
            "it exited normally with status 0");
    require(outcome.failure.empty(), "no infrastructure failure is reported");
}

// Normal execution reports its output and exit status exactly.
void checkNormalExecution()
{
    std::cout << "execution-normal\n";

    ProcessSettings settings;
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("echo execution-ok", failureMessage), "the command starts");
    require(pumpUntilSettled(execution), "the command settles");

    const ProcessOutcome outcome = execution.outcome();

    require(outcome.reaped && outcome.exitedNormally && outcome.exitStatus == 0,
            "the command succeeded");
    require(outcome.output == "execution-ok\n", "its output is carried exactly");
    require(!outcome.bounded, "the output was not bounded");

    // A command that exits normally reports no termination signal: signal delivery
    // and normal completion are distinct facts and are never conflated.
    require(!outcome.signalled, "a normally exiting command reports no termination signal");
    require(!outcome.cancelled, "a normally exiting command reports no cancellation");
}

// A command that runs far beyond its deadline is terminated and the deadline is
// reported truthfully rather than waited for indefinitely.
void checkDeadlineTermination()
{
    std::cout << "execution-deadline\n";

    ProcessSettings settings;
    settings.deadline = std::chrono::milliseconds(300);

    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("sleep 30", failureMessage), "the long-running command starts");
    require(pumpUntilSettled(execution), "the deadline ends the execution");

    const ProcessOutcome outcome = execution.outcome();

    require(outcome.timedOut, "the deadline expiry is reported");
    require(outcome.reaped, "the command was reaped");
    require(!outcome.exitedNormally, "it did not exit normally");
    require(!outcome.cancelled, "the expiry is not reported as a cancellation");
}

// Cancellation reaches the child's whole process group: a descendant that holds
// the output open is terminated too, so the read cannot hang.
void checkCancellationReachesDescendants()
{
    std::cout << "execution-cancellation\n";

    ProcessSettings settings;

    // The command starts a descendant that outlives it and keeps the output open.
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("sleep 30 & echo started; sleep 30", failureMessage),
            "the command with a descendant starts");

    // The child leads its own process group, so the group is observable and it is
    // never the engine's own group.
    require(execution.childProcessGroup() > 0, "the child leads its own process group");
    require(execution.childProcessGroup() == execution.childProcessId(),
            "its group identity is its own process identity");

    // Cancellation requested is the first fact.
    execution.requestCancellation();
    require(execution.cancellationRequested(), "the cancellation request is held");

    const auto requestedAt = std::chrono::steady_clock::now();
    const bool settled = pumpUntilSettled(execution);
    const auto terminationMillis = std::chrono::duration_cast<std::chrono::milliseconds>
        (std::chrono::steady_clock::now() - requestedAt).count();

    std::cout << "  measured termination: " << terminationMillis << " ms\n";

    // Termination confirmed is a separate fact from the disposition: the execution
    // must actually end promptly, within a bounded interval, and the signals must
    // actually be delivered. Reporting a cancellation disposition is not proof.
    require(settled, "the cancelled execution settles");
    require(terminationMillis < 1000,
            "termination is prompt within the bounded interval");

    const ProcessOutcome outcome = execution.outcome();

    require(outcome.signalled, "a termination signal was actually delivered");
    require(outcome.groupSignalled, "the group signal was delivered, so descendants were reached");
    require(outcome.cancelled, "the cancellation is reported");
    require(outcome.reaped, "the command was reaped");
    require(!outcome.exitedNormally, "it was terminated, not exited normally");

    // Signal delivery, termination and reaping are three distinct confirmed
    // facts. Delivery means a signal was accepted; termination means the child
    // did not exit normally; reaping means its status was actually collected.
    require(outcome.signalled && outcome.reaped,
            "signal delivery and reaping are both confirmed as distinct facts");
    require(outcome.timedOut == false,
            "the termination is not reported as a deadline expiry");
    require(!execution.running(), "no execution is running afterwards");
    require(execution.childProcessId() == 0, "no child identity is reported once it ended");
}

// A surviving descendant holds the output open after its command ends. The read
// is given a bounded grace, then the group is terminated and the incompleteness
// is stated rather than concealed.
void checkSurvivingDescendantIsBounded()
{
    std::cout << "execution-descendant-grace\n";

    ProcessSettings settings;
    settings.descendantGrace = std::chrono::milliseconds(200);

    // The command ends immediately while a detached descendant keeps the output
    // pipe open.
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("sleep 30 & echo done", failureMessage),
            "the command with a detached descendant starts");

    require(pumpUntilSettled(execution, 600), "the execution settles despite the descendant");

    const ProcessOutcome outcome = execution.outcome();

    require(outcome.reaped, "the command itself was reaped");
    require(outcome.incompleteOutput, "the incompleteness is stated");
    require(outcome.output.find("done") != std::string::npos,
            "the output produced before the descendant was terminated is carried");
}

// An empty command is refused with its reason; nothing is started and no outcome
// is invented.
void checkEmptyCommandRefusal()
{
    std::cout << "execution-empty-command\n";

    ProcessSettings settings;
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(!execution.start("", failureMessage), "an empty command is refused");
    require(failureMessage == "a non-empty command is required",
            "the refusal names its reason");
    require(!execution.running(), "nothing is running");
    require(!execution.settled(), "no outcome is settled for a command that never started");
    require(execution.elapsedMillis() < 0, "elapsed time reports that it never started");
}

// Mission 16 regression: the persistent Bash session worker runs many commands
// through one ProcessExecution instance; it does not reinitialize per command.
// Each submission is a new work item, so the finished work item's accumulated
// output, byte accounting, lifecycle facts and terminal outcome are reset at
// submission: a subsequent distinct command must never return the previous
// command's output with the previous command's succeeded status.
void checkReuseResetsWorkItemState()
{
    std::cout << "execution-reuse-consecutive\n";

    ProcessSettings settings;
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    require(execution.start("echo first-command", failureMessage), "the first command starts");
    require(pumpUntilSettled(execution), "the first command settles");

    const ProcessOutcome first = execution.outcome();
    require(first.output == "first-command\n", "the first command carries its own output");
    require(first.reaped && first.exitedNormally && first.exitStatus == 0,
            "the first command succeeded");
    require(!execution.running(), "the first command is no longer running");

    // The second, distinct command on the same instance: its submission begins
    // a new work item and must not inherit the settled terminal outcome of the
    // finished one. This is the demonstrated regression: the stale settled
    // state made every later command report the first command's output as
    // succeeded without ever running it.
    require(execution.start("echo second-command", failureMessage), "the second command starts");
    require(failureMessage.empty(), "starting it reports no failure");
    require(!execution.settled(), "the running work item is not settled");
    require(execution.running(), "the second command is running");

    require(pumpUntilSettled(execution), "the second command settles");

    const ProcessOutcome second = execution.outcome();
    require(second.output == "second-command\n",
            "the second command carries its own output, not the first command's");
    require(second.started && second.reaped && second.exitedNormally && second.exitStatus == 0,
            "the second command actually ran and succeeded on its own facts");
    require(execution.bytesRead() == second.output.size(),
            "byte accounting counts only the running work item");
    require(!execution.running(), "the second command is no longer running");
    require(execution.childProcessId() == 0, "no child identity is reported once it ended");

    // A third submission repeats the same boundary: the instance is reusable
    // indefinitely and each work item reports only its own facts.
    require(execution.start("echo third-command", failureMessage), "the third command starts");
    require(pumpUntilSettled(execution), "the third command settles");

    const ProcessOutcome third = execution.outcome();
    require(third.output == "third-command\n",
            "the third command carries its own output, not an earlier command's");
    require(third.exitedNormally && third.exitStatus == 0,
            "the third command succeeded on its own facts");
}

// Two separate agent sessions execute concurrently through their own
// independent ProcessExecution instances: neither session's output, child
// identity or outcome reaches the other, and reuse on one instance never
// contaminates the independent one.
void checkIndependentConcurrentExecutions()
{
    std::cout << "execution-independent-concurrent\n";

    ProcessSettings settings;
    ProcessExecution sessionA(settings, std::string());
    ProcessExecution sessionB(settings, std::string());
    std::string failureA;
    std::string failureB;

    require(sessionA.start("echo session-alpha", failureA), "session A's command starts");
    require(sessionB.start("echo session-beta", failureB), "session B's command starts");

    // Both children run concurrently, each with its own identity.
    require(sessionA.running() && sessionB.running(), "both sessions run concurrently");
    require(sessionA.childProcessId() > 0 && sessionB.childProcessId() > 0,
            "each session has its own child identity");
    require(sessionA.childProcessId() != sessionB.childProcessId(),
            "the child identities are distinct");

    // Pump both to settlement; neither execution obstructs the other.
    for (int index = 0; index < 400 && !(sessionA.settled() && sessionB.settled()); ++index)
    {
        sessionA.pump();
        sessionB.pump();
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }

    require(sessionA.settled() && sessionB.settled(), "both sessions settle");

    const ProcessOutcome outcomeA = sessionA.outcome();
    const ProcessOutcome outcomeB = sessionB.outcome();

    require(outcomeA.output == "session-alpha\n",
            "session A carries only its own output");
    require(outcomeB.output == "session-beta\n",
            "session B carries only its own output");
    require(outcomeA.exitStatus == 0 && outcomeB.exitStatus == 0,
            "both sessions succeeded on their own facts");
}


// Whether any process on the host holds a descriptor whose inode is the given
// one. Observed through /proc; a bounded scan.
bool anyProcessHoldsInode(std::uint64_t inode)
{
    DIR* proc = ::opendir("/proc");
    if (proc == nullptr)
        return false;

    bool held = false;
    struct dirent* entry;
    while (!held && (entry = ::readdir(proc)) != nullptr)
    {
        const std::string name = entry->d_name;
        bool numeric = !name.empty();
        for (const char character : name)
        {
            if (character < '0' || character > '9')
            {
                numeric = false;
                break;
            }
        }
        if (!numeric)
            continue;

        const std::string fdDirectory = "/proc/" + name + "/fd";
        DIR* descriptors = ::opendir(fdDirectory.c_str());
        if (descriptors == nullptr)
            continue;

        struct dirent* descriptor;
        while (!held && (descriptor = ::readdir(descriptors)) != nullptr)
        {
            struct stat targetStat{};
            if (::stat((fdDirectory + "/" + descriptor->d_name).c_str(), &targetStat) == 0 &&
                targetStat.st_ino == inode)
                held = true;
        }
        ::closedir(descriptors);
    }
    ::closedir(proc);
    return held;
}

// Mission 17 regression: the engine's listening socket cannot remain open in a
// spawned command, before or after engine shutdown. The listener is created
// here without close-on-exec — modeling the descriptor an unfixed engine hands
// to a forked child — so the check proves the execution's own child-side
// cleanup is what excludes it. Engine shutdown then terminates and reaps the
// outstanding owned execution, and no process on the host holds the listening
// socket afterwards.
void checkListeningSocketNotInherited()
{
    std::cout << "execution-listening-socket-not-inherited\n";

    const int listener = ::socket(AF_INET, SOCK_STREAM, 0);
    require(listener >= 0, "the listening socket is created");

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = 0;
    require(::bind(listener, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0,
            "the listener binds an ephemeral loopback port");
    require(::listen(listener, 8) == 0, "the listener listens");

    struct stat listenerStat{};
    require(::fstat(listener, &listenerStat) == 0, "the listener's identity is observed");
    const std::string socketMarker = "socket:[" + std::to_string(listenerStat.st_ino) + "]";

    ProcessSettings settings;
    ProcessExecution execution(settings, std::string());
    std::string failureMessage;

    // The spawned command reports every descriptor it holds.
    require(execution.start("ls -l /proc/self/fd", failureMessage),
            "the descriptor-reporting command starts");
    require(pumpUntilSettled(execution), "the command settles");

    const ProcessOutcome outcome = execution.outcome();
    require(outcome.reaped && outcome.exitedNormally && outcome.exitStatus == 0,
            "the command succeeded");
    require(outcome.output.find(socketMarker) == std::string::npos,
            "the spawned command does not inherit the listening socket");

    // Engine shutdown: the outstanding owned execution is terminated and reaped.
    require(execution.start("sleep 30", failureMessage), "the long-running command starts");
    require(execution.running(), "the command is running before shutdown");
    execution.terminate();
    require(execution.outcome().reaped, "shutdown reaped the outstanding child");
    require(!execution.running(), "no owned child is running after shutdown");

    // No process on the host holds the listening socket afterwards.
    ::close(listener);
    require(!anyProcessHoldsInode(listenerStat.st_ino),
            "no process holds the listening socket after shutdown");
}

// Engine shutdown terminates and reaps its outstanding owned children: an
// execution destroyed without settling leaves no running, unreaped child
// behind — nothing orphaned can hold a descriptor it inherited.
void checkShutdownReapsOutstandingChild()
{
    std::cout << "execution-shutdown-reaps-outstanding-child\n";

    ProcessSettings settings;
    int childPid = 0;

    {
        ProcessExecution execution(settings, std::string());
        std::string failureMessage;

        require(execution.start("sleep 30", failureMessage), "the long-running command starts");
        require(execution.running(), "the command is running before destruction");
        childPid = execution.childProcessId();
        require(childPid > 0, "the child's identity is observed");
    }

    // The owned child is gone: terminated and reaped, not orphaned.
    bool gone = false;
    for (int index = 0; index < 200 && !gone; ++index)
    {
        gone = ::access(("/proc/" + std::to_string(childPid)).c_str(), F_OK) != 0;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    require(gone, "the owned child is terminated and reaped after destruction");
}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: execution_process_test <check>\n";
        return 2;
    }

    const std::string check = argv[1];

    if (check == "execution-stdin-blocking-removed")
        checkStdinBlockingIsRemoved();
    else if (check == "execution-normal")
        checkNormalExecution();
    else if (check == "execution-deadline")
        checkDeadlineTermination();
    else if (check == "execution-cancellation")
        checkCancellationReachesDescendants();
    else if (check == "execution-descendant-grace")
        checkSurvivingDescendantIsBounded();
    else if (check == "execution-empty-command")
        checkEmptyCommandRefusal();
    else if (check == "execution-reuse-consecutive")
        checkReuseResetsWorkItemState();
    else if (check == "execution-independent-concurrent")
        checkIndependentConcurrentExecutions();
    else if (check == "execution-listening-socket-not-inherited")
        checkListeningSocketNotInherited();
    else if (check == "execution-shutdown-reaps-outstanding-child")
        checkShutdownReapsOutstandingChild();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures > 0)
    {
        std::cout << "\nFAILED: " << failures << " assertion(s)\n";
        return 1;
    }

    std::cout << "\npassed\n";
    return 0;
}