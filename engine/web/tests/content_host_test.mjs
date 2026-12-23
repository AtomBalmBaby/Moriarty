//
// content_host_test.mjs — focused regression coverage for the shared content
// hosting interface.
//
// NOW and FlexTool must use the same registry and the same hosting interface, and
// one widget implementation must serve evolving and committed information alike.
// These checks drive the real widget scripts through the DOM shim: subject
// normalization, resolution across both provenances, per-host instance ownership,
// and each host's own selection responsibility.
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
// The shared presentation boundary, loaded exactly as the page loads it.
const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");

const widgetFiles =
[
    "flextool-registry.js",
    "content-subject.js",
    "prefill-progress.js",
    "content-default.js",
    "content-host.js",
    "flextool.js",
    "current_activity.js"
];

function loadInterface(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(scriptDirectory, "time-format.js"), "utf8"), context,
                    { filename: "time-format.js" });

    for (const file of widgetFiles)
        vm.runInContext(readFileSync(path.join(widgetDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext(
        "globalThis.loaded = { FlexToolContentRegistry, ContentDefaultWidgetSpecification, PrefillProgressWidgetSpecification, subjectFromRecord, subjectFromActivity, initFlexTool, initCurrentActivity };",
        context);

    return context.loaded;
}

// An evolving NOW request as session.now reports it. The tool call has no
// reported result, so it is the call in progress.
function evolvingRequest(requestId, overrides = {})
{
    return {
        requestId,
        provider: "openai",
        model: "gpt-4o",
        thinking: "reasoning about the mission",
        content: "",
        queued: false,
        submitted: true,
        terminal: false,
        outcome: "",
        errorCode: "",
        errorMessage: "",
        errorExecuted: false,
        prefillReported: false,
        toolCalls:
        [
            { index: 0, callId: "call-1", functionName: "bash", arguments: "{\"command\":\"ls\"}", argumentsParsed: true, complete: true }
        ],
        ...overrides
    };
}

function createHarness(snapshot, nowFailure = "")
{
    const dom = createDom();
    dom.panel("flextool-body");
    dom.panel("current-activity-body");

    const loaded = loadInterface(dom);
    const renders = [];

    const app =
    {
        state: { selectedSession: "session-a", history: [] },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation) =>
        {
            if (operation === "session.now")
            {
                if (nowFailure !== "")
                    throw new Error(nowFailure);

                return { content: snapshot };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.flextool = loaded.initFlexTool(app);
    app.widgets.current_activity = loaded.initCurrentActivity(app);
    app.widgets.flextool.mount();
    app.widgets.current_activity.mount();

    return { dom, loaded, app, renders };
}

function hostBody(dom, panelId)
{
    return dom.byId(panelId).querySelector(".content-host-body");
}

function subjectText(dom, panelId)
{
    const text = hostBody(dom, panelId).querySelector(".content-subject-text");
    return text === null ? null : text.textContent;
}

function subjectPayload(dom, panelId)
{
    const payload = hostBody(dom, panelId).querySelector(".content-subject-payload");
    return payload === null ? null : payload.textContent;
}

function hostLabel(dom, panelId)
{
    return dom.byId(panelId).querySelector(".content-host-label").textContent;
}

function idleNote(dom, panelId)
{
    return dom.byId(panelId).querySelector(".hint").textContent;
}

// ---------------------------------------------------------------------------

test("subjects normalize evolving and committed information into one shape", () =>
{
    const dom = createDom();
    const { subjectFromRecord, subjectFromActivity } = loadInterface(dom);

    const committed = subjectFromRecord({
        id: "rec-1",
        seq: 4,
        kind: "tool_invocation",
        role: "assistant",
        content: "bash",
        payload: JSON.stringify({ operation: "bash.execute", arguments: { command: "ls" } }),
        recordedAt: "2026-12-20T10:00:00Z"
    });

    assert.equal(committed.provenance, "was");
    assert.equal(committed.key, "rec-1");
    assert.equal(committed.operation, "bash.execute");
    assert.equal(committed.functionName, "bash");
    assert.equal(committed.text, "bash");
    assert.match(committed.payload, /bash\.execute/);

    const evolving = subjectFromActivity(evolvingRequest("req-1"), 1);

    assert.equal(evolving.provenance, "now");
    assert.equal(evolving.key, "req-1");
    // NOW reports no canonical operation identity, so none is invented.
    assert.equal(evolving.operation, "");
    assert.equal(evolving.functionName, "bash");
    assert.match(evolving.payload, /"phase": "running"/);
    assert.match(evolving.payload, /reasoning about the mission/);
    assert.match(evolving.payload, /call-1/);

    // A subject carries no raw source, so a widget cannot depend on one source's
    // record shape.
    assert.equal(committed.source, undefined);
    assert.equal(evolving.source, undefined);
});

test("one registered specialized widget serves evolving and committed information", async () =>
{
    const { dom, loaded, app } = createHarness({ requests: [evolvingRequest("req-1")] });

    let instances = 0;

    loaded.FlexToolContentRegistry.register({
        id: "bash-execution",
        title: "Bash execution",
        // The predicate reads the normalized subject, so this single
        // implementation claims the evolving call and its committed invocation.
        appliesTo: (subject) => subject.functionName === "bash",
        create: () =>
        {
            instances += 1;

            let mounted = null;

            return {
                id: "bash-execution",
                title: "Bash execution",
                mount(container)
                {
                    mounted = container;
                    container.replaceChildren();
                },
                update() {},
                dispose()
                {
                    if (mounted !== null)
                        mounted.replaceChildren();
                }
            };
        }
    });

    // NOW presents its evolving activity through the specialized widget.
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(app.widgets.current_activity.currentState(), "PRESENTING");
    assert.equal(app.widgets.current_activity.contentWidgetId(), "bash-execution");
    assert.equal(instances, 1);

    // FlexTool presents the committed invocation of the same function through the
    // same registered widget — no historical twin of it exists.
    app.state.history =
    [
        {
            id: "rec-1",
            seq: 1,
            kind: "tool_invocation",
            role: "assistant",
            content: "bash",
            payload: JSON.stringify({ operation: "bash.execute", functionName: "bash", arguments: { command: "ls" } }),
            recordedAt: ""
        }
    ];

    app.widgets.flextool.select("rec-1");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");
    assert.equal(app.widgets.flextool.contentWidgetId(), "bash-execution");
    assert.equal(instances, 2, "each host owns its own instance of the same widget");

    assert.match(hostLabel(dom, "current-activity-body"), /Bash execution/);
    assert.match(hostLabel(dom, "flextool-body"), /Bash execution/);
});

test("each host owns its instance and retirement is independent", () =>
{
    const { dom, app } = createHarness({ requests: [evolvingRequest("req-1")] });

    app.widgets.current_activity.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.current_activity.currentState(), "IDLE");
    assert.equal(app.widgets.flextool.currentState(), "IDLE");

    app.state.history =
    [
        { id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission request", payload: "{}", recordedAt: "" }
    ];

    app.widgets.flextool.select("rec-1");
    app.widgets.flextool.refresh();

    const flextoolNodes = [...hostBody(dom, "flextool-body").children];
    assert.ok(flextoolNodes.length > 0);
    assert.equal(subjectText(dom, "flextool-body"), "mission request");

    // NOW's evolving information is retired without touching FlexTool's instance.
    app.widgets.current_activity.refresh();

    assert.equal(app.widgets.current_activity.currentState(), "IDLE");
    assert.equal(hostBody(dom, "current-activity-body").children.length, 0);
    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");
    assert.deepEqual([...hostBody(dom, "flextool-body").children], flextoolNodes);

    // An unrelated FlexTool refresh keeps its own instance.
    app.widgets.flextool.refresh();
    assert.equal(subjectText(dom, "flextool-body"), "mission request");
});

test("NOW selects the current activity and reports what it does not present", async () =>
{
    const settled = evolvingRequest("req-old", { terminal: true, outcome: "completed", submitted: true });
    const running = evolvingRequest("req-new", { content: "partial response" });

    const { dom, app } = createHarness({ requests: [settled, running] });

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    // The request still in progress is the current activity.
    assert.equal(app.widgets.current_activity.currentState(), "PRESENTING");
    assert.equal(app.widgets.current_activity.presentedKey(), "req-new");
    assert.match(hostLabel(dom, "current-activity-body"), /Complete contents/);
    assert.match(dom.byId("current-activity-body").querySelector(".content-subject-head").textContent, /running/);
    // The tracked request that is not presented is stated, not hidden.
    assert.match(dom.byId("current-activity-body").querySelector(".content-subject-head").textContent, /2 tracked requests/);
    assert.equal(subjectText(dom, "current-activity-body"), "partial response");

    // When every tracked request has settled, the last one is the current one.
    const settledOnly = createHarness({ requests: [settled] });
    await settledOnly.app.widgets.current_activity.loadNow();
    settledOnly.app.widgets.current_activity.refresh();

    assert.equal(settledOnly.app.widgets.current_activity.currentState(), "PRESENTING");
    assert.equal(settledOnly.app.widgets.current_activity.presentedKey(), "req-old");

    // No activity at all stays absence.
    const empty = createHarness({ requests: [] });
    await empty.app.widgets.current_activity.loadNow();
    empty.app.widgets.current_activity.refresh();

    assert.equal(empty.app.widgets.current_activity.currentState(), "IDLE");
    assert.equal(empty.app.widgets.current_activity.contentWidgetId(), "");
    assert.equal(idleNote(empty.dom, "current-activity-body"), "No unsettled activity.");

    // A failed read is reported, and nothing is presented as if it were activity.
    const failed = createHarness({ requests: [running] }, "NOW observation is not established");
    await failed.app.widgets.current_activity.loadNow();
    failed.app.widgets.current_activity.refresh();

    assert.equal(failed.app.widgets.current_activity.currentState(), "IDLE");
    assert.equal(idleNote(failed.dom, "current-activity-body"), "NOW observation is not established");
});

test("NOW and FlexTool keep their own responsibilities", async () =>
{
    const { dom, app } = createHarness({ requests: [evolvingRequest("req-1")] });

    app.state.history =
    [
        { id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission request", payload: "{}", recordedAt: "" }
    ];

    app.widgets.flextool.select("rec-1");
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();
    app.widgets.flextool.refresh();

    // FlexTool presents the operator-selected record; NOW presents its own
    // evolving activity, and neither influences the other's presentation.
    assert.equal(app.widgets.flextool.presentedKey(), "rec-1");
    assert.equal(app.widgets.current_activity.presentedKey(), "req-1");
    assert.equal(subjectText(dom, "flextool-body"), "mission request");
    assert.equal(subjectText(dom, "current-activity-body"), "");

    // Evolving information changing does not recreate or alter the pinned record.
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(app.widgets.flextool.presentedKey(), "rec-1");
    assert.equal(subjectText(dom, "flextool-body"), "mission request");
    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");

    // A session change resolves FlexTool's selection and leaves NOW's reading
    // untouched, because NOW reads authoritative state independently.
    app.state.selectedSession = "session-b";
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
    assert.equal(app.widgets.flextool.selectedRecordKey(), "");
    assert.equal(app.widgets.current_activity.presentedKey(), "req-1");
});

test("the normalized subject carries provider-reported prefill progress as data", () =>
{
    const dom = createDom();
    const { subjectFromActivity } = loadInterface(dom);

    const reported = subjectFromActivity(evolvingRequest("req-p", {
        prefillReported: true,
        prefillProcessed: 700,
        prefillCache: 400,
        prefillTotal: 1000,
        prefillTimeMs: 250
    }), 1);

    // The normalized prefill data carries exactly what the engine reported.
    assert.equal(reported.prefill.reported, true);
    assert.equal(reported.prefill.processed, 700);
    assert.equal(reported.prefill.cache, 400);
    assert.equal(reported.prefill.total, 1000);
    assert.equal(reported.prefill.timeMs, 250);
    assert.match(reported.payload, /"prefillTotal": 1000/);

    // Absence stays absence: a request without reported progress carries none.
    assert.equal(subjectFromActivity(evolvingRequest("req-u"), 1).prefill, null);
});

test("provider-reported prefill progress is presented as a functioning progress bar", async () =>
{
    // A request still in the prefill phase: prefill statistics are its only
    // reported progress, so no reasoning, response or tool generation fact is
    // reported yet. The specialized presentation claims it.
    const { dom, app } = createHarness({
        requests: [evolvingRequest("req-prefill", {
            thinking: "",
            toolCalls: [],
            prefillReported: true,
            prefillProcessed: 155573,
            prefillCache: 102325,
            prefillTotal: 200000,
            prefillTimeMs: 25000
        })]
    });

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    const body = hostBody(dom, "current-activity-body");

    // The specialized presentation resolves for the reported prefill subject.
    assert.equal(app.widgets.current_activity.contentWidgetId(), "prefill-progress");
    assert.match(hostLabel(dom, "current-activity-body"), /Prompt prefill/);

    const bar = body.querySelector(".prefill-progress");

    assert.ok(bar !== null, "the progress bar is rendered");
    assert.equal(bar.getAttribute("role"), "progressbar");
    assert.equal(bar.getAttribute("aria-valuemin"), "0");
    assert.equal(bar.getAttribute("aria-valuemax"), "100");

    // The percentage is exactly what the provider's counters support: cached
    // tokens are the reused prefix and are not re-processed.
    const expected = ((155573 - 102325) / (200000 - 102325)) * 100;

    assert.equal(bar.getAttribute("aria-valuenow"), String(Math.round(expected)));

    const fill = body.querySelector(".prefill-progress-fill");

    assert.ok(fill !== null);
    assert.equal(fill.style.width, expected + "%");

    const text = body.querySelector(".prefill-progress-text");

    assert.ok(text !== null);
    assert.match(text.textContent, /155,573 \/ 200,000/);
    assert.match(text.textContent, /cache 102,325/);
    assert.match(text.textContent, /2129\.9 t\/s/);
});

test("reported prefill progress without a usable total reports absence instead of a bar", async () =>
{
    // A request still in the prefill phase reporting progress without a usable
    // total; the bar reports absence rather than inventing a percentage.
    const { dom, app } = createHarness({
        requests: [evolvingRequest("req-no-total", {
            thinking: "",
            toolCalls: [],
            prefillReported: true,
            prefillProcessed: 500,
            prefillCache: 0,
            prefillTotal: 0,
            prefillTimeMs: 0
        })]
    });

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    const body = hostBody(dom, "current-activity-body");

    assert.equal(app.widgets.current_activity.contentWidgetId(), "prefill-progress");

    const bar = body.querySelector(".prefill-progress");

    assert.ok(bar !== null);
    assert.equal(bar.style.display, "none", "no bar is invented from counters that support no percentage");
    assert.equal(bar.getAttribute("aria-valuenow"), null);

    const note = body.querySelector(".hint");

    assert.ok(note !== null);
    assert.match(note.textContent, /without a usable total/);

    const text = body.querySelector(".prefill-progress-text");

    assert.match(text.textContent, /500/);
});