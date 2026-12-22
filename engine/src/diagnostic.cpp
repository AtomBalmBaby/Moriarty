#include "moriarty/engine/diagnostic.h"

namespace moriarty::engine
{

using namespace std::chrono;

namespace
{

void appendBoolean(std::ostream& out, bool value)
{
    out << (value ? "true" : "false");
}

void appendQuoted(std::ostream& out, std::string_view value)
{
    out << '"' << escapeJsonString(value) << '"';
}

}


std::string serializeDiagnosticRecord(const DiagnosticRecord& record)
{
    std::ostringstream out;

    const auto uptime = duration_cast<milliseconds>(
        steady_clock::now() - record.engine.startedAt).count();

    out << "{\"type\":\"moriarty-diagnostic\",\"version\":1";
    out << ",\"sequence\":" << record.sequence;
    out << ",\"engine\":{\"id\":";
    appendQuoted(out, record.engine.id);
    out << ",\"build\":";
    appendQuoted(out, record.engine.build);
    out << ",\"pid\":" << record.engine.processId;
    out << ",\"uptimeMs\":" << uptime;
    out << ",\"syntheticWorkload\":";
    appendBoolean(out, record.engine.syntheticWorkload);

    if (!record.engine.storageRoot.empty())
    {
        out << ",\"storageRoot\":";
        appendQuoted(out, record.engine.storageRoot);
    }

    if (!record.engine.configurationPath.empty())
    {
        out << ",\"configurationPath\":";
        appendQuoted(out, record.engine.configurationPath);
    }

    out << "}";

    out << ",\"counts\":{\"registered\":" << record.registeredCount;
    out << ",\"active\":" << record.activeCount;
    out << ",\"retired\":" << record.retiredCount << "}";

    out << ",\"instances\":[";
    for (std::size_t index = 0; index < record.instances.size(); ++index)
    {
        const DiagnosticInstanceRecord& instance = record.instances[index];

        if (index != 0)
            out << ',';

        out << "{\"id\":" << instance.id;
        out << ",\"implementation\":";
        appendQuoted(out, instance.implementation);
        out << ",\"state\":" << static_cast<std::uint64_t>(instance.state);
        out << ",\"stateName\":";
        appendQuoted(out, instance.stateName);
        out << ",\"elapsedMs\":" << instance.elapsed.count();
        out << ",\"finished\":";
        appendBoolean(out, instance.finished);
        out << '}';
    }
    out << ']';

    out << ",\"transitions\":[";
    for (std::size_t index = 0; index < record.transitions.size(); ++index)
    {
        const ObservedTransition& transition = record.transitions[index];

        if (index != 0)
            out << ',';

        out << "{\"id\":" << transition.id;
        out << ",\"implementation\":";
        appendQuoted(out, transition.implementation);
        out << ",\"from\":";
        appendQuoted(out, transition.from);
        out << ",\"to\":";
        appendQuoted(out, transition.to);
        out << '}';
    }
    out << ']';
    out << ",\"participants\":[";
    for (std::size_t index = 0; index < record.participants.size(); ++index)
    {
        const ParticipantDiagnosticRecord& participant = record.participants[index];

        if (index != 0)
            out << ',';

        out << "{\"participant\":";
        appendQuoted(out, participant.participant);
        out << ",\"type\":";
        appendQuoted(out, participant.type);
        out << ",\"workspaceRoot\":";
        appendQuoted(out, participant.workspaceRoot);
        out << ",\"projectId\":";
        appendQuoted(out, participant.projectId);
        out << ",\"scopeState\":";
        appendQuoted(out, participant.scopeState);
        out << ",\"connectionState\":";
        appendQuoted(out, participant.connectionState);

        out << ",\"namespaces\":[";
        for (std::size_t position = 0; position < participant.namespaces.size(); ++position)
        {
            if (position != 0)
                out << ',';
            appendQuoted(out, participant.namespaces[position]);
        }
        out << ']';

        out << ",\"operations\":[";
        for (std::size_t position = 0; position < participant.operations.size(); ++position)
        {
            if (position != 0)
                out << ',';
            appendQuoted(out, participant.operations[position]);
        }
        out << ']';

        out << '}';
    }
    out << ']';

    out << ",\"invocations\":[";
    for (std::size_t index = 0; index < record.invocations.size(); ++index)
    {
        const InvocationActivityRecord& invocation = record.invocations[index];

        if (index != 0)
            out << ',';

        out << "{\"participant\":";
        appendQuoted(out, invocation.participant);
        out << ",\"operation\":";
        appendQuoted(out, invocation.operation);
        out << ",\"invokedCount\":" << invocation.invokedCount;
        out << ",\"outstandingCount\":" << invocation.outstandingCount;
        out << ",\"lastLifecycle\":";
        appendQuoted(out, invocation.lastLifecycle);
        out << '}';
    }
    out << ']';

    out << ",\"transitionHistory\":{\"recorded\":" << record.recordedTransitions;
    out << ",\"dropped\":" << record.droppedTransitions << "}}";

    return out.str();
}

std::string frameDiagnosticRecord(const DiagnosticRecord& record)
{
    std::string framed = diagnosticRecordPrefix;
    framed += serializeDiagnosticRecord(record);
    framed.push_back('\n');
    return framed;
}

DiagnosticPublisher::DiagnosticPublisher(std::size_t capacity, std::ostream& output)
    : capacity_(capacity == 0 ? 1 : capacity), output_(output), writer_([this] { run(); })
{
}

DiagnosticPublisher::~DiagnosticPublisher()
{
    stop();
}

void DiagnosticPublisher::publish(const std::string& framedRecord)
{
    {
        std::lock_guard<std::mutex> lock(mutex_);

        if (stopping_)
            return;

        // Bounded storage: when full, the oldest record is dropped and
        // counted, so diagnostic messages never accumulate without bound and
        // the producer is never blocked by a slow consumer.
        if (pending_.size() >= capacity_)
        {
            pending_.pop_front();
            ++droppedCount_;
        }

        pending_.push_back(framedRecord);
    }

    condition_.notify_one();
}

std::size_t DiagnosticPublisher::pendingCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return pending_.size();
}

std::size_t DiagnosticPublisher::droppedCount() const
{
    std::lock_guard<std::mutex> lock(mutex_);
    return droppedCount_;
}

void DiagnosticPublisher::stop()
{
    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopping_ = true;
    }

    condition_.notify_all();

    if (writer_.joinable())
        writer_.join();
}

void DiagnosticPublisher::run()
{
    for (;;)
    {
        std::string framed;

        {
            std::unique_lock<std::mutex> lock(mutex_);

            condition_.wait(lock, [this] { return stopping_ || !pending_.empty(); });

            if (pending_.empty())
            {
                if (stopping_)
                    return;
                continue;
            }

            framed = pending_.front();
            pending_.pop_front();
        }

        // The actual output write happens here, outside the critical section.
        // A slow or blocked consumer stalls only this writer thread, never
        // the producer or any state machine.
        output_ << framed;
        output_.flush();
    }
}

std::vector<ObservedTransition> DiagnosticRecorder::observe(const std::vector<InstanceDiagnostic>& snapshot)
{
    std::vector<ObservedTransition> observed;

    std::unordered_map<InstanceId, const InstanceDiagnostic*> current;
    current.reserve(snapshot.size());

    for (const InstanceDiagnostic& instance : snapshot)
        current.emplace(instance.id, &instance);

    // Retirements: instances observed previously and absent now.
    for (const auto& entry : previous_)
    {
        if (current.find(entry.first) == current.end())
        {
            ObservedTransition transition;
            transition.id = entry.first;
            transition.implementation = entry.second.implementation;
            transition.from = entry.second.stateName;
            transition.to.clear();
            observed.push_back(transition);
        }
    }

    // Admissions and state changes among the currently observed instances.
    for (const InstanceDiagnostic& instance : snapshot)
    {
        const auto found = previous_.find(instance.id);

        if (found == previous_.end())
        {
            ObservedTransition transition;
            transition.id = instance.id;
            transition.implementation = instance.implementation;
            transition.from.clear();
            transition.to = instance.stateName;
            observed.push_back(transition);
        }
        else if (found->second.state != instance.state)
        {
            ObservedTransition transition;
            transition.id = instance.id;
            transition.implementation = instance.implementation;
            transition.from = found->second.stateName;
            transition.to = instance.stateName;
            observed.push_back(transition);
        }
    }

    for (const ObservedTransition& transition : observed)
        retain(transition);

    // Replace the previous observation with the current snapshot.
    previous_.clear();
    previous_.reserve(snapshot.size());

    for (const InstanceDiagnostic& instance : snapshot)
    {
        Observation observation;
        observation.implementation = instance.implementation;
        observation.state = instance.state;
        observation.stateName = instance.stateName;
        previous_.emplace(instance.id, observation);
    }

    return observed;
}

const std::deque<ObservedTransition>& DiagnosticRecorder::history() const
{
    return history_;
}

std::size_t DiagnosticRecorder::recordedCount() const
{
    return recordedCount_;
}

std::size_t DiagnosticRecorder::droppedCount() const
{
    return droppedCount_;
}

void DiagnosticRecorder::reset()
{
    previous_.clear();
    history_.clear();
    recordedCount_ = 0;
    droppedCount_ = 0;
}

void DiagnosticRecorder::retain(ObservedTransition transition)
{
    history_.push_back(transition);
    ++recordedCount_;

    // Bounded history: the oldest entry is dropped and counted when full.
    if (history_.size() > historyCapacity)
    {
        history_.pop_front();
        ++droppedCount_;
    }
}

namespace diagnostics
{

EngineDiagnostics::EngineDiagnostics(const StateMachineList& machines,
                                     EngineIdentity identity,
                                     DiagnosticSink* sink,
                                     std::chrono::milliseconds observationInterval,
                                      std::function<std::vector<ParticipantDiagnosticRecord>()> participantObserver,
                                      std::function<std::vector<InvocationActivityRecord>()> invocationObserver)
    : StateMachine(system::INITIALIZING),
      machines_(machines),
      identity_(identity),
      sink_(sink),
      observationInterval_(observationInterval),
      nextObservationAt_(std::chrono::steady_clock::now()),
      participantObserver_(std::move(participantObserver)),
      invocationObserver_(std::move(invocationObserver))
{
}

std::string EngineDiagnostics::implementationName() const
{
    return "engine-diagnostics";
}

std::string EngineDiagnostics::describeState(StateValue value) const
{
    if (value == State::OBSERVE)
        return "diagnostics:OBSERVE";

    return StateMachine::describeState(value);
}

std::uint64_t EngineDiagnostics::emittedCount() const
{
    return emittedCount_;
}

std::size_t EngineDiagnostics::observedTransitionCount() const
{
    return recorder_.recordedCount();
}

const std::deque<ObservedTransition>& EngineDiagnostics::transitionHistory() const
{
    return recorder_.history();
}

void EngineDiagnostics::execute()
{
    switch (state)
    {
        case system::INITIALIZING:
        {
            nextObservationAt_ = std::chrono::steady_clock::now();
            state = State::OBSERVE;
        }

            break;

        case State::OBSERVE:
        {
            const auto now = std::chrono::steady_clock::now();

            if (now >= nextObservationAt_)
            {
                // The machine owns its own observation interval; it measures
                // it monotonically and never counts scheduling passes.
                nextObservationAt_ = now + observationInterval_;
                emit();
            }

            // Waiting for the next interval returns promptly; it does not
            // obstruct any other instance's opportunity.
        }

            break;

        case system::REINITIALIZING:
        {
            recorder_.reset();
            nextObservationAt_ = std::chrono::steady_clock::now();
            state = State::OBSERVE;
        }

            break;

        case system::ERROR:
        {
            state = system::SHUTDOWN;
        }

            break;

        case system::SHUTDOWN:
        {
            // A final observation is published before finishing, so consumers
            // see the settled collection rather than an abrupt disappearance.
            emit();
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

void EngineDiagnostics::emit()
{
    const std::vector<InstanceDiagnostic> snapshot = machines_.diagnosticSnapshot();
    const std::vector<ObservedTransition> transitions = recorder_.observe(snapshot);

    DiagnosticRecord record;
    record.sequence = ++sequence_;
    record.engine = identity_;
    record.registeredCount = machines_.registeredCount();
    record.activeCount = snapshot.size();
    record.retiredCount = machines_.retiredCount();

    const auto now = std::chrono::steady_clock::now();

    for (const InstanceDiagnostic& instance : snapshot)
    {
        DiagnosticInstanceRecord entry;
        entry.id = instance.id;
        entry.implementation = instance.implementation;
        entry.state = instance.state;
        entry.stateName = instance.stateName;
        entry.elapsed = duration_cast<milliseconds>(now - instance.enteredAt);
        entry.finished = instance.state == system::FINISHED;
        record.instances.push_back(entry);
    }

    record.transitions = transitions;
    record.recordedTransitions = recorder_.recordedCount();
    record.droppedTransitions = recorder_.droppedCount();
    // Mission 11.8 operator observability: connected participant identity, type,
    // associated project and workspace, connection state and registered
    // capability namespaces and operations. An absent observer records absence;
    // nothing is invented.
    if (participantObserver_)
        record.participants = participantObserver_();
    // Mission 12 §6 diagnostic observability: originating participant, capability
    // namespace and operation, invocation frequency, operation lifecycle and
    // outstanding protocol requests. An absent observer records absence; nothing
    // is invented.
    if (invocationObserver_)
        record.invocations = invocationObserver_();

    // The sink enqueues into bounded diagnostic storage; no synchronous
    // output happens in this execution body and no consumer responsiveness
    // is required. With no sink the engine still operates correctly.
    if (sink_ != nullptr)
        sink_->publish(frameDiagnosticRecord(record));

    ++emittedCount_;
}

}

}