//
// conversation.js — WAS conversation history only.
//
// This widget never reads or reconciles NOW. It presents authoritative committed
// session records and appends newly committed records incrementally.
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
    const controls = document.getElementById("conversation-controls");
    let messageList = null;
    let hintElement = null;
    let errorElement = null;
    let controlsElement = null;
    let manualScrollLocked = false;
    let error = "";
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
        {
            try
            {
                const payload = JSON.parse(record.payload);
                const argumentsText = payload.arguments && typeof payload.arguments === "object"
                    ? JSON.stringify(payload.arguments)
                    : "";
                if (argumentsText !== "")
                    text += (text !== "" ? "\n" : "") + "arguments " + argumentsText;
                else if (typeof payload.arguments === "string" && payload.arguments !== "")
                    text += (text !== "" ? "\n" : "") + "arguments " + payload.arguments;
                else
                    text += (text !== "" ? "\n" : "") + record.payload;
            }
            catch (parseError)
            {
                text += (text !== "" ? "\n" : "") + record.payload;
            }
        }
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

    function reconcileRecord(record)
    {
        const key = record.id !== undefined && record.id !== "" ? record.id : "record:" + record.seq;
        let message = rendered.get(key);

        if (!message)
        {
            message = document.createElement("div");
            message.dataset.recordKey = key;
            rendered.set(key, message);

            const head = document.createElement("div");
            head.className = "message-head";
            message.appendChild(head);

            const content = document.createElement("div");
            content.className = "message-body";
            message.appendChild(content);

            messageList.appendChild(message);
        }

        const wantedClass = "message kind-" + record.kind;
        if (message.className !== wantedClass)
            message.className = wantedClass;

        const head = message.querySelector(".message-head");
        const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;
        const headText = "WAS · " + label +
            (record.seq !== undefined && record.seq !== null ? " #" + record.seq : "") +
            (record.recordedAt !== undefined && record.recordedAt !== "" ? " · " + record.recordedAt : "");
        if (head.textContent !== headText)
            head.textContent = headText;

        const content = message.querySelector(".message-body");
        const text = recordText(record);
        if (content.textContent !== text)
            content.textContent = text;

        return message;
    }

    function mount()
    {
        controls.textContent = "";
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
        controls.appendChild(controlsElement);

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
            hintElement.textContent = "Select or create a session to view committed history.";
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
            reconcileRecord(record);
            wantedKeys.add(record.id);
        }

        errorElement.className = error !== "" ? "error-text" : "";
        errorElement.textContent = error !== "" ? error : "";

        const selection = window.getSelection();
        if (autoscrollEnabled() && (!selection || selection.toString() === "") && !manualScrollLocked)
            body.scrollTop = body.scrollHeight;
    }

    return { mount, refresh, loadHistory };
}
