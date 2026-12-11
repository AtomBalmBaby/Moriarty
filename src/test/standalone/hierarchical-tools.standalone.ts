import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { execFileSync } from "node:child_process"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"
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
