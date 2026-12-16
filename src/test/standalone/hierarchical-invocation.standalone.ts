/**
 * Focused verification of the concise hierarchical invocation grammar (design revision 3.4).
 *
 * Equivalent positional, named and compatibility JSON invocations must produce identical canonical
 * arguments; scalar and collection normalization must preserve intended identities; mixed arguments
 * and registered defaults must behave correctly; quoted arbitrary text must be preserved exactly;
 * ambiguous or conflicting arguments must be refused with an actionable recovery; resource addressing
 * and chained methods must remain functional; and the production registry and the instruction catalog
 * must agree on the concise syntax. Nothing here touches a development database or a credential.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import { execFileSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { MoriartyHierarchyRegistry, moriartyHierarchy, type MoriartyInvocationChain, type MoriartyInvocationParseFailure } from "../../extension/hierarchical/registry"
import { registerBashHierarchy } from "../../extension/bash/tool"
import { gitCallShape } from "../../extension/tools/operation-authorization"
import { toolInstructionCatalog } from "../../extension/tools/tool-instructions"
import { workspaceTools } from "../../extension/tools/workspace"

const scratch = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

/** The grammar registry mirrors the registered Bash and Git contracts the cases verify. */
const grammarRegistry = (): MoriartyHierarchyRegistry => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerNamespace({
    name: "bash",
    purpose: "Grammar verification.",
    manual: "bash grammar.",
    methods: [
      { name: "run", purpose: "Run", parameters: [{ name: "command", optional: false, type: "string", shorthandIndex: 0, positional: true }, { name: "cwd", optional: true, type: "string" }, { name: "sessionId", optional: true, type: "string" }], resultType: "bash_execution", manual: "bash.run(\"ls -l\")" },
      { name: "status", purpose: "Status", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.status(\"execution-id\")" },
      { name: "wait", purpose: "Wait", parameters: [{ name: "executionIds", optional: false, type: "array", shorthandIndex: 0, positional: true, variadic: true }, { name: "condition", optional: true, type: "string", default: "one" }], resultType: "bash_wait", manual: "bash.wait(\"execution-id\")" },
      { name: "sessions", purpose: "Sessions", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "cwd", optional: true, type: "string" }], resultType: "bash_sessions", manual: "bash.sessions()" }
    ],
    resources: [
      { name: "execution", parent: "bash", purpose: "One execution.", selector: { segment: "execution", parameter: "executionId", type: "string" }, methods: [], manual: "bash.execution." },
      { manual: "bash.execution.output.", 
        name: "output",
        parent: "bash.execution",
        purpose: "Retained output.",
        methods: [
          { name: "seek", purpose: "Seek", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "seek" },
          { name: "tell", purpose: "Tell", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "tell" },
          { name: "read", purpose: "Read", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "read" },
          { name: "grep", purpose: "Grep", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "grep" }
        ]
      }
    ]
  })
  registry.registerNamespace({
    name: "git",
    purpose: "Grammar verification.",
    manual: "git grammar.",
    methods: [
      { name: "fetch", purpose: "Fetch", parameters: [{ name: "remote", optional: false, type: "string", shorthandIndex: 0 }, { name: "branch", optional: true, type: "string" }, { name: "prune", optional: true, type: "boolean" }], resultType: "git_fetch", manual: "git.fetch(origin,prune=true)" },
      { name: "log", purpose: "Log", parameters: [{ name: "revision", optional: false, type: "string", shorthandIndex: 0 }, { name: "limit", optional: true, type: "integer" }], resultType: "git_log", manual: "git.log(limit=5)" }
    ]
  })
  return registry
}

const parsed = (registry: MoriartyHierarchyRegistry, expression: string): MoriartyInvocationChain => {
  const chain = registry.parseChain(expression)
  assert.ok(chain, `${expression} parses`)
  assert.ok(!("ok" in chain && chain.ok === false), `${expression} is not refused`)
  return chain as MoriartyInvocationChain
}

const refused = (registry: MoriartyHierarchyRegistry, expression: string): MoriartyInvocationParseFailure => {
  const chain = registry.parseChain(expression)
  assert.ok(chain, `${expression} reaches the grammar`)
  assert.ok("ok" in chain && chain.ok === false, `${expression} is refused with an actionable cause`)
  return chain as MoriartyInvocationParseFailure
}

test("positional, named and compatibility spellings normalize to one canonical invocation", () => {
  const registry = grammarRegistry()
  const forms = [
    "bash.wait(id)",
    "bash.wait(\"id\")",
    "bash.wait([\"id\"])",
    "bash.wait(executionIds=[\"id\"])",
    "bash.wait({\"executionIds\":[\"id\"]})"
  ]
  const canonical = forms.map((expression) => parsed(registry, expression).invocations[0].arguments)
  assert.deepEqual(canonical[0], { executionIds: ["id"], condition: "one" }, "the scalar positional normalizes into the typed collection")
  for (const entry of canonical)
    assert.deepStrictEqual(entry, canonical[0], `${forms[canonical.indexOf(entry)]} delivers the same canonical arguments`)
})

test("multiple positional identities normalize into the typed collection", () => {
  const registry = grammarRegistry()
  const chain = parsed(registry, "bash.wait(id1,id2)")
  assert.deepStrictEqual(chain.invocations[0].arguments, { executionIds: ["id1", "id2"], condition: "one" }, "variadic positional identities collect in order")
  const quoted = parsed(registry, "bash.wait(\"execution-cpn-1\",\"execution-cpn-2\",condition=\"all\")")
  assert.deepStrictEqual(quoted.invocations[0].arguments, { executionIds: ["execution-cpn-1", "execution-cpn-2"], condition: "all" }, "quoted identities and a mixed named argument normalize together")
})

test("mixed positional and named arguments behave correctly", () => {
  const registry = grammarRegistry()
  assert.deepStrictEqual(parsed(registry, "git.fetch(origin,prune=true)").invocations[0].arguments, { remote: "origin", prune: true }, "positional remote and named prune mix")
  assert.deepStrictEqual(parsed(registry, "git.log(limit=5)").invocations[0].arguments, { limit: 5 }, "named limit is the only argument")
})

test("resource addressing and chained methods remain functional", () => {
  const registry = grammarRegistry()
  const read = parsed(registry, "bash.execution(exec-1).output.read(5000)")
  assert.strictEqual(read.invocations[0].selectors?.executionId, "exec-1")
  assert.deepStrictEqual(read.invocations[0].arguments, { executionId: "exec-1", limit: 5000 }, "positional limit reaches read")
  const seek = parsed(registry, "bash.execution(exec-1).output.seek(0,SEEK_SET)")
  assert.deepStrictEqual(seek.invocations[0].arguments, { executionId: "exec-1", offset: 0, origin: "SEEK_SET" }, "positional offset and origin reach seek")
  const tell = parsed(registry, "bash.execution(exec-1).output.tell()")
  assert.deepStrictEqual(tell.invocations[0].arguments, { executionId: "exec-1" }, "tell addresses the execution without arguments")
  const literalGrep = parsed(registry, "bash.execution(exec-1).output.grep(\"needle\")")
  assert.strictEqual(literalGrep.invocations[0].arguments.literal, "needle", "an unnamed search argument is literal")
  const regexGrep = parsed(registry, "bash.execution(exec-1).output.grep(regex=\"error.*\")")
  assert.strictEqual(regexGrep.invocations[0].arguments.regex, "error.*", "regex= is the explicit regular-expression form")
})

test("quoted arbitrary text is preserved exactly", () => {
  const registry = grammarRegistry()
  const command = parsed(registry, "bash.run(\"ls -l, --all | grep 'x'\")").invocations[0].arguments.command
  assert.strictEqual(command, "ls -l, --all | grep 'x'", "commas, pipes and quotes inside a command stay part of one argument")
  const escaped = parsed(registry, "bash.run(\"echo \\\"quoted\\\"\")").invocations[0].arguments.command
  assert.strictEqual(escaped, "echo \"quoted\"", "escape sequences inside a quoted command are honored")
  const single = parsed(registry, "bash.run('ls -l')").invocations[0].arguments.command
  assert.strictEqual(single, "ls -l", "single-quoted text is preserved literally")
  const session = parsed(registry, "bash.run(\"ls -1 test-results\", sessionId=\"sess-1\")")
  assert.deepStrictEqual(session.invocations[0].arguments, { command: "ls -1 test-results", sessionId: "sess-1" }, "a quoted command and a named session mix")
})

test("registered defaults are applied when the model omits them", () => {
  const registry = grammarRegistry()
  assert.deepStrictEqual(parsed(registry, "bash.sessions()").invocations[0].arguments, { action: "list" }, "the registered action default is applied")
  assert.deepStrictEqual(parsed(registry, "bash.sessions(\"create\")").invocations[0].arguments, { action: "create" }, "a positional action overrides the default")
})

test("ambiguous or conflicting arguments are refused, not silently resolved", () => {
  const registry = grammarRegistry()
  const conflicting = refused(registry, "bash.wait(id, executionIds=[\"x\"])")
  assert.strictEqual(conflicting.error.code, "INVALID_ARGUMENT")
  assert.ok(conflicting.error.recovery.includes("name=value"), "the recovery names the concise form")
  const duplicated = refused(registry, "bash.run(\"ls\", command=\"ls -l\")")
  assert.strictEqual(duplicated.error.code, "INVALID_ARGUMENT")
  const wrongType = refused(registry, "git.log(5)")
  assert.strictEqual(wrongType.error.code, "INVALID_ARGUMENT", "a positional integer cannot map onto the string revision parameter")
  const unquoted = refused(registry, "bash.run(ls -l)")
  assert.ok(unquoted.error.message.includes("quote"), "a value holding whitespace must be quoted")
})

test("compatibility JSON invocations remain accepted without being advertised", () => {
  const registry = grammarRegistry()
  const compatibility = parsed(registry, "bash.run({\"command\":\"ls -l\",\"cwd\":\"/tmp\"})")
  assert.deepStrictEqual(compatibility.invocations[0].arguments, { command: "ls -l", cwd: "/tmp" }, "the JSON object spelling still parses")
  assert.deepStrictEqual(parsed(registry, "git.fetch({\"remote\":\"origin\",\"prune\":true})").invocations[0].arguments, { remote: "origin", prune: true }, "the JSON named spelling still parses")
})

test("authorization sees one canonical shape across equivalent spellings", async () => {
  const root = scratch("hier-invocation-auth-")
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" })
  const tools = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true })
  // The first hierarchical call registers the production git contract; both spellings then reach one shape.
  await tools.run({ name: "git", args: { expression: "git.man()" } })
  const concise = gitCallShape({ expression: "git.fetch(origin,prune=true)" })
  const compatibility = gitCallShape({ expression: "git.fetch({\"remote\":\"origin\",\"prune\":true})" })
  assert.ok(concise && compatibility, "both spellings reach the call shape")
  assert.strictEqual(concise!.operation, compatibility!.operation, "both spellings name the same operation")
  assert.deepStrictEqual(concise!.arguments, compatibility!.arguments, "authorization receives identical canonical arguments")
  assert.deepStrictEqual(concise!.arguments.remote, "origin")
  assert.strictEqual(concise!.arguments.prune, true)
  fs.rmSync(root, { recursive: true, force: true })
})

test("the production registry and the instruction catalog agree on the concise syntax", () => {
  const root = scratch("hier-invocation-catalog-")
  workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true })
  registerBashHierarchy({
    engine: {} as never,
    config: {} as never,
    scope: () => ({ workspaceRoots: [root] } as never),
    authorization: () => ({}) as never
  })
  const chain = parsed(moriartyHierarchy, "bash.wait(\"execution-id\")")
  assert.deepStrictEqual(chain.invocations[0].arguments, { executionIds: ["execution-id"], condition: "one" }, "the production registry normalizes the scalar into the collection")
  const manual = moriartyHierarchy.man("bash.wait") as { result?: { parameters?: Array<Record<string, unknown>> } }
  const waitParameters = manual.result?.parameters ?? []
  const executionIds = waitParameters.find((parameter) => parameter.name === "executionIds")
  assert.strictEqual(executionIds?.positional, true, "man() advertises the positional registration")
  assert.strictEqual(executionIds?.variadic, true, "man() advertises the variadic collection")
  const condition = waitParameters.find((parameter) => parameter.name === "condition")
  assert.strictEqual(condition?.default, "one", "man() advertises the registered default")
  const resolved = toolInstructionCatalog.resolve("bash")
  assert.ok(resolved.entry.guidance?.includes("bash.run(\"ls -l\")"), "the catalog teaches the concise invocation")
  assert.ok(!resolved.entry.guidance?.includes("{\"command\""), "the catalog does not advertise the JSON object notation")
  assert.ok(!resolved.entry.usage?.includes("{\"command\""), "the usage surface does not advertise the JSON object notation")
  assert.deepStrictEqual(resolved.entry.examples?.[0], "bash.run(\"ls -l\")", "the shortest valid invocation appears first")
  fs.rmSync(root, { recursive: true, force: true })
})