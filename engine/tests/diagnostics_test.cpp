/**
 * Focused native verification for the Assignment 3 diagnostic subsystem.
 *
 * One executable, dispatched by check name so each verification area has its
 * own CTest entry and its own real exit code. Every check exercises the actual
 * production interfaces: the diagnostic records, recorder, publisher, sink
 * contract and the registered diagnostic state machine, alongside the
 * Assignment 2 common infrastructure. No test double of the infrastructure is
 * used; the fixtures below are synthetic verification fixtures only.
 */

#include <chrono>
#include <atomic>
#include <iostream>
#include <memory>
#include <mutex>
#include <ostream>
#include <string>
#include <type_traits>
#include <vector>
#include <thread>

#include "moriarty/engine/diagnostic.h"
#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"

using namespace moriarty::engine;

namespace
{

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

long long extractNumber(const std::string& text, const std::string& marker)
{
    const std::size_t start = text.find(marker);
    if (start == std::string::npos)
        return -1;

    const std::size_t digits = start + marker.size();
    std::size_t end = digits;

    while (end < text.size() && text[end] >= '0' && text[end] <= '9')
        ++end;

    return std::stoll(text.substr(digits, end - digits));
}

bool contains(const std::string& text, const std::string& needle)
{
    return text.find(needle) != std::string::npos;
}

EngineIdentity makeIdentity(int processId)
{
    EngineIdentity identity;
    identity.id = "moriarty-native-engine";
    identity.build = "verification build";
    identity.processId = processId;
    identity.startedAt = std::chrono::steady_clock::now();
    identity.syntheticWorkload = true;
    return identity;
}

}

namespace fixture
{

namespace alpha
{
enum State : StateValue
{
    IDLE = 0x0100,
    WORK = 0x0101
};
}

namespace beta
{
enum State : StateValue
{
    IDLE = 0x0100,
    WORK = 0x0101
};
}

namespace settler
{
enum State : StateValue
{
    IDLE = 0x0100
};
}

// Two implementations that deliberately use the same numeric state values,
// proving that state naming must be resolved per implementation.
class AlphaMachine final : public StateMachine
{
public:
    AlphaMachine()
        : StateMachine(system::INITIALIZING)
    {
    }

    std::string implementationName() const override
    {
        return "alpha";
    }

    std::string describeState(StateValue value) const override
    {
        if (value == alpha::IDLE)
            return "alpha:IDLE";

        if (value == alpha::WORK)
            return "alpha:WORK";

        return StateMachine::describeState(value);
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case system::INITIALIZING:
            {
                state = alpha::IDLE;
            }

                break;

            case alpha::IDLE:
            {
                state = alpha::WORK;
            }

                break;

            case alpha::WORK:
            {
                // Waiting: the state returns promptly each opportunity.
            }

                break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }
};

class BetaMachine final : public StateMachine
{
public:
    BetaMachine()
        : StateMachine(system::INITIALIZING)
    {
    }

    std::string implementationName() const override
    {
        return "beta";
    }

    std::string describeState(StateValue value) const override
    {
        if (value == beta::IDLE)
            return "beta:IDLE";

        if (value == beta::WORK)
            return "beta:WORK";

        return StateMachine::describeState(value);
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case system::INITIALIZING:
            {
                state = beta::IDLE;
            }

                break;

            case beta::IDLE:
            {
                state = beta::WORK;
            }

                break;

            case beta::WORK:
            {
                // Waiting: the state returns promptly each opportunity.
            }

                break;

            case system::SHUTDOWN:
            {
                state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }
};

// A machine that finishes after a bounded number of opportunities.
class Finisher final : public StateMachine
{
public:
    explicit Finisher(unsigned finishesAfter)
        : StateMachine(system::INITIALIZING), finishesAfter_(finishesAfter)
    {
    }

    std::string implementationName() const override
    {
        return "finisher";
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case system::INITIALIZING:
            {
                ++passes_;

                if (passes_ >= finishesAfter_)
                    state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }

private:
    unsigned finishesAfter_;
    unsigned passes_ = 0;
};

// A machine that records how many settlement passes it actually performs, so
// externally forcing FINISHED can be distinguished from graceful SHUTDOWN.
class ShutdownAwareMachine final : public StateMachine
{
public:
    ShutdownAwareMachine()
        : StateMachine(system::INITIALIZING)
    {
    }

    unsigned settledPasses() const
    {
        return settled_;
    }

    unsigned executedBodies() const
    {
        return executed_;
    }

    std::string implementationName() const override
    {
        return "settler";
    }

protected:
    void execute() override
    {
        ++executed_;

        switch (state)
        {
            case system::INITIALIZING:
            {
                state = settler::IDLE;
            }

                break;

            case settler::IDLE:
            {
                // Waiting.
            }

                break;

            case system::SHUTDOWN:
            {
                // Graceful shutdown settles here before finishing.
                ++settled_;
                state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }

private:
    unsigned settled_ = 0;
    unsigned executed_ = 0;
};

// A machine whose constructor accepts an rvalue-only argument, so registration
// through create() only compiles and works with perfect forwarding.
class ForwardProbe final : public StateMachine
{
public:
    explicit ForwardProbe(std::unique_ptr<int> payload)
        : StateMachine(system::INITIALIZING), payload_(std::move(payload))
    {
    }

    int payloadValue() const
    {
        return payload_ ? *payload_ : -1;
    }

    std::string implementationName() const override
    {
        return "forward-probe";
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case system::INITIALIZING:
            {
                state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }

private:
    std::unique_ptr<int> payload_;
};

// A machine whose constructor binds an lvalue, exercising lvalue forwarding.
class LabelProbe final : public StateMachine
{
public:
    explicit LabelProbe(const std::string& label)
        : StateMachine(system::INITIALIZING), label_(label)
    {
    }

    std::string label() const
    {
        return label_;
    }

    std::string implementationName() const override
    {
        return "label-probe";
    }

protected:
    void execute() override
    {
        switch (state)
        {
            case system::INITIALIZING:
            {
                state = system::FINISHED;
            }

                break;

            default:
            {
                state = system::ERROR;
            }

                break;
        }
    }

private:
    std::string label_;
};

// A bounded diagnostic consumer that captures framed records.
class CapturingSink final : public DiagnosticSink
{
public:
    void publish(const std::string& framedRecord) override
    {
        records_.push_back(framedRecord);
    }

    const std::vector<std::string>& records() const
    {
        return records_;
    }

private:
    std::vector<std::string> records_;
};

// An output stream whose writer stalls while the test holds its gate,
// simulating a slow or blocked diagnostic consumer.
class GatedStream final : public std::ostream
{
public:
    GatedStream()
        : std::ostream(&buffer_)
    {
    }

    void block()
    {
        buffer_.gate().lock();
    }

    void unblock()
    {
        buffer_.gate().unlock();
    }

    int entered() const
    {
        return buffer_.entered();
    }

private:
    class GateBuffer final : public std::streambuf
    {
    public:
        int overflow(int character) override
        {
            // Announce entry before blocking, so a test can observe that the
            // writer has actually entered the stalled write.
            ++entered_;

            std::lock_guard<std::mutex> lock(mutex_);

            if (character != EOF)
                stored_.push_back(static_cast<char>(character));

            return character;
        }

        std::mutex& gate()
        {
            return mutex_;
        }

        int entered() const
        {
            return entered_.load();
        }

    private:
        std::mutex mutex_;
        std::atomic<int> entered_;
        std::string stored_;
    };

    GateBuffer buffer_;
};

}

// Compile-time detection of whether claim manipulation is publicly callable.
template <typename Machine, typename = void>
struct HasPublicClaimManipulation : std::false_type
{
};

template <typename Machine>
struct HasPublicClaimManipulation<Machine, std::void_t<decltype(std::declval<Machine&>().tryClaimProcessing())>>
    : std::true_type
{
};

template <typename Machine, typename = void>
struct HasPublicClaimObservation : std::false_type
{
};

template <typename Machine>
struct HasPublicClaimObservation<Machine, std::void_t<decltype(std::declval<const Machine&>().isClaimed())>>
    : std::true_type
{
};

namespace checks
{

void checkDiagnosticInstanceIdentity()
{
    StateMachineList machines;
    fixture::CapturingSink sink;

    machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(4242), &sink, std::chrono::milliseconds(0));

    auto first = machines.create<fixture::AlphaMachine>();
    auto second = machines.create<fixture::AlphaMachine>();

    for (int pass = 0; pass < 6; ++pass)
        machines.processOnce();

    require(first->id() != second->id(), "two instances of one implementation have distinct identities");
    require(!sink.records().empty(), "diagnostic records were delivered");

    const std::string& record = sink.records().back();
    require(record.starts_with(diagnosticRecordPrefix), "every delivered record carries the diagnostic framing prefix");
    require(contains(record, "\"id\":" + std::to_string(first->id())), "the record reports the first instance identity");
    require(contains(record, "\"id\":" + std::to_string(second->id())), "the record reports the second instance identity");
    require(contains(record, "\"implementation\":\"alpha\""), "the record reports the implementation name");
    require(contains(record, "\"pid\":4242"), "the record reports the engine runtime identity");

    const auto snapshot = machines.diagnosticSnapshot();
    bool firstListed = false;
    bool secondListed = false;

    for (const auto& entry : snapshot)
    {
        if (entry.id == first->id())
            firstListed = true;
        if (entry.id == second->id())
            secondListed = true;
    }

    require(firstListed && secondListed, "both instances of the same implementation are individually listed");
}

void checkImplementationStateNaming()
{
    StateMachineList machines;
    fixture::CapturingSink sink;

    machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(1), &sink, std::chrono::milliseconds(0));

    auto alpha = machines.create<fixture::AlphaMachine>();
    auto beta = machines.create<fixture::BetaMachine>();

    for (int pass = 0; pass < 4; ++pass)
        machines.processOnce();

    require(alpha->currentState() == beta->currentState(),
            "both implementations hold the same numeric state value");

    const auto snapshot = machines.diagnosticSnapshot();

    std::string alphaName;
    std::string betaName;

    for (const auto& entry : snapshot)
    {
        if (entry.id == alpha->id())
            alphaName = entry.stateName;
        if (entry.id == beta->id())
            betaName = entry.stateName;
    }

    require(alphaName == "alpha:WORK", "the alpha instance resolves its own namespace name");
    require(betaName == "beta:WORK", "the beta instance resolves its own namespace name");
    require(alphaName != betaName, "identical numeric values resolve to different names per implementation");
    require(contains(sink.records().back(), "\"stateName\":\"alpha:WORK\""),
            "the delivered record carries the implementation-specific state name");
}

void checkCoherentStateTiming()
{
    StateMachineList machines;
    fixture::CapturingSink sink;

    machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(2), &sink, std::chrono::milliseconds(0));

    auto alpha = machines.create<fixture::AlphaMachine>();

    for (int pass = 0; pass < 5; ++pass)
        machines.processOnce();

    const std::string& record = sink.records().back();
    const long long elapsedMs = extractNumber(record, "\"elapsedMs\":");

    require(elapsedMs >= 0, "the observed elapsed time is non-negative");
    require(elapsedMs <= alpha->stateElapsed().count() + 1,
            "the record elapsed time is consistent with the state's own monotonic measurement");
    require(alpha->stateEnteredAt() <= std::chrono::steady_clock::now(),
            "the published entry time precedes the observation");
    require(contains(record, "\"stateName\":\"alpha:WORK\""),
            "the coherent observation pairs the settled state with its timing");
}

void checkRegistrationRetirementVisibility()
{
    StateMachineList machines;
    fixture::CapturingSink sink;

    machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(3), &sink, std::chrono::milliseconds(0));

    auto finisher = machines.create<fixture::Finisher>(2);
    auto stayer = machines.create<fixture::AlphaMachine>();

    for (int pass = 0; pass < 8; ++pass)
        machines.processOnce();

    require(machines.retiredCount() == 1, "exactly one instance has been retired");
        require(machines.registeredCount() == 2, "the diagnostic machine and the remaining instance stay registered");

    const std::string& record = sink.records().back();
        require(extractNumber(record, "\"registered\":") == 2, "the record reports the registered count");
        require(extractNumber(record, "\"active\":") == 2, "the record reports the active count");
    require(extractNumber(record, "\"retired\":") == 1, "the record reports the retired count");

    bool admissionObserved = false;
    bool retirementObserved = false;

    for (const auto& delivered : sink.records())
    {
        if (contains(delivered, "\"from\":\"\""))
            admissionObserved = true;
        if (contains(delivered, "\"to\":\"\""))
            retirementObserved = true;
    }

    require(admissionObserved, "admission is visible as a first observation");
    require(retirementObserved, "retirement is visible in the observed history");
    require(stayer->currentState() == fixture::alpha::WORK,
            "the remaining instance stays registered and active");
    require(finisher->isFinished(), "the retired instance reached the finished state");
}

void checkDiagnosticsWithoutConsumer()
{
    StateMachineList machines;

    auto diagnostics = machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(4), nullptr, std::chrono::milliseconds(0));

    auto alpha = machines.create<fixture::AlphaMachine>();

    for (int pass = 0; pass < 5; ++pass)
        machines.processOnce();

    require(alpha->currentState() == fixture::alpha::WORK,
            "unrelated state machines progress correctly with no connected consumer");
    require(diagnostics->currentState() == diagnostics::State::OBSERVE,
            "the diagnostic machine operates with no consumer attached");
    require(diagnostics->emittedCount() > 0,
            "internal observation still occurs with no consumer");
}

void checkSlowConsumerIsolation()
{
    fixture::GatedStream stream;
    stream.block();

    DiagnosticPublisher publisher(64, stream);

    StateMachineList machines;
    auto finisher = machines.create<fixture::Finisher>(1);

    // One record, then wait until the writer has actually entered the stalled
    // write, so the accounting below is deterministic.
    publisher.publish("MORIARTY-DIAG withheld-consumer\n");

    for (int wait = 0; wait < 500 && stream.entered() == 0; ++wait)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));

    require(stream.entered() > 0, "the writer entered the stalled write");

    for (int index = 1; index < 200; ++index)
        publisher.publish("MORIARTY-DIAG withheld-consumer\n");

    require(publisher.pendingCount() == 64, "the stalled consumer leaves bounded pending storage");
    require(publisher.droppedCount() == 135, "overflow is dropped and counted, never accumulated");

    machines.processOnce();
    require(finisher->isFinished(),
            "an unrelated state machine progresses while the consumer is stalled");

    stream.unblock();
    publisher.stop();

    require(publisher.droppedCount() == 135, "resuming the consumer causes no further loss");
    require(publisher.pendingCount() == 0, "the bounded storage drains when the consumer resumes");
}

void checkBoundedDiagnosticBuffering()
{
    fixture::GatedStream stream;
    stream.block();

    DiagnosticPublisher publisher(16, stream);

    publisher.publish("MORIARTY-DIAG buffered\n");

    for (int wait = 0; wait < 500 && stream.entered() == 0; ++wait)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));

    require(stream.entered() > 0, "the writer entered the stalled write");

    for (int index = 1; index < 1000; ++index)
        publisher.publish("MORIARTY-DIAG buffered\n");

    require(publisher.pendingCount() == 16, "storage never exceeds its capacity");
    require(publisher.droppedCount() == 983, "every overflow entry is dropped and counted");

    stream.unblock();
    publisher.stop();

    require(publisher.pendingCount() == 0, "the producer is never blocked by the consumer");
}

void checkDiagnosticRecordSerialization()
{
    require(escapeJsonString("plain") == "plain", "plain strings pass through unchanged");
    require(escapeJsonString("a\"b") == "a\\\"b", "quotes are escaped");
    require(escapeJsonString("a\\b") == "a\\\\b", "backslashes are escaped");
    require(escapeJsonString(std::string("line\nbreak")) == "line\\nbreak", "newlines use the named short form");
        require(escapeJsonString(std::string("ctrl\x1F" "end")) == "ctrl\\u001fend", "control characters are escaped as \\u00XX");
    require(escapeJsonString("utf8 \xe2\x9c\x93") == "utf8 \xe2\x9c\x93", "valid UTF-8 passes through unchanged");

    DiagnosticRecord record;
    record.sequence = 7;
    record.engine = makeIdentity(99);
    record.engine.id = "engine \"quoted\"";
    record.registeredCount = 2;
    record.activeCount = 2;
    record.retiredCount = 1;

        DiagnosticInstanceRecord instance;
    instance.id = 5;
    instance.implementation = "worker";
    instance.state = 0x0102;
    instance.stateName = "worker:\"WAIT\"\x1F";
    instance.elapsed = std::chrono::milliseconds(12400);
    record.instances.push_back(instance);

        ObservedTransition transition;
    transition.id = 5;
    transition.implementation = "worker";
    transition.from = "worker:VALIDATE";
    transition.to = "worker:WAIT";
    record.transitions.push_back(transition);

    const std::string json = serializeDiagnosticRecord(record);

    require(json.front() == '{' && json.back() == '}', "the record is a compact JSON object");
    require(json.find('\n') == std::string::npos, "the serialized record occupies a single line");
    require(contains(json, "\"sequence\":7"), "the record carries its sequence number");
    require(contains(json, "engine \\\"quoted\\\""), "engine identity strings are escaped in the record");
    require(contains(json, "\"id\":\"engine"), "the engine identity carries its id key");
    require(contains(json, "\\u001f"), "control characters are escaped inside the record");
    require(contains(json, "\"elapsedMs\":12400"), "elapsed timing is serialized");
    require(contains(json, "\"from\":\"worker:VALIDATE\""), "transition history is serialized");

    const std::string framed = frameDiagnosticRecord(record);

    require(framed.starts_with(diagnosticRecordPrefix), "framing prefixes the record");
    require(framed.back() == '\n', "framing terminates the record with a newline");
    require(framed.size() == std::string(diagnosticRecordPrefix).size() + json.size() + 1,
            "framing is exactly prefix, record and newline");
}

void checkFoundationPerfectForwarding()
{
    StateMachineList machines;

    auto payload = std::make_unique<int>(7);
    auto probe = machines.create<fixture::ForwardProbe>(std::move(payload));

    require(probe->payloadValue() == 7,
            "create() perfectly forwards an rvalue-only constructor argument");

    machines.processOnce();
    require(probe->isFinished(), "the forwarded instance admits and progresses normally");

    const std::string text = "labelled";
    auto labelled = machines.create<fixture::LabelProbe>(text);

    require(labelled->label() == "labelled", "create() forwards lvalues correctly");
}

void checkFoundationClaimRestriction()
{
    require(!HasPublicClaimManipulation<StateMachine>::value,
            "claim manipulation is restricted to the common infrastructure");
    require(HasPublicClaimObservation<StateMachine>::value,
            "the read-only claim observation remains publicly available");

    // Behaviour preserved: duplicates are still refused and the claim holds.
    StateMachineList machines;
    auto machine = std::make_shared<fixture::AlphaMachine>();
    machines.admit(machine);

    bool refused = false;

    try
    {
        machines.admit(machine);
    }
    catch (const std::invalid_argument&)
    {
        refused = true;
    }

    require(refused, "a duplicate registration is still refused");
    require(machine->isClaimed(), "the instance remains claimed by its processor");
}

void checkFinishedVersusGracefulShutdown()
{
    // Externally forcing FINISHED ends the machine without executing its body
    // and without any settlement.
    fixture::ShutdownAwareMachine forced;
    forced.requestState(system::FINISHED);
    forced.advance();

    require(forced.isFinished(), "an externally forced FINISHED state ends the machine");
    require(forced.settledPasses() == 0, "forcing FINISHED performs no settlement");
    require(forced.executedBodies() == 0, "the forced finished state body is never executed");

    forced.advance();
    require(forced.executedBodies() == 0, "a finished machine performs no further work");

    // Requesting graceful SHUTDOWN settles through the implementation's own
    // shutdown handling before finishing.
    fixture::ShutdownAwareMachine graceful;
    graceful.requestState(system::SHUTDOWN);
    graceful.advance();

    require(graceful.settledPasses() == 1, "a graceful shutdown request settles responsibilities");
    require(graceful.isFinished(), "the graceful shutdown reaches the finished state");
}

void checkDiagnosticMachineLifecycle()
{
    StateMachineList machines;
    fixture::CapturingSink sink;

    auto diagnostics = machines.create<diagnostics::EngineDiagnostics>(
        machines, makeIdentity(6), &sink, std::chrono::milliseconds(0));

    auto alpha = machines.create<fixture::AlphaMachine>();

    require(diagnostics->currentState() == system::INITIALIZING,
            "the diagnostic machine starts in the common initialization state");

    machines.processOnce();
    require(diagnostics->currentState() == diagnostics::State::OBSERVE,
            "initialization enters the diagnostic observation state");

    machines.processOnce();
    require(diagnostics->emittedCount() == 1, "each elapsed interval publishes one record");

    // Reinitialization discards the observation history and resumes.
    diagnostics->requestState(system::REINITIALIZING);
    machines.processOnce();
    require(diagnostics->currentState() == diagnostics::State::OBSERVE,
            "reinitialization resumes observation");
    require(diagnostics->observedTransitionCount() == 0,
            "reinitialization discards the observed history");

    machines.processOnce();
    require(diagnostics->observedTransitionCount() == machines.diagnosticSnapshot().size(),
            "observation after reinitialization records fresh admissions");

    // Graceful shutdown publishes a final record and finishes.
    diagnostics->requestState(system::SHUTDOWN);
    machines.processOnce();
    require(diagnostics->isFinished(), "graceful shutdown finishes the diagnostic machine");
    require(machines.retiredCount() >= 1, "the finished diagnostic machine is retired");
    require(!sink.records().empty(), "records were delivered throughout the lifecycle");
}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_diagnostics_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "diagnostic verification check: " << check << '\n';
    std::cout << "SYNTHETIC: fixture state machines are verification fixtures, not capabilities.\n";

    if (check == "diagnostic-instance-identity")
        checks::checkDiagnosticInstanceIdentity();
    else if (check == "implementation-state-naming")
        checks::checkImplementationStateNaming();
    else if (check == "coherent-state-timing")
        checks::checkCoherentStateTiming();
    else if (check == "registration-retirement-visibility")
        checks::checkRegistrationRetirementVisibility();
    else if (check == "diagnostics-without-consumer")
        checks::checkDiagnosticsWithoutConsumer();
    else if (check == "slow-consumer-isolation")
        checks::checkSlowConsumerIsolation();
    else if (check == "bounded-diagnostic-buffering")
        checks::checkBoundedDiagnosticBuffering();
    else if (check == "diagnostic-record-serialization")
        checks::checkDiagnosticRecordSerialization();
    else if (check == "foundation-perfect-forwarding")
        checks::checkFoundationPerfectForwarding();
    else if (check == "foundation-claim-restriction")
        checks::checkFoundationClaimRestriction();
    else if (check == "finished-versus-graceful-shutdown")
        checks::checkFinishedVersusGracefulShutdown();
    else if (check == "diagnostic-machine-lifecycle")
        checks::checkDiagnosticMachineLifecycle();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}