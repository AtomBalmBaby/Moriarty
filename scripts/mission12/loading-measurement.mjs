//
// loading-measurement.mjs — the Mission 12 comparative loading measurement.
//
// It exercises the real browser code (protocol.js, the conversation widget and
// its dependencies) against a real running engine over the real WebSocket
// transport, against the isolated Mission 12 database with 3,678 committed
// records.
//
// Modes:
//   before — the pre-correction interface: the blocking windowed initial load
//            and the repeated full-history polling of the pre-correction
//            orchestrator (history every 1200 ms, NOW every 800 ms, agent
//            status every 1500 ms, context every 2000 ms). The pre-correction
//            widget files are loaded from --web-dir (a preserved copy taken
//            before the correction).
//   after  — the corrected interface: the progressive windowed initial load
//            with its loading overlay and the notification-driven incremental
//            retrieval. No repeated full-history polling exists.
//
// Metrics reported (JSON):
//   initialLoadingMs        — time from selection to the whole history presented
//   firstRecordMs           — time from selection to the first record presented
//   idleRequestsPerMinute   — outbound invocation frames during the idle window
//   idleFramesPerMinute     — all outbound frames during the idle window
//   idleInboundPerMinute    — all inbound frames during the idle window
//   idleRetirementsPerMinute — diagnostic-record retirement-count growth
//   diagnosticRecordsReceived — diagnostic stream records during the idle window
//   incrementalDeliveryMs   — after mode only: commit acknowledgement to
//                              presentation of the newly committed record
//
// Usage:
//   node scripts/mission12/loading-measurement.mjs --mode=before --port=1799 --web-dir=/tmp/m12-before/js --idle-ms=60000
//   node scripts/mission12/loading-measurement.mjs --mode=after  --port=1799 --web-dir=engine/web/js --idle-ms=60000 --demo-incremental
//

import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom } from "../../engine/web/tests/dom-shim.mjs";

const args = Object.fromEntries(
    process.argv.slice(2).map((argument) =>
    {
        const match = /^--([^=]+)(?:=(.*))?$/.exec(argument);
        return match !== null ? [match[1], match[2] ?? ""] : [argument, ""];
    })
);

const mode = args.mode ?? "before";
const port = Number(args.port ?? 1799);
const webDir = args["web-dir"] ?? (mode === "before" ? "/tmp/m12-before/js" : "engine/web/js");
const idleMs = Number(args["idle-ms"] ?? 60000);
const demoIncremental = args["demo-incremental"] === "" || args["demo-incremental"] === "true";
const sessionId = args.session ?? "mission12-session";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const scriptDirectory = path.resolve(repositoryRoot, webDir);

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function loadInterface(dom, files)
{
    const context = vm.createContext({
        document: dom.document,
        window: {
            document: dom.document,
            location: { protocol: "http:", host: "localhost:" + port },
            localStorage: dom.storage,
            getSelection: () => ({ toString: () => "" }),
            WebSocket: globalThis.WebSocket,
            setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
            clearTimeout: (handle) => clearTimeout(handle),
            requestAnimationFrame: (callback) => setTimeout(callback, 0)
        },
        WebSocket: globalThis.WebSocket,
        TextEncoder,
        TextDecoder
    });

    for (const file of files)
        vm.runInContext(readFileSync(path.join(scriptDirectory, file), "utf8"), context, { filename: file });

    return context;
}

async function main()
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");

    const files = ["time-format.js", "protocol.js", "widgets/flextool-registry.js"];

    if (mode === "after")
        files.push("widgets/loading-overlay.js");

    files.push("widgets/conversation.js");

    const context = loadInterface(dom, files);

    vm.runInContext("globalThis.ProtocolClient = ProtocolClient; globalThis.initConversation = initConversation;", context);

    const client = new context.ProtocolClient("mission12-measurement");

    // Frame accounting on both directions of the real protocol client.
    const outbound = { frames: 0, invocations: 0, operations: new Map() };
    const inbound = { frames: 0, kinds: new Map() };

    const originalSend = client.send.bind(client);

    client.send = (message) =>
    {
        outbound.frames += 1;

        if (message.kind === "invoke")
        {
            outbound.invocations += 1;
            outbound.operations.set(message.operation, (outbound.operations.get(message.operation) ?? 0) + 1);
        }

        return originalSend(message);
    };

    const originalHandlePayload = client.handlePayload.bind(client);

    client.handlePayload = (frame) =>
    {
        inbound.frames += 1;

        let kind = "unknown";

        try
        {
            kind = JSON.parse(new TextDecoder().decode(frame)).kind ?? "unknown";
        }
        catch (parseError)
        {
            // A malformed frame is still a frame; it is counted, never ignored.
        }

        inbound.kinds.set(kind, (inbound.kinds.get(kind) ?? 0) + 1);

        return originalHandlePayload(frame);
    };

    // Diagnostic stream observation for retirement churn.
    let diagnosticRecords = 0;
    let retiredCount = 0;

    client.onStream((message) =>
    {
        if (message.topic !== "diagnostics")
            return;

        diagnosticRecords += 1;

        const counts = message.content && message.content.counts;

        if (counts && typeof counts.retired === "number")
            retiredCount = counts.retired;
    });

    // Notification observation for the corrected retrieval lifecycle.
    const notifications = [];

    client.onMessage("notify", (message) => notifications.push(message));

    const app =
    {
        state: { selectedSession: sessionId, history: [] },
        widgets: { flextool: { selectedRecordKey: () => "" } },
        requestRender() {},
        invoke: (operation, callArguments) => client.invoke(operation, callArguments),
        client
    };

    const conversation = context.initConversation(app);
    conversation.mount();

    // Notification-driven incremental delivery mirrors the corrected orchestrator.
    client.onMessage("notify", (message) =>
    {
        if (message.topic !== "session.records")
            return;

        if (app.state.selectedSession === "")
            return;

        conversation.fetchIncremental().catch(() => {});
    });

    client.connect();

    const connectedAt = Date.now();

    while (!client.connected && Date.now() - connectedAt < 10000)
        await sleep(50);

    if (!client.connected)
    {
        console.error("the measurement client could not connect to the engine");
        process.exitCode = 1;
        return;
    }

    try
    {
        await client.invoke("diagnostics.subscribe");
    }
    catch (subscribeError)
    {
        console.error("diagnostics subscription failed: " + subscribeError.message);
    }

    const metrics = { mode, port, sessionId, recordCount: 3678 };

    // --- Initial history loading -------------------------------------------
    const selectionAt = Date.now();

    if (mode === "before")
    {
        // The pre-correction load: blocking windowed retrieval; nothing is
        // presented until every window has been retrieved.
        await conversation.loadHistory();

        metrics.initialLoadingMs = Date.now() - selectionAt;
        metrics.firstRecordMs = metrics.initialLoadingMs;
        metrics.presentedRecords = app.state.history.length;
    }
    else
    {
        // The corrected load: progressive presentation with the overlay.
        const loadPromise = conversation.loadHistory().catch(() => {});

        let firstRecordMs = null;
        let initialLoadingMs = null;

        while (Date.now() - selectionAt < 120000)
        {
            if (firstRecordMs === null && app.state.history.length > 0)
                firstRecordMs = Date.now() - selectionAt;

            const overlay = dom.document.getElementById("conversation-body").querySelector(".loading-overlay");
            const complete = app.state.history.length >= 3678
                && (overlay === null || overlay.className.includes("state-idle"));

            if (initialLoadingMs === null && complete)
            {
                initialLoadingMs = Date.now() - selectionAt;
                break;
            }

            await sleep(25);
        }

        await loadPromise;

        metrics.initialLoadingMs = initialLoadingMs;
        metrics.firstRecordMs = firstRecordMs;
        metrics.presentedRecords = app.state.history.length;
        metrics.progressPresented = progressText(dom);
    }

    // --- Idle window --------------------------------------------------------
    const idleStartAt = Date.now();
    const idleSnapshot = { invocations: outbound.invocations, frames: outbound.frames, inboundFrames: inbound.frames };
    const idleRetired = retiredCount;
    const idleDiagnosticRecords = diagnosticRecords;
    const timers = [];

    if (mode === "before")
    {
        // The pre-correction orchestrator's repeated polling, at its actual
        // intervals: full history every 1200 ms, NOW every 800 ms, agent
        // status every 1500 ms, context every 2000 ms.
        timers.push(setInterval(() => conversation.loadHistory().catch(() => {}), 1200));
        timers.push(setInterval(() =>
            client.invoke("session.now", { sessionId }).catch(() => {}), 800));
        timers.push(setInterval(() =>
            client.invoke("session.agent.status", { sessionId }).catch(() => {}), 1500));
        timers.push(setInterval(() =>
            client.invoke("session.context", { sessionId }).catch(() => {}), 2000));
    }

    await sleep(idleMs);

    for (const timer of timers)
        clearInterval(timer);

    const idleMinutes = (Date.now() - idleStartAt) / 60000;

    metrics.idleWindowMs = Date.now() - idleStartAt;
    metrics.idleRequestsPerMinute = (outbound.invocations - idleSnapshot.invocations) / idleMinutes;
    metrics.idleFramesPerMinute = (outbound.frames - idleSnapshot.frames) / idleMinutes;
    metrics.idleInboundPerMinute = (inbound.frames - idleSnapshot.inboundFrames) / idleMinutes;
    metrics.idleRetirementsPerMinute = (retiredCount - idleRetired) / idleMinutes;
    metrics.diagnosticRecordsReceived = diagnosticRecords - idleDiagnosticRecords;
    metrics.idleOperationMix = Object.fromEntries(outbound.operations);

    // --- Incremental delivery latency (after mode) --------------------------
    if (mode === "after" && demoIncremental)
    {
        const beforePresented = app.state.history.length;
        const submittedAt = Date.now();

        await client.invoke("session.agent.submit", {
            sessionId,
            content: "Mission 12 incremental delivery probe."
        });

        let deliveredMs = null;

        while (Date.now() - submittedAt < 15000)
        {
            if (app.state.history.length > beforePresented)
            {
                deliveredMs = Date.now() - submittedAt;
                break;
            }

            await sleep(20);
        }

        metrics.incrementalDeliveryMs = deliveredMs;
        metrics.incrementalNotificationsReceived = notifications.filter((message) => message.topic === "session.records").length;
    }

    console.log(JSON.stringify(metrics, null, 2));

    client.socket.close();

    await sleep(100);
}

function progressText(dom)
{
    const body = dom.document.getElementById("conversation-body");

    if (body === null)
        return "";

    const progress = body.querySelector(".loading-overlay");

    return progress !== null ? progress.textContent : "";
}

await main().catch((error) =>
{
    console.error("measurement failed: " + error.message);
    process.exitCode = 1;
});