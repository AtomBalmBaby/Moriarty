//
// conversation.js — WAS conversation history only.
//
// This widget never reads or reconciles NOW. It presents authoritative committed
// session records and appends newly committed records incrementally.
//
// Mission 12 loading lifecycle: the committed history is retrieved window by
// window and presented progressively as each window arrives, with a confined
// loading overlay stating actually reported progress. A session can be switched
// during retrieval; superseded retrievals are discarded safely by their
// generation token. After the initial retrieval, newly committed records are
// retrieved incrementally from the durable commit-sequence cursor when the
// engine's committed-change notifications indicate them. The originating-time
// chronology is preserved independently of the order windows arrive in. Retrieval
// failures are presented explicitly rather than leaving the widget loading
// indefinitely.
//

const AUTOSCROLL_STORAGE_KEY = "moriarty-autoscroll";
const SYSTEM_EVENTS_STORAGE_KEY = "moriarty-show-system-events";

const KIND_LABELS =
{
    user_message: "user",
    mission_instruction: "mission",
    assistant_response: "response",
    thinking: "reasoning",
    tool_invocation: "tool call",
    tool_result: "tool result",
    evidence: "evidence",
    event: "event",
    error: "error"
};

function initConversation(app)
{
    const body = document.getElementById("conversation-body");
    const controls = document.getElementById("conversation-controls");
    let messageList = null;
    let hintElement = null;
    let errorElement = null;
    let controlsElement = null;
    let loadError = "";
    let incrementalError = "";
    // The operator's presentation choice state: successful inference settlement
    // events and metadata-only assistant responses are displayed only when the
    // operator enables the choice; it is disabled by default.
    const rendered = new Map();
    // The session whose committed history is currently rendered.
    let renderedSession = "";
    // The loading overlay, confined to this widget's own panel.
    let overlay = null;
    // The operator's manual-scroll lock: engaged when the operator scrolls away
    // from the bottom, so automatic scrolling resumes only when they return.
    let manualScrollLocked = false;

    // One history window is a transport page over the existing retrieval contract,
    // never a limit on history. The committed history is retrieved window by window
    // until the engine reports it is complete, so no committed record is truncated
    // away from the conversation and every window frames into one protocol frame.
    const HISTORY_WINDOW_RECORDS = 256;

    // --- Loading lifecycle state ------------------------------------------------
    //
    // A retrieval generation token. Every full retrieval increments it; responses
    // whose token no longer matches are discarded safely, so switching sessions
    // during retrieval never lets superseded information land.
    let loadGeneration = 0;
    let loading = false;
    let loadingReceived = 0;
    let loadingTotal = null;
    // The durable commit-sequence cursor: the highest committed sequence actually
    // presented for the rendered session. Incremental retrieval requests only
    // records after it, so unchanged history is never retrieved repeatedly.
    let cursorSeq = 0;
    let incrementalInFlight = false;
    let incrementalPending = false;
    // Committed record identities already presented, so a duplicate notification
    // never presents a record twice.
    const committedById = new Map();
    // The session whose history has been fully presented, and whether that
    // presentation settled completely. Reconnection reconciliation retrieves
    // records missed since the durable cursor when this holds; otherwise the
    // whole history is retrieved again.
    let loadedSession = "";
    let loadedComplete = false;

    // The record's originating time, when it was captured: its own originating
    // creation timestamp, otherwise its actually recorded timestamp. Nothing
    // earlier is invented in its place.
    function chronologyMillis(record)
    {
        if (typeof record.originAtMs === "number" && Number.isFinite(record.originAtMs) && record.originAtMs > 0)
            return record.originAtMs;

        if (typeof record.recordedAt === "string" && record.recordedAt !== "")
        {
            const parsed = Date.parse(record.recordedAt);

            if (Number.isFinite(parsed))
                return parsed;
        }

        return Number.NaN;
    }

    // Whether one record precedes another in the originating chronology, with
    // the record sequence breaking coincident ties. A record whose time was
    // never observed sorts after records with observed times.
    function precedes(candidate, existing)
    {
        const candidateTime = chronologyMillis(candidate);
        const existingTime = chronologyMillis(existing);

        if (Number.isFinite(candidateTime) !== Number.isFinite(existingTime))
            return Number.isFinite(candidateTime);

        if (Number.isFinite(candidateTime) && candidateTime !== existingTime)
            return candidateTime < existingTime;

        const candidateSeq = Number(recordSequence(candidate));
        const existingSeq = Number(recordSequence(existing));

        if (Number.isFinite(candidateSeq) && Number.isFinite(existingSeq) && candidateSeq !== existingSeq)
            return candidateSeq < existingSeq;

        return false;
    }

    function recordSequence(record)
    {
        return typeof record.seq === "number" && Number.isFinite(record.seq) ? record.seq : Number.NaN;
    }

    // Present one committed record in the history in its originating-time order,
    // independently of the order windows arrive in. A repeated commitment of the
    // same identity replaces the presented record rather than presenting it twice.
    function appendRecordChronologically(record)
    {
        const id = typeof record.id === "string" ? record.id : "";

        if (id !== "" && committedById.has(id))
        {
            const existing = committedById.get(id);

            Object.assign(existing, record);

            return false;
        }

        const history = app.state.history;

        if (history.length > 0 && precedes(history[history.length - 1], record))
        {
            history.push(record);
        }
        else
        {
            let index = 0;

            while (index < history.length && precedes(history[index], record))
                ++index;

            history.splice(index, 0, record);
        }

        if (id !== "")
            committedById.set(id, record);

        return true;
    }

    // Advance the durable cursor to the highest committed sequence presented.
    function advanceCursor(record)
    {
        const seq = recordSequence(record);

        if (Number.isFinite(seq) && seq > cursorSeq)
            cursorSeq = seq;
    }

    // The initial retrieval: window by window, presented progressively, with the
    // overlay stating actually reported progress. It never blocks the other
    // authoritative loads of the selected session.
    async function loadHistory()
    {
        const requested = app.state.selectedSession;

        if (requested === "")
            return;

        // A new retrieval supersedes any in-flight one: its generation token no
        // longer matches, so its responses are discarded safely. The session can
        // be switched during retrieval without stale information ever landing.
        const generation = ++loadGeneration;

        loading = true;
        loadingReceived = 0;
        loadingTotal = null;
        loadError = "";
        cursorSeq = 0;
        incrementalPending = false;
        loadedSession = "";
        loadedComplete = false;

        // The new session's history starts as absence; the previous session's
        // records are discarded rather than left behind beside the new session's.
        app.state.history = [];
        committedById.clear();

        overlay.begin("Loading conversation history", null);
        app.requestRender("conversation");
        app.requestRender("flextool");

        try
        {
            let offset = 0;

            for (;;)
            {
                if (generation !== loadGeneration || app.state.selectedSession !== requested)
                    return;

                const result = await app.invoke("session.history", {
                    sessionId: requested,
                    offset,
                    limit: HISTORY_WINDOW_RECORDS
                });

                // A response for a superseded selection is discarded instead of
                // overwriting the history of the chosen session.
                if (generation !== loadGeneration || app.state.selectedSession !== requested)
                    return;

                const content = result.content || {};
                const window = Array.isArray(content.records) ? content.records : [];

                // The engine-reported total, when it reports one. Progress is
                // stated from reported information; where none is reported the
                // overlay stays indeterminate rather than inventing a total.
                if (typeof content.total === "number" && Number.isFinite(content.total) && content.total >= 0)
                    loadingTotal = content.total;

                for (const record of window)
                {
                    loadingReceived += 1;
                    appendRecordChronologically(record);
                    advanceCursor(record);
                }

                // A window that carried no record although the store returned
                // some states that condition explicitly. It is reported, never
                // presented as the session's committed history.
                if (content.stalled === true)
                    throw new Error("the history window carried no record of this session");

                if (content.complete === true)
                    break;

                // The offset advances only by the records the engine returned,
                // so no committed record is passed over between windows.
                const next = Number(content.nextOffset);

                if (!Number.isFinite(next) || next <= offset)
                    break;

                offset = next;

                // History is presented progressively: each window that arrives
                // is presented as it arrives while retrieval continues.
                overlay.progress(loadingReceived, loadingTotal);
                app.requestRender("conversation");
                app.requestRender("flextool");
            }

            if (generation !== loadGeneration || app.state.selectedSession !== requested)
                return;

            overlay.complete(app.state.history.length === 0);
            loadedSession = requested;
            loadedComplete = true;
        }
        catch (invocationError)
        {
            if (generation !== loadGeneration || app.state.selectedSession !== requested)
                return;

            // The failure is presented explicitly rather than leaving the widget
            // loading indefinitely. Information actually retrieved is retained:
            // committed records that arrived are never discarded by a later
            // window's failure.
            loadError = invocationError.message;
            overlay.fail(loadError);
        }

        if (generation !== loadGeneration || app.state.selectedSession !== requested)
            return;

        loading = false;
        app.requestRender("conversation");
        app.requestRender("flextool");

        // Records committed during the retrieval are retrieved incrementally
        // from the durable cursor rather than by another full retrieval.
        if (incrementalPending)
        {
            incrementalPending = false;
            fetchIncremental();
        }
    }

    // The incremental retrieval: only records committed after the durable
    // commit-sequence cursor are retrieved. Duplicate notifications, overlapping
    // retrievals and records committed during a full retrieval are accounted
    // for: an indication during a retrieval is retained and honoured when it
    // completes, and a superseded selection discards the retrieval safely.
    async function fetchIncremental()
    {
        const requested = app.state.selectedSession;

        if (requested === "")
            return;

        if (loading || incrementalInFlight)
        {
            incrementalPending = true;
            return;
        }

        incrementalInFlight = true;

        const generation = loadGeneration;

        try
        {
            let offset = 0;

            for (;;)
            {
                if (generation !== loadGeneration || app.state.selectedSession !== requested)
                    return;

                const result = await app.invoke("session.history", {
                    sessionId: requested,
                    afterSeq: cursorSeq,
                    offset,
                    limit: HISTORY_WINDOW_RECORDS
                });

                if (generation !== loadGeneration || app.state.selectedSession !== requested)
                    return;

                const content = result.content || {};
                const window = Array.isArray(content.records) ? content.records : [];

                for (const record of window)
                {
                    appendRecordChronologically(record);
                    advanceCursor(record);
                }

                if (content.stalled === true)
                    throw new Error("the incremental history window carried no record of this session");

                if (content.complete === true)
                    break;

                const next = Number(content.nextOffset);

                if (!Number.isFinite(next) || next <= offset)
                    break;

                offset = next;

                app.requestRender("conversation");
                app.requestRender("flextool");
            }

            incrementalError = "";
            app.requestRender("conversation");
        }
        catch (invocationError)
        {
            if (generation !== loadGeneration || app.state.selectedSession !== requested)
                return;

            incrementalError = invocationError.message;
            // The failure is presented explicitly. Records committed after the
            // cursor are not left unretrieved: the next committed-change or
            // activity indication retrieves them, and the reconnection
            // reconciliation does the same. No immediate retry is issued, so a
            // persistent failure is reported rather than looped.
            app.requestRender("conversation");
        }

        incrementalInFlight = false;

        if (incrementalPending)
        {
            incrementalPending = false;
            fetchIncremental();
        }
    }

    function autoscrollEnabled()
    {
        return window.localStorage.getItem(AUTOSCROLL_STORAGE_KEY) !== "off" && !manualScrollLocked;
    }

    // The operator's presentation choice: whether successful inference settlement
    // events and metadata-only assistant responses are displayed. Disabled by
    // default; failures, warnings, actual assistant responses and reasoning are
    // always displayed regardless of this choice.
    function systemEventsEnabled()
    {
        return window.localStorage.getItem(SYSTEM_EVENTS_STORAGE_KEY) === "on";
    }

    // Whether one committed record is hidden by the system-events choice:
    // a successful inference settlement event, an assistant response whose
    // committed content carries nothing beyond its inference metadata, or a
    // supervisor mission instruction (the continuation obligation and the
    // repetition-intervention corrective instruction). A failed settlement, a
    // warning, an actual response, reasoning and a genuine operator message are
    // never hidden.
    function isHiddenSystemRecord(record)
    {
        if (record.kind === "error")
            return false;

        if (record.kind === "event")
        {
            const payload = parseRecordPayload(record);

            // A settlement that failed is a failure and is always displayed;
            // a successful settlement is the system event this choice hides.
            return payload !== null && payload.succeeded === true;
        }

        if (record.kind === "assistant_response")
        {
            // An actual response carries committed text and is always displayed;
            // a response whose content is empty presents only its reported
            // finish and usage, which are inference metadata this choice hides.
            const content = record.content !== undefined && record.content !== null
                ? String(record.content).trim()
                : "";

            return content === "";
        }

        if (record.kind === "mission_instruction")
        {
            // A supervisor mission instruction is the engine's own continuation
            // obligation (or the repetition-intervention corrective instruction),
            // never genuine operator authorship. It is a system message this
            // choice hides; an operator message carries a different role and is
            // always displayed.
            return record.role === "supervisor";
        }

        return false;
    }

    // The concise presentation boundary shared with the copied transcript:
    // each entry shows a concise one-line description by default — the head
    // states the record kind, its sequence and its timestamp, and the body
    // states a useful short description. Long tool commands, large argument
    // objects and whole tool outputs are never rendered into the widget: the
    // committed record stays whole, its complete content is presented in
    // FlexTool when the entry is selected, and the entry's own copy control
    // copies it whole. This is presentation only; committed records are never
    // altered.
    const SUMMARY_CHARACTERS = 160;

    function collapseText(text)
    {
        return String(text).replace(/\s+/g, " ").trim();
    }
    // The compact single-line reasoning transaction (Mission 14). The type
    // and the sequence number render inline beside the preview on one
    // horizontal line; the preview ends at the first occurrence of ". ",
    // " -- " or " — ", and an ellipsis is appended when additional content
    // exists. The transaction occupies one line and is truncated visually
    // when the line is longer than the panel. The committed reasoning is
    // never altered: the complete original stays accessible in FlexTool and
    // through the entry's copy control.
    function reasoningTransaction(text)
    {
        const single = collapseText(text);

        if (single === "")
            return "";

        // The first sentence boundary: ". ", " -- " or " — ". The
        // separator itself stays out of the preview.
        const boundary = single.search(/\. | -- | — /);

        const preview = boundary < 0 ? single : single.slice(0, boundary);

        // Additional content exists when the boundary cut something away,
        // or when nothing was cut but the collapsed line is itself longer
        // than the summary bound. Either way an ellipsis states it.
        const truncated = boundary >= 0 || preview.length > SUMMARY_CHARACTERS;

        return truncated ? preview.slice(0, SUMMARY_CHARACTERS) + " …" : preview;
    }

    // A bounded description: collapsed to one meaningful line and clipped to
    // the summary bound, stating its own truncation.
    function summarize(text, limit = SUMMARY_CHARACTERS)
    {
        const single = collapseText(text);

        if (single.length > limit)
            return single.slice(0, limit) + " …";

        return single;
    }

    // The record's committed payload parsed when it states information, else
    // absence. An unparsable payload states nothing; nothing is repaired.
    function parseRecordPayload(record)
    {
        if (typeof record.payload !== "string" || record.payload === "" ||
            record.payload === "{}" || record.payload === "null")
            return null;

        try
        {
            return JSON.parse(record.payload);
        }
        catch (parseError)
        {
            return null;
        }
    }

    // Whether one entry presents the model's verbal content: its reasoning or
    // its response, presented complete and bold, never summarized, truncated
    // or clipped. A text-less response presents its reported facts instead and
    // carries no verbal content.
    function verbalBody(record)
    {
        return record.kind === "assistant_response" &&
            typeof record.content === "string" && record.content !== "";
    }

    // A concise argument preview for the compact single-line tool-invocation
    // transaction (Mission 17). For bash.run the command itself is presented
    // directly rather than the surrounding JSON argument structure; any other
    // operation presents its arguments as bounded compact JSON. A long command
    // or large argument object is clipped to the summary bound and the ellipsis
    // states what it hides; the committed payload stays whole in storage.
    function argumentPreview(payload)
    {
        const isBashRun = typeof payload.operation === "string" && payload.operation === "bash.run"
            || typeof payload.functionName === "string" && payload.functionName === "bash_run";
        const arguments = payload.arguments;
        if (arguments === undefined || arguments === null)
            return "";
        let preview = "";
        if (isBashRun && typeof arguments === "object" && typeof arguments.command === "string")
            preview = arguments.command;
        else if (typeof arguments === "string")
            preview = arguments;
        else if (typeof arguments === "object")
            preview = JSON.stringify(arguments);
        return preview === "" ? "" : summarize(preview);
    }

    // The concise description of one committed tool invocation: its operation
    // name and a concise argument preview inline. The sequence number and the
    // transaction prefix are supplied by recordText so the whole entry stays on
    // one horizontal line; the head stays empty. A long command or large
    // argument object is never dumped into WAS: it is clipped to the summary
    // bound and the committed payload stays whole in storage.
    function invocationDescription(record, text)
    {
        const payload = parseRecordPayload(record);

        // A payload that states no information: the content alone identifies
        // the call; nothing is invented from absence.
        if (payload === null)
            return text;

        const name = text !== "" ? text
            : (typeof payload.functionName === "string" ? payload.functionName : "");
        const preview = argumentPreview(payload);

        if (preview === "")
            return name;

        return name !== "" ? name + "  " + preview : preview;
    }

    // The parts of one committed tool result transaction, derived only from the
    // records as committed. The associated operation is the invocation the result
    // answers, identified from the committed records, never left with a generic
    // name when the invocation is identifiable. The outcome indicator is the glyph
    // of the status the engine actually committed: a successful result is ✓, a
    // failed result is ✗ and a refused result is ⊘. The repetition refusal is
    // stated truthfully beside its indicator so a warning and a repetition refusal
    // stay readily identifiable and are never conflated with an ordinary failure.
    // The preview is a short bounded description of the output with its size when
    // the preview is clipped; the whole output is never rendered into the widget.
    // An absent status states nothing; no indicator is invented from absence.
    function resultParts(record, text, invocationLabels)
    {
        const payload = parseRecordPayload(record);
        const status = payload !== null && typeof payload.status === "string" ? payload.status : "";
        const intervention = payload !== null && typeof payload.intervention === "string" ? payload.intervention : "";

        const label = typeof record.parentId === "string" && record.parentId !== ""
            ? (invocationLabels.get(record.parentId) ?? "")
            : "";

        const indicator = status === "succeeded" ? "✓"
            : status === "failed" ? "✗"
            : status === "refused" ? "⊘"
            : "";

        const previewParts = [];
        if (text !== "")
        {
            const preview = summarize(text);
            previewParts.push(preview);
            if (preview.endsWith(" …"))
                previewParts.push(text.length + " characters");
        }
        else if (payload !== null && payload.data !== undefined && payload.data !== null)
            previewParts.push(summarize(JSON.stringify(payload.data)));

        return { operation: label !== "" ? label : "result", indicator, intervention, preview: previewParts.join(" · ") };
    }

    // The concise description of one outcome event or error record: its
    // settlement or failure facts as committed, with the error message bounded
    // to the summary bound.
    function eventDescription(record, text)
    {
        if (record.payload === undefined || record.payload === "" || record.payload === "{}")
            return text;

        try
        {
            const payload = JSON.parse(record.payload);

            if (payload.succeeded === false)
            {
                let description = "provider failure"
                    + (payload.errorCode !== undefined ? " [" + payload.errorCode + "]" : "");

                if (payload.errorMessage !== undefined)
                    description += "\n" + summarize(payload.errorMessage);

                if (payload.errorExecuted !== undefined)
                    description += "\nexecuted: " + payload.errorExecuted;

                return description;
            }

            if (payload.succeeded === true)
            {
                // The outcome event is committed information: its success and
                // finish reason are stated, never left implicit. A settlement
                // that happened is recorded, not omitted.
                let description = "settled successfully";

                if (typeof payload.finishReason === "string" && payload.finishReason !== "")
                    description += " · finish: " + payload.finishReason;

                return description;
            }

            // Neither fact is present; the payload is presented as reported,
            // bounded to the summary bound.
            return summarize(record.payload);
        }
        catch (parseError)
        {
            const reported = summarize(record.payload);

            return text !== "" ? text + "\n" + reported : reported;
        }
    }

    // The concise description of one committed record. Every record kind is
    // identifiable and bounded except the model's verbal content, which is
    // presented complete.
    function recordText(record, invocationLabels)
    {
        const text = record.content !== undefined && record.content !== null ? String(record.content) : "";

        if (record.kind === "thinking")
        {
            // The reasoning transaction is one horizontal line: the record type
            // and its sequence number render inline beside the preview. The
            // timestamp and other metadata stay out of WAS and are presented in
            // FlexTool only.
            const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;
            const sequence = record.seq !== undefined && record.seq !== null ? " #" + record.seq : "";

            const preview = reasoningTransaction(text);

            return preview === "" ? "" : label + sequence + "  " + preview;
        }

        if (record.kind === "assistant_response")
        {
            if (text !== "")
                return text;

            // A response that carried no text still reports how its request
            // finished and the usage the provider reported. Those committed
            // facts are stated, never dropped.
            const payload = parseRecordPayload(record);

            if (payload === null)
            {
                if (typeof record.payload === "string" && record.payload !== "" && record.payload !== "{}")
                    return summarize(record.payload);

                return "";
            }

            const parts = [];

            if (typeof payload.finishReason === "string" && payload.finishReason !== "")
                parts.push("finish: " + payload.finishReason);

            if (payload.usageReported === true)
            {
                const counters = [];

                if (typeof payload.promptTokens === "number")
                    counters.push(payload.promptTokens.toLocaleString("en-US") + " prompt");
                if (typeof payload.completionTokens === "number")
                    counters.push(payload.completionTokens.toLocaleString("en-US") + " completion");
                if (typeof payload.totalTokens === "number")
                    counters.push(payload.totalTokens.toLocaleString("en-US") + " total");

                if (counters.length > 0)
                    parts.push(counters.join(" / ") + " tokens");
            }

            return parts.join(" · ");
        }

        // The operator's own messages are verbal: presented complete.
        if (record.kind === "user_message" || record.kind === "mission_instruction")
            return text;

        if (record.kind === "tool_invocation")
        {
            // The tool-invocation transaction (Mission 17) is one horizontal
            // line: the "Tool" prefix, its sequence number, the operation name
            // and the concise argument preview render inline together. The
            // timestamp and any other metadata stay out of WAS and are
            // presented in FlexTool only; the head stays empty.
            const sequence = record.seq !== undefined && record.seq !== null ? " #" + record.seq : "";
            const description = invocationDescription(record, text);

            return description === "" ? "" : "Tool" + sequence + "  " + description;
        }

        if (record.kind === "tool_result")
        {
            // The tool-result transaction (Mission 18) is one horizontal line:
            // the "Result" prefix, its sequence number, the associated operation,
            // its outcome indicator and the concise preview render inline together.
            // The timestamp and any other metadata stay out of WAS and are
            // presented in FlexTool only; the head stays empty.
            const sequence = record.seq !== undefined && record.seq !== null ? " #" + record.seq : "";
            const parts = resultParts(record, text, invocationLabels);
            const facts = [parts.operation];
            if (parts.indicator !== "") facts.push(parts.indicator);
            if (parts.intervention === "tool-repetition-refused") facts.push("repetition refused");
            if (parts.preview !== "") facts.push(parts.preview);

            return "Result" + sequence + "  " + facts.join("  ");
        }

        if (record.kind === "event" || record.kind === "error")
            return eventDescription(record, text);

        // Every other committed kind: a concise, identifiable description.
        // The complete content stays committed and is presented in FlexTool.
        if (text !== "")
            return summarize(text);

        const payload = parseRecordPayload(record);

        if (payload !== null)
            return summarize(JSON.stringify(payload));

        if (typeof record.payload === "string" && record.payload !== "")
            return summarize(record.payload);

        return "";
    }

    // --- Per-item copy ---------------------------------------------------------
    //
    // The feedback of the most recent copy action: the entry it was issued
    // from, whether it succeeded, and the stated fact. Interface state only;
    // committed records are never altered by copying.
    let copyFeedback = null;

    // The complete original content of one committed record, exactly as it was
    // committed: its content and, when its payload states committed information
    // beyond it, the payload. Never the concise preview.
    function committedRecordContent(record)
    {
        const content = typeof record.content === "string" ? record.content : "";
        const payload = typeof record.payload === "string" && record.payload !== "" &&
            record.payload !== "{}" && record.payload !== "null"
            ? record.payload
            : "";

        if (content !== "" && payload !== "")
            return content + "\n\n" + payload;

        if (content !== "")
            return content;

        return payload;
    }

    // Write text to the clipboard, reporting what actually happened. The async
    // clipboard API is used when available; a synchronous fallback covers
    // contexts without it. A failure of both is reported, never invented.
    async function writeClipboard(text)
    {
        const browserNavigator = window.navigator;

        if (browserNavigator !== undefined && browserNavigator.clipboard !== undefined &&
            typeof browserNavigator.clipboard.writeText === "function")
        {
            try
            {
                await browserNavigator.clipboard.writeText(text);
                return true;
            }
            catch (clipboardError)
            {
                // Fall through to the synchronous fallback below.
            }
        }

        if (typeof document.execCommand !== "function")
            return false;

        const host = document.body !== undefined && document.body !== null
            ? document.body
            : body;

        const textarea = document.createElement("textarea");
        textarea.value = text;
        host.appendChild(textarea);

        if (typeof textarea.select === "function")
            textarea.select();

        const copied = document.execCommand("copy");

        textarea.remove();

        return copied;
    }

    // One copy action for one transcript entry: the entry's complete committed
    // content, its own success or failure stated on that entry. Copying never
    // changes the pinned selection and never interferes with text selection.
    async function copyRecordContent(key)
    {
        const history = Array.isArray(app.state.history) ? app.state.history : [];
        let record = null;

        for (const candidate of history)
            if (FlexToolContentRegistry.recordIdentity(candidate) === key)
                record = candidate;

        copyFeedback = null;

        if (record === null)
        {
            copyFeedback = { key, ok: false, message: "the committed record is no longer part of this session's history" };
            app.requestRender("conversation");
            return;
        }

        const text = committedRecordContent(record);

        if (text === "")
        {
            copyFeedback = { key, ok: false, message: "this record carries no committed content" };
            app.requestRender("conversation");
            return;
        }

        try
        {
            const copied = await writeClipboard(text);

            copyFeedback = copied
                ? { key, ok: true, message: "copied" }
                : { key, ok: false, message: "the clipboard copy failed for this record" };
        }
        catch (clipboardError)
        {
            copyFeedback = { key, ok: false, message: clipboardError.message };
        }

        app.requestRender("conversation");

        // A success is confirmed briefly, then retired; a failure remains
        // stated until the next copy action.
        if (copyFeedback.ok)
        {
            const schedule = typeof window.setTimeout === "function" ? window.setTimeout : null;

            if (schedule !== null)
                schedule(() =>
                {
                    copyFeedback = null;
                    app.requestRender("conversation");
                }, 1500);
        }
    }

    // The stable rendered identity of one record comes from the registry, so
    // the identity a history entry selects is exactly the identity the
    // presentation host resolves.
    function recordKey(record)
    {
        return FlexToolContentRegistry.recordIdentity(record);
    }

    // The entry the presentation host currently pins, or "" when the pinned
    // selection does not belong to the selected session.
    function pinnedRecordKey()
    {
        return app.widgets.flextool !== undefined ? app.widgets.flextool.selectedRecordKey() : "";
    }

    function reconcileRecord(record, text, invocationLabels)
    {
        const key = recordKey(record);
        let message = rendered.get(key);

        if (!message)
        {
            message = document.createElement("div");
            message.dataset.recordKey = key;
            rendered.set(key, message);

            // Clicking an entry selects its stable identity for presentation.
            // A drag that selects text is ordinary text selection, not a record
            // selection, so an active selection leaves the pinned choice alone.
            message.addEventListener("click", () =>
            {
                const selection = window.getSelection();
                if (selection !== null && selection.toString() !== "")
                    return;

                if (app.widgets.flextool !== undefined)
                    app.widgets.flextool.select(key);

                // The entry's visual selection state is applied by the next
                // conversation render, which reads the pinned selection.
                app.requestRender("conversation");
            });

            // The per-item copy control sits at the top of the entry: it copies
            // this entry's complete committed content, never its concise
            // preview. Its click is stopped before the entry's selection handler,
            // so copying never changes the pinned selection, and it never
            // interferes with text selection. It is revealed by hover and
            // keyboard focus through the stylesheet.
            const copyButton = document.createElement("button");
            copyButton.className = "message-copy-button";
            copyButton.textContent = "⧉";
            copyButton.title = "Copy the complete committed content of this record";
            copyButton.dataset.recordKey = key;
            copyButton.addEventListener("click", (event) =>
            {
                if (typeof event.stopPropagation === "function")
                    event.stopPropagation();

                copyRecordContent(key);
            });
            message.appendChild(copyButton);

            const head = document.createElement("div");
            head.className = "message-head";
            message.appendChild(head);

            const content = document.createElement("div");
            content.className = "message-body";
            message.appendChild(content);

            // The copy feedback belongs to this entry alone: a success or a
            // clear failure stated on the item it was issued from.
            const feedback = document.createElement("div");
            feedback.className = "copy-feedback";
            message.appendChild(feedback);

            messageList.appendChild(message);
        }

        // The selected entry is visually distinguishable from the others. The
        // The selected entry is visually distinguishable from the others. The
        // compact single-line transactions (reasoning Mission 14, tool invocation
        // Mission 17, tool result Mission 18) carry the compact class on their
        // whole message, so the stylesheet reduces their vertical padding and
        // keeps each transaction on one line.
        const compactTransaction = record.kind === "thinking" || record.kind === "tool_invocation" || record.kind === "tool_result";
        const wantedClass = "message kind-" + record.kind +
            (compactTransaction ? " compact" : "") +
            (key === pinnedRecordKey() ? " selected" : "");
        if (message.className !== wantedClass)
            message.className = wantedClass;

        const head = message.querySelector(".message-head");
        const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;

        if (record.kind === "thinking" || record.kind === "tool_invocation" || record.kind === "tool_result")
        {
            // The compact transaction (reasoning, tool invocation or tool result):
            // its type, sequence number, indicator and preview render inline beside
            // each other on the single horizontal line, carried in the body. The
            // timestamp and any other metadata stay out of WAS and are presented
            // in FlexTool only; the head stays empty so the transaction occupies
            // one line, not two.
            const headText = "";

            if (head.textContent !== headText)
                head.textContent = headText;
        }
        else
        {
            // Each entry displays its own originating creation timestamp
            // formatted in the operator's browser-local timezone; where the
            // origin was never captured the actual recorded timestamp is used
            // and nothing earlier is invented in its place.
            const headText = "WAS · " + label +
                (record.seq !== undefined && record.seq !== null ? " #" + record.seq : "") +
                (formatRecordTimestamp(record) !== "" ? " · " + formatRecordTimestamp(record) : "");

            if (head.textContent !== headText)
                head.textContent = headText;
        }

        const content = message.querySelector(".message-body");

        // The model's verbal reasoning and responses are presented bold;
        // the class is presentation only and never alters the committed record.
        // Reasoning is the compact transaction of Mission 14, the tool invocation
        // is the compact transaction of Mission 17 and the tool result is the
        // compact transaction of Mission 18: each whole message is one horizontal
        // line carrying its type, sequence number, indicator and preview together,
        // with the timestamp and other metadata presented in FlexTool only. The
        // head of a compact transaction stays empty.
        const wantedBodyClass = (record.kind === "thinking" ? "message-body verbal compact"
            : record.kind === "tool_invocation" || record.kind === "tool_result" ? "message-body compact"
            : verbalBody(record) ? "message-body verbal" : "message-body");
        if (content.className !== wantedBodyClass)
            content.className = wantedBodyClass;

        // A compact tool-result transaction renders its outcome indicator as a
        // coloured span so a successful, failed and refused result stay visually
        // distinct; the repetition refusal is stated truthfully beside it. The
        // indicator colour is presentation only and never alters the committed
        // record. Every other kind presents its text plainly.
        if (record.kind === "tool_result")
        {
            // The preview is derived from the record's raw committed content,
            // never from the compact line recordText already built: summarizing
            // that line would repeat its Result prefix, operation and indicator
            // inside the preview, duplicating the transaction head.
            const rawContent = record.content !== undefined && record.content !== null
                ? String(record.content) : "";

            const parts = resultParts(record, rawContent, invocationLabels);
            const indicatorClass = parts.indicator === "✓" ? "result-indicator-success"
                : parts.indicator === "✗" ? "result-indicator-failed"
                : parts.indicator === "⊘" ? "result-indicator-refused" : "";

            content.textContent = "";

            const sequence = record.seq !== undefined && record.seq !== null ? " #" + record.seq : "";
            content.appendChild(document.createTextNode("Result" + sequence + "  " + parts.operation + " "));

            if (indicatorClass !== "")
            {
                const indicator = document.createElement("span");
                indicator.className = indicatorClass;
                indicator.textContent = parts.indicator;
                content.appendChild(indicator);
            }

            if (parts.intervention === "tool-repetition-refused")
                content.appendChild(document.createTextNode("  repetition refused"));

            if (parts.preview !== "")
                content.appendChild(document.createTextNode("  " + parts.preview));
        }
        else if (content.textContent !== text)
            content.textContent = text;

        const feedback = message.querySelector(".copy-feedback");

        if (copyFeedback !== null && copyFeedback.key === key)
        {
            feedback.className = copyFeedback.ok ? "copy-feedback copy-confirmation" : "copy-feedback error-text";
            feedback.textContent = copyFeedback.message;
        }
        else
        {
            feedback.className = "copy-feedback";
            feedback.textContent = "";
        }

        return message;
    }

    function mount()
    {
        controls.textContent = "";
        body.textContent = "";
        rendered.clear();
        messageList = document.createElement("div");
        body.appendChild(messageList);

        overlay = initLoadingOverlay(body);

        hintElement = document.createElement("div");
        hintElement.className = "hint";
        body.appendChild(hintElement);

        errorElement = document.createElement("div");
        body.appendChild(errorElement);

        controlsElement = document.createElement("div");
        controlsElement.className = "row";
        const autoscroll = document.createElement("label");
        autoscroll.className = "row";
        autoscroll.style.margin = "8px 0 0";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = window.localStorage.getItem(AUTOSCROLL_STORAGE_KEY) !== "off";
        checkbox.addEventListener("change", () =>
        {
            window.localStorage.setItem(AUTOSCROLL_STORAGE_KEY, checkbox.checked ? "on" : "off");
            if (checkbox.checked) manualScrollLocked = false;
        });
        autoscroll.appendChild(checkbox);
        autoscroll.appendChild(document.createTextNode("automatic scrolling"));
        controlsElement.appendChild(autoscroll);

        // The operator's presentation choice beside automatic scrolling: whether
        // successful inference settlement events and metadata-only assistant
        // responses are displayed. Disabled by default; committed records are
        // never altered by this choice.
        const systemEvents = document.createElement("label");
        systemEvents.className = "row";
        systemEvents.style.margin = "4px 0 0";
        const systemCheckbox = document.createElement("input");
        systemCheckbox.type = "checkbox";
        systemCheckbox.checked = systemEventsEnabled();
        systemCheckbox.addEventListener("change", () =>
        {
            window.localStorage.setItem(SYSTEM_EVENTS_STORAGE_KEY, systemCheckbox.checked ? "on" : "off");
            app.requestRender("conversation");
        });
        systemEvents.appendChild(systemCheckbox);
        systemEvents.appendChild(document.createTextNode("show system events"));
        controlsElement.appendChild(systemEvents);
        controls.appendChild(controlsElement);

        body.addEventListener("scroll", () =>
        {
            const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
            manualScrollLocked = !atBottom;
        });
    }

    function refresh()
    {
        if (messageList === null)
            return;

        const selected = app.state.selectedSession;

        // A different session is different committed information. The messages
        // rendered for the previous session are discarded rather than left
        // behind beside the new session's records.
        if (selected !== renderedSession)
        {
            renderedSession = selected;
            rendered.clear();
            messageList.textContent = "";
        }

        if (selected === "")
        {
            overlay.clear();
            hintElement.textContent = "Select or create a session to view committed history.";
            errorElement.textContent = "";
            return;
        }

        hintElement.textContent = "";

        const wantedKeys = new Set();
        const presented = [];

        // The invocation identities the committed records state, so a tool
        // result is identified by the invocation it answers rather than left
        // with a generic name when that invocation is identifiable.
        // Presentation only: committed records are read, never altered.
        const invocationLabels = new Map();

        for (const record of app.state.history || [])
        {
            if (record.kind !== "tool_invocation")
                continue;

            const payload = parseRecordPayload(record);
            const label = payload !== null
                ? (typeof payload.operation === "string" && payload.operation !== ""
                    ? payload.operation
                    : (typeof payload.functionName === "string" ? payload.functionName : ""))
                : (typeof record.content === "string" ? record.content : "");

            if (typeof record.id === "string" && record.id !== "" && label !== "")
                invocationLabels.set(record.id, label);
        }

        for (const record of app.state.history || [])
        {
            const text = recordText(record, invocationLabels);

            // A record that renders no text is not a message. A text-less response
            // states its reported finish and usage when it carries them; an outcome
            // event states its settlement, so every request settlement is recorded.
            if (text === "")
                continue;

            // The system-events choice: a successful settlement event and an
            // assistant response whose committed content carries only inference
            // metadata are hidden when the choice is disabled. Failures, warnings,
            // actual assistant responses and reasoning are always displayed.
            if (!systemEventsEnabled() && isHiddenSystemRecord(record))
                continue;

            presented.push(reconcileRecord(record, text, invocationLabels));
            wantedKeys.add(recordKey(record));
        }

        // A record that is no longer part of the selected session's committed
        // history is removed, so the panel reflects only the chosen session.
        const stale = [];

        for (const [key, message] of rendered)
            if (!wantedKeys.has(key))
                stale.push([key, message]);

        for (const [key, message] of stale)
        {
            message.remove();
            rendered.delete(key);
        }

        // The presented order is the originating chronology, independently of
        // the order windows arrived in. A record that arrives out of retrieval
        // order is placed by its own originating time, so the panel order is
        // reconciled against the presentation order.
        for (let index = 0; index < presented.length; ++index)
        {
            if (messageList.children[index] !== presented[index])
                messageList.appendChild(presented[index]);
        }

        const failure = loadError !== "" ? loadError : incrementalError;

        errorElement.className = failure !== "" ? "error-text" : "";
        errorElement.textContent = failure;

        const selection = window.getSelection();
        if (autoscrollEnabled() && (!selection || selection.toString() === "") && !manualScrollLocked)
            body.scrollTop = body.scrollHeight;
    }
    // The history presentation state the orchestrator reconciles against on
    // reconnection: when the selected session's history has settled completely,
    // reconnection retrieves records missed since the durable cursor instead of
    // retrieving the whole history again. Live and reconstructed presentation
    // are reconciled against the same authoritative records and the same
    // originating chronology, so both hold the same records in the same order.
    function historyState()
    {
        return { session: loadedSession, complete: loadedComplete, cursorSeq };
    }

    return { mount, refresh, loadHistory, fetchIncremental, historyState };
}