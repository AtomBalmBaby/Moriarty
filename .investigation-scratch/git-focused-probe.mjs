// Focused probe: git.status for the hung session, with a long window and a
// follow-up call to check whether the connection stays usable.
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

const client = new context.ProtocolClient("focused-probe");

client.connect();

const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));

async function main()
{
    for (let attempt = 0; attempt < 20 && !client.connected; attempt++)
        await settle();

    if (!client.connected)
    {
        console.log("the probe never connected");
        process.exit(1);
    }

    const sessionId = "session-1797909754958-33076q";
    console.log("probing git.status for", sessionId);

    const start = Date.now();

    try
    {
        const status = await client.invoke("git.status", { sessionId });
        console.log("answered after", Date.now() - start, "ms:",
            JSON.stringify(status.content).slice(0, 300));
    }
    catch (error)
    {
        console.log("failed after", Date.now() - start, "ms:", error.message);
    }

    // Does the connection stay usable afterwards?
    try
    {
        const list = await client.invoke("session.list", {});
        console.log("session.list still answers:", (list.content.sessions || []).length, "sessions");
    }
    catch (error)
    {
        console.log("session.list failed afterwards:", error.message);
    }

    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.log("probe error:", error.message);
    process.exit(1);
});