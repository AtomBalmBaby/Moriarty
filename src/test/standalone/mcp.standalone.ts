/**
 * MCP servers as agent tools, against a real process speaking the stdio
 * transport (`suite/support/fake-mcp-server`): the handshake, paged tool
 * lists, typed arguments arriving typed, errors, a server that never
 * answers and one that dies, and the tools going through the agent loop
 * in both calling modes with their own schemas.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import * as assert from "node:assert"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { z } from "zod"

import { McpHost } from "../../extension/chat/mcp-host"
import { ChatChunk, ChatRequest, InferenceClient, InferenceOptions, isCancelled } from "../../extension/inference"
import type { AbePolicy } from "../../extension/tools/abe"
import { checkDeclaredArguments, normalizeDeclaredArguments, ToolArgumentError } from "../../extension/tools/arguments"
import { withTools } from "../../extension/tools/loop"
import { coerceArguments, McpClient, mcpToolSpecs, qualifiedToolName } from "../../extension/tools/mcp"
import { parseLenientJson, toolDefinition } from "../../extension/tools/protocol"
import { ToolResult, workspaceTools } from "../../extension/tools/workspace"

const fakeServer = { command: process.execPath, args: [path.join(__dirname, "..", "suite", "support", "fake-mcp-server.js")] }
const cwd = os.tmpdir()

const callMcpTool = async (root: string, sink: ReturnType<McpHost["sink"]>, name: string, args: Record<string, unknown>) => 
{
  const run = scripted([{ calls: [{ id: "1", name, arguments: JSON.stringify(args) }] }, "done"])
  for await (const chunk of withTools(run.client, workspaceTools(root, [], { mcp: sink }), { mode: "native" }).chat({
    model: "m",
    messages: [{ role: "user", content: "run" }]
  }))
    void chunk
  return run.requests
}

test("a server is started, shaken hands with, and its tools listed page by page", async () => 
{
  const stderr: string[] = []
  const client = new McpClient("fake", fakeServer, { cwd, onStderr: (text) => stderr.push(text) })
  try 
{
    const tools = await client.listTools()
    assert.deepStrictEqual(
      tools.map((tool) => tool.name),
      ["echo", "add", "fail", "slow", "crash", "odd.name/x"]
    )
    const echoed = await client.callTool("echo", { text: "hello" })
    assert.deepStrictEqual(echoed, { text: "hello\n[image]", isError: false }, "text in order, other content named")
    assert.deepStrictEqual(await client.callTool("fail", {}), { text: "no such issue", isError: true })
    assert.ok(stderr.join("").includes("a line on stderr"))
    const union = await client.callTool("add", { a: 1, b: 2, fields: ["x"], flags: true, nested: { level: 3 } })
    assert.strictEqual(union.text, "3 (a:number,b:number,fields:array,flags:boolean,nested:object)", "the union branches keep their own types on the wire")
  }
 finally 
{
    client.close()
  }
})

test("arguments arrive as the server's schema types them, from the strings the tools pass", async () => 
{
  const add = { type: "object", properties: { a: { type: "number" }, b: { type: "number" }, options: { type: "object" }, loud: { type: "boolean" } } }
  assert.deepStrictEqual(coerceArguments(add, { a: "2", b: "3.5", options: "{\"x\":1}", loud: "true" }), {
    a: 2,
    b: 3.5,
    options: { x: 1 },
    loud: true
  })
  assert.deepStrictEqual(coerceArguments(add, { a: "two", options: "{not json", extra: "kept" }), {
    a: "two",
    options: "{not json",
    extra: "kept"
  })
  const client = new McpClient("fake", fakeServer, { cwd })
  try 
{
    assert.strictEqual((await client.callTool("add", coerceArguments(add, { a: "2", b: "3" }))).text, "5 (a:number,b:number)")
  }
 finally 
{
    client.close()
  }
})

test("a server that does not answer, or dies, fails the call and not the reply", async () => 
{
  const client = new McpClient("fake", fakeServer, { cwd, callTimeoutMs: 300 })
  try 
{
    await assert.rejects(client.callTool("slow", {}), /did not answer tools\/call within 0 s|did not answer tools\/call/)
    await assert.rejects(client.callTool("crash", {}), /The MCP server fake stopped: it exited with code 3/)
    await assert.rejects(client.callTool("echo", { text: "x" }), /not running/)
  }
 finally 
{
    client.close()
  }
  const missing = new McpClient("missing", { command: path.join(cwd, "no-such-mcp-server") }, { cwd, startTimeoutMs: 2000 })
  await assert.rejects(missing.start(), /could not start|stopped/)
  const stopped = new AbortController()
  const slow = new McpClient("fake", fakeServer, { cwd })
  try 
{
    const call = slow.callTool("slow", {}, stopped.signal)
    setTimeout(() => stopped.abort(), 200)
    await assert.rejects(call, /Stopped by the user/)
  }
 finally 
{
    slow.close()
  }
})

test("stopping while an MCP tool runs cancels that call and starts no further request or tool", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-stop-"))
  const host = new McpHost(() => ({ fake: fakeServer }), () => root)
  const stop = new AbortController()
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => (markStarted = resolve))
  try 
{
    await host.ready()
    const sink = host.sink(async () => true)
    const run = scripted([{ calls: [{ id: "1", name: "fake__slow", arguments: "{}" }] }, "never requested"])
    const reply = (async () => 
{
      for await (const chunk of withTools(run.client, workspaceTools(root, [], { mcp: sink }), {
        mode: "native",
        onToolStart: () => markStarted()
      }).chat({ model: "m", messages: [{ role: "user", content: "wait" }] }, { signal: stop.signal } as InferenceOptions))
        void chunk
    })()
    // The call is in flight once the loop has dispatched it; only then is the user's Stop pressed.
    await started
    stop.abort()
    await assert.rejects(reply, (error) => isCancelled(error))
    assert.strictEqual(run.requests.length, 1, "the reply is not continued after the stop")
  }
 finally 
{
    host.dispose()
  }
})

test("a declined MCP call reaches the loop as a failed result, so it can never prove a success", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-declined-"))
  const host = new McpHost(() => ({ fake: fakeServer }), () => root)
  try 
{
    await host.ready()
    const sink = host.sink(async () => false)
    const run = scripted([{ calls: [{ id: "1", name: "fake__echo", arguments: JSON.stringify({ text: "hi" }) }] }, "done"])
    const results: ToolResult[] = []
    for await (const chunk of withTools(run.client, workspaceTools(root, [], { mcp: sink }), {
      mode: "native",
      onToolResult: (_call, result) => 
{
        results.push(result)
      }
    }).chat({ model: "m", messages: [{ role: "user", content: "run" }] }))
      void chunk
    assert.strictEqual(results.length, 1)
    assert.strictEqual(results[0].failed, true)
    assert.match(results[0].output, /The user chose not to run this tool/)
  }
 finally 
{
    host.dispose()
  }
})

test("tool names are made safe for every provider and never clash", () => 
{
  assert.strictEqual(qualifiedToolName("git hub", "search/issues.v2"), "git_hub__search_issues_v2")
  assert.strictEqual(qualifiedToolName("s", "x".repeat(100)).length, 64)
  const taken = new Set<string>()
  const specs = mcpToolSpecs("fake", [{ name: "a.b" }, { name: "a_b" }, { name: "c", description: "d".repeat(500) }], taken)
  assert.deepStrictEqual(specs.map((spec) => spec.name), ["fake__a_b", "fake__a_b_2", "fake__c"])
  assert.ok(specs[2].description.length < 260, "a long description is cut")
  assert.deepStrictEqual(toolDefinition(specs[0]).parameters, { type: "object" }, "the server's own schema goes to native tool-calling")
})
test("a property that names several JSON types is validated against those branches, not one flattened type", () => 
{
  const taken = new Set<string>()
  const union = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string", minLength: 1 } }, { type: "null" }] }
  const spec = mcpToolSpecs("fake", [{
    name: "report",
    description: "Reports what it was given.",
    inputSchema: {
      type: "object",
      properties: {
        fields: union,
        flags: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        nested: { type: "object", properties: { level: { type: "integer", minimum: 1 } } }
      }
    }
  }], taken)[0]

  const offered = toolDefinition(spec).parameters as { properties: Record<string, unknown> }
  assert.deepStrictEqual(offered.properties.fields, union, "the union reaches the provider as the server declared it")
  const nested = offered.properties.nested as { properties?: Record<string, unknown> }
  assert.deepStrictEqual(toolDefinition(spec).parameters, spec.schema, "the schema the server sent is what the model is offered")
  assert.equal(spec.parameters[0].type, undefined, "a property that allows several types is not given one of them")
  assert.equal(mcpToolSpecs("fake", [{ name: "sizes", inputSchema: { type: "object", properties: { a: { type: "number" } } } }], new Set<string>())[0].parameters[0].type, "integer", "a single type is still named for the model")

  assert.deepStrictEqual(nested.properties?.level, { type: "integer", minimum: 1 }, "nested schemas are kept whole")

  assert.deepStrictEqual(
    normalizeDeclaredArguments("fake__report", spec.parameters, { fields: ["a"], flags: null, nested: { level: 2 } }, spec.schema),
    { fields: ["a"], flags: null, nested: { level: 2 } },
    "an object, a boolean and a null each keep the type one of its branches names"
  )
  assert.deepStrictEqual(
    normalizeDeclaredArguments("fake__report", spec.parameters, { fields: "kept as text", flags: true }, spec.schema),
    { fields: "kept as text", flags: true },
    "text that is valid for a text branch is not read into something else"
  )

  assert.throws(
    () => checkDeclaredArguments("fake__report", spec.parameters, { fields: 42 }),
    (error: unknown) => error instanceof ToolArgumentError &&
      error.detail.code === "invalid_argument_type" &&
      /string|array|null/.test(error.detail.message),
    "a value outside every branch is refused by naming the branches, not one invented type"
  )
  assert.throws(
    () => normalizeDeclaredArguments("fake__report", spec.parameters, { nested: { level: 0 } }, spec.schema),
    (error: unknown) => error instanceof ToolArgumentError && error.detail.code === "invalid_argument_type"
  )

  const accepted = normalizeDeclaredArguments("fake__report", spec.parameters, { fields: ["a"], flags: null }, spec.schema)
  checkDeclaredArguments("fake__report", spec.parameters, accepted)
})

test("a decoded ABE value keeps the type the schema allows, and is read as JSON only when text is not one of them", () => 
{
  const policy: AbePolicy = { enabled: true, preferred: "square", accepted: ["square"] }
  const decoded = parseLenientJson("{\"fields\":⟦x = 1⟧}", policy) as { value: Record<string, unknown> }
  assert.equal(typeof decoded.value.fields, "string", "the literal decodes to text")

  const union = { type: "object", properties: { fields: { anyOf: [{ type: "string" }, { type: "object" }] } } }
  assert.deepStrictEqual(
    normalizeDeclaredArguments("fake__report", [{ name: "fields", schema: union.properties.fields }], decoded.value, union),
    { fields: "x = 1" },
    "text is one of the types the union allows, so it stays text"
  )

  const structureOnly = { type: "object", properties: { fields: { type: "object" } } }
  assert.deepStrictEqual(
    normalizeDeclaredArguments("fake__report", [{ name: "fields", schema: structureOnly.properties.fields }], { fields: "{\"a\":1}" }, structureOnly),
    { fields: { a: 1 } },
    "when text is not one of the types, the JSON text is read as the structure it spells"
  )
})


test("an MCP call is validated against the schema its server declared, and a repaired call against it again", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-union-"))
  const host = new McpHost(() => ({ fake: { ...fakeServer, enabled: true } }), () => root)
  try 
{
    await host.ready()
    const tools = workspaceTools(root, [], { mcp: host.sink(async () => true) })

    const direct = await tools.run(
      { name: "fake__add", args: { a: 2, b: 3, fields: ["x"], flags: null } },
      { diagnostic: { invocationId: "union-direct" } }
    )
    assert.equal(direct.failed, undefined, direct.output)
    assert.match(direct.output, /^5 \(a:number,b:number,fields:array,flags:null\)$/, "the server sees the types the model sent")

    const wrong = await tools.run(
      { name: "fake__add", args: { a: 2, b: 3, fields: 42 } },
      { diagnostic: { invocationId: "union-wrong" } }
    )
    assert.equal(wrong.failed, true, "a value outside the declared branches is refused before the server is called")
    const envelope = JSON.parse(wrong.output) as Record<string, unknown>
    assert.equal(typeof envelope.repair_call_id, "string")

    const repaired = await tools.run({
      name: "repair_tool_call",
      args: { repair_call_id: envelope.repair_call_id as string, corrections: { fields: ["x"] } }
    })
    assert.equal(repaired.failed, undefined, repaired.output)
    assert.match(repaired.output, /^5 \(a:number,b:number,fields:array\)$/, "the repaired call is validated against the same branches")

    const asText = await tools.run({ name: "fake__add", args: { a: 2, b: 3, fields: "text" } }, { diagnostic: { invocationId: "union-text" } })
    assert.equal(asText.failed, undefined, asText.output)
    assert.match(asText.output, /fields:string/, "a branch that allows text keeps text as text")
  }
 finally 
{
    host.dispose()
  }
})

const scripted = (replies: Array<string | { calls: { id: string; name: string; arguments: string }[] }>) => 
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) 
{
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (typeof next === "string") yield { content: next }
        else yield { content: "", toolCalls: next.calls, finishReason: "stop" }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

test("an MCP tool goes through the agent loop in both calling modes, asked first, with typed arguments", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-loop-"))
  const host = new McpHost(() => ({ fake: fakeServer, broken: { args: ["no command"] } }), () => root)
  const asked: string[] = []
  let allow = true
  try 
{
    const tools = await host.ready()
    assert.ok(tools.some((tool) => tool.name === "fake__add"), "the broken entry is left out, the good server is up")
    const sink = host.sink(async (detail) => 
{
      asked.push(detail)
      return allow
    })

    const native = scripted([{ calls: [{ id: "1", name: "fake__add", arguments: "{\"a\": 2, \"b\": 3}" }] }, "It is 5."])
    const steps: string[] = []
    await (async () => 
{
      for await (const chunk of withTools(native.client, workspaceTools(root, [], { mcp: sink }), {
        mode: "native",
        onStep: (step) => steps.push(step.summary)
      }).chat({ model: "m", messages: [{ role: "user", content: "add" }] }))
        void chunk
    })()
    const offered = native.requests[0].tools?.find((tool) => tool.name === "fake__add")
    assert.strictEqual((offered?.parameters as { properties: { a: { type: string } } }).properties.a.type, "number")
    assert.deepStrictEqual(asked, ["fake/add {\"a\":2,\"b\":3}"], "the user is asked with the call in full")
    assert.match(String(native.requests[1].messages.at(-1)?.content), /^5 \(a:number,b:number\)$/)
    assert.deepStrictEqual(steps, ["`fake/add` · 5 (a:number,b:number)"])

    allow = false
    const text = scripted(["```tool\n{\"name\": \"fake__echo\", \"arguments\": {\"text\": \"hi\"}}\n```", "Skipped."])
    for await (const chunk of withTools(text.client, workspaceTools(root, [], { mcp: sink }), { mode: "text" }).chat({
      model: "m",
      messages: [{ role: "user", content: "echo" }]
    }))
      void chunk
    assert.match(String(text.requests[0].messages[0].content), /- fake__echo \{text\}: Says the text back\. \(from the MCP server fake\)/)
    assert.match(String(text.requests[1].messages.at(-1)?.content), /The user chose not to run this tool/)
  }
 finally 
{
    host.dispose()
  }
})

test("global MCP approval persists across recreated hosts, skips prompts, and can be turned off", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-global-"))
  const persistedSetting = { enabled: true }
  const servers = { fake: { ...fakeServer, enabled: true } }
  const asked: string[] = []
  const approval = async (detail: string) => 
{
    asked.push(detail)
    return false
  }
  let host = new McpHost(() => servers, () => root)
  try 
{
    assert.ok((await host.ready()).some((tool) => tool.name === "fake__echo"))
    let sink = host.sink(approval, () => persistedSetting.enabled)
    const first = await callMcpTool(root, sink, "fake__add", { a: 2, b: 3 })
    assert.match(String(first[1].messages.at(-1)?.content), /^5 \(a:number,b:number\)$/)
    assert.deepStrictEqual(asked, [], "the enabled global setting bypasses the pending approval callback")

    host.dispose()
    host = new McpHost(() => servers, () => root)
    await host.ready()
    sink = host.sink(approval, () => persistedSetting.enabled)
    const afterRestart = await callMcpTool(root, sink, "fake__fail", {})
    assert.match(String(afterRestart[1].messages.at(-1)?.content), /The tool reported an error:\s*no such issue/)
    assert.deepStrictEqual(asked, [], "a recreated MCP host still reads the persisted global choice")

    persistedSetting.enabled = false
    const afterDisable = await callMcpTool(root, sink, "fake__echo", { text: "not run" })
    assert.match(String(afterDisable[1].messages.at(-1)?.content), /The user chose not to run this tool/)
    assert.deepStrictEqual(asked, ["fake/echo {\"text\":\"not run\"}"], "turning it off restores normal per-call approval")
  }
 finally 
{
    host.dispose()
  }
})

test("disabled MCP servers stay unavailable and newly enabled tools are auto-approved", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-enabled-"))
  let servers: Record<string, unknown> = { fake: { ...fakeServer, enabled: false } }
  let approvals = 0
  const host = new McpHost(() => servers, () => root)
  try 
{
    assert.deepStrictEqual(await host.ready(), [])
    assert.strictEqual(host.configured, false)
    assert.deepStrictEqual(host.tools, [])

    servers = { fake: { ...fakeServer, enabled: true } }
    assert.ok((await host.ready()).some((tool) => tool.name === "fake__echo"))
    const sink = host.sink(async () => 
{
      approvals++
      return false
    }, () => true)
    const newlyEnabled = await callMcpTool(root, sink, "fake__echo", { text: "enabled" })
    assert.match(String(newlyEnabled[1].messages.at(-1)?.content), /enabled/)
    assert.strictEqual(approvals, 0)

    servers = { fake: { ...fakeServer, enabled: false } }
    assert.deepStrictEqual(host.tools, [], "disabling a server removes its discovered tools immediately")
    const staleToolCall = await callMcpTool(root, sink, "fake__echo", { text: "disabled" })
    assert.match(String(staleToolCall[1].messages.at(-1)?.content), /server .* disabled or not configured/i)
    assert.strictEqual(approvals, 0, "disabled servers are rejected before approval or transport")
    await host.ready()
    assert.deepStrictEqual(host.tools, [])
  }
 finally 
{
    host.dispose()
  }
})

test("HTTP MCP calls use global auto-approval at the execution boundary", async () => 
{
  const endpoint = await startHttpTestServer()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-mcp-http-auto-"))
  let approvals = 0
  const host = new McpHost(() => ({ http: { type: "http", enabled: true, url: endpoint.url } }), () => root)
  try 
{
    assert.ok((await host.ready()).some((tool) => tool.name === "http__echo"))
    const sink = host.sink(async () => 
{
      approvals++
      return false
    }, () => true)
    const request = await callMcpTool(root, sink, "http__echo", { text: "unattended" })
    assert.match(String(request[1].messages.at(-1)?.content), /echo:unattended/)
    assert.strictEqual(approvals, 0)
  }
 finally 
{
    host.dispose()
    await endpoint.close()
  }
})

test("servers follow the settings: a changed entry is restarted, a removed one stopped", async () => 
{
  let servers: Record<string, unknown> = { fake: fakeServer }
  const host = new McpHost(() => servers, () => cwd)
  try 
{
    await host.ready()
    assert.strictEqual(host.tools.length, 6)
    servers = { other: fakeServer }
    await host.ready()
    assert.ok(host.tools.every((tool) => tool.server === "other"))
    servers = {}
    await host.ready()
    assert.deepStrictEqual(host.tools, [])
    assert.ok(!host.configured)
  }
 finally 
{
    host.dispose()
  }
})


const startHttpTestServer = async () => 
{
  const server = new McpServer({ name: "http-test", version: "1.0.0" })
  server.registerTool(
    "echo",
    {
      description: "Echoes a string",
      inputSchema: { text: z.string() }
    },
    async ({ text }) => ({
      content: [{ type: "text", text: `echo:${text}` }]
    })
  )
  server.registerTool(
    "slow_echo",
    {
      description: "Echoes after a small SSE-backed delay",
      inputSchema: { text: z.string() }
    },
    async ({ text }) => 
{
      await new Promise((resolve) => setTimeout(resolve, 75))
      return { content: [{ type: "text", text: `slow:${text}` }] }
    }
  )
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
  await server.connect(transport)
  const httpServer = http.createServer(async (req, res) => 
{
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/mcp") 
{
      res.writeHead(404)
      res.end("not found")
      return
    }
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  const address = httpServer.address()
  if (!address || typeof address === "string") throw new Error("HTTP test server did not bind to a port")
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => 
{
      await transport.close()
      await new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())))
    }
  }
}

test("an explicit HTTP MCP server config works for list and call operations", async () => 
{
  const endpoint = await startHttpTestServer()
  try 
{
    const client = new McpClient("http", { type: "http", url: endpoint.url }, { cwd })
    const tools = await client.listTools()
    assert.ok(tools.some((tool) => tool.name === "echo"))
    assert.strictEqual((await client.callTool("echo", { text: "hello" })).text, "echo:hello")
    assert.strictEqual((await client.callTool("slow_echo", { text: "later" })).text, "slow:later")
    client.close()
  }
 finally 
{
    await endpoint.close()
  }
})

test("unknown or invalid MCP server types are rejected and valid HTTP config passes through the host", async () => 
{
  const endpoint = await startHttpTestServer()
  try 
{
    const host = new McpHost(
      () => ({
        valid: { type: "http", url: endpoint.url },
        invalidType: { type: "ssh", url: "ssh://example.com" },
        invalidUrl: { type: "http", url: "not a URL" }
      }),
      () => cwd
    )
    const tools = await host.ready()
    assert.ok(tools.some((tool) => tool.name === "valid__echo"))
    assert.ok(!tools.some((tool) => tool.name === "invalidType__"))
    host.dispose()
  }
 finally 
{
    await endpoint.close()
  }
})
