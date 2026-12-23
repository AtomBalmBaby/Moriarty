//
// app.js — the browser interface orchestrator.
//
// The browser is a view and controller, not the authority. NOW is the engine's
// evolving live information; WAS is committed authoritative information. The
// browser keeps temporary rendering state and interface preferences in local
// storage only; it never becomes a second authoritative conversation database.
// Closing or refreshing the browser does not terminate the engine or an active
// mission; reconnection reconstructs the view from authoritative engine state.
//
// Rendering updates are consolidated through requestAnimationFrame(), the
// architectural lesson taken from Strata's terminal interface. Canvas dragging
// and resizing use the vendored lightweight interact.js library rather than
// reinvented browser window management.
//



const LAYOUT_STORAGE_KEY = "moriarty-web-layout";

// The selected session survives browser reloads as an interface preference only;
// it is never authoritative state.
const SESSION_STORAGE_KEY = "moriarty-web-selected-session";

// Default canvas arrangement. Every panel is draggable and resizable; the
// arrangement is persisted in local storage as an interface preference only.
const DEFAULT_LAYOUT =
{
    providers: { x: 12, y: 12, width: 340, height: 280 },
    sessions: { x: 364, y: 12, width: 340, height: 280 },
    source_control: { x: 1058, y: 746, width: 300, height: 190 },
    agent: { x: 716, y: 12, width: 330, height: 280 },
    todo: { x: 1058, y: 12, width: 300, height: 280 },
    conversation: { x: 12, y: 304, width: 692, height: 430 },
    current_activity: { x: 716, y: 304, width: 330, height: 430 },
    status: { x: 1058, y: 304, width: 300, height: 430 },
    composer: { x: 12, y: 746, width: 692, height: 190 },
    context: { x: 716, y: 746, width: 330, height: 190 },
    diagnostics: { x: 12, y: 948, width: 692, height: 320 },
    // FlexTool presents the contents of the selected committed record and joins
    // the same canvas: its dragging, resizing and persistence are its own.
    flextool: { x: 716, y: 948, width: 330, height: 320 },
    // Projects join the same canvas: its dragging, resizing and persistence
    // are its own. Registered projects are viewed and registered here.
    projects: { x: 12, y: 1268, width: 692, height: 240 }
};

const app =
{
    client: new ProtocolClient(),
    widgets: {},
    dirty: new Set(),
    frameScheduled: false,

    state:
    {
        catalog: [],
        providers: [],
        configurationPublished: false,
        selectedProvider: "",
        models: [],
        selectedModel: "",
        // The selected session's reasoning budget setting as the engine reports
        // it. Null is Auto: no budget asked for. Never an interface preference.
        reasoningBudgetTokens: null,
        sessions: [],
        projects: [],
        selectedSession: "",
        history: [],
        now: null,
        agentStatus: null,
        diagnostics: null,
        context: null,
        todos: [],
        notice: ""
    },

    // Rendering updates are consolidated through requestAnimationFrame().
    requestRender(name)
    {
        this.dirty.add(name);

        if (!this.frameScheduled)
        {
            this.frameScheduled = true;
            window.requestAnimationFrame(() => this.flushRenders());
        }
    },

    flushRenders()
    {
        this.frameScheduled = false;

        for (const name of this.dirty)
        {
            const widget = this.widgets[name];

            if (widget === undefined)
                continue;

            // One widget's refresh failure is reported truthfully and never
            // allowed to break the rendering of the other widgets: a single
            // broken widget must not leave the rest of the interface stale.
            try
            {
                widget.refresh();
            }
            catch (refreshError)
            {
                this.notice(name + ": " + refreshError.message);
            }
        }

        this.dirty.clear();
    },

    notice(message)
    {
        this.state.notice = message;
        document.getElementById("notice").textContent = message;
    },

    // Invoke one registered capability through the existing logical contract,
    // reporting failures in the status bar rather than swallowing them.
    async invoke(operation, callArguments = {})
    {
        try
        {
            return await this.client.invoke(operation, callArguments);
        }
        catch (error)
        {
            this.notice(operation + ": " + error.message);
            throw error;
        }
    }
};

// Notification-driven refresh with coalescing: an indication arriving during an
// in-flight refresh is retained and honoured when it completes, so bursts of
// indications never pile up overlapping retrievals. This is the dashboard's
// standard subscription lifecycle: authoritative initial snapshot, subscribed
// changes, incremental updates, presentation, reconnection reconciliation.
const notifyRefreshes = new Map();

function refreshOnNotify(key, refresh)
{
    let entry = notifyRefreshes.get(key);

    if (entry === undefined)
    {
        entry = { inFlight: false, pending: false };
        notifyRefreshes.set(key, entry);
    }

    if (entry.inFlight)
    {
        entry.pending = true;
        return;
    }

    entry.inFlight = true;

    Promise.resolve(refresh())
        .catch(() => {})
        .then(() =>
        {
            entry.inFlight = false;

            if (entry.pending)
            {
                entry.pending = false;
                refreshOnNotify(key, refresh);
            }
        });
}

// ---------------------------------------------------------------------------
// Connection status.
// ---------------------------------------------------------------------------

function updateConnectionStatus(status, detail)
{
    const element = document.getElementById("connection-status");

    element.textContent = status === "connected" ? "connected" : status + (detail ? " — " + detail : "");
    element.className = "status " + status;
}

// ---------------------------------------------------------------------------
// Canvas management: dragging and resizing via the vendored interact.js.
// ---------------------------------------------------------------------------

function loadLayout()
{
    try
    {
        const stored = window.localStorage.getItem(LAYOUT_STORAGE_KEY);

        if (stored !== null)
        {
            const parsed = JSON.parse(stored);

            if (typeof parsed === "object" && parsed !== null)
                return parsed;
        }
    }
    catch (error)
    {
        // A corrupt preference is discarded, never accommodated.
    }

    return DEFAULT_LAYOUT;
}

function saveLayout()
{
    const layout = {};

    for (const panel of document.querySelectorAll(".panel"))
    {
        const name = panel.dataset.panel;

        layout[name] = {
            x: parseFloat(panel.style.left) || 0,
            y: parseFloat(panel.style.top) || 0,
            width: parseFloat(panel.style.width) || 0,
            height: parseFloat(panel.style.height) || 0
        };
    }

    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
}

function setupCanvas()
{
    const layout = loadLayout();

    for (const panel of document.querySelectorAll(".panel"))
    {
        const name = panel.dataset.panel;
        const position = layout[name] !== undefined ? layout[name] : DEFAULT_LAYOUT[name];

        panel.style.left = position.x + "px";
        panel.style.top = position.y + "px";
        panel.style.width = position.width + "px";
        panel.style.height = position.height + "px";

        const handle = document.createElement("div");
        handle.className = "resize-handle";
        panel.appendChild(handle);
    }

    // Dragging starts only from a panel title; the panel itself moves. The
    // canvas is the positioned offset parent, so event.rect coordinates are
    // exactly the panel's left/top within it.
    interact(".panel").draggable({
        allowFrom: ".panel-title",
        listeners:
        {
            move(event)
            {
                event.target.style.left = event.rect.left + "px";
                event.target.style.top = event.rect.top + "px";
            },

            end()
            {
                saveLayout();
            }
        }
    });

    // Resizing starts only from the corner handle.
    interact(".panel").resizable({
        edges: { right: true, bottom: true },
        allowFrom: ".resize-handle",
        listeners:
        {
            move(event)
            {
                event.target.style.width = Math.max(260, event.rect.width) + "px";
                event.target.style.height = Math.max(120, event.rect.height) + "px";
            },

            end()
            {
                saveLayout();
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Authoritative state reload after every (re)connection.
// ---------------------------------------------------------------------------

async function reloadAuthoritativeState()
{
    try
    {
        const catalog = await app.client.discover();
        app.state.catalog = catalog.declarations || [];
    }
    catch (error)
    {
        app.notice("discovery: " + error.message);
    }

    await app.widgets.providers.load().catch(() => {});
    await app.widgets.sessions.load().catch(() => {});
    await app.widgets.projects.load().catch(() => {});
    await app.widgets.diagnostics.subscribe().catch(() => {});

    if (app.state.selectedSession !== "")
        await selectSession(app.state.selectedSession, true);
}
// Reopening a session after browser refresh or disconnection: preserve the
// engine's selection and reload authoritative and live views independently.
async function selectSession(sessionId, quiet = false)
{
    app.state.selectedSession = sessionId;

    try
    {
        if (sessionId === "")
            window.localStorage.removeItem(SESSION_STORAGE_KEY);
        else
            window.localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
    }
    catch (error)
    {
        // A storage failure does not affect the engine's selection.
    }

    // The selection is interface state set here, so the widgets reflect it
    // immediately, independent of any awaited load. A slow or unresponsive
    // load never hides the selection: the sessions widget shows the chosen
    // item as soon as the selection is made, and each loaded widget presents
    // its own information when its retrieval completes.
    app.requestRender("sessions");
    app.requestRender("conversation");
    app.requestRender("current_activity");

    // History retrieval is independent of the other authoritative loads: it
    // presents progressively and never blocks them. When the selected session's
    // history has already settled completely, reselection and reconnection
    // retrieve records missed since the durable commit-sequence cursor instead
    // of retrieving the whole history again.
    const history = app.widgets.conversation.historyState();

    if (history.session === sessionId && history.complete)
        app.widgets.conversation.fetchIncremental().catch(() => {});
    else
        app.widgets.conversation.loadHistory().catch(() => {});

    await app.widgets.current_activity.loadNow().catch(() => {});
    await app.widgets.agent.refreshStatus().catch(() => {});
    await app.widgets.todo.load().catch(() => {});
    await app.widgets.context.load().catch(() => {});
    await app.widgets.source_control.load().catch(() => {});

    // Mission 13.3: switching sessions restores the selected session's
    // reasoning budget setting from the engine's authoritative report.
    if (app.widgets.providers !== undefined &&
        app.widgets.providers.loadReasoningBudget !== undefined)
        await app.widgets.providers.loadReasoningBudget();

    if (!quiet)
        app.notice(sessionTitle(sessionId));
}

// The title the top bar states for the selected session: the session's own
// title as the engine reports it, falling back to its identity only when the
// session carries no title. The words "session" and "selected" are never
// stated: the title alone identifies the chosen session.
function sessionTitle(sessionId)
{
    const sessions = Array.isArray(app.state.sessions) ? app.state.sessions : [];

    for (const session of sessions)
        if (session.id === sessionId && typeof session.title === "string" && session.title !== "")
            return session.title;

    return sessionId;
}

app.selectSession = selectSession;

// Idle operation performs no repeated retrieval: the dashboard subscribes to
// authoritative engine state changes through the existing notification
// infrastructure. Committed-change and activity notifications drive incremental
// retrieval; reconnection reconciles missed information. Increasing polling
// intervals would not correct the architecture, and no polling remains here.

// ---------------------------------------------------------------------------
// Startup.
// ---------------------------------------------------------------------------

function boot()
{
    // The canvas positions every panel and binds dragging and resizing before
    // anything renders. Panels are absolutely positioned inside the canvas, so
    // without this call every panel collapses to its static position and
    // overlapping, and no drag or resize is bound at all.
    setupCanvas();

    app.client.onStatus((status, detail) =>
    {
        updateConnectionStatus(status, detail);

        if (status === "connected")
            reloadAuthoritativeState().catch(() => {});
    });

    // The dashboard subscribes to authoritative engine state changes through the
    // existing notification infrastructure: each notification drives the
    // incremental retrieval of the information it indicates. An indication
    // arriving during an in-flight refresh is retained and honoured when it
    // completes, so a burst never piles up overlapping retrievals.
    app.client.onMessage("notify", (message) =>
    {
        const topic = typeof message.topic === "string" ? message.topic : "";

        if (topic === "session.records")
        {
            if (app.state.selectedSession === "")
                return;

            refreshOnNotify("conversation", () => app.widgets.conversation.fetchIncremental());
        }
        else if (topic === "session.activity")
        {
            if (app.state.selectedSession === "")
                return;

            refreshOnNotify("now", () => app.widgets.current_activity.loadNow());
            refreshOnNotify("agent-status", () => app.widgets.agent.refreshStatus());
        }
        else if (topic === "mission.commander")
        {
            if (app.state.selectedSession === "")
                return;

            // Mission Commander supervisor state occurrences drive the
            // agent controls' incremental retrieval; no polling exists.
            refreshOnNotify("agent-status", () => app.widgets.agent.refreshStatus());
        }
        else if (topic === "session.todos")
        {
            if (app.state.selectedSession === "")
                return;

            refreshOnNotify("todo", () => app.widgets.todo.load());
        }
        else if (topic === "session.context")
        {
            if (app.state.selectedSession === "")
                return;

            refreshOnNotify("context", () => app.widgets.context.load());
        }
        else if (topic === "sessions.changed")
        {
            refreshOnNotify("sessions", () => app.widgets.sessions.load());
        }
        else if (topic === "projects.changed")
        {
            refreshOnNotify("projects", () => app.widgets.projects.load());
            refreshOnNotify("source-control", () => app.widgets.source_control.load());
        }
        else if (topic === "git.changed")
        {
            refreshOnNotify("source-control", () => app.widgets.source_control.load());
        }
    });

    app.widgets.providers = initProviders(app);
    app.widgets.sessions = initSessions(app);
    app.widgets.projects = initProjects(app);
    app.widgets.source_control = initSourceControl(app);
    app.widgets.conversation = initConversation(app);
    // FlexTool is registered in the same widget collection as every other
    // canvas widget, so it is positioned, dragged, resized and refreshed alike.
    app.widgets.flextool = initFlexTool(app);
    app.widgets.current_activity = initCurrentActivity(app);
    app.widgets.composer = initComposer(app);
    app.widgets.agent = initAgent(app);
    app.widgets.status = initLiveStatus(app);
    app.widgets.diagnostics = initDiagnostics(app);
    app.widgets.context = initContext(app);
    app.widgets.todo = initTodo(app);

    for (const name of Object.keys(app.widgets))
        app.widgets[name].mount();

    // The session selection is preserved across reloads: the stored preference
    // is restored before connecting, and reconnecting re-selects it against the
    // engine's authoritative session list.
    try
    {
        const stored = window.localStorage.getItem(SESSION_STORAGE_KEY);

        if (stored !== null && stored !== "")
            app.state.selectedSession = stored;
    }
    catch (error)
    {
        // A corrupt preference is discarded, never accommodated.
    }

    app.client.connect();
}

boot();