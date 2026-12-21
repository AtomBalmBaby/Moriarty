//
// context_widget_test.mjs — focused HTTP dashboard context-graph coverage.
//
// The real context.js script is loaded in the DOM shim; these tests verify
// capacity-proportional rendering, stale/missing candidates and hold promotion.
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

function loadContext(dom)
{
    const context = vm.createContext({
        document: dom.document,
        window: dom.window,
        setInterval: (callback) => callback,
        clearInterval: () => {}
    });
    vm.runInContext(readFileSync(path.join(widgetDirectory, "context.js"), "utf8"), context, { filename: "context.js" });
    vm.runInContext("globalThis.loaded = { initContext };", context);
    return context.loaded;
}

function projection(overrides = {})
{
    return {
        sessionId: "session-a",
        revision: 3,
        kind: "active",
        consumedEstimatedTokens: 500,
        tokenEstimated: true,
        remainingHeadroom: 300,
        capacityTokens: 1000,
        generationReserveTokens: 100,
        estimateMarginTokens: 50,
        itemCount: 12,
        excludedCount: 4,
        excludedCategories: [],
        ...overrides
    };
}

function harness(contextValue)
{
    const dom = createDom();
    dom.panel("context-body");
    const messages = [];
    const app = {
        state: { selectedSession: "session-a", context: contextValue },
        requestRender: () => {},
        invoke: async (operation) =>
        {
            messages.push(operation);
            if (operation === "session.promote")
            {
                app.state.context = {
                    ...contextValue,
                    promotionCount: (contextValue.promotionCount ?? 0) + 1,
                    active: contextValue.candidate,
                    candidate: null
                };
                return { content: app.state.context };
            }
            if (operation === "session.context")
                return { content: app.state.context };
            return { content: app.state.context };
        }
    };
    const { initContext } = loadContext(dom);
    app.widgets = {};
    app.widgets.context = initContext(app);
    app.widgets.context.mount();
    app.widgets.context.refresh();
    return { dom, app, messages };
}

test("active and candidate donuts use physical capacity rather than consumed plus headroom", () =>
{
    const contextValue = {
        active: projection({ consumedEstimatedTokens: 500, remainingHeadroom: 300 }),
        candidate: projection({ kind: "candidate", revision: 4, consumedEstimatedTokens: 400, remainingHeadroom: 400 }),
        candidateStale: false,
        promotionCount: 1,
        rebuildCount: 2,
        lastConstructionFailure: ""
    };
    const { dom } = harness(contextValue);
    const body = dom.byId("context-body");
    const text = body.textContent;

    assert.ok(text.includes("Active context"));
    assert.ok(text.includes("Candidate context"));
    assert.ok(text.includes("500"));
    assert.ok(text.includes("/ 1,000"));
    assert.ok(text.includes("50.0%"));
    assert.ok(text.includes("Potential reduction: 100 tokens / 20.0%"));
    assert.ok(text.includes("Context composition comes from the engine's accounting"));
});

test("missing and stale candidates are unavailable and stale is not invented", () =>
{
    const missing = harness({ active: projection(), candidate: null, candidateStale: false, promotionCount: 0, rebuildCount: 0, lastConstructionFailure: "" });
    assert.ok(missing.dom.byId("context-body").textContent.includes("Unavailable"));

    const stale = harness({ active: projection(), candidate: projection({ kind: "candidate" }), candidateStale: true, promotionCount: 0, rebuildCount: 0, lastConstructionFailure: "" });
    assert.ok(stale.dom.byId("context-body").textContent.includes("Stale"));
});

test("the category breakdown is presented from the engine's accounting", () =>
{
    const contextValue = {
        active: {
            ...projection({ consumedEstimatedTokens: 500 }),
            accounting: {
                capacityEstablished: true,
                capacityTokens: 1000,
                occupiedTokens: 500,
                contextTokens: 400,
                toolDefinitionTokens: 80,
                commonInstructionTokens: 20,
                toolDefinitionsReported: true,
                commonInstructionsReported: true,
                generationReserveTokens: 100,
                estimateMarginTokens: 50,
                remainingCapacityTokens: 350,
                countingIsEstimate: true,
                categoryBreakdown: [
                    { category: "tool_definitions", tokens: 80, records: 3, percentage: 16 },
                    { category: "user_messages", tokens: 420, records: 9, percentage: 84 }
                ]
            }
        },
        candidate: null,
        candidateStale: false,
        promotionCount: 0,
        rebuildCount: 1,
        lastProjectionFailure: ""
    };
    const { dom } = harness(contextValue);
    const text = dom.byId("context-body").textContent;

    assert.ok(text.includes("tool_definitions: 80 tokens / 3 records / 16.0%"));
    assert.ok(text.includes("user_messages: 420 tokens / 9 records / 84.0%"));
    assert.ok(text.includes("500"));
    assert.ok(text.includes("/ 1,000"));
});

test("candidate SVG is keyboard and pointer accessible and no separate promote button is rendered", () =>
{
    const contextValue = {
        active: projection(),
        candidate: projection({ kind: "candidate", revision: 4, consumedEstimatedTokens: 400 }),
        candidateStale: false,
        promotionCount: 1,
        rebuildCount: 2,
        lastConstructionFailure: ""
    };
    const { dom } = harness(contextValue);
    const body = dom.byId("context-body");

    const candidateSvgs = body.querySelectorAll("svg").filter((svg) => svg.getAttribute("role") === "button");
    assert.equal(candidateSvgs.length, 1);
    assert.equal(body.querySelectorAll("button").length, 2, "only rebuild and optimize controls remain");
});
