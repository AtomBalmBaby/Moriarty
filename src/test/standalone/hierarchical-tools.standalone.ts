import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { execFileSync } from "node:child_process"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../../extension/hierarchical/vocabulary"
import { toolDefinition } from "../../extension/tools/protocol"
import { workspaceTools } from "../../extension/tools/workspace"

const scratch = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=Moriarty Test", "-c", "user.email=moriarty@example.invalid", ...args], { cwd, encoding: "utf8" })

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
      { name: "grep", purpose: "Search namespace contracts", parameters: [{ name: "pattern", type: "string", optional: false, shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "synthetic.grep(\"read\")" },
      { name: "query", purpose: "Discover synthetic contracts", parameters: [{ name: "pattern", type: "string", optional: true, shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "synthetic.query()" },
      { name: "man", purpose: "Read synthetic manuals", parameters: [{ name: "address", type: "string", optional: true, shorthandIndex: 0 }], resultType: "hierarchical_manual", manual: "synthetic.man()" }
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
  assert.strictEqual(JSON.parse(status.output).ok, true)
  const discovery = await tool.run({ expression: 'git.grep("commit")' })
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
