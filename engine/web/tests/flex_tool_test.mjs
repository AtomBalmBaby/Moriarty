//
// flex_tool_test.mjs — focused regression coverage for the FlexTool host.
//
// These checks drive the real widget scripts through the DOM shim: registry
// resolution, the universal default representation, the pinned selection its
// lifecycle, and the preserved text selection inside history entries. The engine
// is not involved; WAS authority, inference and tool execution are untouched.
//
// Run with: node --test engine/web/tests
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");
// The shared presentation boundary is loaded exactly as the page loads it, before
// the widgets that present through it.
const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");

const widgetFiles = ["flextool-registry.js", "content-subject.js", "content-default.js", "content-host.js", "loading-overlay.js", "conversation.js", "flextool.js", "current_activity.js"];

// Load the real widget scripts in one shared script scope, exactly as the page
// loads them, and hand back the bindings they declare.
function loadInterface(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    for (const file of ["time-format.js"])
        vm.runInContext(readFileSync(path.join(scriptDirectory, file), "utf8"), context, { filename: file });

    for (const file of widgetFiles)
        vm.runInContext(readFileSync(path.join(widgetDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext(
        "globalThis.loaded = { FlexToolContentRegistry, ContentDefaultWidgetSpecification, createContentDefaultWidget, subjectFromRecord, subjectFromActivity, initConversation, initFlexTool, initCurrentActivity, formatEpochMillis, formatRecordTimestamp, timestampIsOrigin };",
        context);

    return context.loaded;
}

function createHarness(history = [], selectedSession = "session-a")
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");
    dom.panel("flextool-body");

    const loaded = loadInterface(dom);
    const renders = [];

    const app =
    {
        state: { selectedSession, history },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async () =>
        {
            throw new Error("this harness holds no engine authority");
        }
    };

    app.widgets.conversation = loaded.initConversation(app);
    app.widgets.flextool = loaded.initFlexTool(app);
    app.widgets.conversation.mount();
    app.widgets.flextool.mount();

    return { dom, loaded, app, renders };
}

function messageList(dom)
{
    return dom.byId("conversation-body").children[0];
}

function messageFor(dom, recordKey)
{
    return messageList(dom).children.find((message) => message.dataset.recordKey === recordKey) ?? null;
}

function flextoolHost(dom)
{
    return dom.byId("flextool-body").querySelector(".content-host-body");
}

function hostedNodes(dom)
{
    return [...flextoolHost(dom).children];
}

// ---------------------------------------------------------------------------

test("the registry resolves a canonical operation identity and falls back universally", () =>
{
    const dom = createDom();
    const { FlexToolContentRegistry, subjectFromRecord } = loadInterface(dom);

    const bashExecution =
    {
        id: "bash-execution",
        title: "Bash execution",
        appliesTo: (subject) => FlexToolContentRegistry.resolutionIdentity(subject) === "bash.execute",
        create: () => ({ id: "bash-execution", title: "Bash execution", mount() {}, update() {}, dispose() {} })
    };

    FlexToolContentRegistry.register(bashExecution);
    FlexToolContentRegistry.registerFallback({
        id: "content-default",
        title: "Complete record contents",
        appliesTo: () => true,
        create: () => ({ id: "content-default", title: "Complete record contents", mount() {}, update() {}, dispose() {} })
    });

    const invocation = {
        id: "rec-1",
        seq: 1,
        kind: "tool_invocation",
        payload: JSON.stringify({ operation: "bash.execute", arguments: { command: "ls" } })
    };

    // Resolution happens over the normalized subject, not the raw record.
    const invocationSubject = subjectFromRecord(invocation);

    const resolved = FlexToolContentRegistry.resolve(invocationSubject);
    assert.equal(resolved.specification.id, "bash-execution");
    assert.equal(resolved.specialized, true);
    assert.equal(FlexToolContentRegistry.resolutionIdentity(invocationSubject), "bash.execute");

    // A record whose payload names no operation resolves under its kind.
    const userMessage = { id: "rec-2", seq: 2, kind: "user_message", content: "hello", payload: "{}" };
    const fallback = FlexToolContentRegistry.resolve(subjectFromRecord(userMessage));
    assert.equal(fallback.specification.id, "content-default");
    assert.equal(fallback.specialized, false);
    assert.equal(FlexToolContentRegistry.resolutionIdentity(subjectFromRecord(userMessage)), "user_message");

    // An unparsable payload is not an operation identity; nothing is invented.
    assert.equal(FlexToolContentRegistry.resolutionIdentity(subjectFromRecord({ kind: "event", payload: "not json" })), "event");

    assert.equal(FlexToolContentRegistry.registeredIds().length, 1);
    assert.equal(FlexToolContentRegistry.registeredIds()[0], "bash-execution");
    assert.equal(FlexToolContentRegistry.recordIdentity(invocation), "rec-1");
    assert.equal(FlexToolContentRegistry.recordIdentity({ seq: 7 }), "record:7");
});

test("the default widget presents complete contents for every record kind", () =>
{
    const dom = createDom();
    const { createContentDefaultWidget, subjectFromRecord, formatEpochMillis } = loadInterface(dom);

    const records =
    [
        { id: "r1", seq: 1, kind: "user_message", role: "user", content: "line one\nline two\n\n  indented\ttab", payload: "{}", recordedAt: "2026-12-20T10:00:00Z" },
        { id: "r2", seq: 2, kind: "mission_instruction", role: "", content: "mission", payload: "{}", recordedAt: "" },
        { id: "r3", seq: 3, kind: "assistant_response", role: "assistant", content: "answer", payload: "{\"tokens\":42}", recordedAt: "" },
        { id: "r4", seq: 4, kind: "thinking", role: "assistant", content: "reasoning\nsecond step", payload: "{}", recordedAt: "" },
        { id: "r5", seq: 5, kind: "tool_invocation", role: "assistant", content: "bash",
            payload: JSON.stringify({ index: 0, functionName: "bash", operation: "bash.execute", arguments: { command: "ls" }, complete: true }),
            recordedAt: "" },
        { id: "r6", seq: 6, kind: "tool_result", role: "tool", content: "file.txt\n", parentId: "r5",
            payload: JSON.stringify({ status: "success", data: { lines: 3 } }), recordedAt: "" },
        { id: "r7", seq: 7, kind: "evidence", role: "", content: "", payload: "{}", recordedAt: "" },
        { id: "r8", seq: 8, kind: "event", role: "", content: "",
            payload: JSON.stringify({ succeeded: false, errorCode: "E", errorMessage: "boom", errorExecuted: true }), recordedAt: "" },
        { id: "r9", kind: "error", content: "<img src=x onerror=alert(1)>", payload: "not json" }
    ];

    const container = dom.document.createElement("div");
    const widget = createContentDefaultWidget();
    widget.mount(container);

    for (const record of records)
    {
        widget.update(subjectFromRecord(record));

        const head = container.querySelector(".content-subject-head");
        const content = container.querySelector(".content-subject-text");
        const payload = container.querySelector(".content-subject-payload");

        // The committed content is presented whole, with its line breaks intact.
        assert.equal(content.textContent, record.content, "content of " + record.kind);

        // Content is rendered as data: no element is ever produced from it.
        assert.equal(content.children.length, 0, "no element from content of " + record.kind);
        assert.equal(payload.children.length, 0, "no element from payload of " + record.kind);

        assert.equal(payload.style.display, record.payload === "" || record.payload === undefined ? "none" : "block");

        if (record.kind === "tool_invocation")
        {
            assert.match(payload.textContent, /bash\.execute/);
            assert.match(payload.textContent, /"command": "ls"/);
            assert.ok(payload.textContent.includes("\n"), "structured payload is readable across lines");
        }

        if (record.kind === "event")
        {
            assert.match(payload.textContent, /"errorCode": "E"/);
            assert.match(payload.textContent, /boom/);
        }

        if (record.kind === "error")
            assert.equal(payload.textContent, "not json", "an unparsable payload is shown exactly as committed");

        if (record.kind === "user_message")
        {
            assert.match(head.textContent, /user_message/);
            assert.match(head.textContent, /#1/);

            // The record presents its own originating creation timestamp through
            // the one presentation boundary, formatted in the operator's browser-
            // local timezone. The stored UTC string is not repeated, and the raw
            // commitment text is no longer a fact beside the other facts.
            const timestamp = container.querySelector(".content-subject-timestamp");

            assert.ok(timestamp !== null, "the timestamp element is presented");
            assert.equal(timestamp.textContent,
                formatEpochMillis(Date.parse(record.recordedAt)));
            assert.ok(timestamp.textContent !== record.recordedAt,
                "the stored UTC string is not presented as stored");
            assert.ok(!head.textContent.includes(record.recordedAt),
                "the commitment text is not repeated among the facts");
        }

        if (record.kind === "tool_result")
            assert.match(head.textContent, /parent r5/);
    }

    widget.dispose();
    assert.equal(container.children.length, 0, "retirement leaves nothing of the presentation behind");
});

test("clicking a history entry pins it and the entry becomes visually distinguishable", () =>
{
    const history =
    [
        { id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission request", payload: "{}", recordedAt: "2026-12-20T10:00:00Z" },
        { id: "rec-2", seq: 2, kind: "tool_invocation", role: "assistant", content: "bash",
            payload: JSON.stringify({ operation: "bash.execute", arguments: { command: "ls" } }), recordedAt: "2026-12-20T10:00:01Z" }
    ];

    const { dom, app, renders } = createHarness(history);

    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
    assert.equal(app.widgets.flextool.selectedRecordKey(), "");

    messageFor(dom, "rec-1").dispatch("click");

    // The click is interface state; the presentation happens on the render.
    assert.equal(app.widgets.flextool.selectedRecordKey(), "rec-1");
    assert.equal(app.widgets.flextool.selectedSessionId(), "session-a");
    assert.ok(renders.includes("flextool"));

    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");
    assert.equal(app.widgets.flextool.contentWidgetId(), "content-default");

    assert.ok(messageFor(dom, "rec-1").className.includes("selected"));
    assert.ok(!messageFor(dom, "rec-2").className.includes("selected"));

    // The presented contents are the selected record's complete contents.
    const content = flextoolHost(dom).querySelector(".content-subject-text");
    assert.equal(content.textContent, "mission request");

    // A second entry replaces the pinned presentation.
    messageFor(dom, "rec-2").dispatch("click");
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.selectedRecordKey(), "rec-2");
    assert.ok(!messageFor(dom, "rec-1").className.includes("selected"));
    assert.ok(messageFor(dom, "rec-2").className.includes("selected"));
    assert.equal(flextoolHost(dom).querySelector(".content-subject-text").textContent, "bash");
});

test("an unrelated refresh does not recreate the hosted content widget", () =>
{
    const history = [{ id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission request", payload: "{}", recordedAt: "" }];
    const { dom, loaded, app } = createHarness(history);

    let creations = 0;
    const originalCreate = loaded.ContentDefaultWidgetSpecification.create;
    loaded.ContentDefaultWidgetSpecification.create = () =>
    {
        creations += 1;
        return originalCreate();
    };

    const bashExecution =
    {
        id: "bash-execution",
        title: "Bash execution",
        appliesTo: (record) => loaded.FlexToolContentRegistry.resolutionIdentity(record) === "bash.execute",
        create: () => ({ id: "bash-execution", title: "Bash execution", mount() {}, update() {}, dispose() {} })
    };
    loaded.FlexToolContentRegistry.register(bashExecution);

    app.widgets.conversation.refresh();
    messageFor(dom, "rec-1").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(creations, 1);
    assert.equal(app.widgets.flextool.contentWidgetId(), "content-default");
    const firstNodes = hostedNodes(dom);

    // An unrelated committed change updates the same instance in place.
    app.state.history = [{ ...history[0], recordedAt: "2026-12-20T10:05:00Z" }];
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(creations, 1, "the instance was recreated by an unrelated update");
    assert.deepEqual(hostedNodes(dom), firstNodes, "the hosted nodes were replaced by an unrelated update");
    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");

    // A different presentation widget retires the instance and mounts a new one.
    app.state.history = [
        history[0],
        { id: "rec-2", seq: 2, kind: "tool_invocation", role: "assistant", content: "bash",
            payload: JSON.stringify({ operation: "bash.execute" }), recordedAt: "" }
    ];
    app.widgets.conversation.refresh();
    messageFor(dom, "rec-2").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "bash-execution");
    assert.notDeepEqual(hostedNodes(dom), firstNodes);

    // Returning to the fallback presentation mounts it again; the retired
    // specialized instance is gone.
    messageFor(dom, "rec-1").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "content-default");
});

test("changing the selected session resolves the pinned record", () =>
{
    const first = [{ id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "first mission", payload: "{}", recordedAt: "" }];
    const second = [{ id: "rec-9", seq: 1, kind: "user_message", role: "user", content: "second mission", payload: "{}", recordedAt: "" }];

    const { dom, app } = createHarness(first);

    app.widgets.conversation.refresh();
    messageFor(dom, "rec-1").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");

    app.state.selectedSession = "session-b";
    app.state.history = second;

    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
    assert.equal(app.widgets.flextool.selectedRecordKey(), "");
    assert.equal(app.widgets.flextool.contentWidgetId(), "");
    assert.equal(hostedNodes(dom).length, 0, "the retired presentation leaves nothing behind");
    assert.ok(!messageFor(dom, "rec-9").className.includes("selected"));

    // The previous session's selection is not carried into the new session even
    // when the same record identity would exist there.
    app.state.selectedSession = "session-a";
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
});

test("a record that is no longer committed resolves to the idle state", () =>
{
    const history = [{ id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission", payload: "{}", recordedAt: "" }];
    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();
    messageFor(dom, "rec-1").dispatch("click");
    app.widgets.flextool.refresh();

    app.state.history = [];
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
    // The operator's pin survives a transient absence: nothing is presented,
    // but the choice is not silently erased.
    assert.equal(app.widgets.flextool.selectedRecordKey(), "rec-1");
    assert.equal(hostedNodes(dom).length, 0);
    assert.equal(dom.byId("flextool-body").querySelector(".hint").textContent,
        "The selected record is no longer part of this session's committed history.");
});

test("selecting text inside a history entry does not pin it", () =>
{
    const history = [{ id: "rec-1", seq: 1, kind: "assistant_response", role: "assistant", content: "answer", payload: "{}", recordedAt: "" }];
    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();
    dom.setSelectionText("answer");
    messageFor(dom, "rec-1").dispatch("click");

    assert.equal(app.widgets.flextool.selectedRecordKey(), "");
    assert.equal(app.widgets.flextool.currentState(), "IDLE");

    // Once the selection is released, the same entry pins normally.
    dom.setSelectionText("");
    messageFor(dom, "rec-1").dispatch("click");

    assert.equal(app.widgets.flextool.selectedRecordKey(), "rec-1");

    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "PRESENTING");
});

test("a record without an identity is keyed by its sequence position", () =>
{
    const history = [{ seq: 7, kind: "event", role: "", content: "settled", payload: "{}", recordedAt: "" }];
    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const message = messageFor(dom, "record:7");
    assert.ok(message !== null, "the entry is rendered under its sequence identity");

    message.dispatch("click");
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.presentedKey(), "record:7");
    assert.match(dom.byId("flextool-body").querySelector(".content-host-label").textContent, /event/);
    assert.equal(flextoolHost(dom).querySelector(".content-subject-text").textContent, "settled");
    assert.ok(message.className.includes("selected"));
});

test("outcome events are recorded in the conversation log", () =>
{
    // The committed history of a session whose deletion cycle settled: the
    // response, the settlement event, the direction, the deletion invocation,
    // its text-less response, its settlement event and its result.
    const history =
    [
        { id: "rec-59", seq: 59, kind: "assistant_response", role: "assistant",
            content: "Verified — now deleting it:", payload: "{\"finishReason\":\"stop\"}", recordedAt: "2026-12-20T21:49:57Z" },
        { id: "rec-60", seq: 60, kind: "event", role: "", content: "",
            payload: "{\"succeeded\":true,\"finishReason\":\"stop\"}", recordedAt: "2026-12-20T21:49:57Z" },
        { id: "rec-61", seq: 61, kind: "user_message", role: "user",
            content: "confirm that you deleted the file", payload: "{}", recordedAt: "2026-12-20T22:41:07Z" },
        { id: "rec-62", seq: 62, kind: "tool_invocation", role: "assistant", content: "bash_run",
            payload: JSON.stringify({ index: 0, callId: "call-1", functionName: "bash_run", operation: "bash.run",
                arguments: { command: "rm /tmp/lorem_100words.txt" }, complete: true }),
            recordedAt: "2026-12-20T22:41:08Z" },
        { id: "rec-63", seq: 63, kind: "assistant_response", role: "assistant", content: "",
            payload: "{\"finishReason\":\"tool_calls\",\"usageReported\":true,\"promptTokens\":18167,\"completionTokens\":66,\"totalTokens\":18233}", recordedAt: "2026-12-20T22:41:08Z" },
        { id: "rec-64", seq: 64, kind: "event", role: "", content: "",
            payload: "{\"succeeded\":true,\"finishReason\":\"tool_calls\"}", recordedAt: "2026-12-20T22:41:08Z" },
        { id: "rec-65", seq: 65, kind: "tool_result", role: "tool", content: "ls exit: 2",
            parentId: "rec-62", payload: "{\"status\":\"succeeded\"}", recordedAt: "2026-12-20T22:41:08Z" }
    ];

    const { dom, app } = createHarness(history);

    // The operator's system-events choice is enabled: successful settlement
    // events and metadata-only responses are displayed only when it is on.
    dom.storage.setItem("moriarty-show-system-events", "on");

    app.widgets.conversation.refresh();

    // The settlements are recorded: their success and finish reason are stated,
    // so the deletion request's settlement appears in the log.
    const settledAt59 = messageFor(dom, "rec-60");

    assert.ok(settledAt59 !== null, "the settlement event is rendered, not omitted");
    assert.match(settledAt59.querySelector(".message-body").textContent, /settled successfully · finish: stop/);

    const settledAt62 = messageFor(dom, "rec-64");

    assert.ok(settledAt62 !== null, "the deletion request's settlement is rendered");
    assert.match(settledAt62.querySelector(".message-body").textContent, /settled successfully · finish: tool_calls/);

    // The deletion itself is recorded whole: invocation, result and settlement.
    assert.ok(messageFor(dom, "rec-62") !== null);
    assert.ok(messageFor(dom, "rec-65") !== null);

    // The deletion request's text-less response is recorded with its reported
    // facts: how it finished and the usage the provider reported.
    const textLess = messageFor(dom, "rec-63");

    assert.ok(textLess !== null, "the text-less response is rendered, not omitted");
    assert.match(textLess.querySelector(".message-body").textContent, /finish: tool_calls/);
    assert.match(textLess.querySelector(".message-body").textContent, /18,167 prompt/);
    assert.match(textLess.querySelector(".message-body").textContent, /66 completion/);
});

test("a failed settlement is stated and an outcome without facts presents its payload", () =>
{
    const history =
    [
        { id: "rec-1", seq: 1, kind: "event", role: "", content: "",
            payload: JSON.stringify({ succeeded: false, errorCode: "E", errorMessage: "boom", errorExecuted: true }),
            recordedAt: "" },
        { id: "rec-2", seq: 2, kind: "event", role: "", content: "",
            payload: "{\"reported\":\"yes\"}", recordedAt: "" }
    ];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const failed = messageFor(dom, "rec-1");

    assert.ok(failed !== null);
    assert.match(failed.querySelector(".message-body").textContent, /provider failure \[E\]/);
    assert.match(failed.querySelector(".message-body").textContent, /boom/);
    assert.match(failed.querySelector(".message-body").textContent, /executed: true/);

    // Neither fact present: the payload is presented exactly as committed.
    const unknown = messageFor(dom, "rec-2");

    assert.ok(unknown !== null);
    assert.equal(unknown.querySelector(".message-body").textContent, "{\"reported\":\"yes\"}");
});

test("a text-less response states its reported facts and a fact-less one is not a message", () =>
{
    const history =
    [
        { id: "rec-1", seq: 1, kind: "assistant_response", role: "assistant", content: "",
          payload: JSON.stringify({ finishReason: "tool_calls", usageReported: true, promptTokens: 18167, completionTokens: 66, totalTokens: 18233 }),
          recordedAt: "" },
        { id: "rec-2", seq: 2, kind: "assistant_response", role: "assistant", content: "",
          payload: "{}", recordedAt: "" }
    ];

    const { dom, app } = createHarness(history);

    // The operator's system-events choice is enabled: the metadata-only
    // response states its reported facts only when it is on.
    dom.storage.setItem("moriarty-show-system-events", "on");

    app.widgets.conversation.refresh();

    const reported = messageFor(dom, "rec-1");

    assert.ok(reported !== null, "the text-less response is rendered with its reported facts");
    assert.match(reported.querySelector(".message-body").textContent, /finish: tool_calls/);
    assert.match(reported.querySelector(".message-body").textContent, /18,167 prompt/);
    assert.match(reported.querySelector(".message-body").textContent, /66 completion/);
    assert.match(reported.querySelector(".message-body").textContent, /18,233 total/);

    // A response carrying no facts renders nothing and is not a message.
    assert.equal(messageFor(dom, "rec-2"), null);
});

test("the tool invocation is a compact transaction and the subject keeps the canonical purpose", () =>
{
    // The committed records of the live session: the deletion invocation carries
    // its stated purpose, and the listing invocation states none.
    const history =
    [
        { id: "rec-18", seq: 18, kind: "tool_invocation", role: "assistant", content: "filesystem_delete",
            payload: JSON.stringify({ index: 0, callId: "call-1", functionName: "filesystem_delete",
                operation: "filesystem.delete", arguments: { path: "/tmp/lorem_100.txt" },
                argumentsParsed: true, complete: true, problem: "", purpose: "Delete temporary lorem file" }),
            recordedAt: "2026-12-20T22:41:08Z" },
        { id: "rec-9", seq: 9, kind: "tool_invocation", role: "assistant", content: "bash_run",
            payload: JSON.stringify({ index: 0, callId: "call-2", functionName: "bash_run",
                operation: "bash.run", arguments: { command: "wc -w /tmp/lorem_100.txt" },
                argumentsParsed: true, complete: true, problem: "" }),
            recordedAt: "2026-12-20T22:41:07Z" }
    ];

    const { dom, app, loaded } = createHarness(history);

    app.widgets.conversation.refresh();

    // The tool invocation is the compact single-line transaction (Mission 17):
    // the "Tool" prefix, its sequence number, the operation name and a concise
    // argument preview render inline, with no separate metadata head. A non-
    // bash.run operation presents its arguments as bounded compact JSON; for
    // bash.run the command itself is presented rather than the JSON wrapper.
    const stated = messageFor(dom, "rec-18");

    assert.ok(stated !== null);
    assert.ok(stated.classList.contains("compact"), "the tool invocation is the compact transaction");
    assert.equal(stated.querySelector(".message-head").textContent, "", "the metadata head stays empty");
    assert.equal(stated.querySelector(".message-body").textContent,
        "Tool #18  filesystem_delete  {\"path\":\"/tmp/lorem_100.txt\"}");

    // bash.run presents its command itself, not the surrounding JSON argument
    // structure: the command text appears and no JSON wrapper.
    const absent = messageFor(dom, "rec-9");

    assert.ok(absent !== null);
    assert.equal(absent.querySelector(".message-body").textContent,
        "Tool #9  bash_run  wc -w /tmp/lorem_100.txt");

    // The normalized subject still carries the canonical invocation metadata for
    // either provenance, and presents the name with the purpose it states: the
    // compact WAS presentation does not alter the normalized subject that
    // FlexTool and NOW present.
    const statedSubject = loaded.subjectFromRecord(history[0]);

    assert.equal(statedSubject.purpose, "Delete temporary lorem file");
    assert.equal(statedSubject.identity, "filesystem_delete — Delete temporary lorem file");
    assert.ok(!statedSubject.facts.some((fact) => fact.startsWith("purpose:")));

    const absentSubject = loaded.subjectFromRecord(history[1]);

    assert.equal(absentSubject.purpose, "");
    assert.equal(absentSubject.identity, "bash_run");

    // The purpose is read from the record's own canonical metadata, never from
    // the operation arguments, and an unparsable payload states none.
    assert.equal(loaded.subjectFromRecord({ id: "rec-3", seq: 3, kind: "tool_invocation",
        role: "assistant", content: "filesystem_delete",
        payload: JSON.stringify({ arguments: { purpose: "not invocation metadata" } }),
        recordedAt: "" }).identity, "filesystem_delete");

    assert.equal(loaded.subjectFromRecord({ id: "rec-4", seq: 4, kind: "tool_invocation",
        role: "assistant", content: "filesystem_delete", payload: "{not json",
        recordedAt: "" }).purpose, "");
});

test("NOW presents the operation name with the purpose it states", () =>
{
    const dom = createDom();
    const { subjectFromActivity } = loadInterface(dom);

    const stated =
        subjectFromActivity(
            { requestId: "req-1", provider: "openai", model: "gpt-4o", submitted: true, terminal: false,
              toolCalls: [{ index: 0, callId: "call-1", functionName: "filesystem_delete",
                  purpose: "Delete temporary lorem file", complete: true }] },
            1);

    assert.equal(stated.purpose, "Delete temporary lorem file");
    assert.equal(stated.identity, "filesystem_delete — Delete temporary lorem file");

    // A call that stated no purpose presents the operation name alone.
    const absent =
        subjectFromActivity(
            { requestId: "req-2", provider: "openai", model: "gpt-4o", submitted: true, terminal: false,
              toolCalls: [{ index: 0, callId: "call-2", functionName: "bash_run", complete: true }] },
            1);

    assert.equal(absent.purpose, "");
    assert.equal(absent.identity, "bash_run");
});

// The universal widget presents the subject's identity when it carries one and
// presents nothing when it does not.
test("the universal widget presents the identity and nothing for an absent one", () =>
{
    const dom = createDom();
    const { createContentDefaultWidget, subjectFromRecord } = loadInterface(dom);

    const widget = createContentDefaultWidget();
    const container = dom.document.createElement("div");

    widget.mount(container);

    widget.update(subjectFromRecord({ id: "rec-1", seq: 1, kind: "tool_invocation", role: "assistant",
        content: "filesystem_delete", recordedAt: "",
        payload: JSON.stringify({ operation: "filesystem.delete", purpose: "Delete temporary lorem file" }) }));

    const identity = container.querySelector(".content-subject-identity");

    assert.ok(identity !== null);
    assert.equal(identity.textContent, "filesystem_delete — Delete temporary lorem file");
    assert.notEqual(identity.style.display, "none");

    // Without a purpose the identity is the operation name alone; a subject that
    // carries neither presents no identity element at all.
    widget.update(subjectFromRecord({ id: "rec-2", seq: 2, kind: "tool_invocation", role: "assistant",
        content: "bash_run", recordedAt: "", payload: "{}" }));

    assert.equal(identity.textContent, "bash_run");

    widget.update(subjectFromRecord({ id: "rec-3", seq: 3, kind: "user_message", role: "user",
        content: "delete it", recordedAt: "", payload: "{}" }));

    assert.equal(identity.style.display, "none");

    widget.dispose();
});