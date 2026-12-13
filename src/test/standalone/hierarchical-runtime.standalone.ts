/**
 * Runtime debugging of the hierarchical tool framework. Each case reproduces a defect the Bootstrap session
 * exposed and then proves the correction through the real tool dispatcher, on scratch repositories under /tmp
 * with their own project home. Nothing here touches a development database, a provider fixture or a credential.
 *
 * The cases cover: quoted content the parser must leave alone, a chain that must stop at a failed stage, an
 * authorization refusal that must be reported as itself rather than as a malformed invocation, repair machinery
 * that must not be offered for a refusal, and the native prepare-and-commit workflow completing through the
 * hierarchical interface.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { contentDigest, createGitBaselineStore } from "../../extension/git/baseline"
import { createGitConfigSource } from "../../extension/git/config"
import { createGitOwnershipStore, GitOwnershipIndex } from "../../extension/git/ownership"
import { decideGitCall, readTaskRestrictions } from "../../extension/git/policy"
import { gitCallIsReadOnly, type GitServiceOptions } from "../../extension/git/service"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"
import { AccessStore, ALWAYS_ACCESS_GRANTS_KEY, makeGrant } from "../../extension/tools/access-grants"
import { createAccessPreflight } from "../../extension/tools/access-preflight"
import { gitCallShape, gitRequestsForCall } from "../../extension/tools/operation-authorization"
import { WorkspaceView } from "../../extension/tools/view"
import type { ToolExtras, ToolResult } from "../../extension/tools/workspace"
import { workspaceTools } from "../../extension/tools/workspace"

const HOST = "local|hierarchical-runtime"

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** A project home holding only the folder the shared reader expects. */
const projectHome = (prefix: string): string => {
  const home = scratch(prefix)
  fs.mkdirSync(path.join(home, ".twinny"), { recursive: true })
  return home
}

const gitRunIn = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString()

/** Reading or staging must not create a project database. */
const noDatabase = (home: string): void =>
  assert.deepEqual(fs.readdirSync(path.join(home, ".twinny")).filter((name) => name !== "config.json"), [], "the tool created no project database")

type Repo = { root: string; write: (file: string, content: string) => void }

/** A scratch repository with one commit. Cases write into it; only the committing case commits. */
const withRepository = async (files: Record<string, string>, run: (repo: Repo) => Promise<void>): Promise<void> => {
  const root = scratch("hier-runtime-")
  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  gitRunIn(root, ["init", "-q"])
  gitRunIn(root, ["config", "user.email", "t@example.com"])
  gitRunIn(root, ["config", "user.name", "T"])
  for (const [file, content] of Object.entries(files)) write(file, content)
  gitRunIn(root, ["add", "."])
  gitRunIn(root, ["commit", "-qm", "first"])
  try {
    await run({ root, write })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

/** The tools under the public name `git`, with the hierarchical implementation selected. */
const hierarchicalTools = (root: string, gitOptions: Omit<GitServiceOptions, "view"> = {}, extras: ToolExtras = {}): ReturnType<typeof workspaceTools> =>
  workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true, access: gitOptions.access, gitOptions, ...extras })

type Failure = { ok: false; error: { code: string; message: string; recovery?: string; executed?: boolean } }
const failureOf = (result: ToolResult): Failure => JSON.parse(result.output) as Failure

// ---------------------------------------------------------------------------
// The parser must not rewrite what a string value holds
// ---------------------------------------------------------------------------

test("quoted content inside a hierarchical argument is preserved exactly", async () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerParameter({ name: "message", type: "string", description: "The text to record" })
  registry.registerResult({ type: "recorded", fields: ["message"], operations: ["query", "man"], manual: "Recorded text." })
  const seen: string[] = []
  registry.registerNamespace(
    {
      name: "note",
      purpose: "Records text",
      manual: "note.write({\"message\":\"text\"})",
      methods: [{ name: "write", purpose: "Record text", parameters: [{ name: "message", optional: false, type: "string" }], resultType: "recorded", manual: "note.write" }]
    },
    { write: async (args) => { seen.push(String(args.message)); return { ok: true, resultType: "recorded", result: { message: args.message } } } }
  )

  // A string holding a comma-then-key spelling and braces is content, not object syntax.
  const expression = 'note.write({"message":"a, key: value and {braces}"})'
  assert.strictEqual(registry.parseExpression(expression)?.arguments.message, "a, key: value and {braces}",
    "normalization leaves every character a string holds untouched")

  const chained = await registry.invokeChain(registry.parseChain(expression)!)
  assert.deepStrictEqual((chained as { result: { message: string } }).result.message, "a, key: value and {braces}")
  assert.deepStrictEqual(seen, ["a, key: value and {braces}"], "the handler receives the text exactly as it was written")

  // An escaped quote does not end the string.
  assert.strictEqual(registry.parseExpression('note.write({"message":"say \\"hi\\", ok"})')?.arguments.message, 'say "hi", ok')

  // A single-quoted string is spelled the way JSON does, with its content unchanged.
  assert.strictEqual(registry.parseExpression("note.write({'message':'a, key: value'})")?.arguments.message, "a, key: value")

  // Bare object keys are still accepted, so the supported variation is kept.
  assert.strictEqual(registry.parseExpression("note.write({message: \"plain\"})")?.arguments.message, "plain")
})

test("a hierarchical argument whose string content looks like object syntax reaches the handler intact", async () => {
  const root = scratch("hier-runtime-quoted-")
  gitRunIn(root, ["init", "-q"])
  const tools = hierarchicalTools(root)
  // `pattern` carries a search expression, so its content must arrive exactly as written.
  const searched = await tools.run({ name: "git", args: { expression: 'git.grep("commit: {staged}")' } })
  const delivered = JSON.parse(searched.output) as { ok: boolean; error?: { code: string } }
  assert.strictEqual(delivered.ok, true, `the argument parses: ${searched.output}`)
  assert.notStrictEqual(delivered.error?.code, "INVALID_INVOCATION", "quoted content is never reported as a malformed invocation")
  fs.rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// A chain stops at a failed stage
// ---------------------------------------------------------------------------

test("a failed chain stage terminates the chain and no dependent stage runs", async () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerResult({ type: "counter", fields: ["count"], operations: ["query", "man"], manual: "A counter result." })
  let composed = 0
  registry.registerNamespace(
    {
      name: "flow",
      purpose: "Chain behaviour",
      manual: "flow.first().man()",
      methods: [
        { name: "first", purpose: "Refuses", parameters: [], resultType: "counter", manual: "flow.first()" },
        { name: "second", purpose: "Counts", parameters: [], resultType: "counter", manual: "flow.second()" }
      ]
    },
    {
      first: async () => ({ ok: false, error: { code: "APPLICATION_REFUSED", message: "This stage refused", retryable: false } }),
      second: async () => { composed += 1; return { ok: true, resultType: "counter", result: { count: composed } } }
    }
  )

  const chained = await registry.invokeChain(registry.parseChain("flow.first().man()")!)
  assert.strictEqual((chained as { ok: boolean }).ok, false)
  assert.strictEqual((chained as Failure).error.code, "APPLICATION_REFUSED",
    "the stage's own cause is delivered instead of being replaced by a composition error")
  assert.strictEqual(composed, 0, "no stage after a failure runs on it")

  // A chain whose first stage succeeds still composes, so stopping only happens on failure.
  const working = await registry.invokeChain(registry.parseChain("flow.second().man()")!)
  assert.strictEqual((working as { ok: boolean }).ok, true, "a successful chain still composes")
})

// ---------------------------------------------------------------------------
// Authorization refusals are reported as themselves
// ---------------------------------------------------------------------------

test("an authorization refusal is reported as itself, never as an invalid invocation", async () => {
  const home = projectHome("hier-runtime-auth-")
  fs.writeFileSync(path.join(home, ".twinny", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
  await withRepository({ "a.ts": "original\n" }, async ({ root, write }) => {
    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    const captured = await baselines.capture("conversation-auth-refusal", root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for("conversation-auth-refusal") as GitOwnershipIndex
    write("a.ts", "the agent's change\n")
    const noted = index.note({ conversationId: "conversation-auth-refusal", file: path.join(root, "a.ts"), provenance: "native_edit", preDigest: contentDigest("original\n"), postDigest: contentDigest("the agent's change\n") })
    assert.ok(!("code" in noted), JSON.stringify(noted))

    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const view = new WorkspaceView(root)
    // No access preflight is wired, so the call carries no staging authorisation at all.
    const tools = hierarchicalTools(root, { configSource: source, baselines, ownership, conversationId: "conversation-auth-refusal", hostKey: HOST, decision: decide }, { gitCallDecision: decide })

    const refused = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"the agent\'s change"})' } })
    assert.strictEqual(refused.failed, true)
    const failure = failureOf(refused)
    assert.strictEqual(failure.error.code, "git_commit_not_authorized",
      `the refusal keeps its own authoritative code: ${refused.output}`)
    assert.notStrictEqual(failure.error.code, "INVALID_INVOCATION", "a valid invocation is never reported as malformed")
    assert.notStrictEqual(refused.error?.code, "invalid_argument_type", "an authorization refusal is not an argument fault")
    assert.strictEqual(refused.error?.code, "permission_denied", "the shared class reads it as a permission refusal")
    assert.ok(!(failureOf(refused) as { repair_call_id?: string }).repair_call_id, "argument-repair machinery is not offered for a refusal")
    assert.ok(!refused.output.includes("repair_tool_call"), `no repair instructions reach the model: ${refused.output}`)
    assert.strictEqual(failure.error.executed, false, "nothing was staged")
    assert.match(failure.error.message, /authorisation/, "the refusal says what was missing")
    assert.ok(!failure.error.recovery?.includes("repair_tool_call"), "the recovery names the approval, not a repair call")
    noDatabase(home)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test("an argument fault is still repairable, so the distinction is real and not a blanket suppression", async () => {
  const root = scratch("hier-runtime-repair-")
  gitRunIn(root, ["init", "-q"])
  const tools = hierarchicalTools(root)
  const context = { diagnostic: { invocationId: "hier-runtime-invocation" } }

  // The dispatcher attaches repair machinery only for an argument-level fault on a retained invocation.
  const invalid = await tools.run({ name: "git", args: { expression: 'git.status({"repository": 42})' } }, context)
  assert.strictEqual(JSON.parse(invalid.output).error.code, "INVALID_ARGUMENT")
  assert.ok((JSON.parse(invalid.output) as { repair_call_id?: string }).repair_call_id, "an invalid argument keeps its repair route")
  assert.match(String(invalid.output), /repair_tool_call/)

  const missing = await tools.run({ name: "git", args: { expression: "git.commit()" } }, context)
  assert.strictEqual(JSON.parse(missing.output).error.code, "MISSING_ARGUMENT")
  assert.ok((JSON.parse(missing.output) as { repair_call_id?: string }).repair_call_id, "a missing argument keeps its repair route")

  const malformed = await tools.run({ name: "git", args: { expression: "git..status()" } }, context)
  assert.strictEqual(JSON.parse(malformed.output).error.code, "INVALID_INVOCATION")
  assert.strictEqual(malformed.error?.code, "malformed_arguments", "only invocation syntax is a malformed argument")
  fs.rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// One call, two spellings, one authorization route
// ---------------------------------------------------------------------------

test("a hierarchical expression names the same requests as the typed spelling", () => {
  const root = "/home/stark/source/moriarty-two"
  const expression = 'git.prepare_commit({"paths":["src/a.ts"]})'

  assert.strictEqual(gitCallIsReadOnly({ expression: "git.status()" }), true, "a read expression is a read")
  assert.strictEqual(gitCallIsReadOnly({ expression: expression }), false, "a mutating expression is not a read")
  assert.strictEqual(gitCallIsReadOnly({ expression: 'git.commit({"operationId":"op-1"})' }), false)
  assert.strictEqual(gitCallIsReadOnly({ operation: "status" }), true, "the typed spelling is unchanged")

  const shape = gitCallShape({ expression })
  assert.strictEqual(shape?.operation, "prepare_commit")
  assert.deepStrictEqual(shape?.arguments.paths, ["src/a.ts"], "the parsed arguments are the call's own")

  const fromExpression = gitRequestsForCall({ expression }, root, undefined)
  const fromTyped = gitRequestsForCall({ operation: "prepare_commit", paths: ["src/a.ts"] }, root, undefined)
  assert.deepStrictEqual(fromExpression, fromTyped, "both spellings name the same request")
  assert.deepStrictEqual(fromExpression, [{ kind: "prepare_commit", absolute: root, paths: ["src/a.ts"] }])

  // A send names its destination the same way under either spelling.
  assert.deepStrictEqual(gitRequestsForCall({ expression: 'git.push({"remote":"origin"})' }, root, undefined),
    gitRequestsForCall({ operation: "push", remote: "origin" }, root, undefined),
    "both spellings name the same send request")
})

test("the native prepare-and-commit workflow completes through the hierarchical interface", async () => {
  const home = projectHome("hier-runtime-commit-")
  fs.writeFileSync(path.join(home, ".twinny", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
  await withRepository({ "a.ts": "original\n" }, async ({ root, write }) => {
    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    const captured = await baselines.capture("conversation-native-commit", root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for("conversation-native-commit") as GitOwnershipIndex
    write("a.ts", "the agent's change\n")
    const noted = index.note({ conversationId: "conversation-native-commit", file: path.join(root, "a.ts"), provenance: "native_edit", preDigest: contentDigest("original\n"), postDigest: contentDigest("the agent's change\n") })
    assert.ok(!("code" in noted), JSON.stringify(noted))

    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const asked: string[] = []
    const view = new WorkspaceView(root)
    const store = new AccessStore(undefined, HOST)
    const preflight = createAccessPreflight({ store, view, approve: async () => ({ target: "exact", lifetime: "once" }) })
    const tools = hierarchicalTools(root, {
      configSource: source, baselines, ownership, conversationId: "conversation-native-commit", hostKey: HOST,
      access: preflight, decision: decide, policy: { approve: async (request) => { asked.push(request.kind); return false } }
    }, { gitCallDecision: decide })

    const prepared = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"the agent\'s change"})' } })
    assert.ok(!prepared.failed, `staging was refused: ${prepared.output}`)
    const preparedEnvelope = JSON.parse(prepared.output) as { ok: boolean; result: { operationId: string; selectedFiles: string[] } }
    assert.strictEqual(preparedEnvelope.ok, true, "the prepared call reports success rather than mere acceptance")
    const visible = preparedEnvelope.result
    assert.deepStrictEqual(visible.selectedFiles, ["a.ts"], "the prepared paths are the ones the call named")

    const committed = await tools.run({ name: "git", args: { expression: `git.commit({"operationId":"${visible.operationId}"})` } })
    assert.ok(!committed.failed, `the commit was refused: ${committed.output}`)
    const reading = (JSON.parse(committed.output) as { ok: boolean; result: { state?: string; commit?: { sha: string } } }).result
    assert.strictEqual(reading.state, "succeeded", "the prepared commit ran through the hierarchical interface")
    assert.ok(reading.commit?.sha, "the commit is reported with its own identity")

    const head = gitRunIn(root, ["rev-parse", "--verify", "HEAD"]).trim()
    assert.strictEqual(head, reading.commit?.sha, "the repository holds the commit the tool reported")
    const message = gitRunIn(root, ["log", "-1", "--pretty=%B"]).trim()
    assert.match(message, /the agent's change/, "the message the call named is the one recorded")
    assert.deepEqual(asked, [], "a commit-only workflow asks for no send, and none was attempted")
    noDatabase(home)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// A commit the settings say publishes
// ---------------------------------------------------------------------------

test("a commit the settings decide publishes claims its whole approval set once", async () => {
  const home = projectHome("hier-runtime-publish-")
  fs.writeFileSync(path.join(home, ".twinny", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-and-push" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
  await withRepository({ "a.ts": "original\n" }, async ({ root, write }) => {
    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    const captured = await baselines.capture("conversation-publishing", root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for("conversation-publishing") as GitOwnershipIndex
    write("a.ts", "the agent's change\n")
    const noted = index.note({ conversationId: "conversation-publishing", file: path.join(root, "a.ts"), provenance: "native_edit", preDigest: contentDigest("original\n"), postDigest: contentDigest("the agent's change\n") })
    assert.ok(!("code" in noted), JSON.stringify(noted))

    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const decision = await decide()
    assert.strictEqual(decision.publishes, true, "the settings decide that this commit also publishes")
    assert.strictEqual(gitRequestsForCall({ expression: 'git.commit({"operationId":"op-1"})' }, root, decision).length, 2,
      "one publishing call names the commit and the send as two requests of itself")

    const view = new WorkspaceView(root)
    const store = new AccessStore(undefined, HOST)
    const preflight = createAccessPreflight({ store, view, approve: async () => ({ target: "exact", lifetime: "once" }) })
    const tools = hierarchicalTools(root, {
      configSource: source, baselines, ownership, conversationId: "conversation-publishing", hostKey: HOST,
      access: preflight, decision: decide
    }, { gitCallDecision: decide })

    const prepared = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"the agent\'s change"})' } })
    assert.ok(!prepared.failed, `staging was refused: ${prepared.output}`)
    const operationId = (JSON.parse(prepared.output) as { result: { operationId: string } }).result.operationId

    const committed = await tools.run({ name: "git", args: { expression: `git.commit({"operationId":"${operationId}"})` } })
    assert.ok(!committed.failed, `the commit was refused although this call was approved for both its requests: ${committed.output}`)
    const reading = (JSON.parse(committed.output) as { result: { state?: string; commit?: { sha: string } } }).result
    assert.strictEqual(reading.state, "succeeded", "the prepared commit ran through the hierarchical interface")

    const head = gitRunIn(root, ["rev-parse", "--verify", "HEAD"]).trim()
    assert.strictEqual(head, reading.commit?.sha, "the repository holds the commit the tool reported")
    assert.strictEqual(gitRunIn(root, ["rev-list", "--count", "HEAD"]).trim(), "2", "a publishing commit made exactly one commit")
    noDatabase(home)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test("a persistent approval is reused instead of asked for again", async () => {
  const outside = scratch("hier-runtime-outside-")
  const root = scratch("hier-runtime-repo-")
  const held: Record<string, unknown> = {}
  const memento = {
    get: <T>(key: string): T | undefined => held[key] as T | undefined,
    update: async (key: string, value: unknown): Promise<void> => void (held[key] = value)
  }
  const store = new AccessStore(memento, HOST)
  await store.add(makeGrant(outside, "folder", "write", "always", HOST))
  const asked: string[] = []
  const preflight = createAccessPreflight({ store, view: new WorkspaceView(root), approve: async (prompt) => { asked.push(prompt.path); return { target: "exact", lifetime: "always" } } })

  assert.strictEqual((await preflight.authorize([{ path: outside, access: "write" }], "edit_lines")).ok, true, "the persistent grant covers the path")
  assert.deepEqual(asked, [], "a persistent approval is reused rather than asked for again")
  assert.strictEqual((await preflight.authorize([{ path: outside, access: "write" }], "edit_lines")).ok, true, "a later call reuses it too")
  assert.deepEqual(asked, [], "the reused approval is not asked for on a later call")
  assert.ok(held[ALWAYS_ACCESS_GRANTS_KEY] !== undefined, "the approval is held in persistent storage")
  fs.rmSync(outside, { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
})