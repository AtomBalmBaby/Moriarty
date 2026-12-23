// Long-window probe with a hard cutoff: does git.status for the hung session
// ever answer, and does the connection recover afterwards?
import vm from "node:vm";
import { readFileSync } from "node:fs";

const protocolSource = readFileSync(new URL("../engine/web/js/protocol.js", import.meta.url), "utf8");

const context = vm.createContext({
    WebSocket: globalThis.WebSocket,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    window: {
        location: { protocol: "http:", host: "127.0.0.1:1701" },
        setTimeout: (callback, delay) => setTimeout(callback, delay)
    },
    console
});

vm.runInContext(protocolSource, context, { filename: "protocol.js" });
vm.runInContext("globalThis.ProtocolClient = ProtocolClient;", context);

const client = new context.ProtocolClient("long-probe");
client.connect();

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

async function main()
{
    for (let attempt = 0; attempt < 20 && !client.connected; attempt++)
        await settle();

    if (!client.connected)
    {
        console.log("never connected");
        process.exit(1);
    }

    const sessionId = "session-1797909754958-33076q";
    const start = Date.now();

    const hardStop = setTimeout(() =>
    {
        console.log("still no answer after 90s — the invocation never settles");
        client.socket.close();
        process.exit(2);
    }, 90000);

    console.log("invoking git.status for", sessionId, "- waiting up to 90s");

    try
    {
        const status = await client.invoke("git.status", { sessionId });
        clearTimeout(hardStop);
        console.log("answered after", Date.now() - start, "ms:",
            JSON.stringify(status.content).slice(0, 200));
    }
    catch (error)
    {
        clearTimeout(hardStop);
        console.log("rejected after", Date.now() - start, "ms:", error.message);
    }

    // Does the same connection still work afterwards?
    try
    {
        const list = await client.invoke("session.list", {});
        console.log("session.list afterwards:", (list.content.sessions || []).length, "sessions");
    }
    catch (error)
    {
        console.log("session.list afterwards failed:", error.message);
    }

    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.log("probe error:", error.message);
    process.exit(1);
});