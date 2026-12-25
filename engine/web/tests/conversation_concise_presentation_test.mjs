//
// conversation_concise_presentation_test.mjs — focused regression coverage for
// the WAS conversation widget's concise presentation.
//
// Each transcript entry shows a concise one-line description by default, in
// the copied transcript's structure: kind, sequence, timestamp and a useful
// short description. Tool calls are the compact single-line transaction of
// Mission 17: the "Tool" prefix, sequence number, operation name and a concise
// argument preview render inline on one line, with no separate metadata head;
// for bash.run the command itself is presented rather than the surrounding JSON
// argument structure. Tool results state the invocation they answer, a short
// preview and status or size. The model's verbal responses are presented
// complete and bold; the reasoning entries are the compact single-line
// transaction of Mission 14. Each entry carries a copy control that copies its
// complete committed content — never the preview — and states its success or
// failure on that entry. Committed records are never altered: this is
// presentation only, and the complete original content stays accessible in
// FlexTool when the entry is selected.
//
// Run with: npm run test:web
//
// Run with: npm run test:web
//

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { createDom, createStorage } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");
const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");
const stylesheetPath = path.join(fileURLToPath(new URL("..", import.meta.url)), "css", "style.css");

const widgetFiles = ["flextool-registry.js", "content-subject.js", "content-default.js",
                     "content-host.js", "loading-overlay.js", "conversation.js", "flextool.js", "current_activity.js"];

function loadInterface(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    for (const file of ["time-format.js"])
        vm.runInContext(readFileSync(path.join(scriptDirectory, file), "utf8"), context, { filename: file });

    for (const file of widgetFiles)
        vm.runInContext(readFileSync(path.join(widgetDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext(
        "globalThis.loaded = { FlexToolContentRegistry, initConversation, initFlexTool, formatRecordTimestamp };",
        context);

    return context.loaded;
}

async function settle()
{
    for (let pass = 0; pass < 40; ++pass)
        await new Promise((resolve) => setImmediate(resolve));
}

// A harness whose window supplies the async clipboard API, recording every
// write so a copy is observed exactly as it was issued.
function createHarness(history = [])
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");
    dom.panel("flextool-body");

    const clipboardWrites = [];

    dom.window.navigator = {
        clipboard: {
            writeText: async (text) =>
            {
                clipboardWrites.push(text);
            }
        }
    };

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
        invoke: async () =>
        {
            throw new Error("this harness holds no engine authority");
        }
    };

    app.widgets.conversation = loaded.initConversation(app);
    app.widgets.flextool = loaded.initFlexTool(app);
    app.widgets.conversation.mount();
    app.widgets.flextool.mount();

    return { dom, loaded, app, renders, clipboardWrites };
}

function messageFor(dom, recordKey)
{
    return dom.byId("conversation-body").children[0]
        .children.find((message) => message.dataset.recordKey === recordKey) ?? null;
}

// The complete payload element FlexTool presents for the selected record, so a
// test can assert that the full invocation details — never the clipped preview
// — are retained whole when the transaction is selected.
function flextoolPayload(dom)
{
    const payload = dom.byId("flextool-body").querySelector(".content-subject-payload");

    return payload === null ? null : payload.textContent;
}

// A committed tool call whose command is far longer than the presentation
// bound. The compact transaction presents the command itself inline, clipped
// to the summary bound; the whole committed record stays whole in storage.
const longCommand = "npm test -- --grep=" + "x".repeat(300);

const invocation = {
    id: "rec-1", seq: 1, kind: "tool_invocation", role: "assistant", content: "bash_run",
    payload: JSON.stringify({
        index: 0, callId: "call-1", functionName: "bash_run", operation: "bash.run",
        arguments: { command: longCommand }, argumentsParsed: true, complete: true,
        problem: "", purpose: "Run the focused regression suite"
    }),
    recordedAt: "2026-12-22T03:29:09Z"
};

// A committed tool result whose output is far longer than the presentation
// bound, answered by the invocation above.
const toolOutput = "line one\n" + "output that is far longer than the presentation bound. ".repeat(20);

const result = {
    id: "rec-1:result", seq: 2, kind: "tool_result", role: "tool", content: toolOutput,
    parentId: "rec-1", payload: "{\"status\":\"succeeded\"}",
    recordedAt: "2026-12-22T03:29:10Z"
};

const reasoning = {
    id: "rec-3", seq: 3, kind: "thinking", role: "assistant",
    content: "First I inspect the registry.\nThen I register one widget.\n\n  indented\twith a tab",
    payload: "{}",
    recordedAt: "2026-12-22T03:29:11Z"
};

const response = {
    id: "rec-4", seq: 4, kind: "assistant_response", role: "assistant",
    content: "The suite passes.\nEvery line of it, complete.",
    payload: "{\"finishReason\":\"stop\"}",
    recordedAt: "2026-12-22T03:29:12Z"
};

// ---------------------------------------------------------------------------

test("a tool call is a compact single-line transaction: the Tool prefix, sequence, operation and command preview", () =>
{
    const harness = createHarness([invocation]);

    harness.app.widgets.conversation.refresh();

    const message = messageFor(harness.dom, "rec-1");

    assert.ok(message !== null, "the tool call is rendered");
    assert.ok(message.className.includes("kind-tool_invocation"),
        "the tool-call colour class is preserved");
    assert.ok(message.classList.contains("compact"),
        "the whole entry carries the compact transaction class");

    // No separate metadata header: the head stays empty and hidden, so the
    // transaction occupies one line, not two.
    const head = message.querySelector(".message-head");
    assert.equal(head.textContent, "", "the metadata head stays empty");

    const body = message.querySelector(".message-body");

    assert.ok(body.classList.contains("compact"),
        "the transaction body is marked compact");

    // The "Tool" prefix, the sequence number, the operation name and the
    // command preview render inline on one horizontal line.
    assert.ok(body.textContent.startsWith("Tool #1  bash_run  "),
        "the Tool prefix, sequence and operation name render inline");

    // For bash.run the command itself is presented, not the surrounding JSON
    // argument structure: the command text appears, and no JSON braces.
    assert.ok(!body.textContent.includes("arguments"),
        "the JSON argument structure is not rendered into the widget");
    assert.ok(!body.textContent.includes("{\"command\""),
        "the JSON argument wrapper is not rendered into the widget");
    assert.ok(body.textContent.includes(longCommand.slice(0, 160)),
        "the bash command itself is presented in the preview");
    assert.ok(!body.textContent.includes(longCommand),
        "the whole command is clipped to the summary bound");

    // The committed record is unchanged: presentation only.
    assert.equal(harness.app.state.history[0], invocation,
        "the committed invocation record is preserved exactly");
});

test("selecting a tool call retains its complete invocation details in FlexTool", () =>
{
    const harness = createHarness([invocation]);

    harness.app.widgets.conversation.refresh();

    // The compact transaction shows only the clipped command preview.
    const body = messageFor(harness.dom, "rec-1").querySelector(".message-body");
    assert.ok(body.textContent.includes(longCommand.slice(0, 160) + " …"),
        "the command preview is clipped to the summary bound");
    assert.ok(!body.textContent.includes(longCommand),
        "the whole command is not rendered into the widget");

    // Selecting the transaction pins its complete invocation details.
    messageFor(harness.dom, "rec-1").dispatch("click");
    harness.app.widgets.flextool.refresh();

    assert.equal(harness.app.widgets.flextool.presentedKey(), "rec-1");

    const payload = flextoolPayload(harness.dom);
    assert.ok(payload !== null, "the complete payload is presented in FlexTool");
    assert.ok(payload.includes(longCommand),
        "the complete command is presented whole in FlexTool");
    assert.ok(payload.includes("bash.run"),
        "the canonical operation is presented whole in FlexTool");
    assert.ok(payload.includes("Run the focused regression suite"),
        "the stated purpose is presented whole in FlexTool");

    // The committed record is unchanged by selection.
    assert.equal(harness.app.state.history[0], invocation,
        "the committed invocation record is preserved exactly");
});

test("a tool result is a compact transaction: the Result prefix, sequence, operation, outcome indicator and a bounded preview", () =>
{
    const harness = createHarness([invocation, result]);

    harness.app.widgets.conversation.refresh();

    const message = messageFor(harness.dom, "rec-1:result");
    const body = message.querySelector(".message-body");

    // The whole entry carries the compact class and its metadata head stays empty,
    // so the transaction occupies one line, not two.
    assert.ok(message.classList.contains("compact"),
        "the whole entry carries the compact transaction class");
    assert.equal(message.querySelector(".message-head").textContent, "",
        "the metadata head stays empty");
    assert.ok(body.classList.contains("compact"),
        "the transaction body is marked compact");

    // The Result prefix, sequence number, associated operation and outcome
    // indicator render inline on one horizontal line.
    assert.ok(body.textContent.startsWith("Result #2  bash.run ✓ "),
        "the Result prefix, sequence, operation and outcome indicator render inline");

    // The successful outcome indicator is the coloured span derived from the
    // status the engine committed.
    const indicator = body.querySelector(".result-indicator-success");
    assert.ok(indicator !== null, "the successful indicator is a coloured span");
    assert.equal(indicator.textContent.trim(), "✓", "the successful indicator is ✓");

    // The whole output is never rendered into the widget; only a short preview.
    assert.ok(!body.textContent.includes(toolOutput),
        "the whole tool output is not rendered into the widget");

    // The size the preview hides is stated.
    assert.ok(body.textContent.includes(toolOutput.length + " characters"),
        "the clipped preview states the size it hides");

    assert.ok(body.textContent.length < toolOutput.length,
        "the rendered description stays bounded");

    // A result whose invocation is not identifiable stays concisely identifiable
    // rather than mislabelled.
    const orphan = { ...result, id: "rec-9", seq: 9, parentId: "", payload: "{}" };
    const orphanHarness = createHarness([orphan]);

    orphanHarness.app.widgets.conversation.refresh();

    const orphanBody = messageFor(orphanHarness.dom, "rec-9").querySelector(".message-body");

    assert.ok(orphanBody.textContent.startsWith("Result #9  result "),
        "an unidentifiable result presents its preview concisely");

    // The committed records are unchanged.
    assert.equal(harness.app.state.history[1], result,
        "the committed result record is preserved exactly");
});

test("reasoning entries are compact transactions while responses remain complete and bold", () =>
{
    const harness = createHarness([reasoning, response]);

    harness.app.widgets.conversation.refresh();
    const reasoningBody = messageFor(harness.dom, "rec-3").querySelector(".message-body");
    const responseBody = messageFor(harness.dom, "rec-4").querySelector(".message-body");

    // The reasoning entry is the compact single-line transaction: the type and
    // sequence number render inline beside the preview, which ends at the first
    // sentence boundary with an ellipsis for the rest. The whole entry carries
    // the compact class and its metadata head stays empty.
    assert.equal(reasoningBody.textContent, "reasoning #3  First I inspect the registry …");
    assert.ok(reasoningBody.classList.contains("compact"), "the reasoning transaction is compact");
    assert.ok(reasoningBody.classList.contains("verbal"), "the reasoning text keeps the bold purple typography");

    // The actual assistant response remains presented complete: never
    // summarized, truncated or clipped, with its formatting intact.
    assert.equal(responseBody.textContent, response.content,
        "the complete response content is presented whole");
    assert.ok(responseBody.classList.contains("verbal"), "the response body is marked bold");

    // The stylesheet applies the weight, the one-line transaction shape and
    // reveals the copy control on hover and keyboard focus.
    const stylesheet = readFileSync(stylesheetPath, "utf8");

    assert.match(stylesheet, /\.message \.message-body\.verbal\s*\{[^}]*font-weight: 600/,
        "the verbal bodies are styled bold");
    assert.match(stylesheet, /\.message\.kind-thinking\.compact \.message-body\s*\{[^}]*white-space: nowrap/,
        "the reasoning transaction is styled as one line");
    assert.match(stylesheet, /\.message\.kind-tool_invocation\.compact\s*\{[^}]*padding: 3px 10px/,
        "the tool-invocation transaction carries the compact padding");
    assert.match(stylesheet, /\.message\.kind-tool_invocation\.compact \.message-head\s*\{[^}]*display: none/,
        "the tool-invocation transaction's metadata head is hidden");
    assert.match(stylesheet, /\.message\.kind-tool_invocation\.compact \.message-body\s*\{[^}]*white-space: nowrap/,
        "the tool-invocation transaction is styled as one line");
    assert.match(stylesheet, /\.message\.kind-tool_invocation\.compact \.message-body\s*\{[^}]*color: var\(--tool-call\)/,
        "the tool-invocation transaction keeps the tool-call colour");
    assert.match(stylesheet, /\.message \.message-copy-button\s*\{[^}]*opacity: 0/,
        "the copy control is hidden until hover or focus");
    assert.match(stylesheet, /\.message:hover \.message-copy-button/,
        "hover reveals the copy control");
    assert.match(stylesheet, /\.message:focus-within \.message-copy-button/,
        "keyboard focus reveals the copy control");

    // The committed records are unchanged.
    assert.equal(harness.app.state.history[0], reasoning);
    assert.equal(harness.app.state.history[1], response);
});

test("the per-item copy control copies the complete committed content, never the preview", async () =>
{
    const harness = createHarness([invocation, result]);

    harness.app.widgets.conversation.refresh();

    // Another entry is pinned first, so copying is observed not to change it.
    messageFor(harness.dom, "rec-1").dispatch("click");

    const resultMessage = messageFor(harness.dom, "rec-1:result");
    const copyButton = resultMessage.querySelector(".message-copy-button");

    assert.ok(copyButton !== null, "every transcript item carries a copy control");
    assert.equal(copyButton.dataset.recordKey, "rec-1:result",
        "the copy control belongs to its own entry");
        assert.equal(resultMessage.children[0], copyButton,
        "the copy control sits at the top of the entry");

    copyButton.dispatch("click");
    await settle();

    harness.app.widgets.conversation.refresh();

    // The complete original content is copied, whole — not the concise preview.
    assert.equal(harness.clipboardWrites.length, 1);
    assert.equal(harness.clipboardWrites[0], toolOutput + "\n\n{\"status\":\"succeeded\"}",
        "the complete committed content of the entry is copied");
    assert.ok(harness.clipboardWrites[0].includes(toolOutput),
        "the whole tool output is copied, not its preview");

    // The success is stated on that item alone.
    const feedback = resultMessage.querySelector(".copy-feedback");

    assert.equal(feedback.textContent, "copied");
    assert.ok(feedback.classList.contains("copy-confirmation"));

    const otherFeedback = messageFor(harness.dom, "rec-1").querySelector(".copy-feedback");

    assert.equal(otherFeedback.textContent, "",
        "the copy feedback belongs to its own item alone");

    // Copying did not change the selected record: the pinned choice is the one
    // the operator made by clicking, untouched by the copy.
    assert.equal(harness.app.widgets.flextool.selectedRecordKey(), "rec-1");

    // The committed records are unchanged by the copy.
    assert.equal(harness.app.state.history[1], result);
});

test("a copy failure is clearly stated on that item and leaves the selection alone", async () =>
{
    const harness = createHarness([result]);

    // The clipboard API refuses the write; the synchronous fallback is absent.
    harness.dom.window.navigator = {
        clipboard: {
            writeText: async () =>
            {
                throw new Error("clipboard unavailable");
            }
        }
    };

    harness.app.widgets.conversation.refresh();

    messageFor(harness.dom, "rec-1:result").dispatch("click");
    const pinnedBefore = harness.app.widgets.flextool.selectedRecordKey();

    const copyButton = messageFor(harness.dom, "rec-1:result").querySelector(".message-copy-button");

    copyButton.dispatch("click");
    await settle();

    harness.app.widgets.conversation.refresh();

    const feedback = messageFor(harness.dom, "rec-1:result").querySelector(".copy-feedback");

    assert.match(feedback.textContent, /clipboard copy failed/,
        "the failure is stated clearly on the item");
    assert.ok(feedback.classList.contains("error-text"));

    // The selection is untouched by the failed copy.
    assert.equal(harness.app.widgets.flextool.selectedRecordKey(), pinnedBefore);
    assert.equal(harness.clipboardWrites.length, 0);
});

test("copying does not interfere with selecting text", async () =>
{
    const harness = createHarness([result]);

    harness.app.widgets.conversation.refresh();

    // The operator is selecting text inside the entry.
    harness.dom.setSelectionText("selected output text");

    const copyButton = messageFor(harness.dom, "rec-1:result").querySelector(".message-copy-button");

    copyButton.dispatch("click");
    await settle();

    harness.app.widgets.conversation.refresh();

    // The text selection is left alone and the record is not pinned.
    assert.equal(harness.dom.window.getSelection().toString(), "selected output text");
    assert.equal(harness.app.widgets.flextool.selectedRecordKey(), "");

    // The complete content was still copied.
    assert.equal(harness.clipboardWrites.length, 1);
    assert.equal(harness.clipboardWrites[0], toolOutput + "\n\n{\"status\":\"succeeded\"}");
});

test("committed records are unchanged by presentation and copying", async () =>
{
    const history = [invocation, result, reasoning, response];
    const snapshot = JSON.parse(JSON.stringify(history));

    const harness = createHarness(history);

    harness.app.widgets.conversation.refresh();

    // Selecting and copying leave every committed record exactly as committed.
    messageFor(harness.dom, "rec-1:result").dispatch("click");

    messageFor(harness.dom, "rec-3").querySelector(".message-copy-button").dispatch("click");
    await settle();

    harness.app.widgets.conversation.refresh();

    assert.deepEqual(harness.app.state.history, snapshot,
        "presentation and copying never alter the committed records");

    // The complete original content stays accessible in FlexTool for the
    // selected record.
    harness.app.widgets.flextool.refresh();

    assert.equal(harness.app.widgets.flextool.presentedKey(), "rec-1:result");
    assert.ok(harness.clipboardWrites.length >= 1);
});

// A committed supervisor mission instruction: the engine's own continuation
// obligation, committed with role "supervisor" and never genuine operator
// authorship.
const supervisorInstruction = {
    id: "rec-5", seq: 5, kind: "mission_instruction", role: "supervisor",
    content: " Continue the outstanding work, or state an explicit mission disposition"
             + " (continue, complete, await_operator) through the mission.disposition capability.",
    payload: JSON.stringify({ provenance: "automatic", cause: "settled-without-tools",
                              obligationId: "obligation-session-a-1" }),
    recordedAt: "2026-12-22T03:29:13Z"
};

// A genuine operator message: committed as a user message, always displayed.
const operatorMessage = {
    id: "rec-6", seq: 6, kind: "user_message", role: "user",
    content: "the operator explicitly requested continuation",
    payload: "{}",
    recordedAt: "2026-12-22T03:29:14Z"
};

test("the supervisor continuation obligation is hidden when show system events is off", () =>
{
    // The choice is disabled by default (no stored value).
    const harness = createHarness([supervisorInstruction, operatorMessage]);

    harness.app.widgets.conversation.refresh();

    assert.equal(messageFor(harness.dom, "rec-5"), null,
        "the supervisor continuation obligation is hidden when the choice is off");
    assert.ok(messageFor(harness.dom, "rec-6") !== null,
        "the genuine operator message is always displayed");
});

test("the supervisor continuation obligation is shown when show system events is on", () =>
{
    const storage = createStorage();
    storage.setItem("moriarty-show-system-events", "on");

    const dom = createDom(storage);
    dom.panel("conversation-body");
    dom.panel("conversation-controls");
    dom.panel("flextool-body");

    dom.window.navigator = { clipboard: { writeText: async () => {} } };

    const loaded = loadInterface(dom);

    const app =
    {
        state: { selectedSession: "session-a", history: [supervisorInstruction, operatorMessage] },
        widgets: {},
        requestRender() {},
        invoke: async () => { throw new Error("no engine authority"); }
    };

    app.widgets.conversation = loaded.initConversation(app);
    app.widgets.flextool = loaded.initFlexTool(app);
    app.widgets.conversation.mount();
    app.widgets.flextool.mount();

    app.widgets.conversation.refresh();

    assert.ok(messageFor(dom, "rec-5") !== null,
        "the supervisor continuation obligation is displayed when the choice is on");
    assert.ok(messageFor(dom, "rec-6") !== null,
        "the genuine operator message is displayed when the choice is on");
});
