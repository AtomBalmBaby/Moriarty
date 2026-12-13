/**
 * Stage 4's commit attribution (§9 of the design), tested row by row through the matrix, plus one commit in a
 * scratch repository to show what the resolver actually puts on a commit. What can decide an author is a
 * host-proved owner of the change, the project's own human config, `git config`, or an explicit trusted host
 * instruction — never a model name, a provider, and never the fact that this stage ran the command. No case
 * opens a database, and the only repository it commits in is one it created under /tmp.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { contentDigest, createGitBaselineStore } from "../../extension/git/baseline"
import { createGitConfigSource, DEFAULT_GIT_PROJECT_CONFIG, GitProjectConfig } from "../../extension/git/config"
import { coAuthorTrailers, CommitScopeReading, resolveCommitAttribution } from "../../extension/git/identity"
import { createGitOwnershipStore, GitOwnershipIndex } from "../../extension/git/ownership"
import { createGitExecutionService, GitStagingCall } from "../../extension/git/service"
import { createGitTransactionStore } from "../../extension/git/transaction"
import { TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { OperationAuthorization } from "../../extension/tools/operation-authorization"
import { WorkspaceView } from "../../extension/tools/view"

const HOST = "local|test"
const CONVERSATION = "conversation-attribution"
const MORIARTY = { name: "Moriarty", email: "moriarty@example.org" }
const HUMAN = { name: "Ada Human", email: "ada@example.com" }

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString()

/** One row of the matrix as the resolver answers it. */
const rowOf = (
  scope: CommitScopeReading[],
  agentWork: boolean,
  options: { tagging?: boolean; email?: string; human?: { name: string; email: string }; gitConfig?: Record<string, string>; hostInstruction?: { name?: string; email?: string }; explicitChoice?: boolean; environment?: Record<string, string | undefined> } = {}
): { state: string; attribution?: { author: unknown; committer: unknown; coAuthors: unknown[] }; refusal?: { code: string } } => 
{
  const config: GitProjectConfig = {
    ...DEFAULT_GIT_PROJECT_CONFIG,
    workflow: { mode: "local-commits", plainCommit: "commit-only" },
    identity: {
      tagging: options.tagging ?? true,
      email: options.email === undefined ? DEFAULT_GIT_PROJECT_CONFIG.identity.email : { value: options.email },
      human: options.human === undefined ? DEFAULT_GIT_PROJECT_CONFIG.identity.human : { name: options.human.name, email: { value: options.human.email } }
    }
  }
  const answer = resolveCommitAttribution({
    config,
    origin: "project",
    environment: options.environment ?? {},
    agentWork,
    scope,
    explicitChoice: options.explicitChoice,
    ...(options.gitConfig === undefined ? {} : { gitConfig: options.gitConfig }),
    ...(options.hostInstruction === undefined ? {} : { hostInstruction: options.hostInstruction })
  })
  return answer.state === "resolved" ? { state: "resolved", attribution: answer.attribution } : { state: "refused", refusal: answer.refusal }
}

test("clean work, only this session's: Moriarty authors and the configured identity commits", () => 
{
  const answer = rowOf([{ path: "src/a.ts", ownership: "agent", confidence: "verified" }], true, { email: MORIARTY.email, human: HUMAN, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, MORIARTY)
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [])
})

test("dirty work that is only pre-existing: the known human stays the author and configured identity commits", () => 
{
  const answer = rowOf([{ path: "src/a.ts", ownership: "human", confidence: "known" }], false, { email: MORIARTY.email, human: HUMAN, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, HUMAN)
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [])
})

test("mixed prepared scope names the human author and Moriarty as co-author", () => 
{
  const answer = rowOf([{ path: "src/a.ts", ownership: "mixed", confidence: "verified" }], true, { email: MORIARTY.email, human: HUMAN, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, HUMAN)
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [MORIARTY])
})

test("unknown ownership without Moriarty work conservatively uses the configured identity", () => 
{
  const answer = rowOf([{ path: "src/a.ts", ownership: "unknown", confidence: "uncertain" }], false, { email: MORIARTY.email, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [])
})

test("explicit commit scope uses the configured Git identity for unproven work", () => 
{
  const answer = rowOf(
    [{ path: "src/a.ts", ownership: "unknown", confidence: "known" }],
    false,
    {
      email: MORIARTY.email,
      explicitChoice: true,
      gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" }
    }
  )
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [])
})

test("tagging off names Moriarty nowhere and signs the commit with the normal configured identity", () => 
{
  const answer = rowOf([{ path: "src/a.ts", ownership: "agent", confidence: "verified" }], true, { tagging: false, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(answer.state, "resolved", JSON.stringify(answer.refusal))
  assert.deepEqual(answer.attribution?.author, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.committer, { name: "Zoe Config", email: "zoe@example.com" })
  assert.deepEqual(answer.attribution?.coAuthors, [])
  const nothing = rowOf([{ path: "src/a.ts", ownership: "agent", confidence: "verified" }], true, { tagging: false })
  assert.equal(nothing.refusal?.code, "git_identity_not_configured")
})

test("a missing Moriarty email uses the documented Moriarty default", () => 
{
  const missing = rowOf([{ path: "src/a.ts", ownership: "agent", confidence: "verified" }], true, { environment: {}, gitConfig: { "user.name": "Zoe Config", "user.email": "zoe@example.com" } })
  assert.equal(missing.state, "resolved", JSON.stringify(missing.refusal))
  assert.deepEqual(missing.attribution?.author, { name: "Moriarty", email: "moriarty@vandebelt.org" })
})

test("one trailer per human identity, de-duplicated case-insensitively, and Moriarty is never its own co-author", () => 
{
  const trailers = coAuthorTrailers([HUMAN, { name: "ada human", email: "ADA@EXAMPLE.COM" }, MORIARTY], true, true)
  assert.deepEqual(trailers, ["Co-authored-by: Ada Human <ada@example.com>"])
  assert.deepEqual(coAuthorTrailers([HUMAN], false, false), [], "a tagging-off commit carries no trailer at all")
})

test("a commit in a scratch repository carries the identities the matrix decided", async () => 
{
  const base = scratch("git-attribution-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "local-commits" }, identity: { email: MORIARTY.email, human: { name: HUMAN.name, email: HUMAN.email } } } }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "T"])
  git(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, "a.ts"), "original\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "first"])

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const capture = await baselines.capture(CONVERSATION, repo)
  assert.ok(!("code" in capture), JSON.stringify(capture))
  const ownership = createGitOwnershipStore(baselines)
  const index = ownership.for(CONVERSATION) as GitOwnershipIndex
  assert.ok(!("code" in index), JSON.stringify(index))
  index.note({ conversationId: CONVERSATION, path: "a.ts", provenance: "native_edit", preDigest: contentDigest("original\n"), postDigest: contentDigest("agent change\n") })
  fs.writeFileSync(path.join(repo, "a.ts"), "agent change\n")

  const service = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions: createGitTransactionStore("project-attribution"),
    conversationId: CONVERSATION,
    hostKey: HOST
  })
  const call: GitStagingCall = { paths: ["a.ts"], message: "the agent's own change" }
  const prepared = await service.prepareCommit(call, OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: ["a.ts"] }]), { invocationId: "inv-a1" })
  assert.ok(!("code" in prepared), JSON.stringify(prepared))
  const committed = await service.commit(prepared.operationId, OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(repo), operationId: prepared.operationId }]), { invocationId: "inv-a2" })
  assert.ok(!("code" in committed), JSON.stringify(committed))
  assert.equal(git(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]).trim(), "Moriarty <moriarty@example.org>|T <t@example.com>")
  assert.equal(git(repo, ["log", "-1", "--format=%B"]).trim(), "the agent's own change")
  fs.rmSync(base, { recursive: true, force: true })
})

test("explicit commit scope commits unproven changes with the repository's configured identity", async () => 
{
  const base = scratch("git-explicit-configured-identity-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    git: {
      workflow: { mode: "local-commits", plainCommit: "commit-only" },
      identity: { email: MORIARTY.email }
    }
  }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "Zoe Config"])
  git(repo, ["config", "user.email", "zoe@example.com"])
  fs.writeFileSync(path.join(repo, "base.ts"), "clean\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "clean baseline"])

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const capture = await baselines.capture(CONVERSATION, repo)
  assert.ok(!("code" in capture), JSON.stringify(capture))
  const ownership = createGitOwnershipStore(baselines)
  fs.writeFileSync(path.join(repo, "a.ts"), "change from an explicitly authorized command\n")

  const service = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions: createGitTransactionStore("project-explicit-configured"),
    conversationId: CONVERSATION,
    hostKey: HOST
  })
  const prepared = await service.prepareCommit(
    { paths: ["a.ts"], message: "commit explicitly authorized scope", explicitChoice: true },
    OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: ["a.ts"] }]),
    { invocationId: "inv-explicit-configured" }
  )
  assert.ok(!("code" in prepared), JSON.stringify(prepared))
  const committed = await service.commit(
    prepared.operationId,
    OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(repo), operationId: prepared.operationId }]),
    { invocationId: "inv-explicit-configured-commit" }
  )
  assert.ok(!("code" in committed), JSON.stringify(committed))
  assert.equal(git(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]).trim(), "Zoe Config <zoe@example.com>|Zoe Config <zoe@example.com>")
  fs.rmSync(base, { recursive: true, force: true })
})

test("prepare_commit does not reference an observation that has not been recorded yet", async () => 
{
  const base = scratch("git-observation-lifecycle-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    git: {
      workflow: { mode: "local-commits", plainCommit: "commit-only" },
      identity: { email: MORIARTY.email }
    }
  }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "Zoe Config"])
  git(repo, ["config", "user.email", "zoe@example.com"])

  const paths = Array.from({ length: 14 }, (_, index) => `file-${index}.ts`)
  for (const relative of paths) fs.writeFileSync(path.join(repo, relative), `change ${relative}\n`)

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const capture = await baselines.capture(CONVERSATION, repo)
  assert.ok(!("code" in capture), JSON.stringify(capture))
  const ownership = createGitOwnershipStore(baselines)
  const transactions = createGitTransactionStore("project-observation-lifecycle")
  const todoDb = path.join(base, ".moriarty", "project.sqlite")
  fs.mkdirSync(path.dirname(todoDb), { recursive: true })
  const todoRepository = new TodoRepository(todoDb)
  const todoScope = {
    projectFingerprint: workspaceProjectFingerprint([repo]),
    conversationId: CONVERSATION,
    writer: CONVERSATION
  }
  await todoRepository.initialize()
  await todoRepository.getList(todoScope)
  const durable = todoRepository.gitStore(todoScope)
  const service = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions,
    durable,
    conversationId: CONVERSATION,
    hostKey: HOST,
    observations: () => "2f02129e-4db1-45d6-a19e-46c800298f6d",
    policy: { approved: true, explicitChoice: true }
  })

  const prepared = await service.prepareCommit(
    { paths, message: "commit 14 explicitly authorized files", explicitChoice: true },
    OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths }]),
    { invocationId: "inv-observation-lifecycle" }
  )
  assert.ok(!("code" in prepared), JSON.stringify(prepared))
  assert.deepEqual(
    prepared.entries?.map((entry) => entry.path).sort(),
    [...paths].sort(),
    JSON.stringify(prepared.entries)
  )
  todoRepository.close()
  fs.rmSync(base, { recursive: true, force: true })
})

test("committing only existing work names the human as author and Moriarty as committer on the commit itself", async () => 
{
  const base = scratch("git-attribution-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "local-commits" }, identity: { email: MORIARTY.email, human: { name: HUMAN.name, email: HUMAN.email } } } }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "T"])
  git(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, "a.ts"), "the human's work\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "first"])

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const capture = await baselines.capture(CONVERSATION, repo)
  assert.ok(!("code" in capture), JSON.stringify(capture))
  const ownership = createGitOwnershipStore(baselines)
  const index = ownership.for(CONVERSATION) as GitOwnershipIndex
  assert.ok(!("code" in index), JSON.stringify(index))
  // The human staged their own work; the host recorded it as theirs, not as this session's.
  fs.writeFileSync(path.join(repo, "a.ts"), "the human's staged work\n")
  git(repo, ["add", "a.ts"])
  index.note({ conversationId: CONVERSATION, path: "a.ts", provenance: "source_save", preDigest: contentDigest("the human's work\n"), postDigest: contentDigest("the human's staged work\n") })
  const service = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions: createGitTransactionStore("project-attribution"),
    conversationId: CONVERSATION,
    hostKey: HOST,
    policy: { approved: true, explicitChoice: true }
  })
  const call: GitStagingCall = { paths: ["a.ts"], message: "committing work this session did not make" }
  const prepared = await service.prepareCommit(call, OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: ["a.ts"] }]), { invocationId: "inv-a3" })
  assert.ok(!("code" in prepared), JSON.stringify(prepared))
  assert.equal((prepared.entries ?? [])[0]?.source, "index", "what the user staged is carried into the copy, not re-claimed as this session's work")
  const committed = await service.commit(prepared.operationId, OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(repo), operationId: prepared.operationId }]), { invocationId: "inv-a4" })
  assert.ok(!("code" in committed), JSON.stringify(committed))
  assert.equal(git(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]).trim(), "Ada Human <ada@example.com>|T <t@example.com>")
  assert.equal(git(repo, ["log", "-1", "--format=%B"]).trim(), "committing work this session did not make", "no co-author is added just because this stage ran the commit")
  fs.rmSync(base, { recursive: true, force: true })
})

test("explicit existing-work scope survives interruption and cross-conversation commit for unknown untracked files", async () => 
{
  const base = scratch("git-attribution-recovery-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    git: {
      workflow: { mode: "local-commits", plainCommit: "commit-only" },
      identity: { email: MORIARTY.email, human: { name: HUMAN.name, email: HUMAN.email } }
    }
  }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "T"])
  git(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, "tracked.ts"), "first\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "first"])

  fs.writeFileSync(path.join(repo, "existing.ts"), "created by the crashed conversation\n")
  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const captured = await baselines.capture("conversation-crashed", repo)
  assert.ok(!("code" in captured), JSON.stringify(captured))
  const ownership = createGitOwnershipStore(baselines)
  const transactions = createGitTransactionStore("project-attribution-recovery")
  const crashed = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions,
    conversationId: "conversation-crashed",
    hostKey: HOST,
    policy: { approved: true }
  })
  const call: GitStagingCall = {
    paths: ["existing.ts"],
    message: "publish existing implementation work",
    explicitChoice: true
  }
  const prepared = await crashed.prepareCommit(
    call,
    OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: ["existing.ts"] }]),
    { invocationId: "inv-crashed" }
  )
  assert.ok(!("code" in prepared), JSON.stringify(prepared))
  assert.equal((prepared.entries ?? [])[0]?.explicit, true)

  const recovery = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions,
    conversationId: "conversation-recovery",
    hostKey: HOST,
    policy: { approved: true }
  })
  const committed = await recovery.commit(
    prepared.operationId,
    OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(repo), operationId: prepared.operationId }]),
    { invocationId: "inv-recovery" }
  )
  assert.ok(!("code" in committed), JSON.stringify(committed))
  assert.equal(git(repo, ["show", "-1", "--no-patch", "--format=%s"]).trim(), "publish existing implementation work")
  fs.rmSync(base, { recursive: true, force: true })
})

test("persistent evidence reconciles previous-conversation edits and moves without matching unrelated identical content", async () => 
{
  const base = scratch("git-persistent-evidence-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    git: {
      workflow: { mode: "local-commits", plainCommit: "commit-only" },
      identity: { email: MORIARTY.email, human: { name: HUMAN.name, email: HUMAN.email } }
    }
  }))
  const repo = path.join(base, "repo")
  fs.mkdirSync(repo)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.name", "T"])
  git(repo, ["config", "user.email", "t@example.com"])
  fs.writeFileSync(path.join(repo, "base.ts"), "base\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "first"])

  fs.writeFileSync(path.join(repo, "previous.ts"), "made in another conversation\n")
  fs.writeFileSync(path.join(repo, "moved.ts"), "moved implementation\n")
  fs.writeFileSync(path.join(repo, "unrelated.ts"), "moved implementation\n")

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const captured = await baselines.capture("conversation-new", repo)
  assert.ok(!("code" in captured), JSON.stringify(captured))
  const ownership = createGitOwnershipStore(baselines)
  const transactions = createGitTransactionStore("project-persistent-evidence")
  const persistentEvidence = {
    successfulEdits: async () => [
      {
        id: "edit-previous",
        target: "previous.ts",
        mode: "apply" as const,
        preDigest: "old",
        postDigest: contentDigest("made in another conversation\n"),
        status: "succeeded" as const,
        detail: "",
        createdAt: 1,
        updatedAt: 1
      }
    ],
    observationsForPath: async (relative: string) => relative === "moved.ts"
      ? [{
          observationId: "move-observation",
          toolName: "move_file",
          arguments: { from: "old-name.ts", to: "moved.ts" },
          failed: false,
          observedAt: "2026-12-02T00:00:00.000Z",
          retained: true,
          complete: true,
          originalChars: 20,
          preservedChars: 20,
          sources: [{ path: "moved.ts", contentHash: contentDigest("moved implementation\n") }],
          hits: []
        }]
      : [],
    recordedLinks: (relative: string) => relative === "moved.ts"
      ? [{ from: "old-name.ts", to: "moved.ts" }]
      : []
  }
  const service = createGitExecutionService({
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions,
    conversationId: "conversation-new",
    hostKey: HOST,
    persistentEvidence,
    policy: { approved: true }
  })

  for (const relative of ["previous.ts", "moved.ts"]) 
{
    const prepared = await service.prepareCommit(
      { paths: [relative], message: `persisted ${relative}` },
      OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: [relative] }]),
      { invocationId: `inv-${relative}` }
    )
    assert.ok(!("code" in prepared), JSON.stringify(prepared))
    const committed = await service.commit(
      prepared.operationId,
      OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(repo), operationId: prepared.operationId }]),
      { invocationId: `inv-${relative}-commit` }
    )
    assert.ok(!("code" in committed), JSON.stringify(committed))
    assert.equal(committed.state, "succeeded", `Rule 0 must authorize commit attribution for ${relative}`)
  }

  fs.writeFileSync(path.join(repo, "external.ts"), "identical external content\n")
  fs.writeFileSync(path.join(repo, "unrelated.ts"), "identical external content\n")
  const external = await service.prepareCommit(
    { paths: ["external.ts"], message: "external modification", explicitChoice: true },
    OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(repo), paths: ["external.ts"] }]),
    { invocationId: "inv-external" }
  )
  assert.ok(!("code" in external), JSON.stringify(external))

  fs.rmSync(base, { recursive: true, force: true })
})
