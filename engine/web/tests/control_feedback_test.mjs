//
// control_feedback_test.mjs — focused regression coverage for the session list
// and the agent controls.
//
// The session list must report the runtime activity the engine actually holds
// rather than the status column that is written once at creation and never
// transitioned. The agent controls must show that a click took effect and report
// the state the engine answered with, instead of leaving the operator guessing.
//
// Run with: npm run test:web
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

function loadInterface(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    for (const file of ["sessions.js", "agent.js"])
        vm.runInContext(readFileSync(path.join(widgetDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext("globalThis.loaded = { initSessions, initAgent };", context);

    return context.loaded;
}

// Let every pending microtask settle so an issued command has completed.
async function settle()
{
    await new Promise((resolve) => setImmediate(resolve));
}

function createHarness()
{
    const dom = createDom();
    dom.panel("sessions-body");
    dom.panel("agent-body");

    const loaded = loadInterface(dom);
    const renders = [];
    const calls = [];

    // The reported loop state, so the controls observe what they changed.
    let paused = false;

    const reported = () => ({
        sessionId: "s-1",
        established: true,
        state: "wait: examining the session database and NOW for actionable information",
        paused,
        stopped: false,
        deliveredRequestCount: 0,
        pendingResultIds: [],
        pendingResultCount: 0,
        pendingInvocationIds: [],
        interventionReason: ""
    });

    const app =
    {
        state: { selectedSession: "", sessions: [], agentStatus: null },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation) =>
        {
            calls.push(operation);

            if (operation === "session.agent.status")
                return { content: reported() };

            if (operation === "session.agent.pause")
            {
                paused = true;
                return { content: reported() };
            }

            if (operation === "session.agent.resume")
            {
                paused = false;
                return { content: reported() };
            }

            throw new Error("nothing to cancel");
        }
    };

    app.widgets.sessions = loaded.initSessions(app);
    app.widgets.agent = loaded.initAgent(app);
    app.widgets.sessions.mount();
    app.widgets.agent.mount();

    return { dom, app, renders, calls };
}

function controlButton(dom, operation)
{
    const buttons = dom.byId("agent-body").querySelectorAll("button");

    return buttons.find((button) => button.dataset.operation === operation) ?? null;
}

function agentText(dom)
{
    return dom.byId("agent-body").textContent;
}

// ---------------------------------------------------------------------------

test("the session list reports real activity instead of the constant status", () =>
{
    const { dom, app } = createHarness();

    app.state.sessions =
    [
        {
            id: "s-1",
            title: "working",
            status: "active",
            agentEstablished: true,
            agentState: "wait: examining the session database",
            agentPaused: false,
            agentStopped: false,
            updatedAt: "2026-12-20T10:00:00Z",
            recordCount: 42
        },
        { id: "s-2", title: "untouched", status: "active", agentEstablished: false, updatedAt: "" }
    ];

    app.widgets.sessions.refresh();

    const items = dom.byId("sessions-body").querySelectorAll(".list-item");

    assert.equal(items.length, 2);

    // An unselected line shows only the title, the date and the number of
    // items; the complete information is offered as the hover tooltip.
    assert.match(items[0].textContent, /working/);
    assert.match(items[0].textContent, /2026-12-20T10:00:00Z/);
    assert.match(items[0].textContent, /42 items/);

    assert.match(items[0].title, /agent established/);
    assert.match(items[0].title, /wait: examining the session database/);
    assert.match(items[0].title, /updated 2026-12-20T10:00:00Z/);

    assert.match(items[1].title, /no agent loop established/);

    // The stored status column is constant, so it is not presented as activity.
    assert.ok(!items[0].textContent.includes("active"), "the constant status is not shown");
    assert.ok(!items[1].textContent.includes("active"), "the constant status is not shown");

    // The selected session presents its complete information as it always has.
    app.state.selectedSession = "s-1";
    app.widgets.sessions.refresh();

    const selected = dom.byId("sessions-body").querySelectorAll(".list-item");

    assert.ok(selected[0].classList.contains("selected"), "the selected session is marked");
    assert.match(selected[0].textContent, /agent established/);
    assert.match(selected[0].textContent, /wait: examining the session database/);
    assert.match(selected[0].textContent, /updated 2026-12-20T10:00:00Z/);
    assert.ok(!selected[0].title, "the selected item states its information directly, not as a tooltip");

    // A paused loop is reported as paused. The list is rebuilt on every render,
    // so the items are read again rather than reused.
    app.state.sessions[0].agentPaused = true;
    app.widgets.sessions.refresh();

    const rebuilt = dom.byId("sessions-body").querySelectorAll(".list-item");

    assert.match(rebuilt[0].textContent, /paused/);
});

test("a clicked agent control is visibly issued and its answer is reported", async () =>
{
    const { dom, app, calls } = createHarness();

    app.state.selectedSession = "s-1";
    app.widgets.agent.refresh();

    const pause = controlButton(dom, "session.agent.pause");

    assert.ok(pause !== null, "the pause control is rendered");
    assert.equal(pause.className, "");

    pause.dispatch("click");

    // The click is accounted for before the engine answers.
    app.widgets.agent.refresh();
    assert.match(agentText(dom), /Issuing session\.agent\.pause/);
    assert.equal(pause.className, "issued");

    await settle();
    app.widgets.agent.refresh();

    // The state the engine answered with is reported, not assumed.
    assert.match(agentText(dom), /session\.agent\.pause reported: wait: examining/);
    assert.equal(pause.className, "", "the control is no longer shown as issued");
    assert.ok(calls.includes("session.agent.status"), "the reported state is re-read");

    const badge = dom.byId("agent-body").querySelector(".badge");

    assert.ok(badge !== null);
    assert.ok(badge.className.includes("paused"), "the badge reflects the reported fact");
    assert.match(badge.textContent, /wait:/);
});

test("a control that cannot act reports why", async () =>
{
    const { dom, app } = createHarness();

    app.state.selectedSession = "s-1";
    app.widgets.agent.refresh();

    const cancel = controlButton(dom, "session.agent.cancel");

    cancel.dispatch("click");
    await settle();
    app.widgets.agent.refresh();

    assert.match(agentText(dom), /session\.agent\.cancel: nothing to cancel/);
    assert.equal(cancel.className, "");
});

test("without a session no control is issued", async () =>
{
    const { dom, app, calls } = createHarness();

    const pause = controlButton(dom, "session.agent.pause");

    pause.dispatch("click");
    await settle();
    app.widgets.agent.refresh();

    assert.match(agentText(dom), /select a session first/);
    assert.equal(calls.length, 0, "no operation is issued without a session");
    assert.equal(pause.className, "");
});

test("an unestablished agent loop is reported as absence", () =>
{
    const { dom, app } = createHarness();

    app.state.selectedSession = "s-1";
    app.state.agentStatus = { sessionId: "s-1", established: false };
    app.widgets.agent.refresh();

    assert.match(agentText(dom), /No agent loop is established/);
    assert.ok(!agentText(dom).includes("active"), "no active state is invented");
    assert.equal(dom.byId("agent-body").querySelector(".badge"), null, "no state badge is rendered");
});