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