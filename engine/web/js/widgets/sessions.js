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