//
// conversation.js — historical WAS records and the evolving NOW records.
//
// WAS is committed authoritative information; NOW is runtime observation, not
// durable authority. Reasoning, assistant responses, tool calls, tool results
// and errors are distinguished visually. Text selection and clipboard behaviour
// remain normal, and automatic scrolling is controllable.
//

const AUTOSCROLL_STORAGE_KEY = "moriarty-autoscroll";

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

    let error = "";

    async function loadHistory()
    {
        if (app.state.selectedSession === "")
            return;

        try
        {
            const result = await app.invoke("session.history", {
                sessionId: app.state.selectedSession,
                limit: 400
            });

            app.state.history = result.content.records || [];
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("conversation");
    }

    function autoscrollEnabled()
    {
        return window.localStorage.getItem(AUTOSCROLL_STORAGE_KEY) !== "off";
    }

    function appendRecord(record, live)
    {
        const message = document.createElement("div");
        message.className = "message kind-" + record.kind + (live ? " now" : "");

        const head = document.createElement("div");
        head.className = "message-head";

        const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;
        head.textContent = (live ? "NOW · " : "WAS · ") + label +
            (record.seq !== undefined ? " #" + record.seq : "") +
            (record.recordedAt !== undefined && record.recordedAt !== "" ? " · " + record.recordedAt : "");

        message.appendChild(head);

        const content = document.createElement("div");
        content.className = "message-body";

        let text = record.content !== "" ? record.content : "";

        // Tool invocations carry their payload; failures and events carry actual payloads.
        if (record.kind === "tool_invocation" && record.payload !== "" && record.payload !== "{}")
            text += (text !== "" ? "\n" : "") + record.payload;
        else if ((record.kind === "event" || record.kind === "error") &&
                 record.payload !== undefined && record.payload !== "" && record.payload !== "{}")
        {
            try
            {
                const payload = JSON.parse(record.payload);
                if (payload.succeeded === false)
                {
                    text = "provider failure" +
                        (payload.errorCode !== undefined ? " [" + payload.errorCode + "]" : "") +
                        (payload.errorMessage !== undefined ? "\n" + payload.errorMessage : "");
                    if (payload.errorExecuted !== undefined)
                        text += "\nexecuted: " + payload.errorExecuted;
                }
            }
            catch (error)
            {
                text += (text !== "" ? "\n" : "") + record.payload;
            }
        }

        content.textContent = text;
        message.appendChild(content);

        body.appendChild(message);
    }

    function appendNow()
    {
        const now = app.state.now;

        if (now === null || !now.found)
            return;

        const committedRequestIds = new Set(
            (app.state.history || []).map((record) => record.requestId).filter((requestId) => typeof requestId === "string" && requestId !== "")
        );

        for (const request of now.requests || [])
        {
            if (request.terminal && committedRequestIds.has(request.requestId))
                continue;
            if (request.queued && !request.submitted)
                appendRecord({ kind: "event", content: "queued for provider", seq: undefined, recordedAt: "" }, true);
            else if (request.submitted)
                appendRecord({ kind: "event", content: "submitted to provider", seq: undefined, recordedAt: "" }, true);

            if (request.thinking !== "")
                appendRecord({ kind: "thinking", content: request.thinking, seq: undefined, recordedAt: "" }, true);

            if (request.content !== "")
                appendRecord({ kind: "assistant_response", content: request.content, seq: undefined, recordedAt: "" }, true);

            for (const call of request.toolCalls || [])
            {
                const text = "tool call: " + call.functionName + (call.complete ? "" : " (generating…)");
                appendRecord({ kind: "tool_invocation", content: text, seq: undefined, recordedAt: "" }, true);
            }

            if (request.terminal && request.outcome !== "" && request.outcome !== "succeeded")
            {
                let text = "provider failure [" + (request.errorCode || "internal") + "]\n" +
                    (request.errorMessage || request.outcome);
                text += "\nexecuted: " + (request.errorExecuted === true ? "true" : "false");
                appendRecord({ kind: "error", content: text, seq: undefined, recordedAt: "" }, true);
            }
        }
    }

    function mount()
    {
        // No special clipboard handling: the panel is ordinary selectable text.
    }

    function refresh()
    {
        body.textContent = "";

        if (app.state.selectedSession === "")
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "Select or create a session to view its committed history.";
            body.appendChild(hint);
            return;
        }

        for (const record of app.state.history)
            appendRecord(record, false);

        appendNow();

        if (error !== "")
        {
            const errorElement = document.createElement("div");
            errorElement.className = "error-text";
            errorElement.textContent = error;
            body.appendChild(errorElement);
        }

        const controls = document.createElement("div");
        controls.className = "row";

        const autoscroll = document.createElement("label");
        autoscroll.className = "row";
        autoscroll.style.margin = "8px 0 0";

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = autoscrollEnabled();
        checkbox.addEventListener("change", () =>
        {
            window.localStorage.setItem(AUTOSCROLL_STORAGE_KEY, checkbox.checked ? "on" : "off");
        });

        autoscroll.appendChild(checkbox);
        autoscroll.appendChild(document.createTextNode("automatic scrolling"));

        controls.appendChild(autoscroll);
        body.appendChild(controls);

        if (autoscrollEnabled())
            body.scrollTop = body.scrollHeight;
    }

    return { mount, refresh, loadHistory };
}