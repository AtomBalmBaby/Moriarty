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

// ---------------------------------------------------------------------------
// Mission 11.6, issue 1: the two circular donut charts.
// ---------------------------------------------------------------------------

// One established active and candidate projection, each accounting the same
// categories, so a category must keep one colour in both charts.
function establishedPair()
{
    const accounting = {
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
        effectiveAdmissionTokens: 898,
        countingIsEstimate: true,
        categoryBreakdown: [
            { category: "tool_definitions", tokens: 80, records: 3, percentage: 16 },
            { category: "user_messages", tokens: 420, records: 9, percentage: 84 }
        ]
    };

    return {
        active: { ...projection({ consumedEstimatedTokens: 500 }), accounting },
        candidate: { ...projection({ kind: "candidate", revision: 4, consumedEstimatedTokens: 400 }),
            accounting: { ...accounting, occupiedTokens: 400, categoryBreakdown: accounting.categoryBreakdown } },
        candidateStale: false,
        promotionCount: 1,
        rebuildCount: 2,
        lastConstructionFailure: ""
    };
}

function donuts(dom)
{
    return dom.byId("context-body").querySelectorAll(".context-donut");
}

test("two equal-sized circular donut charts are rendered for the active and the candidate context", () =>
{
    const { dom } = harness(establishedPair());
    const charts = donuts(dom);

    assert.equal(charts.length, 2, "both charts are rendered");
    assert.equal(charts[0].dataset.chart, "active");
    assert.equal(charts[1].dataset.chart, "candidate");

    const svgs = charts.map((chart) => chart.querySelector("svg"));

    assert.ok(svgs[0] !== null && svgs[1] !== null, "each chart carries its own circular chart");

    // Equal size: the same viewBox and the same physical ring radius in both.
    assert.equal(svgs[0].getAttribute("viewBox"), svgs[1].getAttribute("viewBox"));

    const ring = (svg) => svg.querySelectorAll("circle")[0];

    assert.equal(ring(svgs[0]).getAttribute("r"), ring(svgs[1]).getAttribute("r"),
        "the two rings are the same size");

    // Occupied tokens over the total capacity and the utilization percentage are
    // inside each centre.
    const centre = (svg) => svg.textContent;

    assert.ok(centre(svgs[0]).includes("500"));
    assert.ok(centre(svgs[0]).includes("/ 1,000"));
    assert.ok(centre(svgs[0]).includes("50.0%"));
    assert.ok(centre(svgs[1]).includes("40.0%"));
});

test("accounted categories are drawn as their own consistently coloured arcs", () =>
{
    const { dom } = harness(establishedPair());
    const svgs = donuts(dom).map((chart) => chart.querySelector("svg"));

    const colourOf = (svg, category) =>
        svg.querySelectorAll("circle")
            .find((circle) => (circle.querySelector("title")?.textContent ?? "")
                .startsWith(category + ":"))?.getAttribute("stroke") ?? null;

    const activeUser = colourOf(svgs[0], "user_messages");
    const candidateUser = colourOf(svgs[1], "user_messages");

    assert.ok(activeUser !== null, "the accounted category is drawn as an arc");
    assert.equal(activeUser, candidateUser, "a category keeps one colour in both charts");

    const activeTools = colourOf(svgs[0], "tool_definitions");

    assert.ok(activeTools !== null, "the second accounted category is drawn as an arc");
    assert.notEqual(activeTools, activeUser, "categories are not presented in one colour");

    // The arcs are proportional to the established physical capacity, so the
    // drawn length never exceeds the ring.
    const circumference = 2 * Math.PI * 68;
    const dashOf = (circle) => Number(circle.getAttribute("stroke-dasharray").split(" ")[0]);

    const userArc = svgs[0].querySelectorAll("circle")
        .find((circle) => (circle.querySelector("title")?.textContent ?? "")
            .startsWith("user_messages:"));

    assert.ok(dashOf(userArc) <= circumference, "an arc never extends past the ring");
    assert.ok(Math.abs(dashOf(userArc) - circumference * 420 / 1000) < 1e-6,
        "the arc length is proportional to the established capacity");
});

test("unused capacity is dark grey in both charts", () =>
{
    const { dom } = harness(establishedPair());
    const svgs = donuts(dom).map((chart) => chart.querySelector("svg"));

    for (const svg of svgs)
    {
        const ring = svg.querySelectorAll("circle")[0];

        assert.equal(ring.getAttribute("stroke"), "#303030",
            "the ring reads unused capacity in dark grey");
    }
});

test("without an established capacity absence is stated and no proportion is invented", () =>
{
    // Category accounting exists but no physical capacity was established: the
    // charts state the absence rather than drawing proportions from consumed
    // tokens plus headroom or from any invented capacity.
    const contextValue = {
        active: { ...projection({ consumedEstimatedTokens: 500, remainingHeadroom: 300, capacityTokens: null }),
            accounting: {
                capacityEstablished: false,
                capacityTokens: null,
                occupiedTokens: 500,
                contextTokens: 400,
                toolDefinitionTokens: 80,
                commonInstructionTokens: 20,
                toolDefinitionsReported: true,
                commonInstructionsReported: true,
                generationReserveTokens: 100,
                estimateMarginTokens: 50,
                remainingCapacityTokens: 0,
                effectiveAdmissionTokens: 0,
                countingIsEstimate: true,
                categoryBreakdown: [
                    { category: "user_messages", tokens: 420, records: 9, percentage: 84 }
                ]
            } },
        candidate: null,
        candidateStale: false,
        promotionCount: 0,
        rebuildCount: 0,
        lastConstructionFailure: ""
    };

    const { dom } = harness(contextValue);
    const body = dom.byId("context-body");
    const activeSvg = donuts(dom)[0].querySelector("svg");

    assert.ok(activeSvg.textContent.includes("not established"), "the absence is stated");

    // Only the dark grey ring is drawn: no occupied arc, no utilization figure.
    const categoryArcs = activeSvg.querySelectorAll("circle")
        .filter((circle) => circle.getAttribute("stroke") !== "#303030"
            && circle.getAttribute("stroke") !== "var(--panel-border)"
            && circle.getAttribute("stroke") !== "#ffb86c");

    assert.equal(categoryArcs.length, 0, "no proportion is drawn without a capacity");
    assert.ok(!activeSvg.textContent.includes("%"), "no utilization percentage is invented");

    // The accounting is still presented: the category counts are stated as reported.
    assert.ok(body.textContent.includes("user_messages: 420 tokens / 9 records / 84.0%"));
});

test("occupied tokens, the admission budget and physical capacity are stated separately", () =>
{
    const { dom } = harness(establishedPair());
    const quantities = dom.byId("context-body").querySelector(".context-quantities");

    assert.ok(quantities !== null, "the three quantities are stated");
    assert.ok(quantities.textContent.includes("occupied 500"));
    assert.ok(quantities.textContent.includes("admission budget 898"));
    assert.ok(quantities.textContent.includes("physical capacity 1,000"));
});

// The charts must be drawn in the SVG namespace: an ordinary HTML element named
// svg has no intrinsic size and paints nothing, which is exactly how the circular
// charts were absent while the category accounting was present.
test("the circular charts are drawn in the SVG namespace", () =>
{
    const { dom } = harness(establishedPair());
    const svgs = donuts(dom).map((chart) => chart.querySelector("svg"));

    for (const svg of svgs)
    {
        assert.ok(svg !== null, "the chart element is present");
        assert.equal(svg.namespace, "http://www.w3.org/2000/svg",
            "the chart is an element of the SVG namespace");
        assert.equal(svg.getAttribute("viewBox"), "0 0 220 220",
            "the chart declares its own drawing area");
    }

    // Both charts share one drawing area, so they stay equal-sized circles.
    assert.equal(svgs[0].getAttribute("viewBox"), svgs[1].getAttribute("viewBox"));
});
