//
// reasoning_budget_widget_test.mjs — focused regression coverage for the
// Provider & Model widget's reasoning budget dropdown (Mission 13.3).
//
// The setting is owned by the engine session: the dropdown reflects the
// setting the engine reports for the selected session, issuing a choice
// changes it through the existing setting operation, the issued state is
// visibly accounted for, and switching sessions restores the selected
// session's setting from the engine's authoritative report. Auto asks for
// no budget; the dropdown offers only the established ladder's rungs.
//
// Run with: npm run test:web
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom, createStorage } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

function loadProviders(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "providers.js"), "utf8"), context, { filename: "providers.js" });
    vm.runInContext("globalThis.loaded = { initProviders };", context);

    return context.loaded;
}

// One configured entry, reported in the shape inference.providers uses.
function entry(id, modelName, models)
{
    return { id, label: id, provider: "openai-compatible", role: "intent",
             modelName, nativeCommunicationSupported: true, models };
}

// A harness whose engine answers the inference operations and the reasoning
// budget setting operation from a per-session setting store — the engine's
// authoritative state, never an assumed one.
function createHarness(sessions, storage = createStorage())
{
    const dom = createDom(storage);
    dom.panel("providers-body");

    const widgets = loadProviders(dom);
    const renders = [];
    const calls = [];

    // The engine's held settings per session; absence is Auto.
    const settings = new Map(Object.entries(sessions));

    const configuration = [entry("primary", "fixture-model", [{ id: "fixture-model" }])];

    const app =
    {
        state:
        {
            providers: [],
            configurationPublished: true,
            selectedProvider: "",
            models: [],
            selectedModel: "",
            selectedSession: "",
            reasoningBudgetTokens: null
        },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation, callArguments = {}) =>
        {
            calls.push({ operation, args: callArguments });

            if (operation === "inference.providers")
                return { content: { configurationPublished: true, providers: configuration } };

            if (operation === "inference.models")
                return { content: { models: [{ id: "fixture-model" }] } };

            if (operation === "session.agent.reasoning_budget")
            {
                const sessionId = callArguments.sessionId;

                if (!settings.has(sessionId))
                    throw new Error("no engine session " + sessionId);

                if (callArguments.tokens !== undefined && callArguments.tokens !== null)
                {
                    // The ladder's rungs only; an off-ladder value is refused.
                    const ladder = [2048, 4096, 6144, 8192, 65536];

                    if (!ladder.includes(callArguments.tokens))
                        return { content: {
                            sessionId,
                            reasoningBudgetTokens: settings.get(sessionId) ?? null,
                            refused: true,
                            reason: "not one of the established ladder rungs"
                        } };

                    settings.set(sessionId, callArguments.tokens);
                }
                else if (callArguments.tokens === null)
                    settings.set(sessionId, null);

                return { content: {
                    sessionId,
                    reasoningBudgetTokens: settings.get(sessionId) ?? null,
                    reasoningBudgetPersisted: true
                } };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.providers = widgets.initProviders(app);
    app.widgets.providers.mount();

    return { dom, app, renders, calls, settings };
}

function rendered(dom)
{
    return dom.byId("providers-body");
}

function budgetSelect(dom)
{
    return rendered(dom).querySelector("#reasoning-budget-select");
}

function selectedBudgetValue(dom)
{
    const select = budgetSelect(dom);
    const chosen = select.children.find((option) => option.selected === true);
    return chosen === undefined ? "" : chosen.value;
}

async function settle()
{
    await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------

test("the dropdown offers only the established ladder's rungs plus Auto", async () =>
{
    const { dom, app } = createHarness({ "s-1": null });

    app.state.selectedSession = "s-1";
    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    const select = budgetSelect(dom);

    assert.ok(select !== null, "the reasoning budget dropdown is rendered");
    assert.equal(select.disabled, false, "a selected session enables the control");

    const values = select.children.map((option) => option.value);

    assert.deepEqual(values, ["", "2048", "4096", "6144", "8192", "65536"],
        "the rungs are exactly the established ladder");
});

test("the dropdown reflects the setting the engine reports for the selected session", async () =>
{
    const { dom, app } = createHarness({ "s-1": 6144, "s-2": null });

    app.state.selectedSession = "s-1";
    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    assert.equal(selectedBudgetValue(dom), "6144", "High is selected for s-1");
    assert.equal(app.state.reasoningBudgetTokens, 6144);

    // Switching sessions restores the other session's setting from the engine.
    app.state.selectedSession = "s-2";
    await app.widgets.providers.loadReasoningBudget();
    app.widgets.providers.refresh();

    assert.equal(selectedBudgetValue(dom), "", "Auto is selected for s-2");
    assert.equal(app.state.reasoningBudgetTokens, null);
});

test("choosing a rung issues the setting operation and the engine's answer is reported", async () =>
{
    const { dom, app, calls } = createHarness({ "s-1": null });

    app.state.selectedSession = "s-1";
    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    const select = budgetSelect(dom);
    select.value = "4096";
    rendered(dom).dispatch("change", { target: select });

    // The issuance is visibly accounted for before the engine answers.
    app.widgets.providers.refresh();
    assert.match(rendered(dom).textContent, /Issuing reasoning budget medium/);

    await settle();
    app.widgets.providers.refresh();

    const settingCall = calls.find((call) => call.operation === "session.agent.reasoning_budget"
        && call.args.tokens !== undefined);

    assert.ok(settingCall !== undefined, "the setting operation was issued");
    assert.equal(settingCall.args.tokens, 4096, "the issued value is the Medium rung");
    assert.equal(settingCall.args.sessionId, "s-1", "the setting belongs to the selected session");

    assert.equal(app.state.reasoningBudgetTokens, 4096,
        "the answered setting is the one the engine holds");
    assert.equal(selectedBudgetValue(dom), "4096",
        "the dropdown reflects the answered setting");
    assert.ok(!rendered(dom).textContent.includes("Issuing reasoning budget"),
        "the issuance is no longer shown once answered");
});

test("Auto issues the setting with no budget asked for", async () =>
{
    const { dom, app, calls } = createHarness({ "s-1": 65536 });

    app.state.selectedSession = "s-1";
    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    const select = budgetSelect(dom);
    select.value = "";
    rendered(dom).dispatch("change", { target: select });

    await settle();

    const settingCall = calls.find((call) => call.operation === "session.agent.reasoning_budget"
        && call.args.tokens !== undefined);

    assert.ok(settingCall !== undefined, "the setting operation was issued");
    assert.equal(settingCall.args.tokens, null, "Auto asks for no budget");
    assert.equal(app.state.reasoningBudgetTokens, null, "the setting is Auto");
});

test("without a selected session the control is disabled and nothing is issued", async () =>
{
    const { dom, app, calls } = createHarness({ "s-1": null });

    app.state.selectedSession = "";
    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    const select = budgetSelect(dom);

    assert.ok(select !== null, "the dropdown is rendered");
    assert.equal(select.disabled, true, "the control is disabled without a session");

    select.value = "4096";
    rendered(dom).dispatch("change", { target: select });

    await settle();

    assert.equal(calls.filter((call) => call.operation === "session.agent.reasoning_budget"
        && call.args.tokens !== undefined).length, 0,
        "no setting operation is issued without a session");
});
