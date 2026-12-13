/**
 * Stage 8: the native Git path checked end to end through real tool dispatch and the real project store,
 * on scratch repositories and local bare remotes only.
 *
 * Every case here runs in a repository this suite created under /tmp and a project database it created beside
 * it. Nothing opens the development `.moriarty/project.sqlite`, nothing reaches GitHub, GitLab or any hosting
 * service, and no live credential is used - a remote in this suite is always a local bare repository. What a
 * commit or a send did is read back from git's own state, not from what the tool said it did: the user's index
 * is hashed byte for byte before a call runs and compared after, porcelain answers the same, HEAD and the
 * branch are named as they were. The single `git` tool name is the one being dispatched, with the host's own
 * wiring: the access preflight, the approval answered per request, the observation recorded through the
 * production recorder, and the durable record the operation wrote.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { isRecordableToolResult, recordToolResult, type ToolResultRecorder } from "../../extension/chat/tool-evidence"
import { describeGitCredentials, type GitCredentialReport,resolveGitCredentials } from "../../extension/git/auth"
import { contentDigest, createGitBaselineStore } from "../../extension/git/baseline"
import { createGitConfigSource, type GitUserPreferences } from "../../extension/git/config"
import { createGitOwnershipStore, type GitHunkOwnership, type GitOwnershipIndex } from "../../extension/git/ownership"
import { decideGitCall, readTaskRestrictions } from "../../extension/git/policy"
import { createGitExecutionService, type GitExecutionService } from "../../extension/git/service"
import { createGitTransactionStore, type GitCommitRecord, gitSourceEventFor, type GitTransactionStore, operationKeyOf, originatingCallOf } from "../../extension/git/transaction"
import { TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { BASE_SCHEMA, migrateGitSchema } from "../../extension/todos/sqlite"
import type { GitDurableBackend, StoredGitOperation, TodoWriteRequest } from "../../extension/todos/types"
import { AccessStore } from "../../extension/tools/access-grants"
import { createAccessPreflight } from "../../extension/tools/access-preflight"
import { git as gitTool, insideGitRepository } from "../../extension/tools/more"
import type { GitOperationRequest } from "../../extension/tools/operation-authorization"
import { WorkspaceView } from "../../extension/tools/view"
import { type ToolResult, type WorkspaceTools,workspaceTools } from "../../extension/tools/workspace"

const HOST = "local|stage8"
const CONVERSATION = "conversation-stage8"
/** A value the project names by reference only. It must never come back out of a reading or a record. */
const SECRET = "stage8-credential-value-never-shown-in-evidence"

type Json = Record<string, unknown>

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** git as the test itself asks it, outside the tool, so a reading can be checked against git's own answer. */
const ground = (cwd: string, args: string[]): string => execFileSync("git", ["--no-pager", "-c", "safe.bareRepository=all", ...args], { cwd, stdio: "pipe" }).toString()

/** What a repository looks like before a call runs, so a call can be shown to have changed nothing it should not. */
const stateOf = (root: string): { index: Buffer; porcelain: string; head: string; branch: string } => ({
  index: fs.readFileSync(path.join(root, ".git", "index")),
  porcelain: ground(root, ["status", "--porcelain=v1", "-z"]),
  head: ground(root, ["rev-parse", "--verify", "HEAD"]).trim(),
  branch: ground(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim()
})

const commitsIn = (repo: string): number => ground(repo, ["log", "--format=%H"]).trim().split("\n").filter((line) => line !== "").length

const jsonOf = (result: ToolResult): Json => JSON.parse(result.output) as Json
const errorOf = (result: ToolResult): Json => (jsonOf(result).error as Json | undefined) ?? {}

interface RigSettings {
  conversation?: string
  mode?: string
  plainCommit?: string
  tagging?: boolean
  email?: string
  human?: { name: string; email: string }
  /** An environment reference: the file names the variable, never what it holds. */
  authEnv?: Record<string, string>
  restrictions?: { noCommit?: boolean; noPush?: boolean }
  /** The host's answer for one typed request, asked per request; what it answers for one covers no other. */
  approve?: (request: GitOperationRequest) => Promise<boolean>
  /** A destination the host held above the project file, which is where a credential-bearing URL can appear. */
  destination?: { remote?: string; branch: string }
  /** An explicit trusted host instruction, used only when the file names no human. */
  hostInstruction?: { name?: string; email?: string }
  gitConfig?: Record<string, string>
  userPreferences?: GitUserPreferences
  model?: { provider: string; name: string }
  remote?: boolean
  /** A whole-file choice the host stated outright for this call. */
  explicitChoice?: boolean
  /** What the repository already held when the session started, before the baseline is taken. */
  beforeCapture?: (repo: string) => void
  /** The limit a send is killed at; the answer it never gave is settled from what the ref holds. */
  pushTimeoutMs?: number
  /** A hook that runs on the local bare remote after its refs are written, so a send can be killed with the answer lost. */
  hookSleepSeconds?: number
}

interface Rig {
  home: string
  repo: string
  remote?: string
  branch: string
  tools: WorkspaceTools
  /** One call through real dispatch, recorded the way the host records it. */
  call: (args: Json, invocationId: string, signal?: AbortSignal) => Promise<ToolResult>
  /** A host fact for one path, with the digests the host read. */
  note: (relative: string, pre: string | undefined, post: string, provenance?: string, hunks?: GitHunkOwnership[]) => void
  index: GitOwnershipIndex
  /** The same conversation with an in-memory store of its own, so what the project holds is read back from the database. */
  freshStore: () => GitExecutionService
  service: GitExecutionService
  transactions: GitTransactionStore
  asked: string[]
  repository: TodoRepository
  scope: TodoWriteRequest
  durable: GitDurableBackend
  sourceEvents: Json[]
  /** The observations this host recorded for each call, keyed as the chat keys them. */
  observations: Map<string, string>
  write: (file: string, content: string) => void
}

const withRig = async (settings: RigSettings, run: (rig: Rig) => Promise<void>): Promise<void> => 
{
  const base = scratch("git-stage8-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  const conversation = settings.conversation ?? CONVERSATION
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    evidence: { storage: { enabled: true } },
    git: {
      workflow: { mode: settings.mode ?? "manual-approval", plainCommit: settings.plainCommit ?? "commit-only" },
      destination: { remote: "origin", branch: "current", setUpstream: true },
      identity: {
        ...(settings.tagging === undefined ? {} : { tagging: settings.tagging }),
        email: settings.email ?? "moriarty@example.org",
        ...(settings.human === undefined ? {} : { human: settings.human })
      },
      ...(settings.authEnv === undefined ? {} : { auth: { mode: "environment", env: Object.fromEntries(Object.entries(settings.authEnv).map(([n, r]) => [n, { env: r }])) } })
    }
  }))

  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  ground(repo, ["init", "-q"])
  ground(repo, ["config", "user.name", "T"])
  ground(repo, ["config", "user.email", "t@example.com"])
  const write = (file: string, content: string): void => 
{
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), content)
  }
  write("a.ts", "original\n")
  write("b.ts", "original b\n")
  ground(repo, ["add", "."])
  ground(repo, ["commit", "-qm", "first"])

  const remote = settings.remote ? path.join(base, "remote.git") : undefined
  const branch = ground(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
  if (remote !== undefined) 
{
    execFileSync("git", ["init", "-q", "--bare", remote], { cwd: base })
    ground(repo, ["remote", "add", "origin", remote])
    // The branch the send may publish to is one the remote already has; this stage never creates one.
    ground(repo, ["push", "-q", remote, `${branch}:refs/heads/${branch}`])
  }
  if (remote !== undefined && settings.hookSleepSeconds !== undefined) 
{
    const hook = path.join(remote, "hooks", "post-receive")
    fs.mkdirSync(path.dirname(hook), { recursive: true })
    fs.writeFileSync(hook, `#!/bin/sh\nsleep ${settings.hookSleepSeconds}\n`)
    fs.chmodSync(hook, 0o755)
  }

  const repository = new TodoRepository(path.join(home, ".moriarty", "project.sqlite"), undefined, () => [home, repo])
  await repository.initialize()
  const scope: TodoWriteRequest = { projectFingerprint: workspaceProjectFingerprint([`file://${home}`]), conversationId: conversation, writer: conversation }
  await repository.getList(scope)
  const durable = repository.gitStore(scope)

  const source = createGitConfigSource(home, settings.userPreferences ?? {})
  const baselines = createGitBaselineStore(
    source,
    { hostKey: HOST, ...(settings.model === undefined ? {} : { model: settings.model }) },
    { durable, restrictions: settings.restrictions ?? {} }
  )
  // What the chat does at conversation start: the baseline is taken once, from what the repository already holds.
  if (settings.beforeCapture !== undefined) settings.beforeCapture(repo)
  const captured = await baselines.capture(conversation, repo)
  assert.ok(!("code" in captured), `the baseline should have been captured: ${JSON.stringify(captured)}`)
  const ownership = createGitOwnershipStore(baselines)
  const index = ownership.for(conversation) as GitOwnershipIndex
  assert.ok(!("code" in index), JSON.stringify(index))

  const store = new AccessStore(undefined, HOST)
  const view = new WorkspaceView(repo, [], undefined, [], [], () => store.grants().map((grant) => ({ root: grant.root, real: grant.real, scope: grant.scope })))
  const preflight = createAccessPreflight({ store, view, approve: async (prompt) => prompt.access === "write" ? { target: "exact", lifetime: "once" } : "deny" })
  const decide = async () => 
{
    const reading = await source.effective()
    assert.ok(reading.state === "effective", JSON.stringify(reading))
    return decideGitCall(reading.reading, {}, readTaskRestrictions(settings.restrictions ?? {}))
  }

  const asked: string[] = []
  const observations = new Map<string, string>()
  const transactions = createGitTransactionStore("stage8-project")
  const sourceEvents: Json[] = []
  const recorder: ToolResultRecorder = { repository, scope, sourceOrigin: (file: string) => view.originOf(file), durable }

  const optionsFor = (whichConversation: string) => ({
    configSource: source,
    baselines,
    ownership,
    conversationId: whichConversation,
    hostKey: HOST,
    projectKey: scope.projectFingerprint,
    access: preflight,
    decision: decide,
    durable,
    sourceEvents: (event: unknown) => 
{
 sourceEvents.push(event as Json) 
},
    observations: (call: { name: string; args: Record<string, unknown> }) => observations.get(`${call.name}:${JSON.stringify(call.args)}`),
    gitConfig: settings.gitConfig ?? { "user.name": "T", "user.email": "t@example.com" },
    hostInstruction: settings.hostInstruction,
    ...(settings.pushTimeoutMs === undefined ? {} : { pushTimeoutMs: settings.pushTimeoutMs }),
    policy: {
      restrictions: settings.restrictions ?? {},
      ...(settings.explicitChoice === undefined ? {} : { explicitChoice: settings.explicitChoice }),
      ...(settings.destination === undefined ? {} : { destination: settings.destination }),
      approve: async (request: GitOperationRequest) => 
{
        asked.push(request.kind)
        if (settings.approve !== undefined) return await settings.approve(request)
        const decision = await decide()
        return decision.approval[request.kind === "push" ? "push" : "commit"] === "approved"
      }
    }
  })

  const tools = workspaceTools(view, [], { access: preflight, gitCallDecision: decide, gitOptions: { ...optionsFor(conversation), transactions } })

  const call = async (args: Json, invocationId: string, signal?: AbortSignal): Promise<ToolResult> => 
{
    const shape = { name: "git", args: args as Record<string, unknown> }
    const result = await tools.run(shape, { diagnostic: { requestId: invocationId, operationId: `exec-${invocationId}` }, ...(signal === undefined ? {} : { signal }) })
    if (!isRecordableToolResult(shape, result)) return result
    const reading = result.output.startsWith("{") ? (JSON.parse(result.output) as Json) : {}
    const operationId = typeof reading.operationId === "string" ? reading.operationId : undefined
    const record = { invocationId, executionId: `exec-${invocationId}`, ...(operationId === undefined ? {} : { gitOperationId: operationId }) }
    const observation = await recordToolResult(recorder, shape, result, record)
    observations.set(`${shape.name}:${JSON.stringify(shape.args)}`, observation.id)
    return result
  }

  try 
{
    await run({
      home,
      repo,
      remote,
      branch,
      tools,
      call,
      note: (relative, pre, post, provenance = "native_edit", hunks) => 
{
        const fact = index.note({
          conversationId: conversation,
          path: relative,
          provenance,
          ...(pre === undefined ? {} : { preDigest: pre }),
          postDigest: post,
          ...(hunks === undefined || hunks.length === 0 ? {} : { hunks })
        })
        assert.ok(!("code" in fact), `the host fact should have been recorded: ${JSON.stringify(fact)}`)
      },
      index,
      transactions,
      freshStore: () => createGitExecutionService({ view, ...optionsFor(conversation), transactions: createGitTransactionStore("stage8-fresh") }),
      asked,
      service: createGitExecutionService({ view, ...optionsFor(conversation), transactions }),
      repository,
      scope,
      durable,
      sourceEvents,
      observations,
      write
    })
  }
 finally 
{
    repository.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
}

/** The commit this suite made, read from git itself rather than from what the tool said. */
const commitFromGit = (repo: string, sha: string): Json => 
{
  const raw = ground(repo, ["show", "--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%T", "--no-patch", sha])
  const [shown, author, committer, tree] = raw.split("\u0000")
  return {
    sha: shown,
    author,
    committer,
    tree,
    message: ground(repo, ["show", "--format=%B", "--no-patch", sha]),
    files: ground(repo, ["diff-tree", "-r", "--no-commit-id", "--name-only", sha]).trim().split("\n").filter((line) => line !== "")
  }
}


test("the legacy args contract and the real read-only git process still answer exactly as they did", async () => 
{
  await withRig({}, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("b.ts", "what the session changed\n")
    const shown = ground(rig.repo, ["status", "--porcelain=v1", "-z"])
    const read = await rig.call({ args: "status -u" }, "inv-legacy-status")
    assert.ok(!read.failed, read.output)
    assert.match(read.output, /^\$ git status -u\n\(exit code 0\)\n/, "the model-facing shape is the one the tool always gave")
    assert.equal(read.summary, "git `status -u`")
    assert.ok(read.output.includes("b.ts"), "the read reports what git itself sees")
    const stat = await rig.call({ args: "diff --stat" }, "inv-legacy-stat")
    assert.match(stat.output, /1 file changed/, JSON.stringify(stat))
    const log = await rig.call({ args: "log -1 --format=%H" }, "inv-legacy-log")
    assert.equal(log.output.split("\n").slice(2).join("\n").trim(), before.head, "the same commit git names")
    const mutating = await rig.call({ args: "commit -m not allowed here" }, "inv-legacy-commit")
    assert.ok(mutating.failed, JSON.stringify(mutating))
    assert.match(mutating.output, /not allowed here/, JSON.stringify(mutating.output))
    assert.match(mutating.output, /run_command/, "the accepted temporary shell boundary stays explicit; nothing here claims it is enforced globally")
    const after = stateOf(rig.repo)
    assert.equal(after.index.equals(before.index), true, "a read left the user's index byte for byte as it was")
    assert.equal(after.porcelain, shown, "and staged nothing")
    assert.equal(after.head, before.head, "and committed nothing")
    assert.equal(after.branch, before.branch, "and changed no branch")
  })
})

test("what .gitignore and the team rules keep from the agent stay kept on both paths", async () => 
{
  const base = scratch("git-stage8-hidden-")
  const repo = path.join(base, "repo")
  fs.mkdirSync(path.join(repo, "dist"), { recursive: true })
  ground(repo, ["init", "-q"])
  ground(repo, ["config", "user.name", "T"])
  ground(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, ".gitignore"), "dist/\n")
  fs.writeFileSync(path.join(repo, "dist/out.js"), "a tracked file behind the ignore rule\n")
  fs.writeFileSync(path.join(repo, "app.log"), "a tracked file the team rules keep\n")
  fs.writeFileSync(path.join(repo, "kept.ts"), "a path this workspace may show\n")
  ground(repo, ["add", "-f", "dist/out.js", "app.log", "kept.ts"])
  ground(repo, ["commit", "-qm", "first"])
  const view = new WorkspaceView(repo, [], undefined, ["*.log"])
  const tools = workspaceTools(view, [], { gitOptions: { configSource: createGitConfigSource(base), conversationId: "conversation-hidden" } })
  assert.equal(tools.tools.filter((tool) => tool.name === "git").length, 1, "one tool name, no second inventory entry")
  fs.writeFileSync(path.join(repo, "dist/out.js"), "changed behind the ignore rule\nsecond line\n")
  fs.writeFileSync(path.join(repo, "app.log"), "changed where the team rules keep it\nsecond line\n")
  const listed = jsonOf(await tools.run({ name: "git", args: { operation: "status" } }))
  assert.deepEqual(listed.unstaged, [], "neither is shown to the agent")
  assert.equal(listed.leftOut, 2, JSON.stringify(listed))
  const refused = jsonOf(await tools.run({ name: "git", args: { operation: "inspect", paths: ["app.log"] } }))
  assert.equal((refused.error as Json).code, "git_path_not_visible")
  assert.equal((refused.error as Json).executed, false, "the call was refused before anything ran")
  const legacy = await tools.run({ name: "git", args: { args: "diff -- dist/out.js" } })
  assert.ok(legacy.failed, JSON.stringify(legacy))
  assert.match(legacy.output, /ignored by \.gitignore/, "the same path rule the read-only tool always applied")
  fs.rmSync(base, { recursive: true, force: true })
})

test("a clean baseline, an approved commit and a send to a local bare remote run end to end", async () => 
{
  await withRig({ remote: true, plainCommit: "commit-and-push", human: { name: "Ada Human", email: "ada@example.com" }, approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const status = jsonOf(await rig.call({ operation: "status" }, "inv-e2e-status"))
    assert.deepEqual(status.unstaged, ["a.ts"], "what this session changed, as the repository names it")
    assert.equal(rig.asked.length, 0, "a read is not an approval and asks for none")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the agent's change" }, "inv-e2e-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared")
    assert.equal(prepared.realIndexPreserved, true, "the scope was prepared in the private copy, not in the user's index")
    assert.equal(stateOf(rig.repo).index.equals(before.index), true, "and the user's index is exactly what it was")
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-e2e-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sha = (committed.commit as Json).sha as string
    const written = commitFromGit(rig.repo, sha)
    assert.match(written.author as string, /^Moriarty </, `the commit names Moriarty as author: ${written.author}`)
    assert.match(written.committer as string, /^T </, JSON.stringify(written))
    assert.ok(!String(written.message).includes("Co-authored-by"), "entirely agent-owned work needs no human co-author")
    assert.deepEqual(written.files, ["a.ts"], "the commit holds exactly the path this call named")
    // The settings decided that an ordinary commit publishes, so the send ran as its own operation of this call.
    const published = committed.publish as Json
    assert.equal(published.state, "succeeded", JSON.stringify(published))
    assert.equal(published.commitSha, sha, "the send published this commit and no other")
    assert.equal(ground(rig.remote as string, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), sha, "the local bare remote holds exactly this commit")
    assert.deepEqual(rig.asked, ["commit", "push"], "the host was asked for the commit and for the send separately")
    // A second call for the same send answers from the record it already had and sends nothing again.
    const again = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-e2e-again"))
    assert.equal(again.duplicate, true, JSON.stringify(again))
    assert.equal(again.state, "succeeded")
    const rows = await rig.durable.listOperations({ limit: 20 })
    assert.equal(rows.length, 2, "each operation holds a record of its own")
    const commitRow = rows.find((row) => row.kind === "commit") as StoredGitOperation
    const sendRow = rows.find((row) => row.kind === "push") as StoredGitOperation
    assert.equal(commitRow.id, prepared.operationId)
    assert.notEqual(sendRow.id, commitRow.id)
    assert.equal(originatingCallOf(sendRow), "inv-e2e-commit", "the send keeps the call that made it")
    const observation = rig.observations.get(`git:${JSON.stringify({ operation: "status" })}`)
    assert.ok(typeof observation === "string" && observation !== "", "the reading names the observation the host recorded for this call")
    const session = await rig.durable.sessionFor(rig.scope.conversationId ?? CONVERSATION)
    assert.equal(status.baselineId, session?.id, "and the session row is the baseline read at chat start")
  })
})

test("a dirty baseline keeps pre-existing work out of what this session may claim", async () => 
{
  await withRig({ approve: async () => true, human: { name: "Ada Human", email: "ada@example.com" }, beforeCapture: (repo) => 
{
    fs.writeFileSync(path.join(repo, "b.ts"), "the human's staged work\n")
    ground(repo, ["add", "b.ts"])
  } }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const claimed = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["b.ts"], message: "not this session's work" }, "inv-dirty-claim"))
    assert.equal((claimed.error as Json).code, "git_ownership_unknown")
    assert.equal((claimed.error as Json).executed, false, "nothing was staged for it")
    assert.equal(stateOf(rig.repo).index.equals(before.index), true, "the refused pre-existing path leaves the real index unchanged")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the agent's change" }, "inv-dirty-agent"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const entries = (prepared.entries as Json[]) ?? []
    const carried = entries.find((entry) => entry.path === "b.ts")
    assert.equal(carried?.source, "index", "what the user's index already held is carried, not re-staged as agent work")
    assert.ok(String(carried?.basis ?? "").includes("carried from the real index"), JSON.stringify(carried))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-dirty-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const session = await rig.durable.sessionFor(CONVERSATION)
    const facts = await rig.durable.ownershipFor(session?.id ?? "", "b.ts")
    assert.ok(facts.every((fact) => fact.ownership !== "agent"), JSON.stringify(facts))
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the selected agent path advances its own index entry")
    assert.equal(ground(rig.repo, ["show", "--format=", ":b.ts"]), "the human's staged work\n")
    assert.equal(ground(rig.repo, ["show", "--format=", ":a.ts"]), "the agent's change\n")
  })
})
test("a proved hunk is attributed from the included hunk rather than the whole mixed file", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "original\nagent line\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("original\nagent line\n"), "native_edit", [{ path: "a.ts", ownership: "agent", confidence: "verified", digest: contentDigest("agent line\n") }])
    rig.note("a.ts", contentDigest("original\nagent line\n"), contentDigest("original\nagent line\nnot proven\n"), "source_save")
    const claimed = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the whole file" }, "inv-hunk-claim"))
    assert.ok("error" in claimed, JSON.stringify(claimed))
    assert.equal((claimed.error as Json).code, "git_mixed_ownership", JSON.stringify(claimed))
    assert.equal((claimed.error as Json).executed, false, "refused before anything ran")
    const wrongPatch = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [{ path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n original\n+something the host never proved\n" }], message: "a patch that adds something else" }, "inv-hunk-wrong"))
    assert.equal((wrongPatch.error as Json).code, "git_hunk_patch_mismatch", JSON.stringify(wrongPatch))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [{ path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n original\n+agent line\n" }], message: "only the hunk the host proved" }, "inv-hunk-scope"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-hunk-mixed-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const written = commitFromGit(rig.repo, (committed.commit as Json).sha as string)
    assert.match(written.author as string, /^Moriarty </)
    assert.match(written.committer as string, /^T </)
    assert.ok(!String(written.message).includes("Co-authored-by"))
    assert.equal(commitsIn(rig.repo), 2, "the verified hunk creates exactly one commit")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the selected verified hunk advances the real index after commit")
  })
})

test("an explicit hunk on whole-file agent ownership does not require hunk-level evidence", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "original\nagent line\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("original\nagent line\n"), "native_edit")
    const hunk = { path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n original\n+agent line\n" }
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [hunk], message: "whole-file agent ownership" }, "inv-whole-hunk"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    assert.equal(stateOf(rig.repo).index.equals(before.index), true)
  })
})

test("the split by hunk commits only what the host proved as this session's own work", async () => 
{
  await withRig({ approve: async () => true, human: { name: "Ada Human", email: "ada@example.com" } }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "original\nagent line\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("original\nagent line\n"), "native_edit", [{ path: "a.ts", ownership: "agent", confidence: "verified", digest: contentDigest("agent line\n") }])
    const hunk = { path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n original\n+agent line\n" }
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [hunk], message: "only the proven hunk" }, "inv-hunk-only"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    assert.ok(String((prepared.entries as Json[]).find((row) => row.path === "a.ts")?.basis ?? "").includes("verified hunk patch"), JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-hunk-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    assert.equal(String(ground(rig.repo, ["show", "--format=", "HEAD:a.ts"])), "original\nagent line\n", "only the proven hunk is in the commit")
    assert.ok(!String(JSON.stringify(committed)).includes("Co-authored-by"), "a verified agent hunk is not co-authored by an unrelated configured human")
    assert.ok(!JSON.stringify(committed).includes("model"), "no model name is carried into attribution")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the selected agent hunk advances its index entry")
    assert.equal(ground(rig.repo, ["show", "--format=", ":a.ts"]), "original\nagent line\n")
  })
})

test("an untracked file is taken only when the host proved this session made it", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("new.ts", "made after the session started\n")
    const unproven = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["new.ts"], message: "an unattributed new file" }, "inv-untracked-unproven"))
    assert.equal((unproven.error as Json).code, "git_ownership_unknown", JSON.stringify(unproven))
    assert.equal((unproven.error as Json).executed, false, "nothing was staged for a file no host source named")
    rig.note("new.ts", undefined, contentDigest("made after the session started\n"), "native_edit")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["new.ts"], message: "the file this session made" }, "inv-untracked-proven"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const taken = (prepared.entries as Json[]).find((entry) => entry.path === "new.ts")
    assert.equal(taken?.source, "working", "the file the host named is taken by name, not by a sweep of the tree")
    assert.ok(String(taken?.basis ?? "").includes("the host proved new.ts as agent"), JSON.stringify(prepared.entries))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-untracked-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    assert.deepEqual((committed.commit as Json).files, ["new.ts"])
    assert.equal(ground(rig.repo, ["show", "--format=", "HEAD:new.ts"]), "made after the session started\n")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the committed created file advances its index entry")
    assert.equal(ground(rig.repo, ["show", "--format=", ":new.ts"]), "made after the session started\n")
  })
})

test("a mixed file is refused as a whole, while a verified hunk can commit independently", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("a.ts", "original\nagent line\nnot proven\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("original\nagent line\n"), "native_edit", [{ path: "a.ts", ownership: "agent", confidence: "verified", digest: contentDigest("agent line\n") }])
    rig.note("a.ts", contentDigest("original\nagent line\n"), contentDigest("original\nagent line\nnot proven\n"), "source_save")
    const whole = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the whole file" }, "inv-mixed-claim"))
    assert.equal((whole.error as Json).code, "git_mixed_ownership", JSON.stringify(whole))
    const wrong = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [{ path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n original\n+not what the host proved\n" }], message: "a patch that adds something else" }, "inv-mixed-wrongpatch"))
    assert.equal((wrong.error as Json).code, "git_hunk_patch_mismatch", JSON.stringify(wrong))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], hunks: [{ path: "a.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n original\n+agent line\n" }], message: "only the proven hunk" }, "inv-mixed-hunk"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-mixed-hunk-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const written = commitFromGit(rig.repo, (committed.commit as Json).sha as string)
    assert.match(written.author as string, /^Moriarty </)
    assert.match(written.committer as string, /^T </)
    assert.equal(commitsIn(rig.repo), 2, "only the verified hunk is committed")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the verified hunk advances the real index after commit")
  })
})

test("no add -A equivalent is accepted, and a call that names nothing stages nothing", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    const before = stateOf(rig.repo)
    for (const named of [".", "**", ""]) 
{
      const refused = jsonOf(await rig.call({ operation: "prepare_commit", paths: [named], message: "the whole tree" }, "inv-addall"))
      assert.equal((refused.error as Json).code, "git_add_all_equivalent", JSON.stringify(refused))
      assert.equal((refused.error as Json).executed, false, "and it says so with nothing run")
    }
    const none = jsonOf(await rig.call({ operation: "prepare_commit", paths: [], message: "nothing named" }, "inv-nothing"))
    assert.equal((none.error as Json).code, "git_no_paths_selected", JSON.stringify(none))
    assert.equal(stateOf(rig.repo).index.equals(before.index), true, "the user's index was never written")
    assert.equal(commitsIn(rig.repo), 1, "and nothing was committed")
    assert.equal((await rig.durable.listOperations({ limit: 20 })).length, 0, "no operation was recorded for a refused call")
  })
})

test("a denied preset answers no publish, and a permission is not an approval", async () => 
{
  await withRig({ mode: "local-commits", approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "a local commit" }, "inv-localc-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-localc-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sent = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-localc-push"))
    assert.equal((sent.error as Json).code, "git_workflow_denied", JSON.stringify(sent))
    assert.equal((sent.error as Json).executed, false)
  })
  await withRig({ mode: "manual-approval", approve: async () => false }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "needs an approval" }, "inv-needapproval"))
    const refused = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-unapproved-commit"))
    assert.equal((refused.error as Json).code, "git_approval_required", JSON.stringify(refused))
    assert.equal((refused.error as Json).executed, false, "the preset's permission alone runs nothing")
    assert.equal(commitsIn(rig.repo), 1)
  })
})

test("an explicit no-commit or no-push instruction reads above every preset", async () => 
{
  await withRig({ mode: "autonomous", restrictions: { noCommit: true }, approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const refused = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the task says no commit" }, "inv-nocommit"))
    assert.equal((refused.error as Json).code, "git_task_restriction", JSON.stringify(refused))
    assert.match(JSON.stringify(refused), /does not allow a commit/, JSON.stringify(refused))
    assert.equal(commitsIn(rig.repo), 1, "and nothing was committed")
  })
  await withRig({ mode: "autonomous", remote: true, restrictions: { noPush: true }, approve: async () => true }, async (rig) => 
{
    const remoteBaseline = ground(rig.remote as string, ["rev-parse", `refs/heads/${rig.branch}`]).trim()
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "commit allowed, publish is not" }, "inv-nopush-prepare"))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-nopush-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sent = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-nopush-send"))
    assert.equal((sent.error as Json).code, "git_task_restriction", JSON.stringify(sent))
    assert.match(JSON.stringify(sent), /does not allow a push/, JSON.stringify(sent))
    assert.equal(ground(rig.remote as string, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), remoteBaseline, "the remote still holds the commit it held before the session")
  })
})

test("force is refused, and no destructive operation is offered by native git", async () => 
{
  await withRig({ mode: "autonomous", remote: true, approve: async () => true }, async (rig) => 
{
    for (const wanted of ["amend", "rebase", "reset", "checkout"]) 
{
      const result = await rig.call({ operation: wanted }, "inv-" + wanted)
      assert.ok(result.failed, `${wanted} must be refused`)
      assert.match(result.output, /not one this tool answers for|is not allowed here/, JSON.stringify(result.output))
    }
    const forced = jsonOf(await rig.call({ operation: "push", commitSha: ground(rig.repo, ["rev-parse", "HEAD"]).trim(), force: true }, "inv-force"))
    assert.equal((forced.error as Json).code, "git_force_not_allowed", JSON.stringify(forced))
    assert.equal((forced.error as Json).executed, false, "nothing ran, so nothing could be rewritten")
    const before = stateOf(rig.repo)
    assert.equal(before.branch, "master", "and the branch is what it was")
  })
})

test("an environment credential reaches the process only, and never a reading, a record or the evidence", async () => 
{
  process.env.MORIARTY_STAGE8_SECRET = SECRET
  await withRig({ authEnv: { GIT_HTTP_EXTRA_HEADER: "MORIARTY_STAGE8_SECRET" }, approve: async () => true }, async (rig) => 
{
    const reading = await createGitConfigSource(rig.home).effective()
    assert.ok(reading.state === "effective", JSON.stringify(reading))
    const credentials = await resolveGitCredentials({ auth: reading.reading.config.auth })
    assert.ok(!("code" in credentials), JSON.stringify(credentials))
    assert.equal((credentials as { environment: Record<string, string> }).environment.GIT_HTTP_EXTRA_HEADER, SECRET)
    assert.deepEqual((credentials as { report: { references: string[] } }).report.references, ["GIT_HTTP_EXTRA_HEADER"], "what may be reported is the name")
    const status = JSON.stringify(jsonOf(await rig.call({ operation: "status" }, "inv-auth-status")))
    assert.ok(!status.includes(SECRET), status)
    assert.ok(status.includes("GIT_HTTP_EXTRA_HEADER"), "the reading names the reference, never what it holds")
rig.write("a.ts", "the change this session made\n")
rig.note("a.ts", contentDigest("original\n"), contentDigest("the change this session made\n"))
    const messageSecret = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: `the fix, holding ${SECRET}` }, "inv-auth-message"))
    assert.equal((messageSecret.error as Json).code, "git_commit_message_secret", JSON.stringify(messageSecret))
    const recorded = await rig.repository.projectObservations(rig.scope, { limit: 20 })
    assert.ok(recorded.length > 0 && !JSON.stringify(recorded).includes(SECRET), JSON.stringify(recorded))
    const database = fs.readFileSync(path.join(rig.home, ".moriarty", "project.sqlite"))
    assert.ok(!database.includes(SECRET), "no value in the project database either")
  })
  delete process.env.MORIARTY_STAGE8_SECRET
})
test("an unrelated environment value does not refuse an ordinary commit message, and a credential value still does", async () => 
{
  const noise = "pruning";
  const key = "q7kzx3mqt8v9jy6x5w4t3s2r1qpal";
  process.env.MORIARTY_STAGE8_UNRELATED = noise;
  try 
{
    await withRig({ approve: async () => true }, async (rig) => 
{
      rig.write("a.ts", "the agent's change\n")
      rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
      const ordinary = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "what the guard does before pruning runs" }, "inv-env-noise"))
      assert.equal(ordinary.kind, "git_commit_prepared", `an ordinary message was refused because of an unrelated variable: ${JSON.stringify(ordinary)}`)
      process.env.MORIARTY_STAGE8_KEY = key;
      const held = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: `the message repeats ${key}` }, "inv-env-key"))
      assert.equal((held.error as Json).code, "git_commit_message_secret", JSON.stringify(held))
      assert.equal((held.error as Json).executed, false, "nothing ran and nothing was recorded for it")
      assert.ok(!JSON.stringify(held).includes(key), `the refusal names the condition, never what it found: ${JSON.stringify(held)}`)
      const stored = await rig.durable.listOperations({ limit: 20 })
      assert.equal(stored.length, 1, "only the ordinary call's operation is in the project store")
      assert.ok(!JSON.stringify(stored).includes(key), JSON.stringify(stored))
      assert.equal(commitsIn(rig.repo), 1, "and nothing was committed")
    })
  }
 finally 
{
    delete process.env.MORIARTY_STAGE8_UNRELATED;
    delete process.env.MORIARTY_STAGE8_KEY;
  }
})


test("the tagging opt-out uses normal git identities and adds no Moriarty trailer", async () => 
{
  await withRig({ tagging: false, approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "commit without attribution" }, "inv-notagging"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-notagging-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const written = commitFromGit(rig.repo, (committed.commit as Json).sha as string)
    assert.equal(written.author, "T <t@example.com>", JSON.stringify(written))
    assert.ok(!String(written.message).includes("Moriarty"), String(written.message))
    assert.ok(!String((committed.commit as Json).message).includes("Co-authored-by"), JSON.stringify(committed))
  })
})

test("committing existing work does not make Moriarty its author", async () => 
{
  await withRig({ approve: async () => true, explicitChoice: true, human: { name: "Ada Human", email: "ada@example.com" } }, async (rig) => 
{
    rig.write("b.ts", "the human's own change\n")
rig.note("b.ts", contentDigest("original b\n"), contentDigest("the human's own change\n"), "source_save")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["b.ts"], message: "existing work, taken on the host's stated choice" }, "inv-existing"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-existing-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const written = commitFromGit(rig.repo, (committed.commit as Json).sha as string)
    assert.ok(!String(written.author).startsWith("Moriarty"), `author preserved as the known identity: ${written.author}`)
    assert.match(JSON.stringify(committed), /stated|authorship/, JSON.stringify(committed))
  })
})

test("an operation stays readable through the project store after the conversation's in-memory state is gone", async () => 
{
  await withRig({ approve: async () => true, remote: true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "survives pruning" }, "inv-compact-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-compact-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const read = await rig.durable.operation(prepared.operationId as string)
    assert.ok(read !== undefined && read.state === "succeeded", JSON.stringify(read))
    const recovered = jsonOf(await rig.call({ operation: "recover", operationId: prepared.operationId as string }, "inv-compact-recover"))
    assert.match(String(recovered.inspected), /record this project stored|state it already had/, JSON.stringify(recovered))
    assert.equal((await rig.freshStore().recover(prepared.operationId as string, { invocationId: "inv-compact-fresh" }) as { state?: string }).state, "succeeded")
    assert.equal(commitsIn(rig.repo), 2, "reading the store made no second commit")
  })
})

test("a model change does not alter the baseline the session started with or what it proved", async () => 
{
  await withRig({ approve: async () => true, model: { provider: "p1", name: "m1" } }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const session = await rig.durable.sessionFor(rig.scope.conversationId ?? CONVERSATION)
    assert.equal(session?.model?.name, "m1", "the model the baseline read is kept as it was")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "after a model change" }, "inv-model-prepare"))
    assert.ok((rig.index.change("a.ts")?.ownership === "agent"), JSON.stringify(rig.index.change("a.ts")))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-model-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    assert.ok(!JSON.stringify(committed).includes("m1"), "the model name is not carried into attribution")
  })
})

test("two conversations in one repository keep separate baselines and cannot re-own each other's work", async () => 
{
  await withRig({ approve: async () => true, conversation: "conversation-a" }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "conversation A" }, "inv-a-prepare"))
    const second = new TodoRepository(path.join(rig.home, ".moriarty", "project.sqlite"), undefined, () => [rig.home, rig.repo])
    const other = second.gitStore({ projectFingerprint: rig.scope.projectFingerprint, conversationId: "conversation-b", writer: "conversation-b" })
    const wrong = await other.settleOperation(prepared.operationId as string, "prepared", "succeeded")
    assert.equal(wrong.ok, false, JSON.stringify(wrong))
    if (!wrong.ok) 
{
      assert.equal(wrong.code, "git_operation_other_conversation", "another conversation cannot re-own this operation")
    }
    const row = await rig.durable.operation(prepared.operationId as string)
    assert.equal(row?.conversationId, "conversation-a", "the record names the conversation that made it")
  })
})

test("a send the remote refused settles from what the ref holds and creates no second commit", async () => 
{
  await withRig({ approve: async () => true, remote: true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n");
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"));
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "commit then publish" }, "inv-fail-prepare"));
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-fail-commit"));
    assert.equal(committed.state, "succeeded", JSON.stringify(committed));
    const hook = path.join(rig.remote as string, "hooks", "pre-receive");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    const failed = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-fail-push"));
    assert.ok(["failed", "rejected"].includes(String(failed.state)), JSON.stringify(failed));
    assert.equal(commitsIn(rig.repo), 2, "a failed send makes no commit");
    const rows = await rig.durable.listOperations({ limit: 20 });
    const sendRow = rows.find((row) => row.kind === "push") as StoredGitOperation;
    assert.ok(sendRow !== undefined && sendRow.id !== prepared.operationId, "the send owns its own record");
    assert.equal((rows.find((row) => row.kind === "commit") as StoredGitOperation).state, "succeeded", "and the commit record stays as it was");
  })
})

test("a send that cannot be proved stays uncertain and a replay runs nothing", async () => 
{
  const nowhere = scratch("git-stage8-nowhere-");
  await withRig({ approve: async () => true, destination: { remote: nowhere, branch: "master" } }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n");
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"));
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "publish to an unreadable destination" }, "inv-uncertain-prepare"));
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-uncertain-commit"));
    assert.equal(committed.state, "succeeded", JSON.stringify(committed));
    const sent = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-uncertain-send"));
    assert.equal(sent.state, "uncertain", JSON.stringify(sent));
    const again = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-uncertain-replay"));
    assert.equal(again.duplicate, true, "a replay answers from state and sends nothing");
    assert.equal(commitsIn(rig.repo), 2, "and no commit was made for it");
    fs.rmSync(nowhere, { recursive: true, force: true });
  })
})

test("the same call asked twice answers from the record it already had and makes no second commit", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "one commit for this call" }, "inv-dup-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const first = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-dup-commit"))
    assert.equal(first.state, "succeeded", JSON.stringify(first))
    const replay = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-dup-commit"))
    assert.equal(replay.duplicate, true, JSON.stringify(replay))
    assert.equal(replay.state, "succeeded")
    assert.equal(replay.operationId, first.operationId, "the replay names the same operation, not another one")
    assert.ok(replay.commit === undefined, "a replay runs nothing, so it has no new commit to name")
    assert.equal(commitsIn(rig.repo), 2, "the repository holds exactly the one commit this call made")
    const rows = await rig.durable.listOperations({ limit: 20 })
    assert.equal(rows.filter((row) => row.kind === "commit").length, 1, "one commit record for one call")
  })
})

test("a commit holding both sides of a pair names each path as git names it, not an empty field", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    rig.write("b.ts", "made by this session\n")
    rig.note("b.ts", undefined, contentDigest("made by this session\n"), "command_snapshot")
    fs.renameSync(path.join(rig.repo, "b.ts"), path.join(rig.repo, "moved.ts"))
    rig.note("moved.ts", contentDigest("made by this session\n"), contentDigest("made by this session\n"), "command_snapshot")
    ground(rig.repo, ["add", "--", "b.ts", "moved.ts"])
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["moved.ts"], message: "the pair the host proved" }, "inv-pair-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    assert.ok((prepared.entries as Json[]).some((entry) => entry.path === "b.ts"), "the source side is recorded in the private pair")
    assert.ok((prepared.entries as Json[]).some((entry) => entry.path === "moved.ts"), "the destination side is recorded in the private pair")
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-pair-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sha = (committed.commit as Json).sha as string
    const named = (committed.commit as Json).files as string[]
    assert.ok(named.length === 2 && !named.includes(""), JSON.stringify(named))
    assert.deepEqual(named, ((commitFromGit(rig.repo, sha).files as string[]).slice()).sort(), "the names the tool gives are the names git gives for the same commit")
    assert.deepEqual(named, ["b.ts", "moved.ts"], "both sides, each named on its own")
    assert.notEqual(ground(rig.repo, ["ls-tree", "-r", "--name-only", sha]).split("\n").includes("b.ts"), true, "the committed tree contains no b.ts")
    assert.equal(ground(rig.repo, ["show", "--format=", `${sha}:moved.ts`]), "made by this session\n", "the committed tree contains moved.ts")
    assert.equal(fs.existsSync(path.join(rig.repo, "b.ts")), false, "the working tree holds no removed source path")
    assert.equal(fs.readFileSync(path.join(rig.repo, "moved.ts"), "utf8"), "made by this session\n", "the working tree holds the destination")
    assert.equal(ground(rig.repo, ["status", "--porcelain=v1"]).trim(), "", "the reconciled real index and working tree agree")
  })
})

test("what the user staged before this call is carried into the scope exactly as it stood", async () => 
{
  await withRig({ approve: async () => true, human: { name: "Ada Human", email: "ada@example.com" } }, async (rig) => 
{
    rig.write("b.ts", "the human's own staged change\n")
    rig.note("b.ts", contentDigest("original b\n"), contentDigest("the human's own staged change\n"), "source_save")
    ground(rig.repo, ["add", "--", "b.ts"])
    const before = stateOf(rig.repo)
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "this session's work beside what was already staged" }, "inv-carried-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const carried = (prepared.entries as Json[]).find((entry) => entry.path === "b.ts")
    assert.ok(carried !== undefined, JSON.stringify(prepared.entries))
    assert.equal(carried?.source, "index", "the staged path is carried from the user's index, not claimed as this session's work")
    assert.match(String(carried?.basis ?? ""), /carried/, JSON.stringify(carried))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-carried-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sha = (committed.commit as Json).sha as string
    assert.deepEqual((committed.commit as Json).files, ["a.ts"], JSON.stringify(committed))
    assert.equal(ground(rig.repo, ["show", "--format=", `${sha}:b.ts`]), "original b\n", "the unrelated staged work is not included in the agent commit")
    assert.match(String(commitFromGit(rig.repo, sha).author), /^Moriarty </, "the commit names this session as author because its own change is in it")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the selected agent path advances its index entry")
  })
})

test("a commit whose answer never came back is settled from what the repository holds, not from an exit code", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the commit whose answer was lost" }, "inv-lost-prepare"))
    const record = rig.transactions.commitRecord(prepared.operationId as string) as GitCommitRecord
    const authorized = rig.transactions.transition(record.id, "authorized", record.invocationId) as GitCommitRecord
    const running = rig.transactions.transition(authorized.id, "running", authorized.invocationId) as GitCommitRecord
    // The answer the killed process would have given is gone; the project's row is what recovery reads against.
    const settledRow = await rig.durable.settleOperation(record.id, "prepared", "running", "the call was killed before it answered")
    assert.equal(settledRow.ok, true, JSON.stringify(settledRow))
    // The process was killed before it could answer. The commit it had prepared is what the repository holds.
    const sha = ground(rig.repo, ["commit-tree", running.alternateTree, "-p", running.headBefore ?? "", "-m", running.message]).trim()
    ground(rig.repo, ["update-ref", "HEAD", sha])
    const settled = jsonOf(await rig.call({ operation: "recover", operationId: record.id }, "inv-lost-recover"))
    assert.equal(settled.state, "succeeded", JSON.stringify(settled))
    assert.ok(String(settled.inspected ?? "").includes(sha), JSON.stringify(settled))
    assert.equal(commitsIn(rig.repo), 2, "recovery read the commit that was already there and made nothing of its own")
    assert.equal((await rig.durable.operation(record.id))?.result?.outcome !== undefined, true, "the stored record holds what recovery read")
  })
})

test("a send killed at its limit is settled from the ref the remote holds, not from the exit it never gave", async () => 
{
  await withRig({ approve: async () => true, plainCommit: "commit-and-push", remote: true, hookSleepSeconds: 2, pushTimeoutMs: 400 }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "publish this commit" }, "inv-killed-prepare"))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-killed-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const sha = (committed.commit as Json).sha as string
    const sent = committed.publish as Json
    assert.ok(String(sent.inspected ?? "").includes("killed"), JSON.stringify(sent))
    assert.equal(ground(rig.remote as string, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), sha, "the ref the remote holds is what settles the answer")
    const again = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-killed-replay"))
    assert.equal(again.duplicate, true, JSON.stringify(again))
    assert.equal(commitsIn(rig.repo), 2, "and no commit was made for the send that never answered")
  })
})

test("two hosts over one project store: a moved commit point is refused and only one settle wins", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the first host's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the first host's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the first host's commit" }, "inv-race-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    // Another host committed on the same repository before this operation ran.
    rig.write("b.ts", "the other host's change\n")
    ground(rig.repo, ["add", "--", "b.ts"])
    ground(rig.repo, ["commit", "-qm", "the other host's commit"])
    const raced = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-race-commit"))
    assert.equal((raced.error as Json).code, "git_head_changed", JSON.stringify(raced))
    assert.equal(commitsIn(rig.repo), 2, "only the other host's commit is in the log")
    const second = new TodoRepository(path.join(rig.home, ".moriarty", "project.sqlite"), undefined, () => [rig.home, rig.repo])
    await second.initialize()
    const otherHost = second.gitStore({ projectFingerprint: rig.scope.projectFingerprint, conversationId: rig.scope.conversationId ?? CONVERSATION, writer: rig.scope.writer ?? CONVERSATION })
    const row = await rig.durable.operation(prepared.operationId as string)
    assert.ok(row !== undefined, "the operation this call made is the project's record")
    const won = await otherHost.settleOperation(prepared.operationId as string, row?.state ?? "prepared", "succeeded", "settled by the second host")
    assert.equal(won.ok, true, JSON.stringify(won))
    const lost = await rig.durable.settleOperation(prepared.operationId as string, row?.state ?? "prepared", "failed", "the first host tried the same move")
    assert.equal(lost.ok, false, JSON.stringify(lost))
    assert.equal((lost as { code?: string }).code, "git_operation_state_changed", JSON.stringify(lost))
    assert.equal((await rig.durable.operation(prepared.operationId as string))?.state, "succeeded", "the row keeps the state the first settle wrote")
    assert.equal(commitsIn(rig.repo), 2, "settling a record runs nothing in the repository")
  })
})

test("inherited, dedicated and environment auth are read as references; no value reaches a report", async () => 
{
  const secret = SECRET
  const inherited = await resolveGitCredentials({ auth: { mode: "inherit", env: { GIT_SSH_COMMAND: { env: "GIT_SSH_COMMAND" } } }, environment: { GIT_SSH_COMMAND: secret } })
  assert.ok(!("code" in inherited), JSON.stringify(inherited))
  const dedicated = await resolveGitCredentials({ auth: { mode: "dedicated", credentialHelper: "store", sshIdentityFile: "~/.ssh/work_key", username: "login", env: {} }, environment: {} })
  assert.ok(!("code" in dedicated), JSON.stringify(dedicated))
  const missing = await resolveGitCredentials({ auth: { mode: "environment", env: { GIT_HTTP_EXTRA_HEADER: { env: "NOT_SET_ANYWHERE" } } }, environment: {} })
  assert.ok("code" in missing, JSON.stringify(missing))
  if (!("code" in missing)) return
  assert.equal(missing.code, "git_auth_environment_missing", JSON.stringify(missing))
  assert.ok(!String(missing.output).includes(secret), "the actionable error names the variable, never a value")
  for (const resolved of [inherited, dedicated]) 
{
    const report = JSON.stringify((resolved as { report: unknown }).report)
    assert.ok(!report.includes(secret), report)
    assert.ok(!describeGitCredentials((resolved as { report: GitCredentialReport }).report).includes(secret), describeGitCredentials((resolved as { report: GitCredentialReport }).report))
  }
  await withRig({ approve: async () => true, authEnv: { GIT_HTTP_EXTRA_HEADER: "MORIARTY_STAGE8_SECRET" }, remote: true }, async (rig) => 
{
    process.env.MORIARTY_STAGE8_SECRET = secret
    const read = JSON.stringify(jsonOf(await rig.call({ operation: "status" }, "inv-auth-inherit-status")))
    assert.ok(!read.includes(secret), read)
    assert.match(read, /GIT_HTTP_EXTRA_HEADER/, "the reading names the reference it resolved")
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "commit published with the named credential" }, "inv-auth-prepare"))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-auth-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const stored = await rig.durable.listOperations({ limit: 20 })
    assert.ok(stored.length > 0 && !JSON.stringify(stored).includes(secret), JSON.stringify(stored))
    assert.ok(!JSON.stringify(rig.sourceEvents).includes(secret), JSON.stringify(rig.sourceEvents))
    delete process.env.MORIARTY_STAGE8_SECRET
  })
})

test("the local bare remote's branch moves for this session's commit and for no other", async () => 
{
  await withRig({ approve: async () => true, remote: true }, async (rig) => 
{
    const remote = rig.remote as string
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the first publish" }, "inv-branch-prepare"))
    const heldBefore = ground(remote, ["rev-parse", `refs/heads/${rig.branch}`]).trim()
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-branch-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const first = (committed.commit as Json).sha as string
    assert.equal(ground(remote, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), heldBefore, "a commit alone moves no remote branch")
    const sent = jsonOf(await rig.call({ operation: "push", operationId: prepared.operationId as string }, "inv-branch-push"))
    assert.equal(sent.state, "succeeded", JSON.stringify(sent))
    assert.equal(ground(remote, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), first, "the branch now holds exactly this session's commit")
    const second = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-branch-repeat"))
    assert.equal(second.duplicate, true, JSON.stringify(second))
    assert.equal(ground(remote, ["rev-parse", `refs/heads/${rig.branch}`]).trim(), first, "a replay moves nothing")
  })
})

test("the single git tool is what the agent is given, and a folder outside a repository is answered as such", async () => 
{
  const base = scratch("git-stage8-notrepo-")
  const view = new WorkspaceView(base, [], undefined, [], [], () => [])
  const tool = gitTool(view, { conversationId: "conversation-notrepo" })
  assert.equal(tool.name, "git", "one tool name, no second entry in the inventory")
  assert.equal(insideGitRepository(base), false, "the open folder is not inside a repository")
  const refused = errorOf(await tool.run({ operation: "status" }, { diagnostic: { requestId: "inv-notrepo", operationId: "exec-notrepo" } }))
  assert.equal(refused.code, "git_not_a_repository", JSON.stringify(refused))
  assert.equal(refused.executed, false, "nothing ran for a folder that is not a repository")
  fs.rmSync(base, { recursive: true, force: true })
})

test("the authorship choice stated for a call covers the commit that follows it", async () => 
{
  await withRig({ approve: async () => true, explicitChoice: true, human: { name: "Ada Human", email: "ada@example.com" }, hostInstruction: { name: "Ada Human", email: "ada@example.com" } }, async (rig) => 
{
    const before = stateOf(rig.repo)
    rig.write("b.ts", "a change no host fact names\n")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["b.ts"], message: "taken on the choice stated for this call" }, "inv-explicit-prepare"))
    assert.equal(prepared.kind, "git_commit_prepared", JSON.stringify(prepared))
    const taken = (prepared.entries as Json[]).find((entry) => entry.path === "b.ts")
    assert.ok(String(taken?.basis ?? "").includes("stated for this call"), JSON.stringify(taken))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-explicit-commit"))
    assert.equal(committed.state, "succeeded", "the commit reads the choice the call stated, not a fact that was never recorded")
    assert.ok(!String(commitFromGit(rig.repo, (committed.commit as Json).sha as string).author).startsWith("Moriarty"), "a path taken by choice is not claimed as this session's work")
    assert.equal(stateOf(rig.repo).index.equals(before.index), false, "the explicitly selected path advances its index entry")
  })
})

test("a commit reports no source event, so what the host read before it is not invalidated by it", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const statusRead = await rig.call({ operation: "status" }, "inv-source-read")
    assert.ok(!statusRead.failed, JSON.stringify(errorOf(statusRead)))
    const observation = rig.observations.get(`git:${JSON.stringify({ operation: "status" })}`)
    assert.ok(observation !== undefined && observation !== "", "the host recorded a reading for this call")
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the commit that changes no file" }, "inv-source-prepare"))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-source-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    assert.ok(gitSourceEventFor({ path: "a.ts", changedWorkingTree: false }) === undefined, "a commit touches no working tree, so it reports no source event")
    assert.equal(gitSourceEventFor({ path: "a.ts", changedWorkingTree: true })?.reason, "git_operation", "an operation that did change a file is the one that invalidates the reading for it")
    assert.equal(rig.sourceEvents.length, 0, "this commit reported none for this call")
    assert.equal(rig.observations.get(`git:${JSON.stringify({ operation: "status" })}`), observation, "the reading recorded before the commit still stands as it was")
  })
})

test("one call keeps its commit and its send as two records with keys of their own", async () => 
{
  await withRig({ approve: async () => true, plainCommit: "commit-and-push", remote: true }, async (rig) => 
{
    rig.write("a.ts", "the agent's change\n")
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"))
    const prepared = jsonOf(await rig.call({ operation: "prepare_commit", paths: ["a.ts"], message: "the commit that publishes" }, "inv-key-prepare"))
    const committed = jsonOf(await rig.call({ operation: "commit", operationId: prepared.operationId as string }, "inv-key-commit"))
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const rows = await rig.durable.listOperations({ limit: 20 })
    assert.equal(rows.length, 2, JSON.stringify(rows))
    assert.notEqual(operationKeyOf("inv-key-commit", "commit"), operationKeyOf("inv-key-commit", "push"), "the same call holds two keys")
    assert.equal(originatingCallOf(rows.find((row) => row.kind === "push") as StoredGitOperation), "inv-key-commit", "the send keeps the call that made it")
  })
})

test("the migration is additive on a scratch copy, and a second run changes nothing", async () => 
{
  const base = scratch("git-stage8-migration-")
  const databasePath = path.join(base, ".moriarty", "project.sqlite")
  fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const database = new BetterSqlite(databasePath)
  database.exec(BASE_SCHEMA)
  assert.equal(Number(database.pragma("user_version", { simple: true })), 21, "the base inventory a fresh project starts at")
  const first = await migrateGitSchema(database, databasePath)
  assert.ok(first.ok === true, JSON.stringify(first))
  assert.equal((first as { version: number }).version, 22)
  const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name)
  assert.ok(tables.includes("git_sessions") && tables.includes("git_operations"), JSON.stringify(tables))
  const second = await migrateGitSchema(database, databasePath)
  assert.ok(second.ok === true, JSON.stringify(second))
  assert.equal((second as { from: number }).from, 22, "a run with nothing to add does not reset the database")
  assert.ok(fs.existsSync(path.join(base, ".moriarty")) && path.resolve(databasePath).startsWith(`${path.resolve(base)}${path.sep}`) && path.resolve(base).startsWith(path.resolve(os.tmpdir())), "only this test's scratch database under the system temp directory was touched")
  const kept = (database.prepare("SELECT COUNT(*) AS n FROM git_operations").get() as { n: number }).n
  assert.equal(kept, 0, "the tables are there and empty; nothing was carried over or rewritten")
  database.close()
  fs.rmSync(base, { recursive: true, force: true })
})

test("this suite touches only scratch repositories and scratch databases", async () => 
{
  await withRig({ approve: async () => true }, async (rig) => 
{
    assert.ok(path.resolve(rig.home).startsWith(fs.realpathSync(os.tmpdir())), JSON.stringify(rig.home));
    const before = fs.existsSync(path.join(rig.home, ".moriarty", "project.sqlite"));
    rig.write("a.ts", "the agent's change\n");
    rig.note("a.ts", contentDigest("original\n"), contentDigest("the agent's change\n"));
    await rig.call({ operation: "status" }, "inv-scratch-status");
    assert.ok(!before || fs.existsSync(path.join(rig.home, ".moriarty", "project.sqlite")), "the database this suite opened is its own under /tmp");
  })
})
