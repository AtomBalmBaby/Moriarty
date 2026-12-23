//
// content-subject.js — the information a content widget presents.
//
// One normalized shape serves evolving and committed information, so a single
// widget implementation presents both and no live or historical twin of the same
// widget is ever needed.
//
// A subject is data, not hosting: it carries no knowledge of the panel it came
// from, and no raw source object. A widget therefore cannot drift into depending
// on one source's record shape, which is what would force separate live and
// historical implementations.
//

const CONTENT_SOURCE_COMMITTED = "was";
const CONTENT_SOURCE_EVOLVING = "now";

// A structured payload is displayed in readable form; an unparsable payload is
// displayed exactly as reported. Nothing is dropped either way.
function readablePayload(payload)
{
    if (typeof payload !== "string" || payload === "")
        return "";

    try
    {
        return JSON.stringify(JSON.parse(payload), null, 2);
    }
    catch (parseError)
    {
        return payload;
    }
}

// The canonical operation a committed payload names, when it names one.
function committedOperation(payload)
{
    if (typeof payload !== "string" || payload === "" || payload === "{}")
        return "";

    try
    {
        const parsed = JSON.parse(payload);

        return parsed !== null && typeof parsed.operation === "string" ? parsed.operation : "";
    }
    catch (parseError)
    {
        // An unparsable payload names no operation; nothing is invented from it.
        return "";
    }
}

// The intended operation a committed payload states, when it states one. A
// record that states none carries none: nothing is invented from it.
function committedPurpose(payload)
{
    if (typeof payload !== "string" || payload === "" || payload === "{}")
        return "";

    try
    {
        const parsed = JSON.parse(payload);

        return parsed !== null && typeof parsed.purpose === "string" ? parsed.purpose : "";
    }
    catch (parseError)
    {
        // A payload that states no purpose states none; nothing is invented.
        return "";
    }
}

// The operation name presented with the purpose it states. A subject that states
// no purpose presents the name alone, and a subject with no name presents nothing:
// no replacement description is ever generated.
function identityLine(name, purpose)
{
    if (typeof name !== "string" || name === "")
        return "";

    return typeof purpose === "string" && purpose !== "" ? name + " — " + purpose : name;
}

// The phase an evolving request reports. It is the request's own reported state,
// never inferred from committed history.
function activityPhase(activity)
{
    if (activity.terminal === true)
        return activity.outcome !== undefined && activity.outcome !== "" ? activity.outcome : "settled";

    if (activity.submitted === true)
        return "running";

    if (activity.queued === true)
        return "queued";

    return "assembling";
}

// The current inference phase of an evolving request, derived from the request's
// own reported origin facts: a response generation supersedes a reasoning
// generation, which supersedes the prompt prefill; tool generation supersedes
// both. Historical prefill statistics stay attached to the request, so a later
// phase must never be prevented from taking over by them. A request whose
// reasoning has begun is in the reasoning phase even when its prefill never
// reported exactly 100%. Absence stays absence: a request with no observed
// generation facts is still in the prefill phase while prefill statistics are
// the only reported progress.
function currentInferencePhase(activity)
{
    if (activity.terminal === true)
        return "settled";

    if (typeof activity.content === "string" && activity.content !== "")
        return "response";

    if (typeof activity.thinking === "string" && activity.thinking !== "")
        return "reasoning";

    const calls = Array.isArray(activity.toolCalls) ? activity.toolCalls : [];

    if (calls.length > 0)
        return "tool-generation";

    if (activity.prefillReported === true)
        return "prefill";

    return activity.submitted === true ? "running" : "assembling";
}

// The timestamp one evolving activity presents: when the request was submitted to
// the provider, and when it was queued when it was never submitted. Absence stays
// absence: an activity whose origin was never captured states nothing.
function activityTimestamp(activity)
{
    return formatEpochMillis(activity.submittedAtMs) || formatEpochMillis(activity.queuedAtMs);
}

// The originating timestamps of one evolving activity's own constituents. Each
// states when it actually originated: reasoning when its generation began, the
// response when its generation began, prefill when it began, every tool call when
// its generation began and when its result originated, and the settlement when it
// occurred. Nothing is substituted and nothing earlier is invented.
function activityTimestampFacts(activity, calls)
{
    const facts = [];

    const reasoning = formatEpochMillis(activity.thinkingStartedAtMs);

    if (reasoning !== "")
        facts.push("reasoning began " + reasoning);

    const response = formatEpochMillis(activity.contentStartedAtMs);

    if (response !== "")
        facts.push("response began " + response);

    const prefillStart = formatEpochMillis(activity.prefillStartedAtMs);

    if (prefillStart !== "")
        facts.push("prefill began " + prefillStart);

    for (const call of calls)
    {
        const started = formatEpochMillis(call.startedAtMs);
        const name = typeof call.functionName === "string" && call.functionName !== ""
            ? call.functionName
            : "tool call";

        if (started !== "")
            facts.push(name + " began " + started);

        const result = formatEpochMillis(call.resultAtMs);

        if (result !== "")
            facts.push(name + " result " + result);
    }

    const settled = formatEpochMillis(activity.settledAtMs);

    if (settled !== "")
        facts.push("settled " + settled);

    return facts;
}

// The engine-reported reasoning statistics of one subject, when it reports any.
// Every member is carried as reported: the character count of the reasoning as
// observed, when its generation began, and any elapsed time the engine reported.
// Nothing is estimated; absence stays absence and a subject that reports none
// carries none.
function reasoningStatsOf(reasoning, startedAt, elapsedMs)
{
    if (typeof reasoning !== "string" || reasoning === "")
        return null;

    const stats = { characters: reasoning.length };

    if (typeof startedAt === "string" && startedAt !== "")
        stats.startedAt = startedAt;

    if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0)
        stats.elapsedMs = elapsedMs;

    return stats;
}

// A committed WAS record, presented exactly as committed.
function subjectFromRecord(record)
{
    const facts = [];

    if (typeof record.kind === "string" && record.kind !== "")
        facts.push(record.kind);

    if (record.seq !== undefined && record.seq !== null && record.seq !== "")
        facts.push("#" + record.seq);

    if (typeof record.role === "string" && record.role !== "")
        facts.push(record.role);

    if (typeof record.requestId === "string" && record.requestId !== "")
        facts.push("request " + record.requestId);

    if (typeof record.parentId === "string" && record.parentId !== "")
        facts.push("parent " + record.parentId);

    // The record's own originating creation timestamp, formatted in the operator's
    // browser-local timezone through the one presentation boundary. Where the
    // origin was never captured the actual recorded timestamp is used; an earlier
    // value is never invented and commitment time never stands in for origin. It
    // is carried as its own subject member rather than among the other facts, so
    // one widget presents it once for both provenances.
    const timestamp = formatRecordTimestamp(record);

    // The committed purpose is canonical invocation metadata: read from the
    // record's own purpose member, never from the operation arguments, and never
    // replaced by a generated description.
    const purpose = committedPurpose(record.payload);

    // A committed tool invocation carries its function name as content.
    const name = record.kind === "tool_invocation" && typeof record.content === "string"
        ? record.content
        : "";

    const subject =
    {
        key: FlexToolContentRegistry.recordIdentity(record),
        kind: typeof record.kind === "string" ? record.kind : "",
        // The record's committed sequence, carried as its own member so the
        // metadata presentation states it without parsing the facts list.
        seq: typeof record.seq === "number" && Number.isFinite(record.seq) ? record.seq : null,
        provenance: CONTENT_SOURCE_COMMITTED,
        operation: committedOperation(record.payload),
        purpose,
        functionName: name,
        // The operation name presented with the purpose it states.
        identity: identityLine(name, purpose),
        text: typeof record.content === "string" ? record.content : "",
        payload: readablePayload(record.payload),
        // A committed record carries no evolving prefill progress.
        prefill: null,
        // The committed reasoning content of a reasoning record, carried whole.
        // A record that carries none carries none; nothing is invented.
        reasoning: record.kind === "thinking" && typeof record.content === "string"
            ? record.content
            : "",
        // The engine-reported reasoning statistics; absence stays absence.
        reasoningStats: reasoningStatsOf(record.kind === "thinking" ? record.content : "", timestamp),
        facts,
        recordedAt: typeof record.recordedAt === "string" ? record.recordedAt : "",
        // The timestamp this record presents, and whether it is the record's own
        // origin or its actual recorded time.
        timestamp,
        timestampSource: timestampIsOrigin(record) ? "origin" : "recorded",
        timestampFacts: []
    };

    return subject;
}

// An evolving NOW activity item, presented exactly as the engine reports it.
//
// NOW reports no canonical operation identity for its tool calls, so the subject
// reports the function name instead and leaves the operation empty rather than
// inventing one. The evolving fields are carried whole: reasoning, every tool
// call with its arguments and reported result, and any reported failure.
function subjectFromActivity(activity, trackedCount)
{
    const calls = Array.isArray(activity.toolCalls) ? activity.toolCalls : [];

    // The call in progress is the last one without a reported result.
    let active = null;

    for (const call of calls)
        if (typeof call.resultStatus !== "string" || call.resultStatus === "")
            active = call;

    // The intended operation the model stated for the call in progress, when
    // the engine reported one. Absence stays absence.
    const purpose = active !== null && typeof active.purpose === "string" ? active.purpose : "";

    // The call in progress carries its function name as presented.
    const activeName = active !== null && typeof active.functionName === "string"
        ? active.functionName
        : "";

    const facts = [activityPhase(activity)];

    if (typeof activity.requestId === "string" && activity.requestId !== "")
        facts.push(activity.requestId);

    if (typeof activity.provider === "string" && activity.provider !== "")
        facts.push(activity.provider);

    if (typeof activity.model === "string" && activity.model !== "")
        facts.push(activity.model);

    // Every tracked request is authoritative information. The ones that are not
    // presented are stated rather than hidden.
    if (trackedCount > 1)
        facts.push(trackedCount + " tracked requests");

    // The stated purpose is presented alongside the operation name in the
    // subject's own identity, not as a separate fact.

    const evolving = { phase: activityPhase(activity) };

    if (typeof activity.provider === "string" && activity.provider !== "")
        evolving.provider = activity.provider;

    if (typeof activity.model === "string" && activity.model !== "")
        evolving.model = activity.model;

    if (typeof activity.thinking === "string" && activity.thinking !== "")
        evolving.thinking = activity.thinking;

    // The evolving reasoning content and the statistics the engine reported for
    // it: the character count of the accumulated thinking as observed, and when
    // its generation began. Absence stays absence; nothing is estimated.
    const reasoning = typeof activity.thinking === "string" ? activity.thinking : "";
    const reasoningStats = reasoningStatsOf(reasoning, formatEpochMillis(activity.thinkingStartedAtMs), 0);

    if (calls.length > 0)
        evolving.toolCalls = calls;

    if (typeof activity.errorCode === "string" && activity.errorCode !== "")
        evolving.errorCode = activity.errorCode;

    if (typeof activity.errorMessage === "string" && activity.errorMessage !== "")
        evolving.errorMessage = activity.errorMessage;

    if (activity.errorExecuted !== undefined)
        evolving.errorExecuted = activity.errorExecuted;

    if (activity.prefillReported === true)
    {
        evolving.prefillProcessed = activity.prefillProcessed;
        evolving.prefillCache = activity.prefillCache;
        evolving.prefillTotal = activity.prefillTotal;
        evolving.prefillTimeMs = activity.prefillTimeMs;
    }

    // Provider-reported prefill progress, carried as normalized data for the
    // specialized presentation; absence stays absence. The subject also carries
    // the request's current inference phase, so a specialized presentation whose
    // information describes only the prefill phase never claims a subject whose
    // generation has already progressed beyond it.
    const prefill = activity.prefillReported === true
        ? {
            reported: true,
            processed: activity.prefillProcessed,
            cache: activity.prefillCache,
            total: activity.prefillTotal,
            timeMs: activity.prefillTimeMs
        }
        : null;
    const phase = currentInferencePhase(activity);

    const subject =
    {
        key: typeof activity.requestId === "string" && activity.requestId !== "" ? activity.requestId : "activity",
        kind: "current_activity",
        // An evolving request carries no committed sequence; absence stays
        // absence and nothing is invented in its place.
        seq: null,
        provenance: CONTENT_SOURCE_EVOLVING,
        operation: "",
        purpose,
        functionName: activeName,
        identity: identityLine(activeName, purpose),
        text: typeof activity.content === "string" ? activity.content : "",
        payload: JSON.stringify(evolving, null, 2),
        prefill,
        // The request's current inference phase: which of the request's own
        // reported facts is producing now. A later phase supersedes the earlier
        // one even when the earlier one's statistics remain attached.
        phase,
        // The evolving reasoning content, carried whole for incremental updates.
        reasoning,
        reasoningStats,
        facts,
        recordedAt: "",
        // The evolving item's own originating timestamps, formatted consistently
        // with committed records through the same presentation boundary.
        timestamp: activityTimestamp(activity),
        timestampSource: typeof activity.submittedAtMs === "number" && activity.submittedAtMs > 0
            ? "submitted"
            : "queued",
        timestampFacts: activityTimestampFacts(activity, calls)
    };

    return subject;
}