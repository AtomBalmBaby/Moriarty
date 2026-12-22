//
// debug-notify.mjs — focused debug of committed-change notification delivery.
//
// Connects, subscribes to diagnostics, commits a record through the engine's
// own authoritative path (session.agent.submit) and observes whether protocol
// notify notifications reach the connected participant.
//
// Usage: node scripts/mission12/debug-notify.mjs --port=1799
//

import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
    process.argv.slice(2).map((argument) =>
    {
        const match = /^--([^=]+)(?:=(.*))?$/.exec(argument);
        return match !== null ? [match[1], match[2] ?? ""] : [argument, ""];
    })
);

const port = Number(args.port ?? 1799);
const webDirectory = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "engine/web/js");

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const context = vm.createContext({
    window: {
        location: { protocol: "http:", host: "localhost:" + port },
        setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
        clearTimeout: (handle) => clearTimeout(handle)
    },
    WebSocket: globalThis.WebSocket,
    TextEncoder,
    TextDecoder
});

vm.runInContext(readFileSync(path.join(webDirectory, "protocol.js"), "utf8"), context, { filename: "protocol.js" });
vm.runInContext("globalThis.ProtocolClient = ProtocolClient;", context);

const client = new context.ProtocolClient("mission12-debug");

const notifies = [];
const diagnosticsRecords = [];

client.onMessage("notify", (message) => notifies.push(message));
client.onStream((message) =>
{
    if (message.topic === "diagnostics")
        diagnosticsRecords.push(message.content);
});

client.connect();

const deadline = Date.now() + 10000;
while (!client.connected && Date.now() < deadline)
    await sleep(25);

if (!client.connected)
{
    console.error("the debug client could not connect");
    process.exitCode = 1;
}
else
{
    await client.invoke("diagnostics.subscribe").catch(() => {});

    const submittedAt = Date.now();

    const submitResult = await client.invoke("session.agent.submit", {
        sessionId: "mission12-session",
        content: "Mission 12 notification debug probe."
    }).catch((error) => ({ error: error.message }));

    console.log("submit settled:", JSON.stringify(submittedAt ? submitResult : submitResult));

    while (notifies.length === 0 && Date.now() - submittedAt < 15000)
        await sleep(50);

    console.log("notify notifications received:", notifies.length);
    console.log("notify topics:", JSON.stringify(notifies.map((message) => message.topic)));

    const last = diagnosticsRecords[diagnosticsRecords.length - 1];

    if (last !== undefined)
    {
        console.log("last diagnostic record invocations:", JSON.stringify(last.invocations ?? null));
        console.log("last diagnostic record counts:", JSON.stringify(last.counts ?? null));
    }

    client.socket.close();
    await sleep(100);
}