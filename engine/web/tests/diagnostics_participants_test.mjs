//
// diagnostics_participants_test.mjs — focused coverage for the engine
// diagnostics widget's participant presentation (Mission 11.8 completion).
//
// The real diagnostics.js script is loaded in the DOM shim; these tests verify
// that connected participants, their registered namespaces and their workspace
// associations are exposed from the record's participants section, and that
// absence states absence: an engine-wide participant states no workspace and
// no project, empty namespaces state none, and no participants states no
// participants section. Nothing is invented.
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

function loadDiagnostics(dom)
{
    const context = vm.createContext({
        document: dom.document,
        window: dom.window
    });
    vm.runInContext(readFileSync(path.join(widgetDirectory, "diagnostics.js"), "utf8"), context, { filename: "diagnostics.js" });
    vm.runInContext("globalThis.loaded = { initDiagnostics };", context);
    return context.loaded;
}

function harness(record)
{
    const dom = createDom();
    dom.panel("diagnostics-body");
    const app = {
        state: { diagnostics: record },
        client: { onStream: () => {} },
        invoke: async () => ({}),
        requestRender: () => {}
    };
    const { initDiagnostics } = loadDiagnostics(dom);
    app.widgets = {};
    app.widgets.diagnostics = initDiagnostics(app);
    app.widgets.diagnostics.mount();
    app.widgets.diagnostics.refresh();
    return dom;
}

const baseRecord = () => ({
    counts: { registered: 1, active: 1, retired: 0 },
    sequence: 1,
    instances: [],
    transitions: []
});

test("connected participants are exposed with identity, namespaces and workspace association", () =>
{
    const record = baseRecord();
    record.participants = [
        {
            participant: "moriarty-extension-4242-1",
            type: "remote-participant",
            workspaceRoot: "/home/stark/source/moriarty-two",
            projectId: "project-abc123",
            scopeState: "project-bound",
            connectionState: "connected",
            namespaces: ["bash", "git"],
            operations: ["bash.run", "bash.status", "git.status"]
        }
    ];

    const dom = harness(record);
    const text = dom.byId("diagnostics-body").textContent;

    assert.ok(text.includes("Connected participants:"), "the participants section is presented");
    assert.ok(text.includes("moriarty-extension-4242-1"), "the participant identity is presented");
    assert.ok(text.includes("remote-participant"), "the participant type is presented");
    assert.ok(text.includes("workspace: /home/stark/source/moriarty-two"), "the declared workspace is presented");
    assert.ok(text.includes("project: project-abc123"), "the associated project is presented");
    assert.ok(text.includes("project-bound"), "the scope state is presented");
    assert.ok(text.includes("bash, git"), "the registered namespaces are presented");
    assert.ok(text.includes("operations: 3"), "the registered operation count is presented");
});

test("absence states absence: an engine-wide participant states no workspace and no project", () =>
{
    const record = baseRecord();
    record.participants = [
        {
            participant: "moriarty-native-engine",
            type: "native-engine",
            workspaceRoot: "",
            projectId: "",
            scopeState: "engine-wide",
            connectionState: "connected",
            namespaces: ["filesystem"],
            operations: ["filesystem.read"]
        }
    ];

    const dom = harness(record);
    const text = dom.byId("diagnostics-body").textContent;

    assert.ok(text.includes("engine-wide"), "the undeclared workspace is stated as engine-wide, never invented");
    assert.ok(!text.includes("workspace: /"), "no workspace path is invented for an undeclared participant");
    assert.ok(!text.includes("project:"), "no project association is invented");
    assert.ok(text.includes("filesystem"), "the registered namespace is presented");
});

test("empty namespaces state none, not an invented inventory", () =>
{
    const record = baseRecord();
    record.participants = [
        {
            participant: "moriarty-extension-9-1",
            type: "remote-participant",
            workspaceRoot: "/tmp/ws",
            projectId: "",
            scopeState: "workspace-unregistered",
            connectionState: "connected",
            namespaces: [],
            operations: []
        }
    ];

    const dom = harness(record);
    const text = dom.byId("diagnostics-body").textContent;

    assert.ok(text.includes("namespaces: (none)"), "empty namespaces state none");
    assert.ok(text.includes("operations: 0"), "the operation count is stated as zero");
    assert.ok(!text.includes("project:"), "an unregistered workspace states no project");
});

test("no participants states no participants section", () =>
{
    const dom = harness(baseRecord());
    const text = dom.byId("diagnostics-body").textContent;

    assert.ok(!text.includes("Connected participants:"), "an absent participants section is not fabricated");
});