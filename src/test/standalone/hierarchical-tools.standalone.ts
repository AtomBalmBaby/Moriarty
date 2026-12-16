import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { execFileSync } from "node:child_process"
import { MoriartyHierarchyRegistry, moriartyHierarchy } from "../../extension/hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../../extension/hierarchical/vocabulary"
import type { InferenceClient } from "../../extension/inference"
import { withTools } from "../../extension/tools/loop"
import { toolDefinition, toolInstructions } from "../../extension/tools/protocol"
import { toolInstructionCatalog } from "../../extension/tools/tool-instructions"
import { hierarchicalToolsEnabled, HIERARCHICAL_TOOLS_SETTING, type RootSettingsReader, workspaceTools } from "../../extension/tools/workspace"
import { bashTool, registerBashHierarchy } from "../../extension/bash/tool"
import { ExecutionRegistry } from "../../extension/command/execution-registry"

const scratch = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=Moriarty Test", "-c", "user.email=moriarty@example.invalid", ...args], { cwd, encoding: "utf8" })

test("Bash sessions are directly addressable while legacy sessionId syntax remains accepted", async () => {
  const executionId = "exec-session-selected" as never
  let startedSessionId: string | undefined
  let closedSessionId: string | undefined
  const record = {
    executionId, invocationId: "inv-selected", sessionId: "sess-selected", scope: { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: ["/tmp"] },
    command: "pwd", cwd: "/tmp", state: "exited", exitCode: 0, captureMode: "pipes", capturedComplete: "complete", capturedBytes: { stdout: 0, stderr: 0, terminal: 0 }
  }
  const engine = {
    start: async (request: { sessionId?: string }) => {
      startedSessionId = request.sessionId
      return { ...record, sessionId: request.sessionId ?? record.sessionId }
    },
    sessions: {
      list: async () => [],
      create: async () => ({ sessionId: "sess-created", scope: record.scope, cwd: "/tmp", state: "idle", shell: undefined, temporary: false, createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z" }),
      close: async (sessionId: string) => { closedSessionId = sessionId },
      get: async (sessionId: string) => ({ sessionId, state: "closed" })
    }
  } as never
  const tool = bashTool({
    engine, config: {} as never, scope: () => record.scope as never, authorization: () => ({}) as never
  })
  const selected = await tool.run({ expression: 'bash(sess-selected).run("pwd")' })
  assert.strictEqual(startedSessionId, "sess-selected")
  assert.strictEqual(JSON.parse(selected.output).exit, 0)
  const legacy = await tool.run({ expression: 'bash.run("pwd", sessionId="session-legacy")' })
  assert.strictEqual(startedSessionId, "session-legacy")
  assert.strictEqual(JSON.parse(legacy.output).exit, 0)
  await tool.run({ expression: "bash(sess-selected).close()" })
  assert.strictEqual(closedSessionId, "sess-selected")
  const created = await tool.run({ expression: 'bash.sessions("create",cwd="/tmp")' })
  assert.strictEqual(JSON.parse(created.output).result.sessionId, "sess-created")
})
test("Bash model-facing execution output contains text and signed positions", async () => {
 const executionId = "execution-text" as never
 const page = {
   executionId,
   state: "exited",
   chunks: [
     { executionId, sessionId: "session-1", stream: "stdout", sequence: 0, byteOffset: 0, byteLength: 15, bytes: Buffer.from("α界 moriarty\n"), text: "α界 moriarty\n", receivedAt: "2026-12-15T00:00:00.000Z" }
   ],
   nextCursor: { stdout: 15, stderr: 0, terminal: 0 },
   capturedComplete: "complete",
   deliveredComplete: true,
   deliveredBytes: 15,
   availableBytes: 15
 }
 const engine = {
   start: async () => ({
     executionId,
     invocationId: "inv-1",
     sessionId: "session-1",
     scope: { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [scratch("bash-text-")] },
     command: "ls",
     cwd: "/tmp",
     state: "exited",
     exitCode: 0,
     captureMode: "pipes",
     capturedComplete: "complete",
     capturedBytes: { stdout: 15, stderr: 0, terminal: 0 }
   }),
   readOutputPosition: async (_executionId: never, stream: "stdout" | "stderr" | "terminal") => ({
     executionId,
     state: "exited",
     stream,
     text: stream === "stdout" ? "α界 moriarty\n" : "",
     bytesRead: stream === "stdout" ? 15 : 0,
     position: stream === "stdout" ? 15 : 0,
     captureComplete: "complete",
     deliveredComplete: true,
     availableBytes: stream === "stdout" ? 15 : 0
   }),
   searchOutput: async () => ({
      executionId,
      state: "exited",
      matches: [
        { stream: "stdout", byteOffset: 6, byteLength: 8, text: "moriarty-one", line: 1 },
        { stream: "stdout", byteOffset: 15, byteLength: 8, text: "moriarty-two", line: 2 }
      ],
      matchCount: 2,
      deliveredComplete: true,
      hasMore: false
   })
 } as never
 const root = scratch("bash-text-tool-")
 const tool = bashTool({
   engine,
   config: {} as never,
   scope: () => ({ projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }),
   authorization: () => ({}) as never
 })
  const result = await tool.run({ expression: 'bash.run({"command":"ls","cwd":"/tmp"})' })
  assert.doesNotMatch(result.output, /α界 moriarty/)
  const payload = JSON.parse(result.output)
  assert.strictEqual(payload.id, executionId)
  assert.strictEqual(payload.exit, 0)
  const search = await tool.run({ expression: `bash.exec("${executionId}").stdout.grep({"literal":"moriarty"})` })
  const searchPayload = JSON.parse(search.output)
  assert.deepStrictEqual(searchPayload.result, ["moriarty-one", "moriarty-two"])
  assert.doesNotMatch(search.output, /matchCount|hasMore|line/)
})

test("seek, tell and read use signed byte positions with independent reader positions", () => {
  const registry = new ExecutionRegistry()
  const executionId = "execution-position" as never
  registry.accept({
    executionId,
    invocationId: "inv-position",
    sessionId: "session-position",
    scope: { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: ["/tmp"] },
    command: "printf",
    cwd: "/tmp",
    state: "exited",
    captureMode: "pipes",
    capturedComplete: "complete",
    capturedBytes: { stdout: 12, stderr: 0, terminal: 0 }
  } as never)
  const bytes = Buffer.from("abc\ndefghi\n")
  registry.appendChunk({ executionId, sessionId: "session-position" as never, stream: "stdout", sequence: 0, byteOffset: 0, byteLength: bytes.length, bytes, text: bytes.toString("utf8"), receivedAt: "2026-12-15T00:00:00.000Z" })
  const stderr = Buffer.from("ERR\n")
  registry.appendChunk({ executionId, sessionId: "session-position" as never, stream: "stderr", sequence: 1, byteOffset: 0, byteLength: stderr.length, bytes: stderr, text: stderr.toString("utf8"), receivedAt: "2026-12-15T00:00:01.000Z" })
  assert.strictEqual(registry.seek(executionId, "stdout", 4, "SEEK_SET", "reader-a"), 4, "SEEK_SET")
  assert.strictEqual(registry.tell(executionId, "stdout", "reader-a"), 4, "tell after SEEK_SET")
  const read = registry.readPosition(executionId, "stdout", 3, "reader-a")
  assert.strictEqual(read.text, "def")
  assert.strictEqual(read.bytesRead, 3, "read byte count")
  assert.strictEqual(typeof read.position, "number")
  assert.strictEqual(typeof registry.tell(executionId, "stdout", "reader-a"), "number")
  assert.strictEqual(registry.seek(executionId, "stdout", 2, "SEEK_SET", "reader-b"), 2, "independent reader seek")
  assert.strictEqual(registry.tell(executionId, "stdout", "reader-b"), 2)
  assert.strictEqual(registry.seek(executionId, "stderr", 0, "SEEK_SET", "stderr-reader"), 0)
  assert.strictEqual(registry.readPosition(executionId, "stderr", 4, "stderr-reader").text, "ERR\n")
  assert.strictEqual(registry.readPosition(executionId, "terminal", 20, "combined-reader").text, "abc\ndefghi\nERR\n")
  assert.strictEqual(registry.tell(executionId, "stderr", "stderr-reader"), 4, "stderr cursor is independent")
  assert.strictEqual(registry.tell(executionId, "stdout", "reader-b"), 2, "stdout cursor remains independent")
})

test("grep returns complete lines once with absolute line numbers across chunks", () => {
 const registry = new ExecutionRegistry()
 const executionId = "execution-grep" as never
 registry.accept({
   executionId,
   invocationId: "inv-grep",
   sessionId: "session-grep",
   scope: { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: ["/tmp"] },
   command: "ls",
   cwd: "/tmp",
   state: "exited",
   captureMode: "pipes",
   capturedComplete: "complete",
   capturedBytes: { stdout: 44, stderr: 0, terminal: 0 }
 } as never)
 const chunkA = Buffer.from("other\nmori")
 const chunkB = Buffer.from("arty-one moriarty-two\nplain")
 registry.appendChunk({ executionId, sessionId: "session-grep" as never, stream: "stdout", sequence: 0, byteOffset: 0, byteLength: chunkA.length, bytes: chunkA, text: chunkA.toString("utf8"), receivedAt: "2026-12-15T00:00:00.000Z" })
 registry.appendChunk({ executionId, sessionId: "session-grep" as never, stream: "stdout", sequence: 1, byteOffset: chunkA.length, byteLength: chunkB.length, bytes: chunkB, text: chunkB.toString("utf8"), receivedAt: "2026-12-15T00:00:01.000Z" })
 const result = registry.searchOutput(executionId, "moriarty", "literal", "stdout", 100)
 assert.deepStrictEqual(result.matches.map((match) => ({ line: match.line, text: match.text })), [
   { line: 2, text: "moriarty-one moriarty-two" }
 ])
 assert.strictEqual(result.deliveredComplete, true)
 assert.strictEqual(result.hasMore, false)
})

test("man returns concise effective instructions without registry internals", () => {
 const root = scratch("moriarty-man-")
 fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
 git(root, ["init", "-q"])
 workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true })
 const rootMan = moriartyHierarchy.man("root")
 const rootResult = rootMan.result as { conventions: unknown; namespaces: unknown[] }
 assert.ok(rootResult.conventions)
 assert.ok(Array.isArray(rootResult.namespaces))
 const bashMan = moriartyHierarchy.man("bash")
 const text = JSON.stringify(bashMan.result)
 assert.doesNotMatch(text, /hierarchical_manual|hierarchical_discovery/)
 assert.doesNotMatch(text, /shorthandIndex|resultType|parent/)
 assert.match(text, /expression/)
 assert.match(text, /bash\.run|bash\.status|bash\.output/)
})

test("Moriarty hierarchy registers namespaces, validates vocabulary, and exposes discovery", () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerParameter({ name: "pattern", type: "string", description: "Search pattern" })
  registry.registerParameter({ name: "paths", type: "array", description: "Selected paths" })
  registry.registerNamespace({
    name: "example",
    purpose: "A test namespace",
    manual: "example status and search",
    methods: [{ name: "grep", purpose: "Search", parameters: [{ name: "pattern", type: "string", shorthandIndex: 0 }], resultType: "matches", manual: "example.grep(\"text\")" }]
  }, { grep: async (args) => ({ matches: [args.pattern] }) })

  assert.deepStrictEqual(registry.validate("example", "grep", { pattern: "text" }), { ok: true })
  assert.strictEqual(registry.validate("example", "grep", {}).ok, false)
  assert.strictEqual(registry.parseExpression('example.grep("text")')?.arguments.pattern, "text")
  assert.strictEqual(registry.man("example").ok, true)
  assert.strictEqual(registry.grep("example", "search").ok, true)
})

test("Bash provider contract advertises only the hierarchical expression field", () => {
  const root = scratch("moriarty-bash-provider-")
  const scope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const engine = {
    start: async () => { throw new Error("not used") },
    status: async () => { throw new Error("not used") },
    wait: async () => { throw new Error("not used") },
    cancel: async () => { throw new Error("not used") },
    readOutputBytes: async () => { throw new Error("not used") },
    searchOutput: async () => { throw new Error("not used") },
    sessions: { list: async () => [], create: async () => { throw new Error("not used") }, close: async () => undefined, get: async () => undefined }
  } as never
  const tool = workspaceTools(root, [], {
    managedCommands: {
      engine,
      config: {} as never,
      scope: () => scope as never,
      authorization: () => ({}) as never
    }
  }).tools.find((entry) => entry.name === "bash")
  assert.ok(tool)
  const definition = toolDefinition(tool!)
  const schema = definition.parameters as { required?: string[]; properties: Record<string, unknown>; additionalProperties?: boolean }
  assert.deepStrictEqual(schema.required, ["expression"])
  assert.deepStrictEqual(Object.keys(schema.properties), ["expression"])
  assert.strictEqual(schema.additionalProperties, false)
})

test("production registry conformance gate validates repeated construction and public identities", async () => {
  const root = scratch("moriarty-hierarchy-gate-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  registerBashHierarchy({
    engine: {} as never,
    config: {} as never,
    scope: () => ({ workspaceRoots: [root] } as never),
    authorization: () => ({} as never)
  })
  for (let repetition = 0; repetition < 2; repetition++) {
    const tools = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools
    const gitTool = tools.find((tool) => tool.name === "git")
    assert.ok(gitTool)
    assert.strictEqual(gitTool!.name, "git")
    const definition = toolDefinition(gitTool!)
    assert.strictEqual(definition.name, "git")
    assert.ok(!JSON.stringify(definition).includes("git_v2"))
    assert.ok(!JSON.stringify(definition).includes("git_legacy"))
    if (repetition === 0)
      await gitTool!.run({ expression: "git.man()" })
  }
  assert.doesNotThrow(() => moriartyHierarchy.validateConformance())
})

test("hierarchical addresses resolve approved Bash resource forms and Git merge lifecycle", async () => {
  const registry = moriartyHierarchy
  const root = scratch("moriarty-hierarchy-addresses-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const gitTool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((tool) => tool.name === "git")
  await gitTool!.run({ expression: "git.man()" })
  registerBashHierarchy({
    engine: {} as never,
    config: {} as never,
    scope: () => ({ workspaceRoots: [root] } as never),
    authorization: () => ({} as never)
  })
  const nested = registry.parseChain('bash(sessionId).executions(executionId).output.grep({"regex":"error","limit":100})')
  assert.ok(nested && !("ok" in nested))
  assert.strictEqual(nested!.invocations[0].namespace, "bash")
  assert.strictEqual(nested!.invocations[0].method, "grep")
  assert.deepStrictEqual(nested!.invocations[0].arguments, {
    regex: "error",
    limit: 100,
    sessionId: "sessionId",
    executionId: "executionId"
  })
  const directExecution = registry.parseChain('bash.execution(executionId).output.grep({"literal":"needle","limit":100})')
  assert.ok(directExecution && !("ok" in directExecution))
  assert.strictEqual(directExecution!.invocations[0].selectors?.executionId, "executionId")
  assert.strictEqual(directExecution!.invocations[0].arguments.literal, "needle")
  for (const expression of ["git.merge.continue()", "git.merge.abort()", "git.merge.status()"]) {
    assert.ok(registry.parseChain(expression), `${expression} resolves`)
  }
})

test("hierarchical setting selects Git V2 without changing public tool identity", () => {
  const root = scratch("moriarty-hierarchy-git-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])

  const legacy = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: false }).tools.find((tool) => tool.name === "git")
  const hierarchical = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((tool) => tool.name === "git")
  assert.ok(legacy)
  assert.ok(hierarchical)
  assert.strictEqual(legacy!.name, "git")
  assert.strictEqual(hierarchical!.name, "git")
})

test("hierarchical availability is read from the root configuration; the extension section aligns with the moriarty namespace", () => {
  // Mirrors the editor: getConfiguration(section).get(key) resolves to "<section>.<key>".
  const settings: Record<string, unknown> = { "moriarty.hierarchicalToolsEnabled": true }
  const inSection = (section: string, key: string, fallback: boolean): boolean => {
    const value = settings[section ? `${section}.${key}` : key]
    return typeof value === "boolean" ? value : fallback
  }
  const root: RootSettingsReader = { get: (key, fallback) => inSection("", key, fallback) }
  assert.strictEqual(hierarchicalToolsEnabled(root), true, "the setting is on when read against the root configuration")
  assert.strictEqual(inSection("moriarty", "hierarchicalToolsEnabled", false), true, "the extension's own section resolves the setting now that the section is the moriarty namespace")
  assert.ok(HIERARCHICAL_TOOLS_SETTING.startsWith("moriarty."), "the setting belongs to the moriarty section")
  // The manifest declares it under exactly the key the code reads.
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")) as {
    contributes: { configuration: { properties: Record<string, { type?: string; default?: unknown }> } }
  }
  const declared = manifest.contributes.configuration.properties[HIERARCHICAL_TOOLS_SETTING]
  assert.ok(declared, "package.json declares the setting under the key the code reads")
  assert.strictEqual(declared.type, "boolean")
  assert.strictEqual(declared.default, true, "hierarchical tools are on by default")
})

test("Git V2 accepts structured JSON arrays and rejects unauthorized subcommands", async () => {
  const root = scratch("moriarty-hierarchy-json-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!

  const allowed = await tool.run({ args: ["status", "-s"] })
  assert.strictEqual(JSON.parse(allowed.output).ok, true)

  const refused = await tool.run({ args: ["commit", "-m", "unsafe"] })
  assert.strictEqual(JSON.parse(refused.output).ok, false)
  assert.strictEqual(JSON.parse(refused.output).error.code, "UNAUTHORIZED_SUBCOMMAND")
})

test("synthetic namespace registers, invokes, documents, and composes through generic dispatch", async () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerParameter({ name: "path", type: "string", description: "A canonical path", units: "path" })
  registry.registerParameter({ name: "pattern", type: "string", description: "A search expression" })
  registry.registerResult({ type: "synthetic_text", fields: ["text"], operations: ["query", "grep", "man"], manual: "Synthetic text result." })
  registry.registerNamespace({
    name: "synthetic",
    purpose: "Synthetic generic test namespace",
    manual: "synthetic.read({\"path\":\"a.txt\"}).grep(\"needle\")",
    methods: [
      { name: "read", purpose: "Read synthetic text", parameters: [{ name: "path", type: "string", optional: false }], resultType: "synthetic_text", manual: "synthetic.read({\"path\":\"a.txt\"})" },
      { name: "grep", purpose: "Search namespace contracts", parameters: [{ name: "pattern", type: "string", optional: false, shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "synthetic.grep(\"read\")" },
      { name: "query", purpose: "Discover synthetic contracts", parameters: [{ name: "pattern", type: "string", optional: true, shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "synthetic.query()" },
      { name: "man", purpose: "Read synthetic usage instructions", parameters: [{ name: "address", type: "string", optional: true, shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "synthetic.man()" }
    ]
  }, {
    read: async (args) => ({ ok: true, resultType: "synthetic_text", result: { text: `needle at ${args.path}` } }),
    grep: async (args) => ({ ok: true, result: { matches: [args.pattern] } }),
    query: async () => ({ ok: true, result: { scope: "synthetic", namespaces: [] } }),
    man: async () => ({ ok: true, result: { found: true } })
  })
  const chain = registry.parseChain('synthetic.read({"path":"a.txt"}).grep("needle")')
  assert.ok(chain)
  const chained = await registry.invokeChain(chain!)
  assert.deepStrictEqual((chained as { result: { matches: string[] } }).result.matches, ["needle"])
  assert.strictEqual(registry.man("synthetic.read").result && "found" in (registry.man("synthetic.read").result as object), true)
  assert.strictEqual(registry.validate("synthetic", "read", { path: 42 }).ok, false)
})

test("hierarchical Git provider definition is transparent and transport-preserves JSON expressions", () => {
  const root = scratch("moriarty-hierarchy-provider-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!
  const definition = toolDefinition(tool)
  assert.strictEqual(definition.name, "git")
  assert.ok(!JSON.stringify(definition).includes("git_v2"))
  assert.ok(!JSON.stringify(definition).includes("git_legacy"))
  const schema = definition.parameters as { properties: Record<string, unknown>; required?: string[] }
  assert.ok(schema.properties.expression)
  assert.ok(schema.properties.args)
})

test("hierarchical Git expression uses generic parsing and structured discovery", async () => {
  const root = scratch("moriarty-hierarchy-expression-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!
  const status = await tool.run({ expression: "git.status()" })
  assert.strictEqual(JSON.parse(status.output).ok, true, status.output)
  const discovery = await tool.run({ expression: "git.man()" })
  assert.strictEqual(JSON.parse(discovery.output).ok, true)
  const manual = await tool.run({ expression: "git.commit.man()" })
  assert.strictEqual(JSON.parse(manual.output).ok, true)
})

test("the universal parameter vocabulary keeps one canonical meaning per concept", () => {
  const registry = new MoriartyHierarchyRegistry()
  registerUniversalParameterVocabulary(registry)
  const path = registry.getParameter("path")!
  assert.match(path.description, /directory/, "path denotes a directory")
  assert.match(registry.getParameter("name")!.description, /leaf name/, "name denotes the leaf name")
  const pathname = registry.getParameter("pathname")!
  assert.strictEqual(pathname.type, "string")
  assert.notStrictEqual(pathname.description, path.description, "a full pathname is a distinct canonical contract")
  assert.strictEqual(registry.getParameter("paths")!.type, "array", "a collection of pathnames is a native JSON array")
  assert.strictEqual(registry.getParameter("pattern")!.type, "string")
  // A conflicting re-registration of a held concept is refused, so one concept cannot change meaning.
  assert.throws(() => registry.registerParameter({ name: "path", type: "string", description: "A file path" }), /conflict/)
  // The same canonical registration is idempotent across registrations.
  registerUniversalParameterVocabulary(registry)
})

test("deliberately equivalent parameter and result conflicts are rejected", () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerParameter({ name: "limit", type: "integer", description: "Maximum returned elements" })
  assert.throws(
    () => registry.registerParameter({ name: "limit", type: "integer", description: "Maximum returned bytes" }),
    /vocabulary conflict/
  )
  registry.registerResult({ type: "conflict_result", fields: ["value"], operations: ["man"], manual: "One result." })
  assert.throws(
    () => registry.registerResult({ type: "conflict_result", fields: ["value", "extra"], operations: ["man"], manual: "One result." }),
    /result contract conflict/
  )
})

test("limit is canonical across Bash and Browser namespaces", () => {
  const registry = new MoriartyHierarchyRegistry()
  registerUniversalParameterVocabulary(registry)
  assert.strictEqual(registry.getParameter("limit")?.type, "integer")
  assert.throws(
    () => registry.registerParameter({ name: "limit", type: "string", description: "Maximum result count" }),
    /vocabulary conflict/
  )
  assert.throws(
    () => registry.registerParameter({ name: "limit", type: "integer", description: "A different limit concept" }),
    /vocabulary conflict/
  )
})

test("grep modes use canonical mutually exclusive contracts", () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerParameter({ name: "regex", type: "string", description: "A regular-expression search mode." })
  registry.registerParameter({ name: "literal", type: "string", description: "A literal search mode." })
  registry.registerParameter({ name: "limit", type: "integer", description: "Maximum returned matches." })
  registry.registerNamespace({
    name: "search",
    purpose: "Test resource search",
    manual: "search.output.grep()",
    methods: [{
      name: "grep",
      purpose: "Search an addressed resource",
      parameters: [
        { name: "regex", optional: true, type: "string" },
        { name: "literal", optional: true, type: "string" },
        { name: "limit", optional: true, type: "integer" }
      ],
      resultType: "search_result",
      manual: "Use exactly one of regex or literal."
    }]
  }, { grep: async () => ({ ok: true, resultType: "search_result", result: { matches: [] } }) })

  assert.strictEqual(registry.validate("search", "grep", { regex: "error", limit: 100 }).ok, true)
  assert.strictEqual(registry.validate("search", "grep", { literal: "needle", limit: 100 }).ok, true)
  assert.strictEqual(registry.validate("search", "grep", { regex: "error", literal: "needle" }).ok, false)
})

test("hierarchical Git parameter contracts validate native JSON values and reject aliases", async () => {
  const root = scratch("moriarty-hierarchy-params-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!

  const wrongType = await tool.run({ expression: 'git.status({"repository": 42})' })
  assert.strictEqual(JSON.parse(wrongType.output).ok, false)
  assert.strictEqual(JSON.parse(wrongType.output).error.code, "INVALID_ARGUMENT")

  const missing = await tool.run({ expression: "git.commit()" })
  assert.strictEqual(JSON.parse(missing.output).ok, false)
  assert.strictEqual(JSON.parse(missing.output).error.code, "MISSING_ARGUMENT")

  const alias = await tool.run({ expression: 'git.status({"filename":"a.txt"})' })
  assert.strictEqual(JSON.parse(alias.output).ok, false)
  assert.strictEqual(JSON.parse(alias.output).error.code, "UNKNOWN_ARGUMENT", "an alias spelling is not an applicable parameter")

  const collection = await tool.run({ expression: 'git.inspect({"paths":["a.txt"]})' })
  assert.strictEqual(JSON.parse(collection.output).ok, true, "paths is a native JSON array of pathnames")

  const encoded = await tool.run({ expression: 'git.inspect({"paths":"a.txt"})' })
  assert.strictEqual(JSON.parse(encoded.output).ok, false, "a collection is never an encoded string")
  assert.strictEqual(JSON.parse(encoded.output).error.code, "INVALID_ARGUMENT")
})

test("the delivered provider contract advertises hierarchical git when the setting is enabled", () => {
  const root = scratch("moriarty-hierarchy-delivered-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!
  assert.strictEqual(tool.ownContract, true, "the hierarchical tool carries its own authoritative contract")

  // What the tool loop does before a provider sees the tool (its constructor).
  const delivered = { ...tool, ...toolInstructionCatalog.applyToTool(tool) }
  assert.match(delivered.description, /hierarchical dotted invocations/, "the hierarchical description survives instruction application")
  assert.match(delivered.guidance ?? "", /git\.man\(\)/, "the hierarchical guidance survives instruction application")
  const definition = toolDefinition(delivered)
  assert.ok(!JSON.stringify(definition).includes("Run useful repository-inspection commands"), "the legacy description is not delivered")
  const schema = definition.parameters as { properties: Record<string, Record<string, unknown>> }
  assert.ok(schema.properties.expression, "the hierarchical expression property is advertised")
  assert.strictEqual(schema.properties.args.description, "Optional structured read-only Git argument array.", "the args property keeps its hierarchical description")
  const section = toolInstructions([delivered])
  assert.ok(section.includes("git.man()"), "the hierarchical guidance reaches the system prompt")
  assert.ok(!section.includes("Use git args for direct read-only commands"), "the legacy guidance is not in the system prompt")
})

test("the delivered provider contract preserves the legacy git contract when the setting is disabled", () => {
  const root = scratch("moriarty-hierarchy-legacy-delivered-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: false }).tools.find((entry) => entry.name === "git")!
  assert.strictEqual(tool.ownContract, undefined, "the legacy tool does not claim its own contract")
  const delivered = { ...tool, ...toolInstructionCatalog.applyToTool(tool) }
  assert.match(delivered.description, /Run useful repository-inspection commands/, "the legacy description is delivered")
  assert.match(delivered.guidance ?? "", /Use git args for direct read-only commands/, "the legacy guidance is delivered")
  const schema = toolDefinition(delivered).parameters as { properties: Record<string, unknown> }
  assert.ok(schema.properties.args && schema.properties.operation && schema.properties.paths, "the legacy parameter set is delivered")
  assert.ok(!schema.properties.expression, "the hierarchical expression is not advertised while the setting is disabled")
})

test("the delivered hierarchical tool executes through hierarchical dispatch and keeps compatibility forms", async () => {
  const root = scratch("moriarty-hierarchy-dispatch-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])
  const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true }).tools.find((entry) => entry.name === "git")!
  const delivered = { ...tool, ...toolInstructionCatalog.applyToTool(tool) }

  const hierarchical = await delivered.run({ expression: "git.status()" })
  assert.strictEqual(JSON.parse(hierarchical.output).ok, true, "the hierarchical expression dispatches through the registered implementation")
  const typed = await delivered.run({ operation: "status" })
  assert.strictEqual(JSON.parse(typed.output).ok, true, "the typed compatibility form still executes")
  const args = await delivered.run({ args: ["status"] })
  assert.strictEqual(JSON.parse(args.output).ok, true, "the read-only args compatibility form still executes")
})

test("the tool loop delivers the hierarchical git contract in the provider request payload", async () => {
  const root = scratch("moriarty-hierarchy-loop-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])

  const payloads: Array<{ tools: Array<{ name: string; description: string }> }> = []
  const client = {
    id: "recording",
    chat: () => (async function* () { yield { content: "Done.", finishReason: "stop" } })()
  } as unknown as InferenceClient

  const deliveredGit = async (enabled: boolean): Promise<{ name: string; description: string }> => {
    payloads.length = 0
    let answered = ""
    for await (const chunk of withTools(client, workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: enabled }), {
      mode: "native",
      onRequestPayload: (_step, payload) => payloads.push(payload as { tools: Array<{ name: string; description: string }> })
    }).chat({ model: "test", messages: [{ role: "user", content: "Inspect the repository." }] })) answered += chunk.content ?? ""
    assert.strictEqual(answered, "Done.", "the scripted reply completed through the loop")
    const git = payloads[0]?.tools.find((tool) => tool.name === "git")
    assert.ok(git, "the git tool is in the request the loop sends")
    return git
  }

  const enabled = await deliveredGit(true)
  assert.match(enabled.description, /hierarchical dotted invocations/, "the loop delivers the hierarchical description to the provider")
  assert.ok(!enabled.description.includes("Run useful repository-inspection commands"), "the legacy description does not reach the provider while enabled")

  const disabled = await deliveredGit(false)
  assert.match(disabled.description, /Run useful repository-inspection commands/, "the loop delivers the legacy description while disabled")
  assert.ok(!disabled.description.includes("hierarchical dotted invocations"), "the hierarchical description does not reach the provider while disabled")
})

test("the resolved setting value selects the hierarchical Git implementation", () => {
  const root = scratch("moriarty-hierarchy-selection-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  git(root, ["init", "-q"])

  // Mirrors the editor: getConfiguration(section).get(key) resolves to "<section>.<key>".
  const reader = (enabled: boolean): RootSettingsReader => ({
    get: (key, fallback) => (key === HIERARCHICAL_TOOLS_SETTING ? enabled : fallback)
  })

  /* The host hands the setting's resolved value straight to the tool builder, exactly as
   * chat/index.ts does at each tool-list site, so this covers both ends of that chain. */
  const delivered = (enabled: boolean): { description: string; ownContract: boolean; expression: boolean } => {
    const tool = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: hierarchicalToolsEnabled(reader(enabled)) })
      .tools.find((entry) => entry.name === "git")!
    const schema = toolDefinition(tool).parameters as { properties: Record<string, unknown> }
    return {
      description: tool.description ?? "",
      ownContract: tool.ownContract === true,
      expression: Boolean(schema.properties.expression)
    }
  }

  const on = delivered(true)
  assert.match(on.description, /hierarchical dotted invocations/, "the resolved setting selects the hierarchical implementation")
  assert.strictEqual(on.ownContract, true, "the selected tool is the one carrying its own contract")
  assert.ok(on.expression, "the hierarchical parameter set is delivered when the setting is on")

  const off = delivered(false)
  assert.match(off.description, /Run useful repository-inspection commands/, "the resolved setting leaves the legacy implementation when the setting is off")
  assert.strictEqual(off.ownContract, false, "the legacy tool does not carry its own contract")
  assert.ok(!off.expression, "the hierarchical parameter set is not delivered when the setting is off")
})
