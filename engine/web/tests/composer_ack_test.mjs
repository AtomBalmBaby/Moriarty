//
// composer_ack_test.mjs — the prompt submission acknowledgement is independent
// of history retrieval and rendering (Mission 12).
//
// The acceptance of a submitted instruction is presented immediately. History
// presentation follows through the notification-driven incremental retrieval,
// which is never awaited by the acknowledgement. This test drives the real
// composer widget against a harness whose history retrieval never settles, and
// asserts the acknowledgement appears regardless.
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

async function settle()
{
    for (let pass = 0; pass < 40; ++pass)
        await new Promise((resolve) => setImmediate(resolve));
}

function createHarness(invoke)
{
    const dom = createDom();
    dom.panel("composer-body");

    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "composer.js"), "utf8"), context,
                    { filename: "composer.js" });

    vm.runInContext("globalThis.loaded = { initComposer };", context);

    let fullHistoryCalls = 0;
    let incrementalCalls = 0;

    const app =
    {
        state: { selectedSession: "session-a", selectedProvider: "", selectedModel: "",
                 sessions: [{ id: "session-a", title: "Mission 14 acceptance" }] },
        widgets:
        {
            // A full history retrieval that never settles: the acknowledgement
            // must never depend on it.
            conversation:
            {
                loadHistory: () => { ++fullHistoryCalls; return new Promise(() => {}); },
                fetchIncremental: () => { ++incrementalCalls; return new Promise(() => {}); }
            },
            agent: { refreshStatus: () => new Promise(() => {}) }
        },
        requestRender() {},
        invoke
    };

    const composer = context.loaded.initComposer(app);
    composer.mount();

    return { app, composer, dom, fullHistoryCalls: () => fullHistoryCalls, incrementalCalls: () => incrementalCalls };
}

const settlingInvoke = async (operation) =>
{
    if (operation !== "session.agent.submit")
        throw new Error("unexpected operation: " + operation);

    return { content: {} };
};

test("the submission acknowledgement is presented independently of history retrieval", async () =>
{
    const harness = createHarness(settlingInvoke);

    const body = harness.dom.document.getElementById("composer-body");
    const textarea = body.querySelector("textarea");
    const submitButton = body.querySelector("button");

    textarea.value = "Submit the mission.";
    submitButton.dispatch("click");

    await settle();

    harness.composer.refresh();

    // The acknowledgement is presented even though no history retrieval settled.
    // The acknowledgement states the session's title, never its identity.
    assert.match(body.textContent, /Instruction accepted by Mission 14 acceptance/);
    assert.ok(!body.textContent.includes("session-a"),
        "the raw session identity is never stated when a title exists");

    // The acknowledgement never awaits a full history retrieval; the committed
    // record follows through incremental retrieval.
    assert.equal(harness.fullHistoryCalls(), 0,
        "the acknowledgement does not retrieve the whole history");
    assert.ok(harness.incrementalCalls() >= 1,
        "the committed record follows through incremental retrieval");
});

test("a submission failure is presented explicitly", async () =>
{
    const harness = createHarness(async () =>
    {
        throw new Error("the submission did not settle");
    });

    const body = harness.dom.document.getElementById("composer-body");
    const textarea = body.querySelector("textarea");
    const submitButton = body.querySelector("button");

    textarea.value = "Submit the mission.";
    submitButton.dispatch("click");

    await settle();

    harness.composer.refresh();

    assert.match(body.textContent, /Submission failed: the submission did not settle/);
});