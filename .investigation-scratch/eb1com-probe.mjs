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

const client = new context.ProtocolClient("eb1com-probe");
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

    const stop = setTimeout(() =>
    {
        console.log("git.status for M2 test 1 did not answer within 10s");
        client.socket.close();
        process.exit(2);
    }, 10000);

    try
    {
        const status = await client.invoke("git.status", { sessionId: "session-1797877660144-eb1com" });
        clearTimeout(stop);
        console.log("answered:", JSON.stringify({
            projectName: status.content.projectName,
            branch: status.content.branch,
            changedCount: status.content.changedCount,
            firstUnstaged: status.content.unstaged && status.content.unstaged[0]
        }));
    }
    catch (error)
    {
        clearTimeout(stop);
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