// End-to-end verification of the bounded git capture: a fresh isolated engine
// on port 1703 whose PATH leads with a deliberately slow fake git. The status
// probe must answer within the engine's bound, reporting the non-answer
// truthfully, instead of hanging.
import vm from "node:vm";
import { readFileSync } from "node:fs";

const protocolSource = readFileSync(new URL("../engine/web/js/protocol.js", import.meta.url), "utf8");

const context = vm.createContext({
    WebSocket: globalThis.WebSocket,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    window: {
        location: { protocol: "http:", host: "127.0.0.1:1703" },
        setTimeout: (callback, delay) => setTimeout(callback, delay)
    },
    console
});

vm.runInContext(protocolSource, context, { filename: "protocol.js" });
vm.runInContext("globalThis.ProtocolClient = ProtocolClient;", context);

const client = new context.ProtocolClient("git-bound-repro");
client.connect();

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const hardStop = setTimeout(() =>
{
    console.log("hard stop: the verification never finished");
    client.socket.close();
    process.exit(2);
}, 60000);

async function main()
{
    const projects = await client.invoke("projects.register",
        { workspace: "/tmp/moriarty-repro/ws", name: "bound-repro" });

    const registeredId = projects.content && typeof projects.content.id === "string"
        ? projects.content.id : "";

    if (registeredId === "")
    {
        console.log("the project was not registered");
        clearTimeout(hardStop);
        client.socket.close();
        process.exit(1);
    }

    const sessionId = "bound-session-" + Date.now();

    await client.invoke("session.create",
        { sessionId, projectScope: registeredId, title: "bound", mission: "" });


    // The slow fake git: the capture must stay bounded and report the non-answer.
    const start = Date.now();
    let cutoff = null;

    const answer = await Promise.race([
        client.invoke("git.status", { sessionId }).then(
            (content) => ({ ok: true, content }),
            (error) => ({ ok: false, error })
        ),
        new Promise((resolve) =>
        {
            cutoff = setTimeout(() => resolve({ timedOut: true }), 20000);
        })
    ]);

    clearTimeout(cutoff);

    if (answer.timedOut === true)
    {
        console.log("FAIL: git.status never answered within 20s — the capture is not bounded");
        clearTimeout(hardStop);
        client.socket.close();
        process.exit(1);
    }

    const elapsed = Date.now() - start;

    if (answer.ok)
    {
        console.log("FAIL: the slow git answered instead of being bounded:",
            JSON.stringify(answer.content).slice(0, 200));
        clearTimeout(hardStop);
        client.socket.close();
        process.exit(1);
    }

    console.log("PASS: git.status answered after " + elapsed + " ms with the truthful non-answer:");
    console.log("  " + answer.error.message);

    const boundedWithin = elapsed <= 12000;
    console.log(boundedWithin
        ? "PASS: the answer landed within the 10s capture bound"
        : "FAIL: the answer took longer than the capture bound");

    clearTimeout(hardStop);
    client.socket.close();
    process.exit(boundedWithin ? 0 : 1);
}

main().catch((error) =>
{
    console.error("verification error:", error);
    clearTimeout(hardStop);
    client.socket.close();
    process.exit(1);
});