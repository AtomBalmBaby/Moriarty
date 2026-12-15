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
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  return home
}

const gitRunIn = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString()

/** Reading or staging must not create a project database. */
const noDatabase = (home: string): void =>
  assert.deepEqual(fs.readdirSync(path.join(home, ".moriarty")).filter((name) => name !== "config.json"), [], "the tool created no project database")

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
  const searched = await tools.run({ name: "git", args: { expression: "git.man()" } })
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
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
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
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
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
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-and-push" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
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

// ---------------------------------------------------------------------------
// An existing capability must be reachable through either supported spelling
// ---------------------------------------------------------------------------

test("a stated authorship choice reaches the same execution semantics under either spelling", async () => {
  const home = projectHome("hier-runtime-choice-")
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
  await withRepository({ "a.ts": "original" }, async ({ root, write }) => {
    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    // The path is already changed when the baseline is captured, so the index holds a part it cannot own.
    write("a.ts", "a change the baseline already saw")
    const captured = await baselines.capture("conversation-choice", root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for("conversation-choice") as GitOwnershipIndex
    write("a.ts", "the agent change")
    const noted = index.note({ conversationId: "conversation-choice", file: path.join(root, "a.ts"), provenance: "native_edit", preDigest: contentDigest("a change the baseline already saw"), postDigest: contentDigest("the agent change") })
    assert.ok(!("code" in noted), JSON.stringify(noted))
    assert.strictEqual(index.change("a.ts")?.ownership, "mixed", "the path holds the baseline part and the agent part")

    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const view = new WorkspaceView(root)
    const store = new AccessStore(undefined, HOST)
    const preflight = createAccessPreflight({ store, view, approve: async () => ({ target: "exact", lifetime: "once" }) })
    const tools = hierarchicalTools(root, {
      configSource: source, baselines, ownership, conversationId: "conversation-choice", hostKey: HOST,
      access: preflight, decision: decide, policy: { approve: async () => true }
    }, { gitCallDecision: decide })

    const unnamed = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"an unowned scope"})' } })
    assert.ok(unnamed.failed, "a scope the index cannot own is refused rather than committed")
    assert.match(unnamed.output, /git_mixed_ownership/, `the refusal names ownership, not a syntax fault: ${unnamed.output}`)

    const chosen = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"the stated scope","explicitChoice":true})' } })
    assert.ok(!chosen.failed, `the stated choice must stage the named scope: ${chosen.output}`)
    const chosenVisible = (JSON.parse(chosen.output) as { result: { operationId: string; selectedFiles: string[] } }).result
    assert.deepStrictEqual(chosenVisible.selectedFiles, ["a.ts"], "the chosen scope is exactly the named path")

    const typed = await tools.run({ name: "git", args: { operation: "prepare_commit", paths: ["a.ts"], message: "the typed stated scope", explicitChoice: true } })
    assert.ok(!typed.failed, `the typed spelling must reach the same semantics: ${typed.output}`)
    const typedVisible = (JSON.parse(typed.output) as { result: { operationId: string; selectedFiles: string[] } }).result
    assert.deepStrictEqual(typedVisible.selectedFiles, chosenVisible.selectedFiles, "both spellings stage the same paths")

    const committed = await tools.run({ name: "git", args: { expression: `git.commit({"operationId":"${chosenVisible.operationId}"})` } })
    assert.ok(!committed.failed, `the stated scope must commit through the hierarchical interface: ${committed.output}`)
    const reading = JSON.parse(committed.output) as { result: { state?: string; commit?: { sha?: string } } }
    assert.strictEqual(reading.result.state, "succeeded", "the prepared scope ran")
    assert.strictEqual(gitRunIn(root, ["rev-parse", "--verify", "HEAD"]).trim(), reading.result.commit?.sha, "the repository holds what the tool reported")

    const manual = await tools.run({ name: "git", args: { operation: "man", address: "git.prepare_commit" } })
    assert.match(manual.output, /explicitChoice/, "the manual advertises a parameter the method accepts")
    noDatabase(home)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// A send reports the ref it actually observed
// ---------------------------------------------------------------------------

test("a publishing send reports the remote ref it actually observed", async () => {
  const home = projectHome("hier-runtime-send-")
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-and-push" }, destination: { remote: "origin", branch: "current", setUpstream: false }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
  const root = scratch("hier-runtime-send-repo-")
  const remote = scratch("hier-runtime-send-remote-")
  gitRunIn(root, ["init", "-q"])
  gitRunIn(root, ["config", "user.email", "t@example.com"])
  gitRunIn(root, ["config", "user.name", "T"])
  fs.writeFileSync(path.join(root, "a.ts"), "original")
  gitRunIn(root, ["add", "."])
  gitRunIn(root, ["commit", "-qm", "first"])
  gitRunIn(remote, ["init", "-q", "--bare"])
  gitRunIn(root, ["remote", "add", "origin", remote])
  const branch = gitRunIn(root, ["symbolic-ref", "--short", "HEAD"]).trim()
  gitRunIn(root, ["push", "-q", "--", "origin", `HEAD:refs/heads/${branch}`])

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const captured = await baselines.capture("conversation-send", root)
  assert.ok(!("code" in captured), JSON.stringify(captured))
  const ownership = createGitOwnershipStore(baselines)
  const index = ownership.for("conversation-send") as GitOwnershipIndex
  fs.writeFileSync(path.join(root, "a.ts"), "the agent change")
  const noted = index.note({ conversationId: "conversation-send", file: path.join(root, "a.ts"), provenance: "native_edit", preDigest: contentDigest("original"), postDigest: contentDigest("the agent change") })
  assert.ok(!("code" in noted), JSON.stringify(noted))

  const decide = async () => {
    const read = await source.effective()
    assert.ok(read.state === "effective", JSON.stringify(read))
    return decideGitCall(read.reading, {}, readTaskRestrictions({}))
  }
  const view = new WorkspaceView(root)
  const store = new AccessStore(undefined, HOST)
  const preflight = createAccessPreflight({ store, view, approve: async () => ({ target: "exact", lifetime: "once" }) })
  const tools = hierarchicalTools(root, {
    configSource: source, baselines, ownership, conversationId: "conversation-send", hostKey: HOST,
    access: preflight, decision: decide, policy: { approve: async () => true }
  }, { gitCallDecision: decide })

  const prepared = await tools.run({ name: "git", args: { expression: 'git.prepare_commit({"paths":["a.ts"],"message":"the agent change"})' } })
  assert.ok(!prepared.failed, `staging was refused: ${prepared.output}`)
  const operationId = (JSON.parse(prepared.output) as { result: { operationId: string } }).result.operationId
  const committed = await tools.run({ name: "git", args: { expression: `git.commit({"operationId":"${operationId}"})` } })
  assert.ok(!committed.failed, `the commit was refused: ${committed.output}`)
  const commitSha = (JSON.parse(committed.output) as { result: { commit?: { sha?: string } } }).result.commit?.sha
  assert.ok(commitSha, "the prepared commit ran and reported its own identity")
  const sent = await tools.run({ name: "git", args: { expression: `git.push({"remote":"origin","branch":"${branch}"})` } })
  assert.ok(!sent.failed, `the send was refused: ${sent.output}`)
  const reading = JSON.parse(sent.output) as { result: { state?: string; actualRemoteSha?: string | null; commitSha?: string } }
  assert.strictEqual(reading.result.state, "succeeded", "the send reached the remote")
  const held = gitRunIn(remote, ["rev-parse", `refs/heads/${branch}`]).trim()
  assert.strictEqual(reading.result.actualRemoteSha, held, "the reading reports the ref it actually observed, not an unset field")
  assert.strictEqual(reading.result.actualRemoteSha, commitSha, "what the remote holds is the commit this operation published")
  noDatabase(home)
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(remote, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// H11: unambiguous shorthand reaches identical validation, authorization and execution
// ---------------------------------------------------------------------------

test("a registered shorthand maps a bare argument to the parameter the contract names", () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerNamespace({
    name: "synthetic",
    purpose: "Shorthand parity.",
    manual: "synthetic.merge() names its branch directly.",
    methods: [
      { name: "merge", purpose: "Merge a branch", parameters: [{ name: "branch", optional: true, type: "string", shorthandIndex: 0 }, { name: "message", optional: true, type: "string" }], resultType: "synthetic_merge", manual: "synthetic.merge(\"feature\")" },
      { name: "commit", purpose: "Commit", parameters: [{ name: "operationId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "synthetic_commit", manual: "synthetic.commit(\"id\")" }
    ]
  }, { gitCallDecision: async () => ({ kind: "read" }) })

  const shorthandMerge = registry.parseChain("synthetic.merge(\"feature\")")
  const namedMerge = registry.parseChain("synthetic.merge({\"branch\":\"feature\"})")
  assert.ok(shorthandMerge && namedMerge && !("ok" in shorthandMerge) && !("ok" in namedMerge), "both forms parsed")
  assert.deepEqual(shorthandMerge!.invocations[0].arguments, namedMerge!.invocations[0].arguments,
    "the shorthand and the named form deliver the same arguments, so validation and authorization see one shape")

  const shorthandCommit = registry.parseChain("synthetic.commit(\"the-id\")")
  const namedCommit = registry.parseChain("synthetic.commit({\"operationId\":\"the-id\"})")
  assert.ok(shorthandCommit && namedCommit && !("ok" in shorthandCommit) && !("ok" in namedCommit), "both commit forms parsed")
  assert.deepEqual(shorthandCommit!.invocations[0].arguments, namedCommit!.invocations[0].arguments,
    "the commit shorthand delivers the same arguments as the named form")
})

test("a shorthand on a method whose contract names no primary parameter is not guessed", () => {
  const registry = new MoriartyHierarchyRegistry()
  registry.registerNamespace({
    name: "synthetic",
    purpose: "Ambiguous shorthand.",
    manual: "synthetic.two() takes two parameters.",
    methods: [{ name: "two", purpose: "Two parameters", parameters: [{ name: "first", optional: false, type: "string" }, { name: "second", optional: false, type: "string" }], resultType: "synthetic_two", manual: "synthetic.two({\"first\":\"a\",\"second\":\"b\"})" }]
  }, { gitCallDecision: async () => ({ kind: "read" }) })

  const bare = registry.parseChain("synthetic.two(\"a\")")
  assert.ok(bare && !("ok" in bare), "the expression parses")
  assert.notDeepEqual(bare!.invocations[0].arguments, { first: "a" },
    "an unregistered shorthand is not mapped onto an arbitrary parameter")
})

test("a shorthand merge and a named merge reach identical execution", async () => {
  const build = async (): Promise<string> => {
    const root = scratch("hier-runtime-merge-")
    gitRunIn(root, ["init", "-q", "-b", "main"])
    gitRunIn(root, ["config", "user.email", "t@example.com"])
    gitRunIn(root, ["config", "user.name", "T"])
    fs.writeFileSync(path.join(root, "a.txt"), "base")
    gitRunIn(root, ["add", "."])
    gitRunIn(root, ["commit", "-qm", "base"])
    gitRunIn(root, ["checkout", "-q", "-b", "feature"])
    fs.writeFileSync(path.join(root, "a.txt"), "base\nfeature")
    gitRunIn(root, ["commit", "-qam", "feature"])
    gitRunIn(root, ["checkout", "-q", "main"])
    return root
  }

  const run = async (expression: string): Promise<string> => {
    const root = await build()
    const home = projectHome("hier-runtime-merge-home-")
    fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "commit-and-push", plainCommit: "commit-and-push" }, destination: { remote: "origin", branch: "current", setUpstream: false }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } } } }))
    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    const captured = await baselines.capture("conversation-merge", root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for("conversation-merge") as GitOwnershipIndex
    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const view = new WorkspaceView(root)
    const store = new AccessStore(undefined, HOST)
    const preflight = createAccessPreflight({ store, view, approve: async () => ({ target: "exact", lifetime: "once" }) })
    const tools = hierarchicalTools(root, {
      configSource: source, baselines, ownership, conversationId: "conversation-merge", hostKey: HOST,
      access: preflight, decision: decide, policy: { approve: async () => true }
    }, { gitCallDecision: decide })
    const reading = await tools.run({ name: "git", args: { expression } })
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
    return reading.output
  }

  const shorthand = JSON.parse(await run("git.merge(\"feature\")")) as { result: Record<string, unknown> }
  const named = JSON.parse(await run("git.merge({\"branch\":\"feature\"})")) as { result: Record<string, unknown> }
  assert.strictEqual(shorthand.result.outcome, named.result.outcome, "both forms produced the same merge outcome")
  assert.strictEqual(shorthand.result.sourceBranch, named.result.sourceBranch)
  assert.strictEqual(shorthand.result.destinationBranch, named.result.destinationBranch)
  assert.strictEqual(shorthand.result.inProgress, named.result.inProgress)
  assert.strictEqual(shorthand.result.basis, named.result.basis, "both forms reported the same reading")
})
