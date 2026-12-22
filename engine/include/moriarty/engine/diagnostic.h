#ifndef MORIARTY_ENGINE_DIAGNOSTIC_H
#define MORIARTY_ENGINE_DIAGNOSTIC_H

//
// Native diagnostic subsystem for the Moriarty engine.
//
// The diagnostic subsystem is a consumer of published state machine
// information, never part of execution control. It observes the registered
// collection through the Assignment 2.1 diagnostic snapshot infrastructure,
// resolves state names per implementation, records bounded observed
// transitions, serializes structured diagnostic records and delivers them
// through an abstract sink contract.
//
// Key properties required by Assignment 3 and specification §§15.2, 19.6:
//
//  - The diagnostic facility is itself an independently registered state
//    machine (diagnostics::EngineDiagnostics). It receives ordinary execution
//    opportunities and returns promptly; it never drives the machines it
//    observes.
//  - Periodic observations are distinguished from recorded transitions. The
//    observed-transition history is a bounded record of transitions detected
//    between successive observations; it is explicitly not a complete
//    transition history, and it never obstructs state machine progression.
//  - The engine operates correctly with no connected diagnostic consumer:
//    the sink pointer may be null, and publishing is skipped.
//  - No synchronous output happens inside ordinary state machine execution
//    bodies beyond enqueueing into bounded diagnostic storage.
//  - The interim transport (DiagnosticPublisher) is a DiagnosticSink
//    implementation only. The diagnostic record contract above it is
//    independent of the transport, so the publisher can later be replaced by
//    the production engine transport without redesigning records or the
//    diagnostic widget.
//
// Governing requirements: Assignment 3 §§3–4, specification §§15.2, 19.6,
// the native coding conventions and the Assignment 2.1 snapshot semantics.
//

#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <iostream>
#include <mutex>
#include <ostream>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/state_machine.h"
#include "moriarty/engine/state_machine_list.h"
#include "moriarty/engine/json.h"

namespace moriarty::engine
{

//
// Interim transport framing.
//
// Every diagnostic record is delivered as exactly one standard-output line
// beginning with this prefix, so a consumer can distinguish structured
// diagnostic records from ordinary executable output without parsing log
// messages. The prefix is framing, not part of the record contract: replacing
// the transport does not change DiagnosticRecord.
//
constexpr const char* diagnosticRecordPrefix = "MORIARTY-DIAG ";

// Engine runtime identity carried by every diagnostic record.
struct EngineIdentity
{
    std::string id = "moriarty-native-engine";
    std::string build = "development";
    int processId = 0;
    std::chrono::steady_clock::time_point startedAt{};

    // True when the workload under observation is the labelled synthetic
    // demonstration. Real engine diagnostics and synthetic workload identity
    // remain distinguishable.
    bool syntheticWorkload = false;

    // The effective engine storage root and configuration location the startup
    // established (Mission 11.7, §6). Empty states absence; nothing is invented.
    std::string storageRoot;
    std::string configurationPath;
};

// One observed state machine instance inside a diagnostic record.
struct DiagnosticInstanceRecord
{
    InstanceId id = 0;
    std::string implementation;
    StateValue state = system::INITIALIZING;

    // Human-readable name resolved by the instance's own namespace.
    // Implementation-specific numeric state values are not globally unique.
    std::string stateName;

    std::chrono::milliseconds elapsed{ 0 };
    bool finished = false;
};

//
// One transition detected between two successive periodic observations.
//
// An empty `from` marks a first observation (admission). An empty `to` marks
// retirement (the instance was observed previously and is now absent).
//
struct ObservedTransition
{
    InstanceId id = 0;
    std::string implementation;
    std::string from;
    std::string to;
};

// One connected participant as recorded in a diagnostic record (Mission 11.8).
// Connected participant identity, participant type, associated project and
// workspace, connection state and the capability namespaces and operations it
// registered. Identities and names only; it never carries invocation contents.

struct ParticipantDiagnosticRecord
{
    std::string participant;
    std::string type;
    std::string workspaceRoot;
    std::string projectId;
    std::string scopeState;
    std::string connectionState;
    std::vector<std::string> namespaces;
    std::vector<std::string> operations;
};

// One observed invocation activity entry (Mission 12 §6): the originating
// participant, the capability namespace and operation, the invocation frequency,
// the operation lifecycle and the outstanding protocol requests. Counts,
// identities and lifecycle names only; it never carries invocation contents.
struct InvocationActivityRecord
{
    std::string participant;
    std::string operation;
    std::uint64_t invokedCount = 0;
    std::uint64_t outstandingCount = 0;
    std::string lastLifecycle;
};

// One structured diagnostic record: engine identity, uptime, collection
// counts, instance observations and the bounded observed-transition history.
struct DiagnosticRecord
{
    std::uint64_t sequence = 0;
    EngineIdentity engine;
    std::size_t registeredCount = 0;
    std::size_t activeCount = 0;
    std::size_t retiredCount = 0;
    std::vector<DiagnosticInstanceRecord> instances;
    std::vector<ObservedTransition> transitions;
    std::size_t recordedTransitions = 0;
    std::size_t droppedTransitions = 0;
    std::vector<ParticipantDiagnosticRecord> participants;
    std::vector<InvocationActivityRecord> invocations;
};

//
// Abstract diagnostic consumer contract.
//
// Consumers may be the interim stdout publisher, a test fixture, a log
// adapter or a future engine transport. The producer never invokes a consumer
// synchronously during progression and never depends on a consumer's
// responsiveness; the state machine does not know which consumers exist.
//
class DiagnosticSink
{
public:
    virtual ~DiagnosticSink() = default;

    virtual void publish(const std::string& framedRecord) = 0;
};

// JSON string escaping is declared by the JSON processing boundary
// (moriarty/engine/json.h), so exactly one escaping implementation exists and
// diagnostic records, configuration output and JSON serialization share it.

// Serialize one diagnostic record as a single compact JSON object.
std::string serializeDiagnosticRecord(const DiagnosticRecord& record);

// Frame one record for the interim transport: prefix, JSON, newline.
std::string frameDiagnosticRecord(const DiagnosticRecord& record);

//
// Bounded interim transport publisher.
//
// publish() enqueues the framed record into bounded storage and returns
// promptly; a dedicated writer thread performs the actual standard-output
// writes. When storage is full the oldest record is dropped and counted, so
// diagnostic messages never accumulate without bound and a slow or blocked
// consumer never stalls the producer or any state machine. This class is an
// interim transport implementation of DiagnosticSink only; the record
// contract above it is independent of it.
//
class DiagnosticPublisher final : public DiagnosticSink
{
public:
    explicit DiagnosticPublisher(std::size_t capacity = 256, std::ostream& output = std::cout);
    ~DiagnosticPublisher() override;

    DiagnosticPublisher(const DiagnosticPublisher&) = delete;
    DiagnosticPublisher& operator=(const DiagnosticPublisher&) = delete;

    void publish(const std::string& framedRecord) override;

    std::size_t pendingCount() const;
    std::size_t droppedCount() const;

    // Request the writer thread to drain and finish, then join it.
    void stop();

private:
    void run();

    std::deque<std::string> pending_;
    std::size_t capacity_;
    std::ostream& output_;
    mutable std::mutex mutex_;
    std::condition_variable condition_;
    bool stopping_ = false;
    std::size_t droppedCount_ = 0;
    std::thread writer_;
};

//
// Bounded observed-transition recorder.
//
// observe() compares one published snapshot against the previous observation
// and returns the transitions detected. The history is bounded: when full the
// oldest entry is dropped and counted. This is periodic observation, not a
// complete transition history, and observation never obstructs progression.
//
class DiagnosticRecorder
{
public:
    static constexpr std::size_t historyCapacity = 256;

    std::vector<ObservedTransition> observe(const std::vector<InstanceDiagnostic>& snapshot);

    const std::deque<ObservedTransition>& history() const;
    std::size_t recordedCount() const;
    std::size_t droppedCount() const;

    // Discard observations and history, as a reinitialization request does.
    void reset();

private:
    struct Observation
    {
        std::string implementation;
        StateValue state = system::INITIALIZING;
        std::string stateName;
    };

    void retain(ObservedTransition transition);

    std::unordered_map<InstanceId, Observation> previous_;
    std::deque<ObservedTransition> history_;
    std::size_t recordedCount_ = 0;
    std::size_t droppedCount_ = 0;
};

namespace diagnostics
{

// Implementation-specific states of the diagnostic state machine.
enum State : StateValue
{
    // Periodic observation of the registered collection. The machine owns
    // its own observation interval; it returns promptly while waiting.
    OBSERVE = 0x0100
};

//
// The diagnostic subsystem as an independently registered state machine.
//
// It is admitted to the engine's StateMachineList like any other instance.
// Each opportunity checks its own monotonic observation interval, publishes
// at most one structured record through the sink when the interval has
// elapsed, and returns. It never advances, removes or modifies any observed
// instance. With a null sink it still observes and records internally, so
// the engine operates correctly with no connected consumer.
//
class EngineDiagnostics final : public StateMachine
{
public:
    EngineDiagnostics(const StateMachineList& machines,
                      EngineIdentity identity,
                      DiagnosticSink* sink,
                      std::chrono::milliseconds observationInterval,
                      // Mission 11.8 operator observability: the connected participant
                      // observations published into each record. An absent observer
                      // records absence; nothing is invented.
                      std::function<std::vector<ParticipantDiagnosticRecord>()> participantObserver = {},
                      // Mission 12 §6 diagnostic observability: the invocation
                      // activity observations published into each record. An
                      // absent observer records absence; nothing is invented.
                      std::function<std::vector<InvocationActivityRecord>()> invocationObserver = {});

    std::string implementationName() const override;
    std::string describeState(StateValue value) const override;

    std::uint64_t emittedCount() const;
    std::size_t observedTransitionCount() const;
    const std::deque<ObservedTransition>& transitionHistory() const;

protected:
    void execute() override;

private:
    void emit();

    const StateMachineList& machines_;
    EngineIdentity identity_;
    DiagnosticSink* sink_;
    std::chrono::milliseconds observationInterval_;
    DiagnosticRecorder recorder_;
    std::chrono::steady_clock::time_point nextObservationAt_;
    std::uint64_t sequence_ = 0;
    std::uint64_t emittedCount_ = 0;
    std::function<std::vector<ParticipantDiagnosticRecord>()> participantObserver_;
    std::function<std::vector<InvocationActivityRecord>()> invocationObserver_;
};

}

}

#endif // MORIARTY_ENGINE_DIAGNOSTIC_H