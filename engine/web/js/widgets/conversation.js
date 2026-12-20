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
    let messageList = null;
    let hintElement = null;
    let errorElement = null;
    let controlsElement = null;
    let manualScrollLocked = false;
    const rendered = new Map();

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
        return window.localStorage.getItem(AUTOSCROLL_STORAGE_KEY) !== "off" && !manualScrollLocked;
    }

    function recordText(record)
    {
        let text = record.content !== undefined && record.content !== null ? record.content : "";
        if (record.kind === "tool_invocation" && record.payload !== undefined && record.payload !== "" && record.payload !== "{}")
            text += (text !== "" ? "\n" : "") + record.payload;
        else if ((record.kind === "event" || record.kind === "error") && record.payload !== undefined && record.payload !== "" && record.payload !== "{}")
        {
            try
            {
                const payload = JSON.parse(record.payload);
                if (payload.succeeded === false)
                {
                    text = "provider failure" + (payload.errorCode !== undefined ? " [" + payload.errorCode + "]" : "") +
                        (payload.errorMessage !== undefined ? "\n" + payload.errorMessage : "");
                    if (payload.errorExecuted !== undefined)
                        text += "\nexecuted: " + payload.errorExecuted;
                }
            }
            catch (parseError)
            {
                text += (text !== "" ? "\n" : "") + record.payload;
            }
        }
        return text;
    }

    function reconcileRecord(record, live)
    {
        const key = record.id !== undefined && record.id !== ""
            ? record.id
            : (live ? "now:" : "was:") + (record.requestId || "") + ":" + (record.kind || "") + ":" + (record.seq !== undefined ? record.seq : record.content || "");
        let message = rendered.get(key);
        if (!message)
        {
            message = document.createElement("div");
            message.dataset.recordKey = key;
            rendered.set(key, message);
            messageList.appendChild(message);
        }

        const wantedClass = "message kind-" + record.kind + (live ? " now" : "");
        if (message.className !== wantedClass)
            message.className = wantedClass;

        let head = message.firstElementChild;
        if (!head || !head.classList.contains("message-head"))
        {
            head = document.createElement("div");
            head.className = "message-head";
            message.insertBefore(head, message.firstChild);
        }
        const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;
        const headText = (live ? "NOW · " : "WAS · ") + label +
            (record.seq !== undefined && record.seq !== null ? " #" + record.seq : "") +
            (record.recordedAt !== undefined && record.recordedAt !== "" ? " · " + record.recordedAt : "");
        if (head.textContent !== headText)
            head.textContent = headText;

        let content = message.lastElementChild;
        if (!content || !content.classList.contains("message-body"))
        {
            content = document.createElement("div");
            content.className = "message-body";
            message.appendChild(content);
        }
        const text = recordText(record);
        if (content.textContent !== text)
            content.textContent = text;
        return message;
    }

    function reconcileNow()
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
            const base = request.requestId || "now-request";
            if (request.queued && !request.submitted)
                reconcileRecord({ id: base + ":queued", kind: "event", content: "queued for provider", requestId: base }, true);
            else if (request.submitted)
                reconcileRecord({ id: base + ":submitted", kind: "event", content: "submitted to provider", requestId: base }, true);
            if (request.thinking !== "")
                reconcileRecord({ id: base + ":thinking", kind: "thinking", content: request.thinking, requestId: base }, true);
            if (request.content !== "")
                reconcileRecord({ id: base + ":response", kind: "assistant_response", content: request.content, requestId: base }, true);
            for (const call of request.toolCalls || [])
            {
                const text = "tool call: " + call.functionName + (call.complete ? "" : " (generating…)");
                reconcileRecord({ id: base + ":tool:" + call.index, kind: "tool_invocation", content: text, requestId: base }, true);
            }
            if (request.terminal && request.outcome !== "" && request.outcome !== "succeeded")
            {
                let text = "provider failure [" + (request.errorCode || "internal") + "]\n" +
                    (request.errorMessage || request.outcome);
                text += "\nexecuted: " + (request.errorExecuted === true ? "true" : "false");
                reconcileRecord({ id: base + ":error", kind: "error", content: text, requestId: base }, true);
            }
        }
    }

    function mount()
    {
        body.textContent = "";
        messageList = document.createElement("div");
        body.appendChild(messageList);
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
        body.appendChild(controlsElement);
        body.addEventListener("scroll", () =>
        {
            const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
            manualScrollLocked = !atBottom;
        });
    }

    function refresh()
    {
        if (app.state.selectedSession === "")
        {
            hintElement.textContent = "Select or create a session to view its committed history.";
            errorElement.textContent = "";
            for (const [key, message] of rendered)
            {
                message.remove();
                rendered.delete(key);
            }
            return;
        }
        hintElement.textContent = "";

        const wantedKeys = new Set();
        for (const record of app.state.history || [])
        {
            const message = reconcileRecord(record, false);
            wantedKeys.add(record.id);
        }
        reconcileNow();
        for (const request of (app.state.now && app.state.now.requests) || [])
        {
            if (request.terminal)
                continue;
            wantedKeys.add((request.requestId || "") + ":submitted");
            wantedKeys.add((request.requestId || "") + ":queued");
            if (request.thinking !== "") wantedKeys.add((request.requestId || "") + ":thinking");
            if (request.content !== "") wantedKeys.add((request.requestId || "") + ":response");
            for (const call of request.toolCalls || []) wantedKeys.add((request.requestId || "") + ":tool:" + call.index);
        }

        for (const [key, message] of rendered)
        {
            if (!wantedKeys.has(key) && !message.classList.contains("now"))
                continue;
            if (!wantedKeys.has(key))
            {
                message.remove();
                rendered.delete(key);
            }
        }

        errorElement.className = error !== "" ? "error-text" : "";
        errorElement.textContent = error !== "" ? error : "";

        const selection = window.getSelection();
        if (autoscrollEnabled() && (!selection || selection.toString() === "") && !manualScrollLocked)
            body.scrollTop = body.scrollHeight;
    }

    return { mount, refresh, loadHistory };
}
}