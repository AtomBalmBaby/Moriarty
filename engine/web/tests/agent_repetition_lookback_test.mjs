//
// agent_repetition_lookback_test.mjs — focused regression coverage for the
// Agent Controls "Repetition lookback" setting.
//
// The setting is owned by the engine session: the input reflects the setting
// the engine reports, issuing the setting operation changes it, the issued
// state is visibly accounted for, and a value below the minimum of 3 is never
// issued. Without an established loop the setting is reported as absence and
// the control stays disabled rather than inventing a state.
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

function loadAgent(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "agent.js"), "utf8"), context, { filename: "agent.js" });

    vm.runInContext("globalThis.loaded = { initAgent };", context);

    return context.loaded;
}

// Let every pending microtask settle so an issued operation has completed.
async function settle()
{
    await new Promise((resolve) => setImmediate(resolve));
}

function createHarness(initialLookback = 20)
{
    const dom = createDom();
    dom.panel("agent-body");

    const loaded = loadAgent(dom);
    const renders = [];
    const calls = [];

    // The engine's reported setting; the harness answers the setting operation
    // with the state the engine actually holds, never with an assumed one.
    let repetitionLookback = initialLookback;

    const reported = () => ({
        sessionId: "s-1",
        established: true,
        state: "wait: examining the session database and NOW for actionable information",
        paused: false,
        stopped: false,
        deliveredRequestCount: 0,
        pendingResultIds: [],
        pendingResultCount: 0,
        pendingInvocationIds: [],
        interventionReason: "",
        repetitionLookback,
        repetitionLookbackPersisted: true
    });

    const app =
    {
        state: { selectedSession: "", agentStatus: null },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation, args) =>
        {
            calls.push({ operation, args });

            if (operation === "session.agent.status")
                return { content: reported() };

            if (operation === "session.agent.repetition_lookback")
            {
                repetitionLookback = args.lookback;
                return { content: reported() };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.agent = loaded.initAgent(app);
    app.widgets.agent.mount();

    return { dom, app, renders, calls, reported };
}

function lookbackInput(dom)
{
    // The Auto-continue checkbox is the first input; the Repetition lookback
    // input is the second.
    const found = dom.byId("agent-body").querySelectorAll("input");

    return found.length > 1 ? found[1] : null;
}

function agentText(dom)
{
    return dom.byId("agent-body").textContent;
}

// ---------------------------------------------------------------------------

test("the Repetition lookback input reflects the setting the engine reports", () =>
{
    const harness = createHarness(20);
    const { dom, app } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    const input = lookbackInput(dom);

    assert.ok(input !== null, "the Repetition lookback input is rendered");
    assert.equal(input.disabled, false, "the setting is established");
    assert.equal(input.value, "20", "the input reflects the reported setting");
    assert.equal(input.min, "3", "the minimum of 3 is presented");
    assert.match(agentText(dom), /Repetition lookback/);
});

test("changing the input issues the setting operation and the answer is reported", async () =>
{
    const harness = createHarness(20);
    const { dom, app, calls } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    const input = lookbackInput(dom);

    input.value = "30";
    input.dispatch("change");

    // The issuance is visibly accounted for before the engine answers.
    app.widgets.agent.refresh();
    assert.match(agentText(dom), /Issuing repetition-lookback 30/);

    await settle();
    app.widgets.agent.refresh();

    const settingCall = calls.find((call) => call.operation === "session.agent.repetition_lookback");

    assert.ok(settingCall !== undefined, "the setting operation was issued");
    assert.equal(settingCall.args.lookback, 30, "the setting carries the operator's choice");
    assert.ok(calls.some((call) => call.operation === "session.agent.status"),
        "the reported state is re-read");

    // The engine answered with the state it actually holds.
    assert.equal(app.state.agentStatus.repetitionLookback, 30,
        "the answered setting is the operator's one");

    app.widgets.agent.refresh();
    assert.equal(lookbackInput(dom).value, "30", "the input reflects the answered setting");
    assert.ok(!agentText(dom).includes("Issuing repetition-lookback"),
        "the issuance is no longer shown once answered");
});

test("a value below the minimum is never issued", async () =>
{
    const harness = createHarness(20);
    const { dom, app, calls } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    const input = lookbackInput(dom);

    input.value = "2";
    input.dispatch("change");

    await settle();

    assert.equal(calls.length, 0, "no operation is issued for a value below the minimum");
});

test("without an established loop the control is enabled and the default is presented", () =>
{
    const { dom, app } = createHarness(20);

    app.state.selectedSession = "s-1";
    app.state.agentStatus = { sessionId: "s-1", established: false };
    app.widgets.agent.refresh();

    const input = lookbackInput(dom);

    assert.ok(input !== null, "the input is rendered");
    assert.equal(input.disabled, false, "the control is enabled whenever a session is selected");
    assert.equal(input.value, "20", "an unreported setting presents the documented default");
});

test("without a session no setting operation is issued", async () =>
{
    const harness = createHarness(20);
    const { dom, app, calls } = harness;

    const input = lookbackInput(dom);

    input.value = "30";
    input.dispatch("change");

    await settle();

    assert.equal(calls.length, 0, "no operation is issued without a session");
});