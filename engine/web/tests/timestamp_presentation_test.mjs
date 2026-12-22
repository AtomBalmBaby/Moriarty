//
// timestamp_presentation_test.mjs — focused regression coverage for timestamp
// semantics (Mission 11.6, issue 3).
//
// Persistent storage stays timezone-independent: an originating epoch-millisecond
// value captured when the information actually originated, kept beside the
// database commitment time. Presentation formats each item's own originating
// creation timestamp in the operator's browser-local timezone through one shared
// boundary, and where an originating timestamp was never captured the actual
// recorded timestamp is used. Nothing earlier is fabricated, and commitment time
// never stands in for origin.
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

const scriptDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js");
const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

const widgetFiles =
[
    "flextool-registry.js",
    "content-subject.js",
    "content-default.js",
    "content-host.js",
    "loading-overlay.js",
    "conversation.js",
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
        "globalThis.loaded = { subjectFromRecord, subjectFromActivity, initConversation,"
        + " formatEpochMillis, formatRecordTimestamp, recordOriginMillis, timestampIsOrigin };",
        context);

    return context.loaded;
}

// One instant rendered in the operator's browser-local timezone, produced by the
// same boundary the widgets use.
function localRender(millis)
{
    const dom = createDom();
    const { formatEpochMillis } = loadInterface(dom);

    return formatEpochMillis(millis);
}

// ---------------------------------------------------------------------------

test("an item presents its own originating timestamp, not the commitment time", () =>
{
    const dom = createDom();
    const loaded = loadInterface(dom);

    // The committed records of a live session: the direction was accepted at one
    // instant and committed at a later one.
    const acceptedAt = Date.parse("2026-12-21T01:43:25Z");
    const committedAt = Date.parse("2026-12-21T01:43:26Z");

    const record = { id: "rec-69", seq: 69, kind: "user_message", role: "user",
        content: "list the tools you have available in this session", payload: "{}",
        recordedAt: new Date(committedAt).toISOString(), originAtMs: acceptedAt };

    const subject = loaded.subjectFromRecord(record);

    assert.equal(loaded.recordOriginMillis(record), acceptedAt);
    assert.equal(loaded.timestampIsOrigin(record), true);

    // The displayed timestamp is the item's own origin, not its commitment time.
    assert.equal(subject.timestamp, localRender(acceptedAt));
    assert.notEqual(subject.timestamp, localRender(committedAt));

    // The stored timezone-independent string is not presented as stored, and the
    // commitment time is not repeated among the other facts.
    assert.ok(!subject.facts.includes(record.recordedAt));
});

test("where an originating timestamp is unavailable the recorded time is used, never an earlier one", () =>
{
    const dom = createDom();
    const loaded = loadInterface(dom);

    const recordedAt = "2026-12-21T04:07:07Z";

    // A record whose origin was never captured reports absence rather than a
    // value substituted from the commitment time or the session creation time.
    const unoriginated = { id: "rec-32", seq: 32, kind: "assistant_response", role: "assistant",
        content: "", payload: "{}", recordedAt };

    const subject = loaded.subjectFromRecord(unoriginated);

    assert.equal(loaded.recordOriginMillis(unoriginated), 0);
    assert.equal(loaded.timestampIsOrigin(unoriginated), false);
    assert.equal(subject.timestampSource, "recorded");
    assert.equal(subject.timestamp, localRender(Date.parse(recordedAt)));

    // A record carrying neither timestamp presents no timestamp at all: nothing
    // is invented in its place.
    const bare = loaded.subjectFromRecord({ id: "rec-1", seq: 1, kind: "event", payload: "{}" });

    assert.equal(bare.timestamp, "");

    // A non-zero origin is the only origin; zero stays absence.
    assert.equal(loaded.recordOriginMillis({ originAtMs: 0, recordedAt }), 0);
});

test("the timestamp is formatted in the browser-local timezone, not as stored UTC", () =>
{
    const dom = createDom();
    const { formatEpochMillis, formatRecordTimestamp } = loadInterface(dom);

    const millis = Date.parse("2026-12-21T01:43:40Z");
    const formatted = formatEpochMillis(millis);

    // One consistent format: date, time of day, and the resolved local zone name.
    assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (zone !== "")
        assert.ok(formatted.endsWith(zone), "the operator's local zone is stated");

    // The stored UTC text is never presented as stored.
    assert.notEqual(formatted, "2026-12-21T01:43:40Z");

    // An unusable instant reports absence; an unparseable stored value is
    // presented exactly as stored rather than converted into an invented one.
    assert.equal(formatEpochMillis(0), "");
    assert.equal(formatEpochMillis(-1), "");
    assert.equal(formatEpochMillis(Number.NaN), "");
    assert.equal(formatRecordTimestamp({ recordedAt: "not a timestamp" }), "not a timestamp");
});

test("WAS presents each record's own timestamp consistently", () =>
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");

    const { initConversation } = loadInterface(dom);

    const acceptedAt = Date.parse("2026-12-20T22:41:07Z");

    const app = {
        state: {
            selectedSession: "session-a",
            history: [{ id: "rec-61", seq: 61, kind: "user_message", role: "user",
                content: "confirm that you deleted the file", payload: "{}",
                recordedAt: "2026-12-20T22:41:08Z", originAtMs: acceptedAt }]
        },
        widgets: {},
        requestRender() {},
        invoke: async () => { throw new Error("this harness holds no engine authority"); }
    };

    app.widgets.conversation = initConversation(app);
    app.widgets.conversation.mount();
    app.widgets.conversation.refresh();

    const head = dom.byId("conversation-body").children[0].children[0].querySelector(".message-head");

    assert.ok(head !== null);
    // The entry states its own originating acceptance timestamp in the operator's
    // local timezone, not the commitment instant and not the stored UTC string.
    assert.ok(head.textContent.includes(localRender(acceptedAt)));
    assert.ok(!head.textContent.includes("2026-12-20T22:41:08Z"));
});

test("NOW presents the originating timestamps of its own items", () =>
{
    const dom = createDom();
    const { subjectFromActivity } = loadInterface(dom);

    const queuedAt = Date.parse("2026-12-21T12:03:16Z");
    const submittedAt = Date.parse("2026-12-21T12:03:17Z");
    const reasoningAt = Date.parse("2026-12-21T12:03:18Z");
    const startedAt = Date.parse("2026-12-21T12:03:19Z");
    const resultAt = Date.parse("2026-12-21T12:03:20Z");
    const settledAt = Date.parse("2026-12-21T12:03:21Z");

    const subject = subjectFromActivity({
        requestId: "infer-session-a-34",
        provider: "openai-compatible",
        model: "qwen",
        queued: true,
        submitted: true,
        terminal: false,
        queuedAtMs: queuedAt,
        submittedAtMs: submittedAt,
        thinkingStartedAtMs: reasoningAt,
        prefillStartedAtMs: submittedAt,
        toolCalls: [{ index: 0, callId: "call-1", functionName: "filesystem_stat",
            startedAtMs: startedAt, resultAtMs: resultAt, complete: true, resultStatus: "succeeded" }]
    }, 1);

    // The activity presents when its request was submitted, and each constituent
    // states when it actually originated.
    assert.equal(subject.timestamp, localRender(submittedAt));

    const constituents = subject.timestampFacts;

    assert.ok(constituents.some((fact) => fact === "reasoning began " + localRender(reasoningAt)));
    assert.ok(constituents.some((fact) => fact === "prefill began " + localRender(submittedAt)));
    assert.ok(constituents.some((fact) => fact === "filesystem_stat began " + localRender(startedAt)));
    assert.ok(constituents.some((fact) => fact === "filesystem_stat result " + localRender(resultAt)));

    // An activity whose origin was never captured states nothing: it does not
    // borrow the session creation time or the observation time.
    const bare = subjectFromActivity({ requestId: "infer-session-a-35" }, 1);

    assert.equal(bare.timestamp, "");
    assert.equal(bare.timestampFacts.length, 0, "an unoriginated activity states no constituent timestamps");
});

test("a settled request states when it settled", () =>
{
    const dom = createDom();
    const { subjectFromActivity } = loadInterface(dom);

    const settledAt = Date.parse("2026-12-21T12:03:23Z");

    const subject = subjectFromActivity({
        requestId: "infer-session-a-46",
        submitted: true,
        terminal: true,
        outcome: "succeeded",
        settledAtMs: settledAt
    }, 1);

    assert.ok(subject.timestampFacts.some((fact) => fact === "settled " + localRender(settledAt)));
});