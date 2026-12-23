// Selection-reproduction probe: times every operation the browser's
// selectSession chain awaits for the two most recent sessions, and reports
// the agent status the engine holds for them. Read-only observation.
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

const client = new context.ProtocolClient("selection-repro-probe");
client.connect();

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

// One timed invocation with a hard per-operation cutoff.
async function timed(operation, args, cutoffMs)
{
    const start = Date.now();
    let cutoff = null;

    const answer = await Promise.race([
        client.invoke(operation, args).then(
            (content) => ({ ok: true, content }),
            (error) => ({ ok: false, error })
        ),
        new Promise((resolve) =>
        {
            cutoff = setTimeout(() => resolve({ ok: false, timedOut: true }), cutoffMs);
        })
    ]);

    clearTimeout(cutoff);

    if (answer.timedOut === true)
    {
        console.log(`  ${operation}: NO ANSWER after ${Date.now() - start} ms (cutoff ${cutoffMs} ms)`);
        return null;
    }

    if (answer.ok)
        console.log(`  ${operation}: answered after ${Date.now() - start} ms`);
    else
        console.log(`  ${operation}: rejected after ${Date.now() - start} ms: ${answer.error.message}`);

    return answer.ok ? answer.content : null;
}

const hardStop = setTimeout(() =>
{
    console.log("hard stop: the probe never finished");
    client.socket.close();
    process.exit(2);
}, 120000);

async function main()
{
    for (let attempt = 0; attempt < 20 && !client.connected; attempt++)
        await settle();

    if (!client.connected)
    {
        console.log("never connected");
        process.exit(1);
    }

    const list = await client.invoke("session.list", {});
    const sessions = list.content.sessions || [];

    const sorted = [...sessions].sort((a, b) =>
        String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

    const recent = sorted.slice(0, 2);

    console.log("two most recent sessions:");
    for (const session of recent)
        console.log(`  ${session.id} · updated ${session.updatedAt} · projectScope ${session.projectScope || "(none)"} · workspaceRoot ${session.workspaceRoot || "(none)"}`);

    // Every operation selectSession awaits, in its order, for each recent session.
    for (const session of recent)
    {
        console.log(`chain for ${session.id}:`);
        await timed("session.now", { sessionId: session.id }, 10000);
        await timed("session.agent.status", { sessionId: session.id }, 10000);
        await timed("session.todo.list", { sessionId: session.id }, 10000);
        await timed("session.context", { sessionId: session.id }, 10000);
        await timed("git.status", { sessionId: session.id }, 30000);
        await timed("session.agent.reasoning_budget", { sessionId: session.id }, 10000);
    }

    // The agent status content for the most recent session, exactly as the
    // controls reflect it.
    const status = await client.invoke("session.agent.status", { sessionId: recent[0].id });
    console.log("agent status for", recent[0].id, ":", JSON.stringify(status.content).slice(0, 400));

    clearTimeout(hardStop);
    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.error("probe error:", error);
    clearTimeout(hardStop);
    client.socket.close();
    process.exit(1);
});