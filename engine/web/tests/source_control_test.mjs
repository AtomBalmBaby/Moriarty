//
// source_control_test.mjs — focused regression coverage for the Source Control
// widget.
//
// The panel reads Git status for the selected session's project workspace: the
// invocation carries the selected session's identity, so the engine can resolve
// the originating session's authoritative project workspace. Without a selected
// session no invocation is issued. Invocation failures are reported explicitly
// with the reason the engine actually gave.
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

function loadWidget(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "source-control.js"), "utf8"), context,
        { filename: "source-control.js" });

    vm.runInContext("globalThis.loaded = { initSourceControl };", context);

    return context.loaded;
}

function createHarness(selectedSession, responder)
{
    const dom = createDom();
    dom.panel("source-control-body");

    const loaded = loadWidget(dom);
    const calls = [];

    const app = {
        state: { selectedSession },
        widgets: {},
        requestRender() {},
        invoke: async (operation, args) =>
        {
            calls.push({ operation, args });

            if (operation === "git.status")
                return responder(args);

            throw new Error("unexpected operation: " + operation);
        }
    };

    const widget = loaded.initSourceControl(app);
    widget.mount();

    return { dom, widget, app, calls };
}

const cleanStatus = {
    projectName: "demo",
    branch: "main",
    detachedHead: false,
    head: "abc1234",
    repositoryRoot: "/work/demo",
    worktreeRoot: "/work/demo",
    changedCount: 0,
    clean: true,
    staged: [],
    unstaged: []
};

test("the invocation carries the selected session's identity", async () =>
{
    const harness = createHarness("s-1", () => ({ content: cleanStatus }));

    await harness.widget.load();
    harness.widget.refresh();

    const statusCalls = harness.calls.filter((call) => call.operation === "git.status");

    assert.equal(statusCalls.length, 1, "exactly one git.status invocation is issued");
    assert.equal(statusCalls[0].args.sessionId, "s-1",
        "the invocation carries the selected session's identity so the engine resolves its project workspace");

    // The reported status is presented.
    const body = harness.dom.byId("source-control-body");

    assert.match(body.textContent, /demo/);
    assert.match(body.textContent, /main/);
    assert.match(body.textContent, /abc1234/);
    assert.match(body.textContent, /Clean working tree/);
});

test("without a selected session no invocation is issued", async () =>
{
    const harness = createHarness("", () => ({ content: cleanStatus }));

    await harness.widget.load();
    harness.widget.refresh();

    assert.equal(harness.calls.length, 0, "no operation is issued without a session");
    assert.match(harness.dom.byId("source-control-body").textContent, /select a session/);
});

test("the engine's refusal is reported with its actual reason", async () =>
{
    const harness = createHarness("s-1", () =>
    {
        throw new Error("git.status requires an originating session with a resolved project workspace");
    });

    await harness.widget.load();
    harness.widget.refresh();

    const body = harness.dom.byId("source-control-body");

    assert.match(body.textContent, /requires an originating session/);
    assert.ok(!body.textContent.includes("Clean working tree"),
        "a refusal is not presented as a clean tree");
});

test("an entry without a reported filename presents its path, never undefined", async () =>
{
    // The staged and unstaged entries carry path and status; an entry whose
    // filename is not reported presents its path exactly, never "undefined".
    const harness = createHarness("s-1", () => ({ content: {
        projectName: "demo",
        branch: "main",
        detachedHead: false,
        head: "abc1234",
        changedCount: 2,
        clean: false,
        staged: [{ path: "src/a.ts", status: "modified" }],
        unstaged: [{ path: "docs/b.md", status: "modified" }]
    } }));

    await harness.widget.load();
    harness.widget.refresh();

    const body = harness.dom.byId("source-control-body");

    assert.match(body.textContent, /modified · src\/a\.ts/);
    assert.match(body.textContent, /modified · docs\/b\.md/);
    assert.ok(!body.textContent.includes("undefined"),
        "absence is never presented as undefined");
});