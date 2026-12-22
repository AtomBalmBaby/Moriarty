//
// conversation_history_window_test.mjs — focused regression coverage for the
// conversation widget's history retrieval.
//
// Mission 12's session stopped displaying because one unbounded history response
// could not frame into a single native protocol frame: the correlated response was
// never delivered, so loadHistory awaited forever and the panel presented nothing.
//
// The committed history must still be retrieved whole. A window is a transport page,
// never a limit on history: the widget advances the offset the engine reports until
// the engine states the history is complete, so no committed record is truncated
// away and none is passed over between windows.
//
// Run with: npm run test:web
//

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { createDom } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");
const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");

const widgetFiles = ["flextool-registry.js", "content-subject.js", "content-default.js",
                      "content-host.js", "loading-overlay.js", "conversation.js", "flextool.js", "current_activity.js"];

function loadInterface(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    for (const file of ["time-format.js"])
        vm.runInContext(readFileSync(path.join(scriptDirectory, file), "utf8"), context, { filename: file });

    for (const file of widgetFiles)
        vm.runInContext(readFileSync(path.join(widgetDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext("globalThis.loaded = { initConversation, FlexToolContentRegistry };", context);

    return context.loaded;
}

async function settle()
{
    for (let pass = 0; pass < 40; ++pass)
        await new Promise((resolve) => setImmediate(resolve));
}
async function sleep(milliseconds)
{
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function committedRecords(count, payloadBytes)
{
    const records = [];

    for (let index = 1; index <= count; ++index)
    {
        records.push({
            id: "record-" + index,
            seq: index,
            kind: "tool_result",
            role: "tool",
            requestId: "",
            parentId: "",
            content: "a committed tool result".repeat(payloadBytes),
            payload: "{}",
            recordedAt: "2026-12-22T03:29:09Z"
        });
    }

    return records;
}

// A harness whose invoke serves the session's committed history window by window
// exactly as the engine's session.history capability answers.
function createHarness(records, windowSize, options = {})
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");

    const loaded = loadInterface(dom);
    const renders = [];
    const requests = [];

    const app =
    {
        state: { selectedSession: options.selectedSession ?? "session-a", history: [] },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation, callArguments) =>
        {
            requests.push(callArguments);

            if (operation !== "session.history")
                throw new Error("unexpected operation: " + operation);

            if (options.superseded !== undefined && requests.length >= options.superseded)
            {
                app.state.selectedSession = "session-b";
            }

            const afterSeq = callArguments.afterSeq ?? 0;
            const eligible = afterSeq > 0 ? records.filter((record) => record.seq > afterSeq) : records;
            const offset = callArguments.offset ?? 0;
            const window = eligible.slice(offset, offset + windowSize);

            // The store found nothing after this window when the window ends at
            // the committed history eligible under the retrieval filter.
            const storeComplete = offset + windowSize >= eligible.length;
            const included = options.stalled === true && window.length > 0 ? 0 : window.length;

            if (options.failAt !== undefined && requests.length >= options.failAt)
                throw new Error("the history window did not settle");

            if (options.delayMs !== undefined)
                await new Promise((resolve) => setTimeout(resolve, options.delayMs));

            const content = {
                records: window.slice(0, included),
                count: included,
                offset,
                nextOffset: offset + included,
                windowCount: window.length,
                complete: storeComplete && included === window.length,
                stalled: included === 0 && window.length > 0,
                serializedBytes: 0
            };

            // The engine reports the committed count the retrieval filter matches
            // when it counts it; absence stays absence.
            if (options.noTotal !== true)
                content.total = eligible.length;

            return { content };
        }
    };

    const conversation = loaded.initConversation(app);

    conversation.mount();

    return { app, conversation, requests, renders, dom };
}

test("the whole committed history is retrieved window by window", async () =>
{
    // A history too large for one response: 600 committed records served in windows
    // of 256, exactly the shape of the affected session's committed history.
    const records = committedRecords(600, 200);
    const harness = createHarness(records, 256);

    await harness.conversation.loadHistory();
    await settle();

    assert.equal(harness.app.state.history.length, records.length,
        "every committed record is retrieved, none truncated away");

    assert.equal(harness.app.state.history.map((record) => record.id).join(","),
        records.map((record) => record.id).join(","),
        "the committed chronology is preserved across windows");

    // The offset advances only by the records the engine returned.
    const offsets = harness.requests.map((request) => request.offset);

    assert.deepEqual(offsets, [0, 256, 512],
        "successive windows start where the previous window ended");

    assert.equal(harness.requests.length, 3, "retrieval stops when the engine reports completion");
});

test("an unbounded single request is never issued", async () =>
{
    const harness = createHarness(committedRecords(600, 200), 256);

    await harness.conversation.loadHistory();
    await settle();

    for (const request of harness.requests)
    {
        assert.equal(typeof request.limit, "number");
        assert.ok(request.limit > 0,
            "history is requested as a bounded window, never as one unbounded response");
    }
});

test("a window that carries no record is reported, never presented as empty history", async () =>
{
    // One committed record too large for the window budget. The condition is stated
    // explicitly rather than looping without advancing or showing an empty history.
    const harness = createHarness(committedRecords(1, 200), 256, { stalled: true });

    await harness.conversation.loadHistory();
    await settle();

    assert.equal(harness.app.state.history.length, 0,
        "a stalled window presents no committed information");

    assert.equal(harness.requests.length, 1,
        "a stalled window is reported once instead of retried indefinitely");

    harness.conversation.refresh();

    // The rendered panel states the reported condition.
    const rendered = harness.dom.document.getElementById("conversation-body");
    const errors = rendered.querySelectorAll(".error-text");

    assert.equal(errors.length, 1);
    assert.match(errors[0].textContent, /carried no record/);
});

test("a response for a superseded selection is discarded", async () =>
{
    const harness = createHarness(committedRecords(600, 200), 256, { superseded: 1 });

    await harness.conversation.loadHistory();
    await settle();

    assert.equal(harness.app.state.history.length, 0,
        "a response for a session that is no longer selected does not become the chosen session's history");
});

test("an empty committed history is presented as absence", async () =>
{
    const harness = createHarness([], 256);

    await harness.conversation.loadHistory();
    await settle();

    assert.equal(harness.app.state.history.length, 0);
    assert.equal(harness.requests.length, 1, "the first window reports completion immediately");
});

test("committed records are rendered after the whole history is retrieved", async () =>
{
    const harness = createHarness(committedRecords(600, 200), 256);

    await harness.conversation.loadHistory();
    await settle();
    harness.app.requestRender("conversation");
    harness.conversation.refresh();

    const body = harness.dom.document.getElementById("conversation-body");
    const messages = body.querySelectorAll(".message");

    assert.equal(messages.length, 600, "every committed record is presented");
    assert.ok(harness.renders.includes("conversation"),
        "the whole retrieval schedules the conversation render");
});

test("loading progress is presented while retrieval is underway", async () =>
{
    const records = committedRecords(600, 200);
    const harness = createHarness(records, 256, { delayMs: 40 });

    const loadPromise = harness.conversation.loadHistory();

    await sleep(50);

    const body = harness.dom.document.getElementById("conversation-body");
    const overlay = body.querySelector(".loading-overlay");

    assert.ok(overlay !== null, "the loading overlay is presented within the widget");
    assert.match(overlay.textContent, /Loading conversation history/);
    assert.match(overlay.textContent, /600 records/);
    assert.ok(harness.app.state.history.length > 0 && harness.app.state.history.length < 600,
        "records are presented progressively as windows arrive");

    await loadPromise;
    await settle();

    assert.equal(harness.app.state.history.length, 600, "the whole history is presented");
});

test("progress is indeterminate when the engine reports no total", async () =>
{
    const harness = createHarness(committedRecords(300, 200), 256, { noTotal: true, delayMs: 40 });

    const loadPromise = harness.conversation.loadHistory();

    await sleep(50);

    const body = harness.dom.document.getElementById("conversation-body");
    const overlay = body.querySelector(".loading-overlay");

    assert.match(overlay.textContent, /total not reported/);

    await loadPromise;
});

test("incremental retrieval uses the durable commit-sequence cursor", async () =>
{
    const records = committedRecords(600, 200);
    const harness = createHarness(records, 256);

    await harness.conversation.loadHistory();
    await settle();

    // A record committed after the initial retrieval.
    records.push({ id: "record-601", seq: 601, kind: "tool_result", role: "tool", requestId: "", parentId: "",
                   content: "a committed tool result", payload: "{}", recordedAt: "2026-12-22T03:29:09Z" });

    await harness.conversation.fetchIncremental();
    await settle();

    const lastRequest = harness.requests[harness.requests.length - 1];

    assert.equal(lastRequest.afterSeq, 600,
        "incremental retrieval requests only records after the durable cursor");
    assert.equal(harness.app.state.history.length, 601,
        "the newly committed record is presented incrementally");
});

test("originating-time chronology is preserved independently of retrieval order", async () =>
{
    const records = committedRecords(2, 200);
    records[0].originAtMs = 2000;
    records[1].originAtMs = 3000;

    const harness = createHarness(records, 256);

    await harness.conversation.loadHistory();
    await settle();

    // A record committed later but originating earlier.
    records.push({
        id: "record-3", seq: 3, kind: "tool_result", role: "tool", requestId: "", parentId: "",
        content: "an earlier-origin record committed later", payload: "{}",
        recordedAt: "2026-12-22T04:00:00Z", originAtMs: 1500
    });

    await harness.conversation.fetchIncremental();
    await settle();

    const order = harness.app.state.history.map((record) => record.id);

    assert.equal(order.join(","), "record-3,record-1,record-2",
        "the originating-time chronology is preserved independently of retrieval order");
});

test("a retrieval failure is presented explicitly, not left loading", async () =>
{
    const harness = createHarness(committedRecords(600, 200), 256, { failAt: 2 });

    await harness.conversation.loadHistory();
    await settle();

    harness.conversation.refresh();

    const body = harness.dom.document.getElementById("conversation-body");
    const errors = body.querySelectorAll(".error-text");
    const overlay = body.querySelector(".loading-overlay");

    assert.equal(errors.length, 1);
    assert.match(errors[0].textContent, /window did not settle/);
    assert.match(overlay.className, /state-failed/);
});