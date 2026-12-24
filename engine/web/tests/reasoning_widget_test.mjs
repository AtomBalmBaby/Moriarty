//
// reasoning_widget_test.mjs — focused regression coverage for the dedicated
// reasoning content widget (Mission 12.0) and the Mission 14 compact reasoning
// transaction presentation.
//
// The checks drive the real widget scripts through the DOM shim: specialized
// resolution for reasoning subjects from both provenances, the complete
// committed reasoning presentation with formatting intact in the bold purple
// proportional typography, incremental live automatic scrolling with
// manual-scroll disengagement, the compact single-line WAS transaction with
// its sentence-boundary preview and ellipsis, selection of reasoning records
// with complete FlexTool presentation, record metadata in the distinct
// statistics line, preservation of committed content, widget lifecycle and
// disposal, and the unchanged presentation of unrelated record kinds.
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
const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");
const stylesheetPath = path.join(fileURLToPath(new URL("..", import.meta.url)), "css", "style.css");

// The widget files in the exact order the page loads them.
const widgetFiles =
[
    "flextool-registry.js",
    "content-subject.js",
    "prefill-progress.js",
    "reasoning-content.js",
    "content-default.js",
    "content-host.js",
    "loading-overlay.js",
    "conversation.js",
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
        "globalThis.loaded = { FlexToolContentRegistry, ReasoningContentWidgetSpecification, createReasoningContentWidget,"
        + " subjectFromRecord, subjectFromActivity, initConversation, initFlexTool, initCurrentActivity, formatEpochMillis, formatRecordTimestamp };",
        context);

    return context.loaded;
}

function createHarness(history = [], snapshot = null)
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");
    dom.panel("flextool-body");
    dom.panel("current-activity-body");

    const loaded = loadInterface(dom);
    const renders = [];

    const app =
    {
        state: { selectedSession: "session-a", history },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation) =>
        {
            if (operation === "session.now")
                return { content: snapshot };

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.conversation = loaded.initConversation(app);
    app.widgets.flextool = loaded.initFlexTool(app);
    app.widgets.current_activity = loaded.initCurrentActivity(app);
    app.widgets.conversation.mount();
    app.widgets.flextool.mount();
    app.widgets.current_activity.mount();

    return { dom, loaded, app, renders };
}

function flextoolHost(dom)
{
    return dom.byId("flextool-body").querySelector(".content-host-body");
}

function nowHost(dom)
{
    return dom.byId("current-activity-body").querySelector(".content-host-body");
}

function messageFor(dom, recordKey)
{
    return dom.byId("conversation-body").children[0]
        .children.find((message) => message.dataset.recordKey === recordKey) ?? null;
}

// The committed reasoning record presented by FlexTool.
const reasoningRecord =
{
    id: "rec-7",
    seq: 7,
    kind: "thinking",
    role: "assistant",
    content: "First I inspect the registry.\nThen I register one widget.\n\n  indented\twith a tab",
    payload: "{}",
    recordedAt: "2026-12-20T21:49:57Z"
};

// ---------------------------------------------------------------------------

test("reasoning subjects resolve to the specialized widget from both provenances", () =>
{
    const dom = createDom();
    const { FlexToolContentRegistry, subjectFromRecord, subjectFromActivity } = loadInterface(dom);

    const committed = subjectFromRecord(reasoningRecord);
    const resolved = FlexToolContentRegistry.resolve(committed);

    assert.equal(resolved.specification.id, "reasoning-content");
    assert.equal(resolved.specialized, true);

    const evolving = subjectFromActivity(
        { requestId: "req-1", provider: "openai", model: "gpt-4o", thinking: "reasoning in progress", submitted: true }, 1);

    const evolvingResolution = FlexToolContentRegistry.resolve(evolving);

    assert.equal(evolvingResolution.specification.id, "reasoning-content");
    assert.equal(evolvingResolution.specialized, true);

    // The universal fallback is preserved for every other subject.
    const userMessage = subjectFromRecord({ id: "rec-2", seq: 2, kind: "user_message", role: "user", content: "hello", payload: "{}" });

    assert.equal(FlexToolContentRegistry.resolve(userMessage).specification.id, "content-default");
    assert.equal(FlexToolContentRegistry.resolve(userMessage).specialized, false);
});

test("an evolving activity whose thinking was not observed falls back", () =>
{
    const dom = createDom();
    const { FlexToolContentRegistry, subjectFromActivity } = loadInterface(dom);

    // An activity still assembling its request carries no thinking; the
    // universal widget presents it and no reasoning subject is invented.
    const subject = subjectFromActivity({ requestId: "req-2", submitted: true }, 1);

    assert.equal(subject.reasoning, "");
    assert.equal(subject.reasoningStats, null);
    assert.equal(FlexToolContentRegistry.resolve(subject).specification.id, "content-default");
});

test("the committed reasoning content is presented complete with formatting intact", () =>
{
    const dom = createDom();
    const { createReasoningContentWidget, subjectFromRecord, formatEpochMillis } = loadInterface(dom);

    const widget = createReasoningContentWidget();
    const container = dom.document.createElement("div");

    widget.mount(container);
    widget.update(subjectFromRecord(reasoningRecord));

    const reasoning = container.querySelector(".reasoning-content");

    assert.ok(reasoning !== null, "the reasoning content is rendered");
    assert.equal(reasoning.textContent, reasoningRecord.content,
        "the complete reasoning content is presented, nothing truncated");
    assert.ok(reasoning.textContent.includes("\n"), "line breaks are preserved");
    assert.ok(reasoning.textContent.includes("\t"), "whitespace is preserved");

    // The content is rendered as data: no element is ever produced from it, so
    // selection and copying stay reliable.
    assert.equal(reasoning.children.length, 0);

    // The engine-reported reasoning statistics are presented; nothing else is.
    const stats = container.querySelector(".reasoning-stats");

    assert.ok(stats !== null);
    assert.equal(stats.style.display, "block");
    assert.match(stats.textContent, /80 characters/);
    assert.match(stats.textContent, /reasoning began /);

    widget.dispose();
    assert.equal(container.children.length, 0, "retirement leaves nothing of the presentation behind");
});

test("reasoning statistics state only what was reported, never an estimate", () =>
{
    const dom = createDom();
    const { createReasoningContentWidget, subjectFromRecord } = loadInterface(dom);

    // A record whose timestamp was never captured states no origin; the count
    // is still exactly the observed character count.
    const widget = createReasoningContentWidget();
    const container = dom.document.createElement("div");

    widget.mount(container);
    widget.update(subjectFromRecord({ id: "rec-8", seq: 8, kind: "thinking", role: "assistant",
        content: "some reasoning", payload: "{}", recordedAt: "" }));

    const stats = container.querySelector(".reasoning-stats");

    assert.equal(stats.textContent, "record #8  ·  14 characters");
    assert.ok(!stats.textContent.includes("reasoning began"), "no origin was reported, so none is presented");

    widget.dispose();
});

test("live reasoning updates incrementally without recreating the hosted widget", async () =>
{
    const { dom, loaded, app } = createHarness([], { requests: [] });

    let creations = 0;
    const originalCreate = loaded.ReasoningContentWidgetSpecification.create;

    loaded.ReasoningContentWidgetSpecification.create = () =>
    {
        creations += 1;
        return originalCreate();
    };

    const request = {
        requestId: "req-1", provider: "openai", model: "gpt-4o",
        thinking: "first reasoning step", content: "", submitted: true, terminal: false,
        thinkingStartedAtMs: Date.parse("2026-12-20T21:49:57Z")
    };

    app.invoke = async (operation) =>
    {
        if (operation === "session.now")
            return { content: { requests: [request] } };

        throw new Error("unexpected operation: " + operation);
    };

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(app.widgets.current_activity.contentWidgetId(), "reasoning-content");
    assert.equal(creations, 1);

    const nodes = [...nowHost(dom).children];

    // The reasoning grows; the same instance is updated in place.
    request.thinking = "first reasoning step\nsecond reasoning step";

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(creations, 1, "the instance was recreated by an incremental update");
    assert.deepEqual([...nowHost(dom).children], nodes, "the hosted nodes were replaced");
    assert.equal(nowHost(dom).querySelector(".reasoning-content").textContent,
        "first reasoning step\nsecond reasoning step", "the complete evolving reasoning is presented");

    // The reported statistics grow with the observed reasoning.
    assert.match(nowHost(dom).querySelector(".reasoning-stats").textContent, /42 characters/);

    // The same widget serves the committed record of the same request through
    // the same registered implementation.
    app.state.history = [reasoningRecord];
    app.widgets.flextool.select("rec-7");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "reasoning-content");
    assert.equal(creations, 2, "each host owns its own instance of the same widget");
    assert.equal(flextoolHost(dom).querySelector(".reasoning-content").textContent, reasoningRecord.content);
});

test("live reasoning scrolls automatically while a manual scroll disengages the follow", async () =>
{
    const { dom, app } = createHarness([], { requests: [] });

    const request = {
        requestId: "req-1", provider: "openai", model: "gpt-4o",
        thinking: "growing", content: "", submitted: true, terminal: false
    };

    app.invoke = async (operation) =>
    {
        if (operation === "session.now")
            return { content: { requests: [request] } };

        throw new Error("unexpected operation: " + operation);
    };

    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    const reasoning = nowHost(dom).querySelector(".reasoning-content");

    // The live view follows the end of the reasoning as it grows.
    reasoning.scrollHeight = 400;
    reasoning.clientHeight = 100;

    request.thinking = "growing\nmore reasoning";
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(reasoning.scrollTop, reasoning.scrollHeight, "the view follows the newest text");

    // A manual scroll away from the end disengages the automatic follow, and
    // the content is still presented complete.
    reasoning.scrollTop = 50;
    reasoning.dispatch("scroll");

    request.thinking = "growing\nmore reasoning\nand more";
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(reasoning.scrollTop, 50, "the manual scroll position is left alone");
    assert.equal(reasoning.textContent, "growing\nmore reasoning\nand more",
        "the complete content is still presented after a manual scroll");

    // Scrolling back to the end re-engages the automatic follow.
    reasoning.scrollTop = reasoning.scrollHeight - reasoning.clientHeight;
    reasoning.dispatch("scroll");

    request.thinking = "growing\nmore reasoning\nand more\nand yet more";
    await app.widgets.current_activity.loadNow();
    app.widgets.current_activity.refresh();

    assert.equal(reasoning.scrollTop, reasoning.scrollHeight, "the follow re-engaged at the end");
});

test("a committed reasoning record presents statically without automatic scrolling", () =>
{
    const { dom, app } = createHarness([reasoningRecord]);

    app.widgets.flextool.select("rec-7");
    app.widgets.flextool.refresh();

    const reasoning = flextoolHost(dom).querySelector(".reasoning-content");

    reasoning.scrollHeight = 400;
    reasoning.clientHeight = 100;

    app.widgets.flextool.refresh();

    assert.equal(reasoning.scrollTop, 0, "a committed record presents its settled content statically");
    assert.equal(reasoning.textContent, reasoningRecord.content);
});

test("a WAS reasoning entry is a compact single-line transaction", () =>
{
    const longReasoning = "The mission requires inspecting the existing registry. " +
        "I register one widget through that registry. " +
        "It presents committed and evolving reasoning alike. " +
        "The complete reasoning is presented whole.";
    const history = [{ ...reasoningRecord, content: longReasoning }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();
    const message = messageFor(dom, "rec-7");
    assert.ok(message !== null, "the reasoning entry is rendered");
    assert.ok(message.className.includes("kind-thinking"), "the reasoning colour class is preserved");
    assert.ok(message.classList.contains("compact"), "the whole entry is the compact transaction");

    // The metadata head stays empty: the transaction occupies one line, not two.
    const head = message.querySelector(".message-head");
    assert.equal(head.textContent, "", "the reasoning transaction carries no metadata head");

    const body = message.querySelector(".message-body");

    // The type and sequence number render inline beside the preview on the
    // single horizontal line; the preview ends at the first sentence boundary
    // with an ellipsis for the rest. The timestamp stays out of WAS.
    assert.equal(body.textContent, "reasoning #7  The mission requires inspecting the existing registry …");

    assert.ok(body.classList.contains("compact"), "the transaction body is marked compact");
    assert.ok(body.classList.contains("verbal"), "the reasoning text keeps the bold verbal typography");

    // The stylesheet keeps the transaction one line and reduces its padding.
    const stylesheet = readFileSync(stylesheetPath, "utf8");
    assert.match(stylesheet, /\.message\.kind-thinking\.compact\s*\{[^}]*padding/,
        "the transaction reduces its vertical padding");
    assert.match(stylesheet, /\.message\.kind-thinking\.compact \.message-head\s*\{[^}]*display: none/,
        "the metadata head of the transaction is hidden");
    assert.match(stylesheet, /\.message\.kind-thinking\.compact \.message-body\s*\{[^}]*white-space: nowrap/,
        "the transaction body is one line");

    // The committed record itself is unchanged: the presentation is the only
    // change; the committed content stays exactly as committed.
    assert.equal(app.state.history[0].content, longReasoning,
        "the committed content is preserved exactly");
});

test("the transaction ends at the first double-dash boundary when one occurs first", () =>
{
    const dashed = "Inspect the registry -- then register the widget through it";
    const history = [{ ...reasoningRecord, content: dashed }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const body = messageFor(dom, "rec-7").querySelector(".message-body");

    assert.equal(body.textContent, "reasoning #7  Inspect the registry …");
});

test("a short reasoning transaction carries no ellipsis when nothing was cut", () =>
{
    const history = [{ ...reasoningRecord, content: "A short single reasoning step" }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const body = messageFor(dom, "rec-7").querySelector(".message-body");

    // No boundary was found and nothing exceeds the bound: no ellipsis is
    // appended. The committed content stays exactly as committed.
    assert.equal(body.textContent, "reasoning #7  A short single reasoning step");
    assert.equal(app.state.history[0].content, "A short single reasoning step",
        "the committed content is preserved exactly");
});

test("a multi-line reasoning record is collapsed into the single transaction line", () =>
{
    const history = [{ ...reasoningRecord, content: "A short\nsingle\nreasoning step." }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const body = messageFor(dom, "rec-7").querySelector(".message-body");

    // The transaction occupies one line: whitespace inside the committed
    // content collapses into the preview. The committed content itself is
    // untouched and stays whole in FlexTool and through the copy control.
    assert.equal(body.textContent, "reasoning #7  A short single reasoning step.");
    assert.ok(body.classList.contains("compact"), "the transaction is marked compact");
    assert.equal(app.state.history[0].content, "A short\nsingle\nreasoning step.",
        "the committed content is preserved exactly");
});

test("selecting a reasoning record displays its complete content in FlexTool", () =>
{
    const longReasoning = "First paragraph of reasoning.\n\nSecond paragraph, longer than the entry description.\nThird paragraph.";
    const history = [{ ...reasoningRecord, content: longReasoning }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    const message = messageFor(dom, "rec-7");

    assert.ok(message !== null);

    // Clicking pins the record; the selection behaviour is preserved.
    message.dispatch("click");
    app.widgets.conversation.refresh();
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "reasoning-content");
    assert.equal(app.widgets.flextool.presentedKey(), "rec-7");
    assert.ok(message.className.includes("selected"), "the selection behaviour is preserved");

    // The complete committed content is displayed, with formatting intact.
    assert.equal(flextoolHost(dom).querySelector(".reasoning-content").textContent, longReasoning);
});

test("selecting text inside a compacted reasoning entry does not pin it", () =>
{
    const history = [{ ...reasoningRecord, content: "Reasoning to be selected by the operator." }];

    const { dom, app } = createHarness(history);

    app.widgets.conversation.refresh();

    dom.setSelectionText("selected");
    messageFor(dom, "rec-7").dispatch("click");

    assert.equal(app.widgets.flextool.selectedRecordKey(), "");

    dom.setSelectionText("");
    messageFor(dom, "rec-7").dispatch("click");

    assert.equal(app.widgets.flextool.selectedRecordKey(), "rec-7");
});

test("widget lifecycle: the specialized instance is retired and the fallback returns", () =>
{
    const history =
    [
        { id: "rec-7", seq: 7, kind: "thinking", role: "assistant", content: "reasoning content", payload: "{}", recordedAt: "" },
        { id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "mission request", payload: "{}", recordedAt: "" }
    ];

    const { dom, loaded, app } = createHarness(history);

    let reasoningCreations = 0;
    const originalReasoningCreate = loaded.ReasoningContentWidgetSpecification.create;

    loaded.ReasoningContentWidgetSpecification.create = () =>
    {
        reasoningCreations += 1;
        return originalReasoningCreate();
    };

    app.widgets.conversation.refresh();

    messageFor(dom, "rec-7").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "reasoning-content");
    assert.equal(reasoningCreations, 1);

    // Selecting an unrelated record retires the reasoning instance through the
    // shared host lifecycle and mounts the universal fallback.
    messageFor(dom, "rec-1").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "content-default");
    assert.equal(flextoolHost(dom).querySelector(".content-subject-text").textContent, "mission request");
    assert.equal(flextoolHost(dom).querySelector(".reasoning-content"), null,
        "the retired reasoning presentation leaves nothing behind");

    // Returning to the reasoning record mounts it again; no stale instance remains.
    messageFor(dom, "rec-7").dispatch("click");
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.contentWidgetId(), "reasoning-content");
    assert.equal(reasoningCreations, 2);
    assert.equal(flextoolHost(dom).querySelector(".reasoning-content").textContent, "reasoning content");

    // A session change retires it through the host lifecycle.
    app.state.selectedSession = "session-b";
    app.state.history = [];
    app.widgets.flextool.refresh();

    assert.equal(app.widgets.flextool.currentState(), "IDLE");
    assert.equal(flextoolHost(dom).children.length, 0);
});

test("unrelated record kinds are presented unchanged", () =>
{
    const history =
    [
        { id: "rec-1", seq: 1, kind: "user_message", role: "user", content: "line one\nline two", payload: "{}", recordedAt: "" },
        { id: "rec-2", seq: 2, kind: "mission_instruction", role: "", content: "mission body\nwith structure", payload: "{}", recordedAt: "" },
        { id: "rec-3", seq: 3, kind: "assistant_response", role: "assistant", content: "answer\nsecond line", payload: "{\"finishReason\":\"stop\"}", recordedAt: "" },
        { id: "rec-4", seq: 4, kind: "tool_invocation", role: "assistant", content: "bash",
            payload: JSON.stringify({ operation: "bash.execute", arguments: { command: "ls" } }), recordedAt: "" },
        { id: "rec-5", seq: 5, kind: "tool_result", role: "tool", content: "file.txt\n", parentId: "rec-4",
            payload: "{\"status\":\"succeeded\"}", recordedAt: "" },
        { id: "rec-6", seq: 6, kind: "event", role: "", content: "",
            payload: "{\"succeeded\":true,\"finishReason\":\"stop\"}", recordedAt: "" }
    ];

    const { dom, app } = createHarness(history);

    // The operator's system-events choice is enabled so the successful
    // settlement event is displayed: unrelated record kinds are presented
    // unchanged once the operator's presentation choice displays them.
    dom.storage.setItem("moriarty-show-system-events", "on");

    app.widgets.conversation.refresh();

    // Every non-reasoning entry keeps its multi-line presentation exactly.
    assert.equal(messageFor(dom, "rec-1").querySelector(".message-body").textContent, "line one\nline two");
    assert.equal(messageFor(dom, "rec-2").querySelector(".message-body").textContent, "mission body\nwith structure");
    assert.equal(messageFor(dom, "rec-3").querySelector(".message-body").textContent, "answer\nsecond line");
    // The tool invocation is the compact single-line transaction (Mission 17):
    // the "Tool" prefix, its sequence number, the operation name and a concise
    // argument preview render inline. This record's operation is bash.execute,
    // not bash.run, so its arguments are presented as bounded compact JSON.
    assert.match(messageFor(dom, "rec-4").querySelector(".message-body").textContent,
        /Tool #4  bash  \{"command":"ls"\}/);
    assert.match(messageFor(dom, "rec-5").querySelector(".message-body").textContent, /file\.txt/);
    assert.match(messageFor(dom, "rec-6").querySelector(".message-body").textContent, /settled successfully/);

    // And each of them resolves to the universal fallback, never to reasoning.
    const { loaded } = { loaded: loadInterface(createDom()) };

    for (const record of history)
    {
        const resolution = loaded.FlexToolContentRegistry.resolve(loaded.subjectFromRecord(record));
        assert.equal(resolution.specification.id, "content-default",
            "unrelated record kind falls back: " + record.kind);
    }
});
