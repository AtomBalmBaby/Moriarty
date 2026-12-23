//
// sessions.js — session listing, creation and selection.
//
// SQLite remains the authoritative session store; the browser lists and selects
// through the existing session capability contract. Reopening a session after
// refresh or disconnection is ordinary selection: the engine's state is the
// authority, and the browser holds no session database of its own.
//

function initSessions(app)
{
    const body = document.getElementById("sessions-body");

    let error = "";
    let titleInput = null;
    let missionInput = null;
    let listContainer = null;
    let errorContainer = null;
    let projectSelect = null;

    // The clipboard control's interface state: the identity of the item whose
    // action menu is open, the last successful copy confirmation and the last
    // reported copy failure. These are interface observations only; the
    // authoritative records belong to the engine's session store.
    let clipboardMenuSession = "";
    let copyConfirmation = null;
    let copyError = null;

    async function load()
    {
        try
        {
            const result = await app.invoke("session.list");
            app.state.sessions = result.content.sessions || [];
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("sessions");
    }

    async function createSession()
    {
        const sessionId = "session-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);

        // Every newly created session is explicitly associated with a registered
        // project; the association is committed with the session and survives an
        // engine restart (Mission 11.7, §4). An association is never invented.
        if (projectSelect.value === "")
        {
                        error = (app.state.projects || []).length === 0
                ? "no registered projects; register one in the Projects panel"
                : "select a project for the session";
            app.requestRender("sessions");
            return;
        }

        try
        {
            await app.invoke("session.create", {
                sessionId,
                projectScope: projectSelect.value,
                title: titleInput.value,
                mission: missionInput.value
            });

            titleInput.value = "";
            missionInput.value = "";
            error = "";

            await load();
            await app.selectSession(sessionId);
        }
        catch (invocationError)
        {
            error = invocationError.message;
            app.requestRender("sessions");
        }
    }

    // The window size the transcript copy pages through: bounded retrieval over
    // the existing history contract, so a large history is copied without an
    // unbounded single retrieval and without rendering the transcript.
    const TRANSCRIPT_WINDOW_RECORDS = 200;

    // The bound of the backward scan locating the most recent non-empty
    // assistant response. Bounded windows only; the bound is reported rather
    // than silently exceeded.
    const LATEST_RESPONSE_SCAN_LIMIT = 256;

    // The most recent non-empty committed assistant response, retrieved through
    // the existing bounded history windows and independent of the WAS scroll
    // position or the conversation widget's rendering state. Inference
    // settlement records, empty assistant responses and tool-call metadata are
    // not assistant response content: the retrieval filters by the committed
    // record kind and skips empty content, and the complete original content
    // of the located record is returned exactly as committed.
    async function latestAssistantResponse(sessionId)
    {
        const first = await app.invoke("session.history", {
            sessionId,
            kind: "assistant_response",
            offset: 0,
            limit: 1
        });

        const content = first.content || {};
        const records = Array.isArray(content.records) ? content.records : [];

        if (records.length === 0)
        {
            // No assistant response is committed: absence, never invented.
            return null;
        }

        const total = typeof content.total === "number" && Number.isFinite(content.total)
            ? content.total
            : null;

        if (total !== null && total > 0)
        {
            // Walk back from the end of the committed assistant responses
            // until a non-empty one is located. Every window is bounded; the
            // scan is bounded, and reaching its bound without locating one is
            // reported as absence, never invented.
            let offset = total - 1;
            let scans = 0;

            while (offset >= 0 && scans < LATEST_RESPONSE_SCAN_LIMIT)
            {
                scans += 1;

                const window = await app.invoke("session.history", {
                    sessionId,
                    kind: "assistant_response",
                    offset,
                    limit: 1
                });

                const windowRecords = Array.isArray((window.content || {}).records)
                    ? window.content.records
                    : [];

                if (windowRecords.length > 0)
                {
                    const record = windowRecords[0];

                    if (typeof record.content === "string" && record.content.trim() !== "")
                        return record.content;
                }

                offset -= 1;
            }

            return null;
        }

        // The total is not reported: page through the committed assistant
        // responses with bounded windows to the end, keeping the last
        // non-empty one.
        let offset = 0;
        let last = null;

        for (;;)
        {
            const window = await app.invoke("session.history", {
                sessionId,
                kind: "assistant_response",
                offset,
                limit: TRANSCRIPT_WINDOW_RECORDS
            });

            const windowContent = window.content || {};
            const windowRecords = Array.isArray(windowContent.records)
                ? windowContent.records
                : [];

            for (const record of windowRecords)
                if (typeof record.content === "string" && record.content.trim() !== "")
                    last = record.content;

            if (windowContent.complete === true)
                break;

            const next = Number(windowContent.nextOffset);

            if (!Number.isFinite(next) || next <= offset)
                break;

            offset = next;
        }

        return last;
    }

    // One committed record as a readable transcript line: its committed sequence
    // position, kind and role identify it meaningfully; tool invocations carry
    // their operation and committed arguments, tool results their truthful
    // status, and the record's original content is preserved exactly.
    function transcriptLine(record)
    {
        const seq = typeof record.seq === "number" ? String(record.seq) : "?";
        const kind = typeof record.kind === "string" ? record.kind : "record";
        const role = typeof record.role === "string" ? record.role : "";

        let head = "#" + seq + " · " + kind + (role !== "" ? " (" + role + ")" : "");

        const content = typeof record.content === "string" ? record.content : "";
        let payload = null;

        if (typeof record.payload === "string" && record.payload !== "" && record.payload !== "null")
        {
            try
            {
                payload = JSON.parse(record.payload);
            }
            catch (parseError)
            {
                // An unreadable payload stays absence; it is never repaired.
                payload = null;
            }
        }

        if (kind === "tool_invocation" && payload !== null)
        {
            const operation = typeof payload.operation === "string" && payload.operation !== ""
                ? payload.operation
                : (typeof payload.functionName === "string" ? payload.functionName : "");

            if (operation !== "")
                head += " · " + operation;

            const arguments = payload.arguments;

            if (arguments !== undefined && arguments !== null)
                return head + " " + JSON.stringify(arguments);

            return head;
        }

        if (kind === "tool_result" && payload !== null)
        {
            const status = typeof payload.status === "string" ? payload.status : "";

            if (status !== "")
                head += " [" + status + "]";
        }

        if (content !== "")
            return head + ": " + content;

        if (payload !== null)
            return head + ": " + JSON.stringify(payload);

        return head + ": (no content)";
    }

    // The complete committed conversation in chronological order, retrieved
    // through successive bounded windows. Every committed record is retrieved;
    // none is discarded, and the transcript is never rendered into the widget.
    async function conversationTranscript(sessionId)
    {
        const lines = [];
        let offset = 0;

        for (;;)
        {
            const result = await app.invoke("session.history", {
                sessionId,
                offset,
                limit: TRANSCRIPT_WINDOW_RECORDS
            });

            const content = result.content || {};
            const records = Array.isArray(content.records) ? content.records : [];

            for (const record of records)
                lines.push(transcriptLine(record));

            if (content.stalled === true)
                throw new Error("the history window carried no record of this session");

            if (content.complete === true)
                break;

            const next = Number(content.nextOffset);

            if (!Number.isFinite(next) || next <= offset)
                break;

            offset = next;
        }

        if (lines.length === 0)
            return null;

        return lines.join("\n");
    }

    // Write text to the clipboard, reporting what actually happened. The async
    // clipboard API is used when available; a synchronous fallback covers
    // contexts without it. A failure of both is reported explicitly.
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

        const host = document.body !== undefined && document.body !== null
            ? document.body
            : listContainer;

        const textarea = document.createElement("textarea");
        textarea.value = text;
        host.appendChild(textarea);
        textarea.select();

        const copied = document.execCommand("copy");

        textarea.remove();

        return copied;
    }

    // One copy action for one identified session: retrieval, clipboard write
    // and truthful reporting. The action carries the session identity of the
    // item it was issued from, so records of another session are never
    // copied. Retrieval and clipboard failures are reported explicitly; a
    // successful copy is confirmed briefly.
    async function copyAction(sessionId, action)
    {
        clipboardMenuSession = "";
        copyError = null;

        try
        {
            const text = action === "latest-response"
                ? await latestAssistantResponse(sessionId)
                : await conversationTranscript(sessionId);

            if (text === null)
            {
                copyError = {
                    sessionId,
                    message: action === "latest-response"
                        ? "no committed assistant response found for this session"
                        : "no committed conversation records found for this session"
                };

                app.requestRender("sessions");
                return;
            }

            const copied = await writeClipboard(text);

            if (!copied)
            {
                copyError = { sessionId, message: "the clipboard copy failed for this session" };

                app.requestRender("sessions");
                return;
            }

            copyConfirmation = { sessionId, message: "copied" };

            app.requestRender("sessions");

            const schedule = typeof window.setTimeout === "function"
                ? window.setTimeout
                : null;

            if (schedule !== null)
                schedule(() =>
                {
                    copyConfirmation = null;
                    app.requestRender("sessions");
                }, 1500);
        }
        catch (invocationError)
        {
            copyError = { sessionId, message: invocationError.message };

            app.requestRender("sessions");
        }
    }

    function mount()
    {
        titleInput = document.createElement("input");
        titleInput.type = "text";
        titleInput.placeholder = "Session title";
        body.appendChild(titleInput);

        missionInput = document.createElement("textarea");
        missionInput.placeholder = "Mission instruction (optional)";
        body.appendChild(missionInput);

        // The project selection offered when creating a session: registered
        // projects only. Nothing is invented here.
        projectSelect = document.createElement("select");
        body.appendChild(projectSelect);

        const row = document.createElement("div");
        row.className = "row";

        const createButton = document.createElement("button");
        createButton.className = "primary";
        createButton.textContent = "Create session";
        createButton.addEventListener("click", createSession);

        const refreshButton = document.createElement("button");
        refreshButton.textContent = "Refresh list";
        refreshButton.addEventListener("click", load);

        row.appendChild(createButton);
        row.appendChild(refreshButton);
        body.appendChild(row);

        listContainer = document.createElement("div");
        body.appendChild(listContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);

        // Ordinary delegation keeps selection behaviour simple and stable.
        listContainer.addEventListener("click", (event) =>
        {
            const item = event.target.closest(".list-item");

            if (item !== null && item.dataset.sessionId !== undefined)
                app.selectSession(item.dataset.sessionId);
        });
    }

    function refresh()
    {
        listContainer.textContent = "";

        // Populate the project selection from the registered projects.
        projectSelect.textContent = "";

        const noneOption = document.createElement("option");
        noneOption.value = "";
        noneOption.textContent = "Select a project…";
        projectSelect.appendChild(noneOption);

                for (const project of app.state.projects || [])
        {
            const option = document.createElement("option");
            option.value = project.id;
            option.textContent = project.name !== "" ? project.name : project.id;
            projectSelect.appendChild(option);
        }

        for (const session of app.state.sessions)
        {
            const item = document.createElement("div");
            item.className = "list-item";
            item.dataset.sessionId = session.id;

            if (session.id === app.state.selectedSession)
                item.classList.add("selected");

            const title = document.createElement("div");
            title.className = "item-title";
            title.textContent = session.title !== "" ? session.title : session.id;
            item.appendChild(title);

            // The stored status column is written once when a session is created
            // and never transitions, so it is not the session's activity. The panel
            // reports the runtime fact the engine actually holds instead: whether
            // this session's agent loop is established, and what that loop reports.
            const activity = document.createElement("div");
            activity.className = "item-meta";

            if (session.agentEstablished === true)
            {
                activity.textContent = "agent established" +
                    (session.agentPaused === true ? " · paused" : "") +
                    (session.agentStopped === true ? " · stopped" : "");
            }
            else
            {
                activity.textContent = "no agent loop established";
            }

            item.appendChild(activity);

            if (typeof session.agentState === "string" && session.agentState !== "")
            {
                const reported = document.createElement("div");
                reported.className = "item-meta";
                reported.textContent = session.agentState;
                item.appendChild(reported);
            }

            const meta = document.createElement("div");
            meta.className = "item-meta";
            meta.textContent = session.id + " · updated " +
                (typeof session.updatedAt === "string" && session.updatedAt !== ""
                    ? session.updatedAt : "not reported");
            item.appendChild(meta);

            // The project and workspace the session is associated with. An
            // unassociated session states the absence, never an invented project.
            const association = document.createElement("div");
            association.className = "item-meta";

            if (typeof session.projectScope === "string" && session.projectScope !== ""
                && session.projectScope !== "default")
            {
                association.textContent = "project "
                    + (typeof session.projectName === "string" && session.projectName !== ""
                        ? session.projectName
                        : session.projectScope)
                    + (typeof session.workspaceRoot === "string" && session.workspaceRoot !== ""
                        ? " · " + session.workspaceRoot
                        : "");
            }
            else
            {
                association.textContent = "no project associated";
            }

            item.appendChild(association);

            // The compact clipboard control: one icon with a small action menu.
            // The control belongs to this item's session identity, never to the
            // currently selected session, and it works regardless of the WAS
            // scroll position because retrieval goes through the engine's
            // authoritative history contract.
            const clipboardButton = document.createElement("button");
            clipboardButton.className = "clipboard-button";
            clipboardButton.textContent = "⧉";
            clipboardButton.title = "Copy session content";
            clipboardButton.dataset.sessionId = session.id;

            clipboardButton.addEventListener("click", (event) =>
            {
                if (typeof event.stopPropagation === "function")
                    event.stopPropagation();

                clipboardMenuSession = clipboardMenuSession === session.id ? "" : session.id;

                app.requestRender("sessions");
            });

            item.appendChild(clipboardButton);

            if (clipboardMenuSession === session.id)
            {
                const menu = document.createElement("div");
                menu.className = "clipboard-menu";

                const latestButton = document.createElement("button");
                latestButton.className = "clipboard-action";
                latestButton.textContent = "Copy latest response";
                latestButton.dataset.sessionId = session.id;

                latestButton.addEventListener("click", (event) =>
                {
                    if (typeof event.stopPropagation === "function")
                        event.stopPropagation();

                    copyAction(session.id, "latest-response");
                });

                menu.appendChild(latestButton);

                const transcriptButton = document.createElement("button");
                transcriptButton.className = "clipboard-action";
                transcriptButton.textContent = "Copy transcript";
                transcriptButton.dataset.sessionId = session.id;

                transcriptButton.addEventListener("click", (event) =>
                {
                    if (typeof event.stopPropagation === "function")
                        event.stopPropagation();

                    copyAction(session.id, "transcript");
                });

                menu.appendChild(transcriptButton);

                item.appendChild(menu);
            }

            if (copyConfirmation !== null && copyConfirmation.sessionId === session.id)
            {
                const confirmation = document.createElement("div");
                confirmation.className = "item-meta copy-confirmation";
                confirmation.textContent = copyConfirmation.message;

                item.appendChild(confirmation);
            }

            if (copyError !== null && copyError.sessionId === session.id)
            {
                const itemError = document.createElement("div");
                itemError.className = "error-text";
                itemError.textContent = copyError.message;

                item.appendChild(itemError);
            }

            listContainer.appendChild(item);
        }

        if (error !== "")
        {
            errorContainer.className = "error-text";
            errorContainer.textContent = error;
        }
        else
        {
            errorContainer.className = "";
            errorContainer.textContent = "";
        }
    }

    return { mount, refresh, load };
}