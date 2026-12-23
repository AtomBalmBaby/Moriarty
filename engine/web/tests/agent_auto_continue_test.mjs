//
// agent_auto_continue_test.mjs — focused regression coverage for the Agent
// Controls Auto-continue setting (Mission 13.2).
//
// The setting is owned by the engine session: the checkbox reflects the
// setting the engine reports, issuing the setting operation changes it, the
// issued state is visibly accounted for, and the supervisor state presents the
// continuation decisions and the suspension reason. Without an established
// Mission Commander the setting is reported as absence and the control stays
// disabled rather than inventing a state.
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

// The full supervisor state as the engine reports it, with the given setting.
function commanderState(autoContinue, overrides = {})
{
    return {
        sessionId: "s-1",
        autoContinue,
        autoContinuePersisted: true,
        missionComplete: false,
        awaitingOperator: false,
        lastTerminationCondition: "",
        lastDisposition: "",
        lastDecision: "",
        lastProvenance: "",
        refusalReason: "",
        unsuccessfulAttempts: 0,
        outstandingObligationId: "",
        suspensionReason: "",
        outstandingTaskCount: 0,
        lastTaskTransition: "",
        records: [],
        ...overrides
    };
}

function createHarness(state)
{
    const dom = createDom();
    dom.panel("agent-body");

    const loaded = loadAgent(dom);
    const renders = [];
    const calls = [];

    // The engine's reported setting; the harness answers the setting operation
    // with the state the engine actually holds, never with an assumed one.
    let autoContinue = state !== null && state.autoContinue === true;

    const reported = () => ({
        sessionId: "s-1",
        established: state !== null,
        state: "wait: examining the session database and NOW for actionable information",
        paused: false,
        stopped: false,
        deliveredRequestCount: 0,
        pendingResultIds: [],
        pendingResultCount: 0,
        pendingInvocationIds: [],
        interventionReason: "",
        ...(state !== null ? { commanderState: { ...state, autoContinue } } : {})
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

            if (operation === "session.agent.auto_continue")
            {
                if (state === null)
                    return { content: { sessionId: args.sessionId, established: false, commander: false } };

                autoContinue = args.enabled === true;
                return { content: reported() };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.agent = loaded.initAgent(app);
    app.widgets.agent.mount();

    return { dom, app, renders, calls, reported };
}

function checkbox(dom)
{
    return dom.byId("agent-body").querySelector("input");
}

function agentText(dom)
{
    return dom.byId("agent-body").textContent;
}

// ---------------------------------------------------------------------------

test("the Auto-continue checkbox reflects the setting the engine reports", () =>
{
    const harness = createHarness(commanderState(true));
    const { dom, app } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    const box = checkbox(dom);

    assert.ok(box !== null, "the Auto-continue checkbox is rendered");
    assert.equal(box.disabled, false, "the setting is established");
    assert.equal(box.checked, true, "the checkbox reflects the reported setting");

    // A disabled setting is reported as disabled, never as enabled.
    const disabledHarness = createHarness(commanderState(false));

    disabledHarness.app.state.selectedSession = "s-1";
    disabledHarness.app.state.agentStatus = disabledHarness.reported();
    disabledHarness.app.widgets.agent.refresh();

    assert.equal(checkbox(disabledHarness.dom).checked, false,
        "the checkbox reflects a disabled setting");
});

test("without an established Mission Commander the setting is reported as absence", () =>
{
    const { dom, app } = createHarness(null);

    app.state.selectedSession = "s-1";
    app.state.agentStatus = { sessionId: "s-1", established: false };
    app.widgets.agent.refresh();

    const box = checkbox(dom);

    assert.ok(box !== null, "the checkbox is rendered");
    assert.equal(box.disabled, false, "the control is enabled whenever a session is selected");
    assert.equal(box.checked, false, "an unreported setting is the documented default (off)");
    assert.ok(!agentText(dom).includes("supervisor:"), "no supervisor state is invented");
    assert.ok(!agentText(dom).includes("supervisor:"), "no supervisor state is invented");
});

test("changing the Auto-continue checkbox issues the setting operation and the answer is reported", async () =>
{
    const harness = createHarness(commanderState(false));
    const { dom, app, calls } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    const box = checkbox(dom);

    box.checked = true;
    box.dispatch("change");

    // The issuance is visibly accounted for before the engine answers.
    app.widgets.agent.refresh();
    assert.match(agentText(dom), /Issuing auto-continue on/);

    await settle();
    app.widgets.agent.refresh();

    const settingCall = calls.find((call) => call.operation === "session.agent.auto_continue");

    assert.ok(settingCall !== undefined, "the setting operation was issued");
    assert.equal(settingCall.args.enabled, true, "the setting carries the operator's choice");
    assert.ok(calls.some((call) => call.operation === "session.agent.status"),
        "the reported state is re-read");

    // The engine answered with the state it actually holds.
    assert.equal(app.state.agentStatus.commanderState.autoContinue, true,
        "the answered setting is the enabled one");

    app.widgets.agent.refresh();
    assert.equal(checkbox(dom).checked, true, "the checkbox reflects the answered setting");
    assert.ok(!agentText(dom).includes("Issuing auto-continue"),
        "the issuance is no longer shown once answered");
});

test("the supervisor state presents the decisions and the suspension reason", () =>
{
    const harness = createHarness(commanderState(true, {
        unsuccessfulAttempts: 3,
        suspensionReason: "supervisory continuation suspended: the safety bound of 3 consecutive unsuccessful continuation attempts was reached without demonstrated progress",
        lastDecision: "automatic continuation suspended",
        lastProvenance: "automatic",
        outstandingObligationId: "",
        outstandingTaskCount: 1,
        lastTaskTransition: "task-1: in_progress -> completed"
    }));

    const { dom, app } = harness;

    app.state.selectedSession = "s-1";
    app.state.agentStatus = harness.reported();
    app.widgets.agent.refresh();

    assert.match(agentText(dom), /supervisor: auto-continue on \(persisted\)/);
    assert.match(agentText(dom), /unsuccessful attempts: 3/);
    assert.match(agentText(dom), /suspended: supervisory continuation suspended/);
    assert.match(agentText(dom), /last decision: automatic continuation suspended \(automatic\)/);
    assert.match(agentText(dom), /outstanding tasks: 1/);
});

test("without a session no setting operation is issued", async () =>
{
    const harness = createHarness(commanderState(false));
    const { dom, app, calls } = harness;

    const box = checkbox(dom);

    box.checked = true;
    box.dispatch("change");

    await settle();

    assert.equal(calls.length, 0, "no operation is issued without a session");
});