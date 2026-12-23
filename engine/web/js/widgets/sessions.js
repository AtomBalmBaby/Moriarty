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
    const TRANSCRIPT_WINDOW_RECORDS = 256;

    // The most recent non-empty committed assistant response, retrieved through
    // the existing bounded history windows and independent of the WAS scroll
    // position or the conversation widget's rendering state. Inference
    // settlement records, empty assistant responses and tool-call metadata are
    // not assistant response content: the retrieval filters by the committed
    // record kind and skips empty content, and the complete original content
    // of the located record is returned exactly as committed. The retrieval
    // pages through bounded windows — a small number of round-trips even for a
    // large history — so the copy's clipboard write lands within the user
    // activation the copy control's click granted. A slow per-record retrieval
    // would let that activation expire before the write, and the copy would
    // fail for lack of it.
    async function latestAssistantResponse(sessionId)
    {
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
    // contexts without it. The result carries whether the copy succeeded and,
    // when it failed, the reason the clipboard actually reported — a failure is
    // never reduced to a generic message that hides the real cause.
    async function writeClipboard(text)
    {
        // The reason the asynchronous write was refused, when it was. It is
        // carried to the report so a failure names what actually happened.
        let asyncReason = "";

        const browserNavigator = window.navigator;

        if (browserNavigator !== undefined && browserNavigator.clipboard !== undefined &&
            typeof browserNavigator.clipboard.writeText === "function")
        {
            try
            {
                await browserNavigator.clipboard.writeText(text);
                return { ok: true, reason: "" };
            }
            catch (clipboardError)
            {
                asyncReason = clipboardError !== null && typeof clipboardError.message === "string" && clipboardError.message !== ""
                    ? clipboardError.message
                    : "the clipboard write was refused";
                // Fall through to the synchronous fallback below.
            }
        }

        if (typeof document.execCommand !== "function")
            return {
                ok: false,
                reason: asyncReason !== "" ? asyncReason : "the clipboard copy is unavailable in this browser"
            };

        const host = document.body !== undefined && document.body !== null
            ? document.body
            : listContainer;

        const textarea = document.createElement("textarea");
        textarea.value = text;
        host.appendChild(textarea);
        textarea.select();

        const copied = document.execCommand("copy");

        textarea.remove();

        if (copied === true)
            return { ok: true, reason: "" };

        return {
            ok: false,
            reason: asyncReason !== "" ? asyncReason : "the clipboard copy was refused"
        };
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

            const result = await writeClipboard(text);

            if (!result.ok)
            {
                copyError = {
                    sessionId,
                    message: "the clipboard copy failed for this session"
                        + (result.reason !== "" ? ": " + result.reason : "")
                };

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

    // The complete information one session holds, as the lines the panel
    // presents for it: the runtime activity the engine actually holds, the
    // reported loop state, the session identity and its update date, and the
    // project association. The selected item presents these lines directly;
    // every other item carries the same information as its hover tooltip.
    function sessionInfoLines(session)
    {
        const lines = [];

        // The stored status column is written once when a session is created
        // and never transitions, so it is not the session's activity. The panel
        // reports the runtime fact the engine actually holds instead: whether
        // this session's agent loop is established, and what that loop reports.
        if (session.agentEstablished === true)
        {
            lines.push("agent established" +
                (session.agentPaused === true ? " · paused" : "") +
                (session.agentStopped === true ? " · stopped" : ""));
        }
        else
        {
            lines.push("no agent loop established");
        }

        if (typeof session.agentState === "string" && session.agentState !== "")
            lines.push(session.agentState);

        lines.push(session.id + " · updated " +
            (typeof session.updatedAt === "string" && session.updatedAt !== ""
                ? session.updatedAt : "not reported"));

        // The project and workspace the session is associated with. An
        // unassociated session states the absence, never an invented project.
        if (typeof session.projectScope === "string" && session.projectScope !== ""
            && session.projectScope !== "default")
        {
            lines.push("project "
                + (typeof session.projectName === "string" && session.projectName !== ""
                    ? session.projectName
                    : session.projectScope)
                + (typeof session.workspaceRoot === "string" && session.workspaceRoot !== ""
                    ? " · " + session.workspaceRoot
                    : ""));
        }
        else
        {
            lines.push("no project associated");
        }

        return lines;
    }

    function mount()
    {
        // The controls are pinned at the top of the panel: the session list
        // occupies all the remaining height of the panel and scrolls inside
        // itself, so the controls never scroll away with the list.
        const controls = document.createElement("div");
        controls.className = "sessions-controls";

        titleInput = document.createElement("input");
        titleInput.type = "text";
        titleInput.placeholder = "Session title";
        controls.appendChild(titleInput);

        missionInput = document.createElement("textarea");
        missionInput.placeholder = "Mission instruction (optional)";
        controls.appendChild(missionInput);

        // The project selection offered when creating a session: registered
        // projects only. Nothing is invented here.
        projectSelect = document.createElement("select");
        controls.appendChild(projectSelect);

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
        controls.appendChild(row);
        body.appendChild(controls);

        listContainer = document.createElement("div");
        listContainer.className = "sessions-list";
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

            const selected = session.id === app.state.selectedSession;

            if (selected)
                item.classList.add("selected");

            // The compact clipboard control sits at the top of the item: one
            // icon with a small action menu. The control belongs to this item's
            // session identity, never to the currently selected session, and it
            // works regardless of the WAS scroll position because retrieval goes
            // through the engine's authoritative history contract.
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

            const title = document.createElement("div");
            title.className = "item-title";
            title.textContent = session.title !== "" ? session.title : session.id;
            item.appendChild(title);

            const infoLines = sessionInfoLines(session);

            if (selected)
            {
                // The selected session presents its complete information,
                // exactly as it has always been presented.
                for (const line of infoLines)
                {
                    const detail = document.createElement("div");
                    detail.className = "item-meta";
                    detail.textContent = line;
                    item.appendChild(detail);
                }
            }
            else
            {
                // An unselected line shows only the title, the date and the
                // number of items. The complete information — the same
                // information the selected item presents — is offered as the
                // hover tooltip.
                const dateText = typeof session.updatedAt === "string" && session.updatedAt !== ""
                    ? session.updatedAt
                    : "not reported";

                let summary = dateText;

                if (typeof session.recordCount === "number")
                    summary += " · " + session.recordCount + " items";

                const summaryLine = document.createElement("div");
                summaryLine.className = "item-meta";
                summaryLine.textContent = summary;
                item.appendChild(summaryLine);

                item.title = infoLines.join("\n");
            }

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