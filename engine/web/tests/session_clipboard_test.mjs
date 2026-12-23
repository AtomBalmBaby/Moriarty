//
// session_clipboard_test.mjs — focused regression coverage for the Sessions
// widget clipboard controls.
//
// The controls are compact: one clipboard icon per session item with a small
// action menu offering "Copy latest response" and "Copy transcript". Retrieval
// goes through the existing bounded session.history windows, so a large
// historical session is copied without rendering its transcript and without
// any dependency on the WAS scroll position or the conversation widget's
// rendering state. The controls act on the session identity of the item they
// were issued from, never on the currently selected session. Inference
// settlement records, empty assistant responses and tool-call metadata are not
// assistant response content. Clipboard and retrieval failures are reported
// explicitly; a successful copy is confirmed briefly.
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

function loadSessions(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "sessions.js"), "utf8"), context, { filename: "sessions.js" });

    vm.runInContext("globalThis.loaded = { initSessions };", context);

    return context.loaded;
}

// Let every pending microtask settle so an issued copy action has completed.
async function settle(rounds = 12)
{
    for (let index = 0; index < rounds; index++)
        await new Promise((resolve) => setImmediate(resolve));
}

// One scripted committed history. The responder answers the existing bounded
// history contract: kind filtering, offset/limit windows, chronological
// order, the reported total and the completion fact.
function historyResponder(records)
{
    return (args) =>
    {
        const kind = typeof args.kind === "string" && args.kind !== "" ? args.kind : null;
        const filtered = kind !== null ? records.filter((record) => record.kind === kind) : records;
        const offset = Number(args.offset) || 0;
        const limit = Number(args.limit) > 0 ? Number(args.limit) : filtered.length;
        const window = filtered.slice(offset, offset + limit);

        return {
            content: {
                records: window,
                count: window.length,
                offset,
                nextOffset: offset + window.length,
                windowCount: window.length,
                complete: offset + limit >= filtered.length,
                stalled: false,
                total: filtered.length
            }
        };
    };
}

function createHarness(options)
{
    const dom = createDom();
    dom.panel("sessions-body");

    // The element surface the widget uses beyond the minimum shim: the
    // fallback copy path selects a textarea, and the harness supplies the
    // clipboard, timer and command surfaces it observes.
    const originalCreate = dom.document.createElement;
    dom.document.createElement = (tagName) =>
    {
        const element = originalCreate(tagName);
        if (typeof element.select !== "function")
            element.select = () => {};
        return element;
    };

    const clipboardWrites = [];
    const execCommands = [];
    const timers = [];
    const notices = [];

    dom.document.execCommand = (command) =>
    {
        execCommands.push(command);
        return options.execCommandResult !== false;
    };

    if (options.navigator !== "missing")
        dom.window.navigator = {
            clipboard: {
                writeText: async (text) =>
                {
                    if (options.clipboardRejects === true)
                        throw new Error("the clipboard was denied by the browser");
                    clipboardWrites.push(text);
                }
            }
        };
    else
        dom.window.navigator = {};

    dom.window.setTimeout = (callback) =>
    {
        timers.push(callback);
        return timers.length;
    };

    const loaded = loadSessions(dom);
    const calls = [];

    let widget = null;

    const app = {
        state: {
            sessions: options.sessions,
            projects: [],
            selectedSession: options.selectedSession ?? ""
        },
        widgets: {},
        requestRender(name)
        {
            if (name === "sessions" && widget !== null)
                widget.refresh();
        },
        notice(message)
        {
            notices.push(message);
        },
        invoke: async (operation, args) =>
        {
            calls.push({ operation, args });

            if (operation === "session.list")
                return { content: { sessions: app.state.sessions } };

            if (operation === "session.history")
                return options.historyResponder(args);

            throw new Error("unexpected operation: " + operation);
        }
    };

    widget = loaded.initSessions(app);
    widget.mount();

    return { dom, widget, app, calls, clipboardWrites, execCommands, timers, notices };
}

// The item as it stands in the rendered list. A render supersedes the previous
// item element, so every interaction re-fetches the current one.
function findItem(body, sessionId)
{
    const items = body.querySelectorAll(".list-item");

    for (const item of items)
        if (item.dataset.sessionId === sessionId)
            return item;

    return null;
}

function clickClipboard(body, sessionId)
{
    const item = findItem(body, sessionId);
    assert.ok(item !== null, "the session item is rendered");

    const buttons = item.querySelectorAll(".clipboard-button");
    assert.ok(buttons.length > 0, "the clipboard control is rendered for the session item");
    buttons[0].dispatch("click", {});
}

function clickAction(body, sessionId, label)
{
    const item = findItem(body, sessionId);
    assert.ok(item !== null, "the session item is rendered");

    const actions = item.querySelectorAll(".clipboard-action");
    const action = actions.find((candidate) => candidate.textContent === label);

    assert.ok(action !== undefined, "the action menu offers: " + label);
    action.dispatch("click", {});
}

const baseRecords = [
    { seq: 1, kind: "user_message", role: "user", content: "hello", payload: "{}" },
    { seq: 2, kind: "assistant_response", role: "assistant", content: "first response", payload: "{}" },
    { seq: 3, kind: "event", role: "", content: "", payload: "{\"succeeded\":true}" },
    { seq: 4, kind: "assistant_response", role: "assistant", content: "", payload: "{}" },
    { seq: 5, kind: "assistant_response", role: "assistant", content: "final response", payload: "{}" }
];

test("clipboard copies the latest non-empty assistant response with its complete original content", async () =>
{
    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "2026-12-22T21:00:00Z" }],
        // The currently selected session is a different one: the control must
        // never copy another session's records.
        selectedSession: "other-session",
        historyResponder: historyResponder(baseRecords)
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();

    clickAction(body, "session-a", "Copy latest response");
    await settle();

    assert.equal(harness.clipboardWrites.length, 1, "exactly one clipboard write occurred");

    // The most recent committed assistant response, exactly as committed. The
    // empty response at the end and the inference settlement record are not
    // assistant response content.
    assert.equal(harness.clipboardWrites[0], "final response");

    // Retrieval used the item's session identity and the committed record kind.
    const historyCalls = harness.calls.filter((call) => call.operation === "session.history");
    assert.ok(historyCalls.every((call) => call.args.sessionId === "session-a"),
        "retrieval never targets another session");
    assert.ok(historyCalls.every((call) => call.args.kind === "assistant_response"),
        "retrieval filters by the committed assistant response kind");

    // Brief visual confirmation of the successful copy.
    const confirmed = findItem(body, "session-a");
    assert.equal(confirmed.querySelectorAll(".copy-confirmation").length, 1,
        "the successful copy is confirmed briefly");
});

test("the latest-response scan skips empty responses and locates the last non-empty one", async () =>
{
    // Every committed assistant response after the first is empty: the scan
    // walks back through the bounded windows and locates the last non-empty one.
    const records = [
        { seq: 1, kind: "assistant_response", role: "assistant", content: "oldest non-empty", payload: "{}" },
        { seq: 2, kind: "assistant_response", role: "assistant", content: "", payload: "{}" },
        { seq: 3, kind: "assistant_response", role: "assistant", content: "", payload: "{}" },
        { seq: 4, kind: "assistant_response", role: "assistant", content: "", payload: "{}" }
    ];

    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder(records)
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy latest response");
    await settle();

    assert.equal(harness.clipboardWrites.length, 1);
    assert.equal(harness.clipboardWrites[0], "oldest non-empty",
        "empty assistant responses are skipped, not mistaken for content");
});

test("a session with no committed assistant response reports the absence explicitly", async () =>
{
    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder([
            { seq: 1, kind: "user_message", role: "user", content: "hello", payload: "{}" },
            { seq: 2, kind: "event", role: "", content: "", payload: "{\"succeeded\":true}" }
        ])
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy latest response");
    await settle();

    assert.equal(harness.clipboardWrites.length, 0, "nothing is copied when no response is committed");

    const errors = findItem(body, "session-a").querySelectorAll(".error-text");
    assert.equal(errors.length, 1, "the absence is reported explicitly");
    assert.ok(errors[0].textContent.includes("no committed assistant response"),
        "the reported failure names the actual absence");
});

test("the transcript copy retrieves the complete committed conversation through bounded windows", async () =>
{
    // A large historical session: 450 committed records across bounded windows.
    const records = [];

    for (let seq = 1; seq <= 450; seq++)
    {
        if (seq % 10 === 1)
            records.push({ seq, kind: "user_message", role: "user", content: "direction " + seq, payload: "{}" });
        else if (seq % 10 === 3)
            records.push({
                seq,
                kind: "tool_invocation",
                role: "assistant",
                content: "filesystem_read",
                payload: "{\"operation\":\"filesystem.read\",\"arguments\":{\"path\":\"note-" + seq + ".txt\"}}"
            });
        else if (seq % 10 === 5)
            records.push({
                seq,
                kind: "tool_result",
                role: "tool",
                content: "file content " + seq,
                payload: "{\"status\":\"succeeded\",\"data\":null}"
            });
        else
            records.push({ seq, kind: "assistant_response", role: "assistant", content: "response " + seq, payload: "{}" });
    }

    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder(records)
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy transcript");
    await settle();

    assert.equal(harness.clipboardWrites.length, 1, "exactly one clipboard write occurred");

    const transcript = harness.clipboardWrites[0];
    const lines = transcript.split("\n");

    assert.equal(lines.length, 450, "every committed record is retrieved; none is discarded");

    // Meaningful record identification and readable formatting.
    assert.ok(lines[0].startsWith("#1 · user_message (user)"),
        "the transcript identifies records by committed sequence, kind and role");
    assert.ok(lines[0].includes("direction 1"), "original content is preserved");

    const invocationLine = lines.find((line) => line.includes("tool_invocation"));
    assert.ok(invocationLine !== undefined, "tool invocations appear in the transcript");
    assert.ok(invocationLine.includes("filesystem.read"), "the committed operation is identified");
    assert.ok(invocationLine.includes("note-3.txt"), "the committed arguments are preserved");

    const resultLine = lines.find((line) => line.includes("tool_result"));
    assert.ok(resultLine !== undefined, "tool results appear in the transcript");
    assert.ok(resultLine.includes("[succeeded]"), "the truthful result status is identified");

    // Chronological order: the sequence positions ascend to the newest record.
    assert.ok(lines[449].startsWith("#450"), "the transcript ends at the newest committed record");

    // Bounded retrieval: the transcript was paged through successive windows,
    // never retrieved as one unbounded window and never rendered into the widget.
    const historyCalls = harness.calls.filter((call) => call.operation === "session.history");
        assert.ok(historyCalls.length >= 2, "large histories are retrieved through successive bounded windows");
    assert.ok(historyCalls.every((call) => call.args.sessionId === "session-a"),
        "the transcript never targets another session");
});

test("clipboard and retrieval failures are reported explicitly", async () =>
{
    // The async clipboard is denied and the synchronous fallback refuses.
    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder(baseRecords),
        clipboardRejects: true,
        execCommandResult: false
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy latest response");
    await settle();

    assert.equal(harness.clipboardWrites.length, 0);

    const failed = findItem(body, "session-a");
    const errors = failed.querySelectorAll(".error-text");
    assert.equal(errors.length, 1, "the clipboard failure is reported explicitly");
    assert.ok(errors[0].textContent.includes("clipboard copy failed"),
        "the reported failure names the clipboard");
    assert.ok(errors[0].textContent.includes("the clipboard was denied by the browser"),
        "the reported failure carries the reason the clipboard actually gave, not a generic message");
    assert.equal(failed.querySelectorAll(".copy-confirmation").length, 0,
        "no confirmation is shown for a failed copy");

    // A retrieval failure is reported with its real reason.
    const failing = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: () =>
        {
            throw new Error("the history window could not be retrieved");
        }
    });

    await failing.widget.load();
    await settle();

    const failingBody = failing.dom.byId("sessions-body");

    clickClipboard(failingBody, "session-a");
    await settle();
    clickAction(failingBody, "session-a", "Copy transcript");
    await settle();

    const failingErrors = findItem(failingBody, "session-a").querySelectorAll(".error-text");
    assert.equal(failingErrors.length, 1, "the retrieval failure is reported explicitly");
    assert.ok(failingErrors[0].textContent.includes("could not be retrieved"),
        "the reported failure carries the real reason");
});

test("the synchronous fallback copies when the async clipboard API is unavailable", async () =>
{
    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder(baseRecords),
        navigator: "missing"
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy transcript");
    await settle();

    assert.ok(harness.execCommands.includes("copy"), "the synchronous copy command was issued");
    assert.equal(findItem(body, "session-a").querySelectorAll(".copy-confirmation").length, 1,
        "the successful fallback copy is confirmed");
});

test("the action menu belongs to the clicked item and closes on toggle", async () =>
{
    const harness = createHarness({
        sessions: [
            { id: "session-a", title: "Session A", updatedAt: "" },
            { id: "session-b", title: "Session B", updatedAt: "" }
        ],
        historyResponder: historyResponder(baseRecords)
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();

    // The clipboard control sits at the top of the session item.
    assert.equal(findItem(body, "session-a").children[0].className, "clipboard-button",
        "the clipboard control is the item's first child");
    assert.equal(findItem(body, "session-a").querySelectorAll(".clipboard-menu").length, 1,
        "the menu opens on the clicked item");
    assert.equal(findItem(body, "session-b").querySelectorAll(".clipboard-menu").length, 0,
        "another item's menu stays closed");

    // Toggling the same control closes the menu.
    clickClipboard(body, "session-a");
    await settle();
    assert.equal(findItem(body, "session-a").querySelectorAll(".clipboard-menu").length, 0,
        "the menu closes on toggle");

    // Opening the other item's menu moves the open menu to that item.
    clickClipboard(body, "session-b");
    await settle();
    assert.equal(findItem(body, "session-b").querySelectorAll(".clipboard-menu").length, 1,
        "the menu follows the clicked item");
    assert.equal(findItem(body, "session-a").querySelectorAll(".clipboard-menu").length, 0,
        "the previous item's menu closes");
});

test("a clipboard failure without the asynchronous API reports the fallback's refusal", async () =>
{
    // The asynchronous clipboard API is unavailable and the synchronous fallback
    // refuses: the failure names what actually happened rather than a generic
    // message that hides the cause.
    const harness = createHarness({
        sessions: [{ id: "session-a", title: "Session A", updatedAt: "" }],
        historyResponder: historyResponder(baseRecords),
        navigator: "missing",
        execCommandResult: false
    });

    await harness.widget.load();
    await settle();

    const body = harness.dom.byId("sessions-body");

    clickClipboard(body, "session-a");
    await settle();
    clickAction(body, "session-a", "Copy transcript");
    await settle();

    const failed = findItem(body, "session-a");
    const errors = failed.querySelectorAll(".error-text");

    assert.equal(errors.length, 1, "the clipboard failure is reported");
    assert.ok(errors[0].textContent.includes("clipboard copy failed"),
        "the failure is reported");
    assert.ok(errors[0].textContent.includes("the clipboard copy was refused"),
        "the reported failure carries the fallback's refusal as its reason");
});