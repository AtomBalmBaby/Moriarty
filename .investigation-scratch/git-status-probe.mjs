// Probe the running engine's git.status directly over its WebSocket protocol.
import vm from "node:vm";
import { readFileSync } from "node:fs";

const protocolSource = readFileSync(new URL("../engine/web/js/protocol.js", import.meta.url), "utf8");

const location = { protocol: "http:", host: "127.0.0.1:1701" };

const context = vm.createContext({
    WebSocket: globalThis.WebSocket,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    window: {
        location,
        setTimeout: (callback, delay) => setTimeout(callback, delay)
    },
    console
});

vm.runInContext(protocolSource, context, { filename: "protocol.js" });
vm.runInContext("globalThis.ProtocolClient = ProtocolClient;", context);

const client = new context.ProtocolClient("git-status-probe");

client.onStatus((status, detail) =>
{
    console.log("status:", status, detail ?? "");
});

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

    const list = await client.invoke("session.list", {});
    const sessions = (list.content && list.content.sessions) || [];

    // Probe every session: which ones answer, which fail, which hang.
    for (const session of sessions)
    {
        let settled = false;

        const timer = setTimeout(() =>
        {
            if (!settled)
                console.log(session.id, "(title:", session.title, ") -> NO ANSWER within 8s");
        }, 8000);

        try
        {
            const status = await client.invoke("git.status", { sessionId: session.id });
            settled = true;
            clearTimeout(timer);

            const content = status.content || {};
            console.log(session.id, "(title:", session.title, ") ->",
                JSON.stringify({
                    projectName: content.projectName,
                    branch: content.branch,
                    changedCount: content.changedCount,
                    firstUnstaged: content.unstaged && content.unstaged[0]
                }));
        }
        catch (error)
        {
            settled = true;
            clearTimeout(timer);
            console.log(session.id, "(title:", session.title, ") -> FAILED:", error.message);
        }
    }

    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.log("probe error:", error.message);
    process.exit(1);
});