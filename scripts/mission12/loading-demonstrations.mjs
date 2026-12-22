//
// loading-demonstrations.mjs — the Mission 12 acceptance demonstrations against
// the isolated Mission 12 database (3,678 committed records) on a real running
// engine, exercising the real browser code over the real WebSocket transport.
//
// Demonstrations:
//   1. complete history retrieval without missing or duplicate records
//   2. visible loading progress during retrieval
//   3. correct session switching during retrieval
//   4. incremental record delivery following an engine commit
//   5. correct synchronization following an interrupted retrieval and
//      reconnection
//   6. independent responsiveness of dashboard loads during history retrieval
//   7. multiple connected participants both receive the notifications
//
// Usage:
//   node scripts/mission12/loading-demonstrations.mjs --port=1799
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

const port = Number(args.port ?? 1799);
const webDirectory = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "engine/web/js");
const sessionId = "mission12-session";
const otherSessionId = "mission12-other";
const seededRecords = 3678;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const results = [];
let failed = false;

function report(name, passed, detail)
{
    results.push({ demonstration: name, passed, detail });

    if (!passed)
        failed = true;

    console.log((passed ? "PASS " : "FAIL ") + name + (detail !== "" ? " — " + detail : ""));
}

function loadInterface()
{
    const dom = createDom();
    dom.panel("conversation-body");
    dom.panel("conversation-controls");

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

    for (const file of ["time-format.js", "protocol.js", "widgets/flextool-registry.js",
                        "widgets/loading-overlay.js", "widgets/conversation.js"])
        vm.runInContext(readFileSync(path.join(webDirectory, file), "utf8"), context, { filename: file });

    vm.runInContext("globalThis.ProtocolClient = ProtocolClient; globalThis.initConversation = initConversation;", context);

    return { context, dom };
}

async function connectClient(context)
{
    const client = new context.ProtocolClient("mission12-demo");
    client.connect();

    const deadline = Date.now() + 10000;

    while (!client.connected && Date.now() < deadline)
        await sleep(25);

    if (!client.connected)
        throw new Error("the demonstration client could not connect to the engine");

    return client;
}

function createConversation(context, client)
{
    const app = {
        state: { selectedSession: sessionId, history: [] },
        widgets: { flextool: { selectedRecordKey: () => "" } },
        requestRender() {},
        invoke: (operation, callArguments) => client.invoke(operation, callArguments),
        client
    };

    const conversation = context.initConversation(app);
    conversation.mount();

    client.onMessage("notify", (message) =>
    {
        if (message.topic !== "session.records")
            return;

        conversation.fetchIncremental().catch(() => {});
    });

    return { app, conversation };
}

function chronologySorted(history)
{
    for (let index = 1; index < history.length; ++index)
    {
        const previous = history[index - 1];
        const current = history[index];

        const previousKey = chronologyKey(previous);
        const currentKey = chronologyKey(current);

        if (Number.isFinite(previousKey) && Number.isFinite(currentKey) && currentKey < previousKey)
            return false;
    }

    return true;
}

function chronologyKey(record)
{
    if (typeof record.originAtMs === "number" && Number.isFinite(record.originAtMs) && record.originAtMs > 0)
        return record.originAtMs;

    if (typeof record.recordedAt === "string")
    {
        const parsed = Date.parse(record.recordedAt);
        if (Number.isFinite(parsed))
            return parsed;
    }

    return Number.POSITIVE_INFINITY;
}

async function main()
{
    const { context, dom } = loadInterface();

    const client = await connectClient(context);
    const { app, conversation } = createConversation(context, client);

    // --- Demonstration 1: complete retrieval, no missing or duplicate records
    {
        const startedAt = Date.now();

        await conversation.loadHistory();

        const history = app.state.history;
        const ids = history.map((record) => record.id);
        const unique = new Set(ids);

        let seededPresent = 0;

        for (let index = 1; index <= seededRecords; ++index)
            if (unique.has("m12-record-" + index))
                ++seededPresent;

        const passed = history.length >= seededRecords && unique.size === ids.length &&
            seededPresent === seededRecords && chronologySorted(history);

        report("complete retrieval without missing or duplicate records", passed,
            history.length + " records presented in " + (Date.now() - startedAt) + " ms; " +
            seededPresent + " seeded records present exactly once; chronology sorted");
    }

    // --- Demonstration 2: visible loading progress during retrieval
    {
        const demoStart = Date.now();
        let settled = false;
        let sawProgress = false;
        let sawCounts = false;

        // A fresh retrieval with progress sampling while it is underway.
        const loadPromise = conversation.loadHistory().then(() => { settled = true; });

        while (!settled && Date.now() - demoStart < 20000)
        {
            const body = dom.document.getElementById("conversation-body");
            const overlay = body.querySelector(".loading-overlay");

            if (overlay !== null && overlay.textContent.includes("Loading conversation history"))
            {
                sawProgress = true;

                if (/[\d,]+ of [\d,]+ records|total not reported/.test(overlay.textContent))
                    sawCounts = true;
            }

            await sleep(10);
        }

        await loadPromise;

        report("visible loading progress during retrieval", sawProgress && sawCounts,
            sawProgress ? "progress was presented while retrieval was underway"
                        : "no progress sample was observed");
    }

    // --- Demonstration 3: session switching during retrieval
    {
        app.state.selectedSession = sessionId;

        let firstSettled = false;
        const firstLoad = conversation.loadHistory().then(() => { firstSettled = true; });

        await sleep(150);

        // Switch during retrieval; the superseded retrieval is discarded safely.
        app.state.selectedSession = otherSessionId;
        const secondLoad = conversation.loadHistory();

        await Promise.all([firstLoad, secondLoad]);

        const history = app.state.history;
        const allOther = history.every((record) => record.sessionId === otherSessionId ||
            record.id.startsWith("m12-other-"));

        const passed = history.length === 20 && allOther &&
            history.every((record) => !record.id.startsWith("m12-record-"));

        report("correct session switching during retrieval", passed,
            history.length + " records of the switched session; superseded windows discarded");
    }

    // --- Demonstration 4: incremental delivery following an engine commit
    {
        app.state.selectedSession = sessionId;
        await conversation.loadHistory();

        const before = app.state.history.length;
        const submittedAt = Date.now();

        await client.invoke("session.agent.submit", {
            sessionId,
            content: "Mission 12 incremental delivery probe."
        });

        let deliveredMs = null;

        while (Date.now() - submittedAt < 15000)
        {
            if (app.state.history.length > before)
            {
                deliveredMs = Date.now() - submittedAt;
                break;
            }

            await sleep(20);
        }

        const probe = app.state.history.find((record) =>
            typeof record.content === "string" && record.content.includes("Mission 12 incremental delivery probe"));

        report("incremental record delivery following an engine commit",
            deliveredMs !== null && probe !== undefined,
            deliveredMs !== null ? "delivered in " + deliveredMs + " ms after acknowledgement"
                                : "the committed record was not presented");
    }

    // --- Demonstration 5: interrupted retrieval and reconnection
    {
        app.state.selectedSession = sessionId;

        const interruptedLoad = conversation.loadHistory();

        await sleep(300);

        // Interrupt the connection mid-retrieval. The outstanding requests of the
        // interrupted retrieval are settled as lost; its failure is presented,
        // never concealed.
        client.socket.close();

        await interruptedLoad.catch(() => {});

        // Wait for the automatic reconnection.
        const reconnectDeadline = Date.now() + 10000;

        while (!client.connected && Date.now() < reconnectDeadline)
            await sleep(50);

        // Reconnection reconstructs the view from authoritative engine state.
        await conversation.loadHistory().catch(() => {});

        const history = app.state.history;
        const ids = history.map((record) => record.id);
        const unique = new Set(ids);

        let seededPresent = 0;

        for (let index = 1; index <= seededRecords; ++index)
            if (unique.has("m12-record-" + index))
                ++seededPresent;

        const passed = unique.size === ids.length && seededPresent === seededRecords;

        report("correct synchronization following interrupted retrieval and reconnection",
            passed,
            history.length + " records; " + seededPresent + " seeded records present exactly once");
    }

    // --- Demonstration 6: independent responsiveness during history retrieval
    {
        app.state.selectedSession = sessionId;

        let historySettled = false;
        const historyLoad = conversation.loadHistory().then(() => { historySettled = true; });

        // The independent authoritative loads settle while history retrieval is
        // still underway.
        const nowResult = await client.invoke("session.now", { sessionId }).catch(() => null);
        const agentResult = await client.invoke("session.agent.status", { sessionId }).catch(() => null);
        const contextResult = await client.invoke("session.context", { sessionId }).catch(() => null);
        const todoResult = await client.invoke("session.todo.list", { sessionId }).catch(() => null);

        const independent = nowResult !== null && agentResult !== null &&
            contextResult !== null && todoResult !== null && !historySettled;

        await historyLoad;

        report("independent responsiveness of dashboard loads during history retrieval",
            independent,
            independent ? "NOW, agent status, context and TODOs settled while history retrieval was underway"
                        : "an independent load failed or history settled first");
    }

    // --- Demonstration 7: multiple connected participants receive notifications
    {
        app.state.selectedSession = sessionId;
        await conversation.loadHistory();

        const secondClient = await connectClient(context);

        const notificationsA = [];
        const notificationsB = [];

        client.onMessage("notify", (message) => notificationsA.push(message.topic));
        secondClient.onMessage("notify", (message) => notificationsB.push(message.topic));

        await client.invoke("session.agent.submit", {
            sessionId,
            content: "Mission 12 multi-participant probe."
        });

        const deadline = Date.now() + 10000;

        while ((!notificationsA.includes("session.records") || !notificationsB.includes("session.records"))
            && Date.now() < deadline)
            await sleep(50);

        report("multiple connected participants both receive the notifications",
            notificationsA.includes("session.records") && notificationsB.includes("session.records"),
            "both participants received the committed-change notification");

        secondClient.socket.close();
    }

    client.socket.close();

    console.log(JSON.stringify({ demonstrations: results }, null, 2));

    if (failed)
        process.exitCode = 1;
}


await main().catch((error) =>
{
    console.error("demonstrations failed: " + error.message);
    process.exitCode = 1;
});