//
// loading_overlay_test.mjs — the reusable widget loading overlay (Mission 12).
//
// The overlay is confined to its widget, distinguishes loading, empty,
// unavailable and failed states, states determinate progress only from reported
// information, and presents indeterminate progress when no total is reported.
// A failed or unsettled protocol request is never concealed.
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

function loadOverlay(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "loading-overlay.js"), "utf8"), context,
                    { filename: "loading-overlay.js" });

    vm.runInContext("globalThis.loaded = { initLoadingOverlay };", context);

    return context.loaded;
}

function createOverlay()
{
    const dom = createDom();
    const container = dom.panel("widget-body");
    const loaded = loadOverlay(dom);

    const overlay = loaded.initLoadingOverlay(container);

    // The overlay element is created when the first state is rendered, so it is
    // queried after a state change rather than at construction.
    const element = () => container.querySelector(".loading-overlay");

    return { overlay, container, element };
}

test("the overlay is confined to the widget's own container", () =>
{
    const { overlay, container, element } = createOverlay();

    overlay.begin("Loading conversation history", null);

    assert.equal(container.querySelectorAll(".loading-overlay").length, 1);
    assert.ok(element() !== null);
    assert.equal(overlay.currentState(), "loading");
});

test("determinate progress states the reported received count against the reported total", () =>
{
    const { overlay, element } = createOverlay();

    overlay.begin("Loading conversation history", 3678);
    overlay.progress(2207, 3678);

    assert.match(element().textContent, /Loading conversation history/);
    assert.match(element().textContent, /2,207 of 3,678 records/);
    assert.match(element().textContent, /60%/);
    assert.match(element().className, /state-loading/);
    assert.doesNotMatch(element().className, /indeterminate/);
});

test("indeterminate progress is presented when no total is reported", () =>
{
    const { overlay, element } = createOverlay();

    overlay.begin("Loading conversation history", null);
    overlay.progress(1200, null);

    assert.match(element().textContent, /total not reported/);
    assert.match(element().className, /indeterminate/);
    assert.doesNotMatch(element().textContent, /%/);
});

test("an empty result is presented as emptiness, never as a failure", () =>
{
    const { overlay, element } = createOverlay();

    overlay.begin("Loading conversation history", 0);
    overlay.complete(true);

    assert.equal(overlay.currentState(), "empty");
    assert.match(element().textContent, /is empty/);
    assert.doesNotMatch(element().className, /state-failed/);
});

test("a failed retrieval is presented explicitly and never concealed", () =>
{
    const { overlay, element } = createOverlay();

    overlay.begin("Loading conversation history", null);
    overlay.fail("the history window did not settle");

    assert.equal(overlay.currentState(), "failed");
    assert.match(element().className, /state-failed/);
    assert.match(element().textContent, /Loading failed: the history window did not settle/);
});

test("the unavailable state states the reported absence", () =>
{
    const { overlay, element } = createOverlay();

    overlay.unavailable("the session is no longer available");

    assert.equal(overlay.currentState(), "unavailable");
    assert.match(element().textContent, /the session is no longer available/);
});