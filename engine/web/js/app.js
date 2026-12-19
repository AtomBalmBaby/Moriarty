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

import { ProtocolClient } from "./protocol.js";
import { initProviders } from "./widgets/providers.js";
import { initSessions } from "./widgets/sessions.js";
import { initConversation } from "./widgets/conversation.js";
import { initComposer } from "./widgets/composer.js";
import { initAgent } from "./widgets/agent.js";
import { initLiveStatus } from "./widgets/live-status.js";
import { initDiagnostics } from "./widgets/diagnostics.js";
import { initContext } from "./widgets/context.js";
import { initTodo } from "./widgets/todo.js";

const LAYOUT_STORAGE_KEY = "moriarty-web-layout";

// Default canvas arrangement. Every panel is draggable and resizable; the
// arrangement is persisted in local storage as an interface preference only.
const DEFAULT_LAYOUT =
{
    providers: { x: 12, y: 12, width: 340, height: 280 },
    sessions: { x: 364, y: 12, width: 340, height: 280 },
    conversation: { x: 12, y: 304, width: 692, height: 430 },
    composer: { x: 12, y: 746, width: 692, height: 190 },
    agent: { x: 716, y: 12, width: 330, height: 320 },
    status: { x: 716, y: 344, width: 330, height: 400 },
    diagnostics: { x: 12, y: 948, width: 692, height: 320 },
    context: { x: 716, y: 756, width: 330, height: 260 },
    todo: { x: 1058, y: 12, width: 300, height: 420 }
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
        sessions: [],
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
            if (widget !== undefined)
                widget.refresh();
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
    await app.widgets.diagnostics.subscribe().catch(() => {});

    if (app.state.selectedSession !== "")
        await selectSession(app.state.selectedSession, true);
}

// Reopening a session after browser refresh or disconnection: the distinction
// between a new session and a context handoff within an existing session is
// preserved by the engine's own operations; the browser only selects.
async function selectSession(sessionId, quiet = false)
{
    app.state.selectedSession = sessionId;

    await app.widgets.conversation.loadHistory().catch(() => {});
    await app.widgets.agent.refreshStatus().catch(() => {});
    await app.widgets.todo.load().catch(() => {});
    await app.widgets.context.load().catch(() => {});

    if (!quiet)
        app.notice("session " + sessionId + " selected");

    app.requestRender("sessions");
    app.requestRender("conversation");
}

// Widgets reach session selection through the app, not through globals.
app.selectSession = selectSession;

// ---------------------------------------------------------------------------
// Polling of evolving engine information while a session is selected.
// ---------------------------------------------------------------------------

function startPolling()
{
    // NOW evolves continuously; it is runtime observation, not durable authority.
    window.setInterval(async () =>
    {
        if (app.state.selectedSession === "" || !app.client.connected)
            return;

        try
        {
            const now = await app.client.invoke("session.now", { sessionId: app.state.selectedSession });
            app.state.now = now.content;
            app.requestRender("status");
            app.requestRender("conversation");
        }
        catch (error)
        {
            // Loss is reported by the connection status, never accommodated.
        }
    }, 800);

    window.setInterval(async () =>
    {
        if (app.state.selectedSession === "" || !app.client.connected)
            return;

        try
        {
            const status = await app.client.invoke("agent.status", { sessionId: app.state.selectedSession });
            app.state.agentStatus = status.content;
            app.requestRender("agent");
        }
        catch (error)
        {
            // Loss is reported by the connection status, never accommodated.
        }
    }, 1500);
}

// ---------------------------------------------------------------------------
// Startup.
// ---------------------------------------------------------------------------

function boot()
{
    setupCanvas();

    app.client.onStatus((status, detail) =>
    {
        updateConnectionStatus(status, detail);

        // Reconnection reconstructs the view from authoritative engine state;
        // nothing is replayed and nothing about an unobserved outcome is invented.
        if (status === "connected")
            reloadAuthoritativeState().catch(() => {});
    });

    app.widgets.providers = initProviders(app);
    app.widgets.sessions = initSessions(app);
    app.widgets.conversation = initConversation(app);
    app.widgets.composer = initComposer(app);
    app.widgets.agent = initAgent(app);
    app.widgets.status = initLiveStatus(app);
    app.widgets.diagnostics = initDiagnostics(app);
    app.widgets.context = initContext(app);
    app.widgets.todo = initTodo(app);

    for (const name of Object.keys(app.widgets))
        app.widgets[name].mount();

    startPolling();

    app.client.connect();
}

boot();