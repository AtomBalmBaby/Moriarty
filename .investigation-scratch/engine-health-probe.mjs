// Does the engine answer any invocation right now?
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

const client = new context.ProtocolClient("health-probe");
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

    const timer = setTimeout(() =>
    {
        console.log("session.list did not answer within 5s — the engine is wedged");
        client.socket.close();
        process.exit(2);
    }, 5000);

    try
    {
        const list = await client.invoke("session.list", {});
        clearTimeout(timer);
        console.log("session.list answered:", (list.content.sessions || []).length, "sessions");
    }
    catch (error)
    {
        clearTimeout(timer);
        console.log("session.list failed:", error.message);
    }

    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.log("probe error:", error.message);
    process.exit(1);
});