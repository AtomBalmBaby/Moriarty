// Instrumented probe: log every inbound message for git.status on the hung
// session, and check the socket lifecycle.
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

const client = new context.ProtocolClient("instrumented-probe");

client.onStatus((status, detail) => console.log("status:", status, detail ?? ""));

// Every inbound message, whatever its kind.
for (const kind of ["result", "notify", "stream", "error", "catalog", "hello"])
    client.onMessage(kind, (message) => console.log("inbound", kind + ":", JSON.stringify(message).slice(0, 400)));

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
    console.log("invoking git.status for", sessionId);

    const timer = setTimeout(() =>
    {
        console.log("no correlated response within 15s");
        client.socket.close();
        process.exit(2);
    }, 15000);

    try
    {
        const status = await client.invoke("git.status", { sessionId });
        clearTimeout(timer);
        console.log("resolved:", JSON.stringify(status.content).slice(0, 300));
    }
    catch (error)
    {
        clearTimeout(timer);
        console.log("rejected:", error.message);
    }

    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.log("probe error:", error.message);
    process.exit(1);
});