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
    // The session whose committed history is currently rendered.
    let renderedSession = "";

    async function loadHistory()
    {
        const requested = app.state.selectedSession;

        if (requested === "")
            return;

        try
        {
            const result = await app.invoke("session.history", {
                sessionId: requested,
                // An unbounded window: fetchHistory appends LIMIT only when the
                // limit is greater than zero, so no committed record is
                // truncated away from the conversation.
                limit: 0
            });

            // A response for a session that is no longer selected is not the
            // selected session's committed information, so it is discarded
            // instead of overwriting the history of the chosen session.
            if (app.state.selectedSession !== requested)
                return;

            app.state.history = result.content.records || [];
            error = "";
        }
        catch (invocationError)
        {
            if (app.state.selectedSession !== requested)
                return;

            error = invocationError.message;
            // Retrieved history that failed cannot be presented as the selected
            // session's committed information; absence stays absence.
            app.state.history = [];
        }

        // Newly committed history is presented in place, and whichever widget
        // is presenting the selected entry reads the same committed records.
        app.requestRender("conversation");
        app.requestRender("flextool");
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

                // The committed purpose is canonical invocation metadata: it is read
                // from the record's own purpose member, never from the operation
                // arguments, and no replacement description is generated for a record
                // that states none.
                const purpose = typeof payload.purpose === "string" ? payload.purpose : "";

                const name = typeof record.content === "string" && record.content !== ""
                    ? record.content
                    : (typeof payload.functionName === "string" ? payload.functionName : "");

                if (name !== "" && text === "")
                    text = name;

                // The purpose is presented alongside the operation name; a record
                // that states no purpose presents the name alone.
                if (purpose !== "")
                    text = text !== "" ? text + " — " + purpose : purpose;

                // The existing argument display is retained unchanged until a
                // dedicated content widget exists for this operation.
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
                else if (payload.succeeded === true)
                {
                    // The outcome event is committed information: its success and
                    // finish reason are stated, never left implicit. A settlement
                    // that happened is recorded, not omitted.
                    text = "settled successfully";

                    if (typeof payload.finishReason === "string" && payload.finishReason !== "")
                        text += " · finish: " + payload.finishReason;
                }
                else
                {
                    // Neither fact is present; the payload is presented as reported.
                    text = record.payload;
                }
            }
            catch (parseError)
            {
                text += (text !== "" ? "\n" : "") + record.payload;
            }
        }
        else if (record.kind === "assistant_response" && text === "" &&
                 record.payload !== undefined && record.payload !== "" && record.payload !== "{}")
        {
            // A response that carried no text still reports how its request
            // finished and the usage the provider reported. Those committed
            // facts are stated, never dropped.
            try
            {
                const payload = JSON.parse(record.payload);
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

                text = parts.join(" · ");
            }
            catch (parseError)
            {
                text = record.payload;
            }
        }

        return text;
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

    function reconcileRecord(record, text)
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

            const head = document.createElement("div");
            head.className = "message-head";
            message.appendChild(head);

            const content = document.createElement("div");
            content.className = "message-body";
            message.appendChild(content);

            messageList.appendChild(message);
        }

        // The selected entry is visually distinguishable from the others.
        const wantedClass = "message kind-" + record.kind +
            (key === pinnedRecordKey() ? " selected" : "");
        if (message.className !== wantedClass)
            message.className = wantedClass;

        const head = message.querySelector(".message-head");
        const label = KIND_LABELS[record.kind] !== undefined ? KIND_LABELS[record.kind] : record.kind;
        // Each entry displays its own originating creation timestamp formatted in
        // the operator's browser-local timezone; where the origin was never
        // captured the actual recorded timestamp is used and nothing earlier is
        // invented in its place.
        const headText = "WAS · " + label +
            (record.seq !== undefined && record.seq !== null ? " #" + record.seq : "") +
            (formatRecordTimestamp(record) !== "" ? " · " + formatRecordTimestamp(record) : "");
        if (head.textContent !== headText)
            head.textContent = headText;

        const content = message.querySelector(".message-body");
        if (content.textContent !== text)
            content.textContent = text;

        return message;
    }

    function mount()
    {
        controls.textContent = "";
        body.textContent = "";
        rendered.clear();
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
            hintElement.textContent = "Select or create a session to view committed history.";
            errorElement.textContent = "";
            return;
        }

        hintElement.textContent = "";
        const wantedKeys = new Set();

        for (const record of app.state.history || [])
        {
            const text = recordText(record);

            // A record that renders no text is not a message. A text-less response
            // states its reported finish and usage when it carries them; an outcome
            // event states its settlement, so every request settlement is recorded.
            if (text === "")
                continue;

            reconcileRecord(record, text);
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

        errorElement.className = error !== "" ? "error-text" : "";
        errorElement.textContent = error !== "" ? error : "";

        const selection = window.getSelection();
        if (autoscrollEnabled() && (!selection || selection.toString() === "") && !manualScrollLocked)
            body.scrollTop = body.scrollHeight;
    }

    return { mount, refresh, loadHistory };
}
