// Controlled reproduction of the git.status hang: a fresh isolated engine on
// port 1702, one session associated with a non-Git workspace, and the exact
// git.status invocation the browser's selection chain issues.
import vm from "node:vm";
import { readFileSync } from "node:fs";

const protocolSource = readFileSync(new URL("../engine/web/js/protocol.js", import.meta.url), "utf8");

const context = vm.createContext({
    WebSocket: globalThis.WebSocket,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    window: {
        location: { protocol: "http:", host: "127.0.0.1:1702" },
        setTimeout: (callback, delay) => setTimeout(callback, delay)
    },
    console
});

vm.runInContext(protocolSource, context, { filename: "protocol.js" });
vm.runInContext("globalThis.ProtocolClient = ProtocolClient;", context);

const client = new context.ProtocolClient("git-hang-repro");
client.connect();

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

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
            cutoff = setTimeout(() => resolve({ timedOut: true }), cutoffMs);
        })
    ]);

    clearTimeout(cutoff);

    if (answer.timedOut === true)
    {
        console.log(`  ${operation}: NO ANSWER after ${Date.now() - start} ms (cutoff ${cutoffMs} ms)`);
        return null;
    }

    if (answer.ok)
        console.log(`  ${operation}: answered after ${Date.now() - start} ms:`,
            JSON.stringify(answer.content).slice(0, 300));
    else
        console.log(`  ${operation}: rejected after ${Date.now() - start} ms: ${answer.error.message}`);

    return answer.ok ? answer.content : null;
}

const hardStop = setTimeout(() =>
{
    console.log("hard stop: the reproduction never finished");
    client.socket.close();
    process.exit(2);
}, 90000);

async function main()
{
    for (let attempt = 0; attempt < 30 && !client.connected; attempt++)
        await settle();

    if (!client.connected)
    {
        console.log("never connected");
        process.exit(1);
    }

    const projects = await timed("projects.register",
        { workspace: "/tmp/moriarty-repro/ws", name: "repro-non-git" }, 10000);

    const list = await client.invoke("projects.list", {});
    const registered = (list.content.projects || []).find(
        (project) => project.workspaceRoot === "/tmp/moriarty-repro/ws");

    if (registered === undefined)
    {
        console.log("the project was not registered");
        clearTimeout(hardStop);
        client.socket.close();
        process.exit(1);
    }

    const sessionId = "repro-session-" + Date.now();

    const created = await timed("session.create",
        { sessionId, projectScope: registered.id, title: "repro", mission: "" }, 10000);

    if (created === null)
    {
        clearTimeout(hardStop);
        client.socket.close();
        process.exit(1);
    }

    console.log("git.status for the session associated with the non-Git workspace:");
    await timed("git.status", { sessionId }, 20000);

    // A session with no project association answers quickly, as the control.
    const unassociated = "repro-unassociated-" + Date.now();
    await timed("session.create", { sessionId: unassociated, title: "unassociated", mission: "" }, 10000);
    console.log("git.status for the unassociated session (control):");
    await timed("git.status", { sessionId: unassociated }, 20000);

    clearTimeout(hardStop);
    client.socket.close();
    process.exit(0);
}

main().catch((error) =>
{
    console.error("repro error:", error);
    clearTimeout(hardStop);
    client.socket.close();
    process.exit(1);
});