/**
 * Stage 4's transaction store and the recovery that reads from it: one record per prepared operation, moves
 * only along the states §10.2 names, a duplicate call answered as a status check, recovery read from what the
 * repository actually holds, and private scratch copies removed when an operation ends. Every case runs
 * against a repository created under /tmp; nothing here touches the development repository. Stage 6's cases open
 * a scratch project database of their own, never the project's.
 */
import BetterSqlite from "better-sqlite3"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { contentDigest, createGitBaselineStore, GitRefusal } from "../../extension/git/baseline"
import { createGitConfigSource } from "../../extension/git/config"
import { createGitOwnershipStore, GitOwnershipIndex } from "../../extension/git/ownership"
import { createGitExecutionService, type GitExecutionService, GitServiceOptions, GitStagingCall } from "../../extension/git/service"
import { createHierarchicalGitExecutionService } from "../../extension/git/hierarchical-service"
import { reconcileCommitIntentClaim } from "../../extension/git/intent-reconciliation"
import { COMMIT_TRANSITIONS, createGitTransactionStore, GitCommitRecord, GitPreparedReading, gitSourceEventFor, GitTransactionState, operationKeyOf, originatingCallOf, pathsOfGitOperation } from "../../extension/git/transaction"
import { type SourceEvent } from "../../extension/todos/dependency-index"
import { TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { BASE_SCHEMA, migrateGitSchema } from "../../extension/todos/sqlite"
import { type GitDurableBackend, type TodoWriteRequest } from "../../extension/todos/types"
import { claimGitRequests, GitOperationRequest, OperationAuthorization, pushRequestFromCall } from "../../extension/tools/operation-authorization"
import { WorkspaceView } from "../../extension/tools/view"

const HOST = "local|test"
const CONVERSATION = "conversation-transaction"

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString()

const codeOf = (answer: GitRefusal | { code?: string }): string | undefined => answer.code
const commitsIn = (repo: string): number => git(repo, ["log", "--format=%H"]).trim().split("\n").filter((line) => line !== "").length

interface Harness {
  repo: string
  service: ReturnType<typeof createGitExecutionService>
  /** Build a service for another conversation against the same stores, so a test can leave a past-conversation claim. */
  makeService: (conversationId: string, implementation?: "original" | "hierarchical") => GitExecutionService
  baselines: ReturnType<typeof createGitBaselineStore>
  store: ReturnType<typeof createGitTransactionStore>
  /** Record another host fact for a path the index already has. */
  note: (relative: string, pre: string, post: string, extraPost?: string) => void
  /** Stage 6: the scratch project database this harness writes through, and what its durable store recorded. */
  repository: TodoRepository
  scope: TodoWriteRequest
  durable?: GitDurableBackend
  /** Each durable write, in order, with what a connection of its own could see when it resolved. */
  writes: Array<{ event: string; state: string; commitsAtWrite: number; seenFromAnotherConnection?: string }>
  sourceEvents: SourceEvent[]
  /** Record an observation for one operation, the way the chat hook does, and register it for the call. */
  observe: (operationId: string, relative: string, text: string) => Promise<string>
  /** The local bare remote the harness sends to, when the caller asked for one. */
  remote?: string
  branch?: string
}

/** What a durable write can prove: the row is committed before the next step runs, not held inside an open transaction. */
const seenFromAnotherConnection = (databasePath: string, operationId: string): string => 
{
  const reader = new BetterSqlite(databasePath, { readonly: true, fileMustExist: true })
  try 
{
    const row = reader.prepare("SELECT state FROM git_operations WHERE id = ?").get([operationId]) as { state: string } | undefined
    return row?.state ?? "none"
  }
 finally 
{
    reader.close()
  }
}


/** A scratch repository with one commit and one path the host proved as this session's work. */
const withHarness = async (run: (harness: Harness) => Promise<void>, policy: { approved?: boolean; restrictions?: { noCommit?: boolean }; mode?: string; auth?: boolean; destination?: { remote?: string; branch?: string } } = {}, options: { durable?: boolean; remote?: boolean; plainCommit?: string; implementation?: "original" | "hierarchical" } = {}): Promise<void> => 
{
  const base = scratch("git-transaction-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: policy.mode ?? "local-commits", plainCommit: options.plainCommit ?? "commit-only" }, identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" }, ...(policy.auth ? { auth: { mode: "environment", env: { GIT_HTTP_EXTRA_HEADER: "MORIARTY_TEST_SECRET" } } } : {}) } } }))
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
  fs.writeFileSync(path.join(repo, "a.ts"), "agent change\n")
  const fact = index.note({ conversationId: CONVERSATION, path: "a.ts", provenance: "native_edit", preDigest: contentDigest("original\n"), postDigest: contentDigest("agent change\n") })
  assert.ok(!("code" in fact), JSON.stringify(fact))

  const store = createGitTransactionStore("project-transaction")
  const remote = options.remote === true ? path.join(base, "remote.git") : undefined
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
  if (options.remote === true) 
{
    execFileSync("git", ["init", "-q", "--bare", remote as string], { cwd: base })
    git(repo, ["remote", "add", "origin", remote as string])
    git(repo, ["push", "-q", remote as string, `HEAD:refs/heads/${branch}`])
  }
  const databasePath = path.join(home, ".moriarty", "project.sqlite")
  // The git repository sits beside the project home, so a read recorded there is answered at its own root.
  const repository = new TodoRepository(databasePath, undefined, () => [home, repo])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${home}`]), conversationId: CONVERSATION, writer: CONVERSATION }
  await repository.getList(scope)
  const durableOf = repository.gitStore(scope)
  const writes: Harness["writes"] = []
  const sourceEvents: SourceEvent[] = []
  const observed = new Map<string, string>()
  /** Every write goes through the store and is read back from a connection of its own, so no transaction can be open across the next step. */
  const durable: GitDurableBackend = {
    projectKey: () => scope.projectFingerprint,
    recordSession: async (input) => 
{
      const stored = await durableOf.recordSession(input)
      writes.push({ event: "session", state: "recorded", commitsAtWrite: commitsIn(repo) })
      return stored
    },
    sessionFor: (forConversation) => durableOf.sessionFor(forConversation),
    recordOperation: async (input) => 
{
      const stored = await durableOf.recordOperation(input)
      writes.push({ event: "record", state: stored.state, commitsAtWrite: commitsIn(repo), seenFromAnotherConnection: seenFromAnotherConnection(databasePath, stored.id) })
      return stored
    },
    settleOperation: async (operationId, from, to, outcome, extra) => 
{
      const answer = await durableOf.settleOperation(operationId, from, to, outcome, extra)
      if (answer.ok) writes.push({ event: "settle", state: answer.operation.state, commitsAtWrite: commitsIn(repo), seenFromAnotherConnection: seenFromAnotherConnection(databasePath, operationId) })
      return answer
    },
    operation: (operationId) => durableOf.operation(operationId),
    listOperations: (options) => durableOf.listOperations(options),
    operationEvidence: (operationId) => durableOf.operationEvidence(operationId),
    recordOwnership: async (input) => 
{
      const stored = await durableOf.recordOwnership(input)
      writes.push({ event: "ownership", state: "recorded", commitsAtWrite: commitsIn(repo) })
      return stored
    },
    ownershipFor: (sessionId, filePath) => durableOf.ownershipFor(sessionId, filePath),
    linkObservation: async (operationId, observationId) => 
{
      const stored = await durableOf.linkObservation(operationId, observationId)
      if (stored !== undefined) writes.push({ event: "link", state: stored.state, commitsAtWrite: commitsIn(repo) })
      return stored
    }
  }
  const attached = options.durable === true ? durable : undefined
  const sharedOptions: GitServiceOptions = {
    view: new WorkspaceView(repo),
    configSource: source,
    baselines,
    ownership,
    transactions: store,
    conversationId: CONVERSATION,
    hostKey: HOST,
    scratch: path.join(base, "scratch"),
    ...(attached === undefined ? {} : { durable: attached }),
    sourceEvents: (event) => 
    {
      sourceEvents.push(event)
    },
    observations: (call) => typeof call.args.operationId === "string" ? observed.get(call.args.operationId) : undefined,
    policy: { approved: policy.approved ?? true, ...(policy.restrictions === undefined ? {} : { restrictions: policy.restrictions }), ...(options.remote === true ? { destination: { remote: remote as string, branch } } : policy.destination === undefined ? {} : { destination: policy.destination }) }
  }
  /** Build a service for one conversation, on either implementation, against the same stores. */
  const makeService = (conversationId: string, implementation: "original" | "hierarchical" = "original"): GitExecutionService => 
    implementation === "hierarchical"
      ? createHierarchicalGitExecutionService({ ...sharedOptions, conversationId })
      : createGitExecutionService({ ...sharedOptions, conversationId })
  const service = makeService(CONVERSATION, options.implementation ?? "original")

  try 
{
    await run({
      repo,
      service,
      makeService,
      baselines,
      store,
      repository,
      scope,
      durable: attached,
      writes,
      sourceEvents,
      remote,
      branch,
      note: (relative, pre, post, extraPost) => 
{
        const answer = index.note({ conversationId: CONVERSATION, path: relative, provenance: "source_save", preDigest: pre, postDigest: post, ...(extraPost === undefined ? {} : { extraPost }) })
        assert.ok(!("code" in answer), JSON.stringify(answer))
      },
      observe: async (operationId, relative, text) => 
{
        const hash = contentDigest(text)
        const lines = text.replace(/\n$/, "").split("\n")
        const stored = await repository.recordToolObservation(scope, {
          toolName: "read_file",
          arguments: { path: relative },
          output: `read ${relative}`,
          failed: false,
          requestId: `observe-${operationId}`,
          evidenceOutput: `content_hash: ${hash}; total_lines: ${lines.length}\n${lines.map((line, number) => `${number + 1}: ${line}`).join("\n")}`,
          sources: [{ path: relative, role: "read", observedVersion: "disk", contentHash: hash }]
        })
        // What the chat hook does for a Git result: record it, then link it to the operation the call made.
        await durableOf.linkObservation(operationId, stored.id)
        return stored.id
      }
    })
  }
 finally 
{
    repository.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
}
/** A staging call carried to the service the way the tool carries it. */
const prepareWith = async (harness: Harness, call: GitStagingCall): Promise<GitPreparedReading> => 
{
  const authorization = OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(harness.repo), paths: [...call.paths] }])
  const answer = await harness.service.prepareCommit(call, authorization, { invocationId: "inv-1" })
  assert.ok(!("code" in answer), JSON.stringify(answer))
  return answer as GitPreparedReading
}

/** A commit call, and what it answers with when it refuses instead. */
const commitWith = async (harness: Harness, operationId: string, invocationId = "inv-1"): Promise<{ state?: string; code?: string; duplicate?: boolean }> => 
{
  const authorization = OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(harness.repo), operationId }])
  const answer = await harness.service.commit(operationId, authorization, { invocationId })
  return "code" in answer ? { code: codeOf(answer) } : { state: answer.state, ...(answer.duplicate === undefined ? {} : { duplicate: answer.duplicate }) }
}

test("the record a staging call leaves is what the commit dispatch runs from", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    assert.equal(record.state, "prepared", "the operation is recorded before any commit runs")
    assert.equal(record.invocationId, "inv-1", "and names the call that prepared it")
    assert.ok(record.entries.some((entry) => entry.path === "a.ts" && entry.source === "working"), JSON.stringify(record.entries))
    assert.equal(record.selectedDiffSha256, prepared.selectedDiffSha256)
  })
})

test("a merge commit preserves both HEAD and MERGE_HEAD parents", async () => 
{
  await withHarness(async (harness) => 
{
    const main = harness.branch ?? git(harness.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
    git(harness.repo, ["checkout", "-qb", "side-test"])
    fs.writeFileSync(path.join(harness.repo, "side.ts"), "side change\n")
    git(harness.repo, ["add", "side.ts"])
    git(harness.repo, ["commit", "-qm", "side change"])
    const side = git(harness.repo, ["rev-parse", "HEAD"]).trim()
    git(harness.repo, ["checkout", "-q", main])
    fs.writeFileSync(path.join(harness.repo, "a.ts"), "main change\n")
    git(harness.repo, ["add", "a.ts"])
    git(harness.repo, ["commit", "-qm", "main change"])
    const mainBeforeMerge = git(harness.repo, ["rev-parse", "HEAD"]).trim()
    git(harness.repo, ["merge", "--no-commit", "side-test"])
    harness.note("side.ts", contentDigest(""), contentDigest("side change\n"))
    const prepared = await prepareWith(harness, { paths: ["side.ts"], message: "merge side change", explicitChoice: true })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    assert.deepEqual(record.mergeParents, [side])
    assert.equal(record.headBefore, mainBeforeMerge)
    const committed = await commitWith(harness, prepared.operationId, "inv-merge")
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const mergeCommit = git(harness.repo, ["rev-parse", "HEAD"]).trim()
    const parents = git(harness.repo, ["show", "-s", "--format=%P", mergeCommit]).trim().split(/\s+/)
    assert.deepEqual(parents, [mainBeforeMerge, side])
    assert.equal(git(harness.repo, ["merge-base", "--is-ancestor", side, "HEAD"]).trim(), "")
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_HEAD")), false)
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_MSG")), false)
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_MODE")), false)
  }, {}, { implementation: "hierarchical" })
})

test("a duplicate call for an operation that already ended answers as a status check", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const first = await commitWith(harness, prepared.operationId)
    assert.equal(first.state, "succeeded", JSON.stringify(first))
    const again = await commitWith(harness, prepared.operationId, "inv-2")
    assert.equal(again.duplicate, true, "the second call says it is answering from the state the record had")
    assert.equal(again.state, "succeeded")
    assert.equal(commitsIn(harness.repo), 2, "and no second commit was made")
  })
})

test("an interrupted operation is read from what the repository holds before anything else is claimed", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change, interrupted" })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    const authorized = harness.store.transition(record.id, "authorized", record.invocationId)
    assert.ok(!("code" in authorized), JSON.stringify(authorized))
    const running = harness.store.transition((authorized as GitCommitRecord).id, "running", (authorized as GitCommitRecord).invocationId)
    assert.ok(!("code" in running), JSON.stringify(running))
    // Something else wrote the commit this operation had prepared. Recovery reads it rather than making another.
    const sha = git(harness.repo, ["commit-tree", record.alternateTree, "-p", record.headBefore ?? "", "-m", record.message]).trim()
    git(harness.repo, ["update-ref", "HEAD", sha])
    const settled = await harness.service.recover(record.id, { invocationId: "inv-2" })
    assert.ok(!("code" in settled), JSON.stringify(settled))
    assert.equal((settled as { state?: string }).state, "succeeded")
    assert.ok(((settled as { inspected?: string }).inspected ?? "").includes(sha), "recovery names what it read")
    assert.equal(commitsIn(harness.repo), 2, "and made nothing of its own")
  })
})

test("a verified absence is reported as a failure, not as a guess", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "nothing was committed here" })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    assert.ok(COMMIT_TRANSITIONS[record.state].includes("authorized"), "a prepared record moves only through the states the table names")
    const moved = harness.store.transition(record.id, "authorized", record.invocationId)
    const running = harness.store.transition((moved as GitCommitRecord).id, "running", (moved as GitCommitRecord).invocationId)
    assert.ok(!("code" in running), JSON.stringify(running))
    const answer = await harness.service.recover(record.id, { invocationId: "inv-2" })
    assert.ok(!("code" in answer), JSON.stringify(answer))
    assert.equal((answer as { state?: string }).state, "failed")
    assert.ok(((answer as { reason?: string }).reason ?? "").includes("no commit"), JSON.stringify(answer))
  })
})

test("a record cannot move on from a terminal state, and cancel removes its private copy", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "cancelled before commit" })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    const answer = await harness.service.cancelCommit(record.id, "the user stopped this operation", { invocationId: "inv-2" })
    assert.ok(!("code" in answer), JSON.stringify(answer))
    assert.equal((answer as { state?: string }).state, "refused")
    assert.equal(commitsIn(harness.repo), 1, "nothing was committed")
    assert.equal(fs.existsSync(record.scratchIndex), false, "the private index copy is removed when the operation ends")
    const again = harness.store.transition(record.id, "authorized", record.invocationId)
    assert.ok("code" in again, JSON.stringify(again))
    assert.equal((again as { code?: string }).code, "git_transaction_bad_transition")
  })
})

test("another invocation cannot re-own a record this one prepared", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "an operation this call owns" })
    const record = harness.store.get(prepared.operationId) as GitCommitRecord
    const foreign = harness.store.transition(record.id, "authorized", "some-other-invocation")
    assert.ok("code" in foreign, JSON.stringify(foreign))
    assert.equal((foreign as { code?: string }).code, "git_transaction_other_conversation")
  })
})

test("a preset that needs an approval refuses the commit until the call is approved", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "needs approval" })
    const answer = await commitWith(harness, prepared.operationId)
    assert.equal(answer.code, "git_approval_required", JSON.stringify(answer))
  }, { mode: "manual-approval", approved: false })
})

test("commit re-reads what preparation recorded before it writes anything", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    git(harness.repo, ["commit", "--allow-empty", "-qm", "someone else's commit"])
    const moved = await commitWith(harness, prepared.operationId, "inv-2")
    assert.equal(moved.code, "git_head_changed", JSON.stringify(moved))
    assert.equal(commitsIn(harness.repo), 2, "the recheck committed nothing of its own")
  })
})

test("a selected file that changed after preparation is refused at commit", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    fs.writeFileSync(path.join(harness.repo, "a.ts"), "the human changed it again\n")
    const answer = await commitWith(harness, prepared.operationId, "inv-2")
    assert.equal(answer.code, "git_selected_file_changed", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 1, "nothing was committed on a scope that no longer matches")
  })
})

test("the user's own index moving after preparation is refused at commit", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    git(harness.repo, ["add", "a.ts"])
    const answer = await commitWith(harness, prepared.operationId, "inv-2")
    assert.equal(answer.code, "git_real_index_changed", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 1)
  })
})

test("ownership that no longer reads as this session's work is refused at commit, not only at preparation", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    // The same path now carries another owner's work as well.
    harness.note("a.ts", contentDigest("original\n"), contentDigest("a different result\n"), contentDigest("agent change\n"))
    const answer = await commitWith(harness, prepared.operationId, "inv-2")
    assert.equal(answer.code, "git_mixed_ownership", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 1)
  })
})

test("a commit intent already claimed by another operation is not manufactured twice", async () => 
{
  await withHarness(async (harness) => 
{
    const first = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    const second = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    assert.notEqual(first.operationId, second.operationId, "two calls leave two records")
    const answer = await commitWith(harness, second.operationId, "inv-2")
    assert.equal(answer.code, "git_commit_intent_claimed", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 1, "the claimed intent is not committed twice")
  })
})

test("the original implementation keeps its pre-hierarchical merge behaviour while the hierarchical implementation settles merge state", async () => 
{
  const mergeFlow = async (harness: Harness): Promise<void> => 
{
    const main = harness.branch ?? git(harness.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
    git(harness.repo, ["checkout", "-qb", "side-test"])
    fs.writeFileSync(path.join(harness.repo, "side.ts"), "side change\n")
    git(harness.repo, ["add", "side.ts"])
    git(harness.repo, ["commit", "-qm", "side change"])
    const side = git(harness.repo, ["rev-parse", "HEAD"]).trim()
    git(harness.repo, ["checkout", "-q", main])
    fs.writeFileSync(path.join(harness.repo, "a.ts"), "main change\n")
    git(harness.repo, ["add", "a.ts"])
    git(harness.repo, ["commit", "-qm", "main change"])
    const mainBeforeMerge = git(harness.repo, ["rev-parse", "HEAD"]).trim()
    git(harness.repo, ["merge", "--no-commit", "side-test"])
    harness.note("side.ts", contentDigest(""), contentDigest("side change\n"))
    const prepared = await prepareWith(harness, { paths: ["side.ts"], message: "merge side change", explicitChoice: true })
    const committed = await commitWith(harness, prepared.operationId, "inv-merge")
    assert.equal(committed.state, "succeeded", JSON.stringify(committed))
    const parents = git(harness.repo, ["show", "-s", "--format=%P", git(harness.repo, ["rev-parse", "HEAD"]).trim()]).trim().split(/\s+/)
    assert.deepEqual(parents, [mainBeforeMerge, side], "both implementations preserve the merge parents")
  }
  await withHarness(async (harness) => 
{
    await mergeFlow(harness)
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_HEAD")), true, "the original implementation keeps its pre-hierarchical behaviour: the merge state stays")
  }, {}, { implementation: "original" })
  await withHarness(async (harness) => 
{
    await mergeFlow(harness)
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_HEAD")), false, "the hierarchical implementation settles the merge state")
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_MSG")), false)
    assert.equal(fs.existsSync(path.join(harness.repo, ".git", "MERGE_MODE")), false)
  }, {}, { implementation: "hierarchical" })
})

test("an obsolete terminal intent claim is reconciled internally and the replacement commit proceeds", async () => 
{
  await withHarness(async (harness) => 
{
    const first = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    const cancelled = await harness.service.cancelCommit(first.operationId, "the host abandoned it", { invocationId: "inv-1" })
    assert.ok(!("code" in cancelled), JSON.stringify(cancelled))
    const second = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    assert.notEqual(first.operationId, second.operationId, "two calls leave two records")
    const answer = await commitWith(harness, second.operationId, "inv-2")
    assert.equal(answer.state, "succeeded", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 2, "the obsolete claim did not leave authorized work unable to commit")
    const claimed = harness.store.get(first.operationId)
    assert.ok(claimed !== undefined, "the historical record is preserved")
    assert.equal(claimed!.state, "refused", "the cancelled claim stays as the history it is")
  }, {}, { implementation: "hierarchical" })
})

test("a past-conversation claim is reconciled from Rule 0 evidence while its history is preserved", async () => 
{
  await withHarness(async (harness) => 
{
    const capture = await harness.baselines.capture("past-conversation", harness.repo)
    assert.ok(!("code" in capture), JSON.stringify(capture))
    const past = harness.makeService("past-conversation")
    const prepared = await past.prepareCommit(
      { paths: ["a.ts"], message: "the same intent", explicitChoice: true },
      OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(harness.repo), paths: ["a.ts"] }]),
      { invocationId: "inv-past" }
    )
    assert.ok(!("code" in prepared), JSON.stringify(prepared))
    const current = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    const answer = await commitWith(harness, current.operationId, "inv-2")
    assert.equal(answer.state, "succeeded", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 2, "Rule 0 attribution lets the authorized commit proceed past the obsolete claim")
    const claimed = harness.store.get(prepared.operationId) as GitCommitRecord
    assert.equal(claimed.state, "failed", "the obsolete claim is reconciled internally")
    assert.match(claimed.outcome ?? "", /reconciled obsolete intent claim/, "the reconciliation names its basis")
    assert.ok(harness.store.get(prepared.operationId) !== undefined, "the historical record is preserved")
  }, {}, { implementation: "hierarchical" })
})

test("a genuinely concurrent claim remains protected", async () => 
{
  await withHarness(async (harness) => 
{
    const first = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    const second = await prepareWith(harness, { paths: ["a.ts"], message: "the same intent" })
    const authorized = harness.store.transition(first.operationId, "authorized", "inv-1")
    assert.ok(!("code" in authorized), JSON.stringify(authorized))
    const running = harness.store.transition(first.operationId, "running", "inv-1")
    assert.ok(!("code" in running), JSON.stringify(running))
    const answer = await commitWith(harness, second.operationId, "inv-2")
    assert.equal(answer.code, "git_commit_intent_claimed", JSON.stringify(answer))
    assert.equal(commitsIn(harness.repo), 1, "the concurrent claim is not committed twice")
    assert.equal((harness.store.get(first.operationId) as GitCommitRecord).state, "running", "the concurrent transaction is untouched")
  })
})

test("intent claim reconciliation decides from host evidence alone", () => 
{
  const claimed = (state: GitTransactionState, conversationId?: string): GitCommitRecord => ({
    id: "claim-1",
    invocationId: "inv-1",
    kind: "commit",
    projectKey: "project",
    repositoryTop: "/repo",
    ...(conversationId === undefined ? {} : { conversationId }),
    headBefore: null,
    branchBefore: "main",
    realIndexDigest: "digest",
    realIndexSnapshot: "/snapshot",
    entries: [],
    selectedDiffSha256: "scope",
    alternateTree: "tree",
    scratchIndex: "/scratch",
    message: "message",
    attribution: {} as GitCommitRecord["attribution"],
    fingerprint: "fingerprint",
    state,
    createdAt: 0,
    updatedAt: 0
  })
  const ruleZero = [{ path: "a.ts", currentDigest: "now", recordedSuccessDigest: "now" }]
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("refused"), paths: [], claimOwnerLive: true }).reconciled, true, "a claim that ended without committing is obsolete")
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("succeeded"), paths: ruleZero, claimOwnerLive: false }).reconciled, false, "a claim that committed is not obsolete")
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("running"), paths: ruleZero, claimOwnerLive: false }).reconciled, false, "a running claim is an active transaction")
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("prepared", "live-conversation"), paths: ruleZero, claimOwnerLive: true }).reconciled, false, "a live owner is a genuine concurrent claim")
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("prepared", "past-conversation"), paths: ruleZero, claimOwnerLive: false }).reconciled, true, "Rule 0 evidence reconciles a past-conversation claim")
  assert.equal(reconcileCommitIntentClaim({ claimed: claimed("prepared", "past-conversation"), paths: [{ path: "a.ts", currentDigest: "now", recordedSuccessDigest: undefined }], claimOwnerLive: false }).reconciled, false, "without recorded evidence the concurrent protection holds")
})

test("a task restriction outranks the preset and runs nothing", async () => 
{
  await withHarness(async (harness) => 
{
    const answer = await harness.service.prepareCommit({ paths: ["a.ts"], message: "not allowed" }, OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(harness.repo), paths: ["a.ts"] }]), { invocationId: "inv-1" })
    assert.ok("code" in answer, JSON.stringify(answer))
    assert.equal((answer as { code?: string }).code, "git_task_restriction")
    assert.equal(commitsIn(harness.repo), 1, "nothing ran and no record was written")
  }, { restrictions: { noCommit: true } })
})

test("a message holding what this call resolved for a credential is refused before anything is recorded, and names nothing it found", async () => 
{
  process.env.MORIARTY_TEST_SECRET = "zqv7kqx3mqt8v9jy6x5w4t3s2r1q"
  await withHarness(async (harness) => 
{
    const answer = await harness.service.prepareCommit({ paths: ["a.ts"], message: `the fix, keyed by ${process.env.MORIARTY_TEST_SECRET}` }, OperationAuthorization.issue(HOST, [{ kind: "prepare_commit", absolute: path.resolve(harness.repo), paths: ["a.ts"] }]), { invocationId: "inv-1" })
    assert.ok("code" in answer, JSON.stringify(answer))
    assert.equal((answer as { code?: string }).code, "git_commit_message_secret")
    assert.ok(!JSON.stringify(answer).includes(process.env.MORIARTY_TEST_SECRET ?? ""), "the refusal names the condition, not what it found")
    assert.equal(commitsIn(harness.repo), 1, "and nothing was recorded")
  }, { auth: true }, { durable: true })
  delete process.env.MORIARTY_TEST_SECRET
})


test("git database migration preserves v21 tables and copies the file before anything changes", async () => 
{
  const base = scratch("git-migration-")
  const directory = path.join(base, ".moriarty")
  fs.mkdirSync(directory, { recursive: true })
  const databasePath = path.join(directory, "project.sqlite")
  const database = new BetterSqlite(databasePath)
  database.exec(BASE_SCHEMA)
  assert.equal(database.pragma("user_version", { simple: true }), 21, "the base inventory is v21")
  database.prepare("INSERT INTO todo_projects(id, fingerprint, created_at) VALUES (?, ?, ?)").run("p1", "stage6-project", "2026-11-20T00:00:00.000Z")
  database.prepare("INSERT INTO todo_lists(id, project_id, conversation_id, revision, created_at) VALUES (?, ?, ?, 0, ?)").run("l1", "p1", "stage6-conversation", "2026-11-20T00:00:01.000Z")
  const v21Tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'documents_fts_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name)

  const outcome = await migrateGitSchema(database, databasePath)
  if (!outcome.ok) 
{
 assert.fail(`the migration should have run: ${JSON.stringify(outcome)}`); return 
}
  assert.equal(outcome.version, 22, "v21 is migrated additively to v22")
  const gitTables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'git_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name)
  assert.deepEqual(gitTables, ["git_change_ownership", "git_operations", "git_sessions"], "the migration adds only Stage 6's three tables")
  assert.equal((database.prepare("SELECT COUNT(*) AS n FROM todo_projects").get() as { n: number }).n, 1, "the v21 rows survive it")

  const backup = outcome.backup ?? ""
  assert.match(path.basename(backup), /^\.git-migration-backup-/)
  assert.equal(path.dirname(backup), directory, "the copy is kept in the project's .moriarty folder")
  const copy = new BetterSqlite(backup, { readonly: true })
  assert.equal(copy.pragma("quick_check", { simple: true }), "ok", "the copy was verified before anything was added")
  assert.equal(copy.pragma("user_version", { simple: true }), 21, "and holds the database as it was, not as it became")
  assert.deepEqual((copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'documents_fts_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name), v21Tables, "no v21 table is touched")
  database.close()
  copy.close()
})

test("a migration that cannot be verified refuses and resets nothing", async () => 
{
  const base = scratch("git-migration-refuse-")
  const directory = path.join(base, ".moriarty")
  fs.mkdirSync(directory, { recursive: true })
  const databasePath = path.join(directory, "project.sqlite")
  const database = new BetterSqlite(databasePath)
  database.exec(BASE_SCHEMA)
  database.pragma("user_version = 20")
  database.prepare("INSERT INTO todo_projects(id, fingerprint, created_at) VALUES (?, ?, ?)").run("p2", "stage6-refuse", "2026-11-20T00:00:00.000Z")
  const before = fs.readFileSync(databasePath)
  const outcome = await migrateGitSchema(database, databasePath)
  if (outcome.ok) 
{
 assert.fail(`the migration should have been refused: ${JSON.stringify(outcome)}`); return 
}
  assert.equal(outcome.code, "git_migration_refused")
  assert.equal(outcome.executed, false, "a refusal says what it did not do")
  assert.match(`${outcome.summary} ${outcome.output}`, /left untouched|Nothing was created/, JSON.stringify(outcome))
  assert.equal(fs.readdirSync(directory).filter((name) => name.startsWith(".git-migration-backup-")).length, 0, "nothing was written")
  assert.deepEqual(fs.readFileSync(databasePath), before, "the developer's database is left exactly as it was")
  assert.ok(!(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'git_%'").get() as { name: string } | undefined), "and no table was created")
  database.close()
})

test("a copy that cannot be written refuses the migration before anything is changed", async () => 
{
  const base = scratch("git-migration-backup-")
  const directory = path.join(base, ".moriarty")
  fs.mkdirSync(directory, { recursive: true })
  const databasePath = path.join(directory, "project.sqlite")
  const database = new BetterSqlite(databasePath)
  database.exec(BASE_SCHEMA)
  const before = fs.readFileSync(databasePath)
  const deniedBackup = (backupPath: string) => 
{
    void backupPath
    throw new Error("EACCES: permission denied")
  }
  try 
{
    const outcome = await migrateGitSchema(database, databasePath, { vacuumInto: deniedBackup })
    if (outcome.ok) 
{
 assert.fail(`the migration should have been refused: ${JSON.stringify(outcome)}`); return 
}
    assert.equal(outcome.code, "git_migration_refused")
    assert.match(`${outcome.summary} ${outcome.output}`, /backup could not be written|could not be read back/, JSON.stringify(outcome))
    assert.equal(fs.readdirSync(directory).filter((name) => name.startsWith(".git-migration-backup-")).length, 0, "the refusal wrote nothing")
    assert.deepEqual(fs.readFileSync(databasePath), before, "and changed nothing")
  }
 finally 
{
    fs.chmodSync(directory, 0o700)
    database.close()
  }
})

test("the durable store records sessions operations ownership for the project", async () => 
{
  const base = scratch("git-durable-store-")
  const repository = new TodoRepository(path.join(base, ".moriarty", "project.sqlite"))
  const scope = { projectFingerprint: "stage6-store-project", conversationId: "conversation-a", writer: "conversation-a" }
  try 
{
    await repository.initialize()
    await repository.getList(scope)
    const store = repository.gitStore(scope)
    const session = await store.recordSession({
      id: "s1",
      conversationId: scope.conversationId,
      hostKey: HOST,
      repositoryTop: path.join(base, "repo"),
      headBefore: "head-1",
      branchBefore: "main",
      realIndexDigest: "index-1",
      model: { provider: "test-provider", name: "test-model" },
      restrictions: { noCommit: true }
    })
    assert.equal(session.projectId !== "", true, "the row names the project it was written under")
    const replay = await store.recordSession({ ...session, headBefore: "head-2" })
    assert.equal(replay.headBefore, "head-1", "what the baseline read is kept as it was; a second call cannot replace it")

    const operation = await store.recordOperation({
      id: "op1",
      sessionId: session.id,
      conversationId: scope.conversationId,
      taskId: "task-1",
      executionId: "exec-1",
      hostKey: HOST,
      invocationId: "inv-1",
      kind: "commit",
      state: "prepared",
      repositoryTop: path.join(base, "repo"),
      request: { paths: ["a.ts"] },
      result: {}
    })
    assert.equal(operation.state, "prepared")

    const settled = await store.settleOperation("op1", "prepared", "running", "the process answered")
    if (!settled.ok) 
{
 assert.fail(`the settle should have applied: ${JSON.stringify(settled)}`); return 
}
    assert.equal(settled.changed, true)
    assert.equal(settled.operation.result.outcome, "the process answered", "what the operation ended with is kept")

    const replayed = await store.recordOperation({ ...operation, state: "succeeded" })
    assert.equal(replayed.id, "op1", "a replayed call answers with the row it already has")
    assert.equal(replayed.state, "running", "and does not overwrite the state the table holds")

    const wrong = await store.settleOperation("op1", "prepared", "succeeded")
    if (wrong.ok) 
{
 assert.fail(`the compare-and-set should have refused: ${JSON.stringify(wrong)}`); return 
}
    assert.equal(wrong.code, "git_operation_state_changed", "a move that does not match what the table holds is refused")
    assert.equal(wrong.executed, false)

    const foreign = repository.gitStore({ ...scope, conversationId: "conversation-b", writer: "conversation-b" })
    const notMine = await foreign.settleOperation("op1", "running", "succeeded")
    if (notMine.ok) 
{
 assert.fail(`another conversation should not re-own this operation: ${JSON.stringify(notMine)}`); return 
}
    assert.equal(notMine.code, "git_operation_other_conversation")
    const looked = await foreign.operation("op1")
    assert.equal(looked?.conversationId, "conversation-a", "but it may read the project's record")
    assert.equal((await foreign.listOperations({ limit: 10 })).length, 1, "and list it as project knowledge")

    const fact = await store.recordOwnership({ id: "own1", sessionId: session.id, operationId: "op1", path: "a.ts", ownership: "agent", confidence: "verified", postDigest: contentDigest("agent change\n") })
    assert.equal(fact.path, "a.ts")
    const read = await store.ownershipFor(session.id, "a.ts")
    assert.deepEqual(read.map((entry) => [entry.ownership, entry.confidence]), [["agent", "verified"]], "the fact is read back as it was recorded")
  }
 finally 
{
    repository.close()
  }
})

test("the durable write lands before the next step runs, so no transaction spans a Git process", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const writes = harness.writes.filter((entry) => entry.event === "record")
    assert.equal(writes.length, 1, "the operation is written once, before anything dispatches")
    assert.equal(writes[0].state, "prepared")
    assert.equal(writes[0].seenFromAnotherConnection, "prepared", "the write committed on its own")
    assert.equal(writes[0].commitsAtWrite, 1, "and no commit had run yet")

    const answer = await commitWith(harness, prepared.operationId)
    if ("code" in answer) 
{
 assert.fail(`the commit should have run: ${JSON.stringify(answer)}`); return 
}
    const settles = harness.writes.filter((entry) => entry.event === "settle")
    assert.deepEqual(settles.map((entry) => entry.state), ["authorized", "running", "succeeded"], "each state is settled in its own write")
    assert.ok(settles.every((entry) => entry.seenFromAnotherConnection === entry.state), JSON.stringify(settles))
    assert.ok(settles.slice(0, 2).every((entry) => entry.commitsAtWrite === 1), "the writes before the process landed while nothing had been committed")
    assert.equal(settles[2].commitsAtWrite, 2, "the last one lands after the commit exists")
  }, {}, { durable: true })
})

test("the stored record names the observation this call recorded and holds the commit SHA and source digests, never a credential", async () => 
{
  process.env.MORIARTY_TEST_SECRET = "zqv7kqx3mqt8v9jy6x5w4t3s2r1q"
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const observedPath = path.join(harness.repo, "a.ts")
    const observationId = await harness.observe(prepared.operationId, observedPath, "agent change\n")
    const answer = await harness.service.commit(prepared.operationId, OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(harness.repo), operationId: prepared.operationId }]), { invocationId: "inv-1" })
    if ("code" in answer) 
{
 assert.fail(`the commit should have run: ${JSON.stringify(answer)}`); return 
}

    const durable = harness.durable
    assert.ok(durable !== undefined, "the send test needs the durable store attached")
    const stored = await durable.operation(prepared.operationId)
    assert.ok(stored !== undefined, "the operation is readable as project knowledge")
    assert.equal(stored?.observationId, observationId, "it names the observation the host recorded for this call")
    const result = stored?.result as { sha?: string; files?: Array<{ path: string; digest?: string }> }
    assert.equal(result?.sha, answer.commit?.sha, "the commit SHA is what the operation made")
    assert.ok((result?.files ?? []).some((file) => file.path === "a.ts" && file.digest === contentDigest("agent change\n")), JSON.stringify(result))
    const provenance = await durable.sessionFor(harness.scope.conversationId)
    assert.ok(provenance !== undefined, "the session the baseline read is stored too")
    assert.ok(!JSON.stringify(stored).includes(process.env.MORIARTY_TEST_SECRET ?? ""), "and no credential value is in the record")
  }, { auth: true }, { durable: true })
  delete process.env.MORIARTY_TEST_SECRET
})

test("source validity stays current after commit and push, and only a change that truly changed content reports an event", async () => 
{
  await withHarness(async (harness) => 
{
    const observedPath = path.join(harness.repo, "a.ts")
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const observationId = await harness.observe(prepared.operationId, observedPath, "agent change\n")
    const committed = await commitWith(harness, prepared.operationId)
    if ("code" in committed) 
{
 assert.fail(`the commit should have run: ${JSON.stringify(committed)}`); return 
}
    assert.deepEqual(harness.sourceEvents, [], "a commit changes no checked-out content, so it records nothing stale")
    const afterCommit = await harness.repository.projectObservations(harness.scope, { path: path.join(harness.repo, "a.ts") })
    assert.equal(afterCommit[0]?.class, "current", "the record the operation was read from stays current")

    const pushed = await harness.service.push({ operationId: prepared.operationId }, OperationAuthorization.issue(HOST, [pushRequestFromCall({ operationId: prepared.operationId }, path.resolve(harness.repo))]), { invocationId: "inv-2" })
    if ("code" in pushed) 
{
 assert.fail(`the send should have run: ${JSON.stringify(pushed)}`); return 
}
    assert.deepEqual(harness.sourceEvents, [], "and a send changes no checked-out content either")
    const afterPush = await harness.repository.projectObservations(harness.scope, { path: path.join(harness.repo, "a.ts") })
    assert.equal(afterPush[0]?.class, "current", JSON.stringify(afterPush))
    assert.equal(afterPush[0]?.observationId, observationId)

    // Only an operation the host can prove changed a file may report one, and only for a path the project recorded as a source.
    const unproven = gitSourceEventFor({ path: observedPath, changedWorkingTree: false })
    assert.equal(unproven, undefined, "commit and push report nothing")
    const proven = gitSourceEventFor({ path: observedPath, changedWorkingTree: true })
    assert.ok(proven !== undefined, "a change that truly happened reports the path it named")
    assert.equal(proven.path, observedPath, "for the path as this workspace shows it")
    assert.ok(settlePaths(harness, prepared.operationId).includes("a.ts"), "the paths it took are the ones the operation recorded")
    const recorded = harness.repository.dependencyIndex().noteEvent(proven)
    assert.equal(recorded.event?.origin, "git_operation", "and the recorded index holds it as a git change")
  }, { mode: "autonomous" }, { durable: true, remote: true })
})

/** The paths one operation took, as its own record gives them. */
const settlePaths = (harness: Harness, operationId: string): string[] => 
{
  const record = harness.store.get(operationId)
  return record === undefined ? [] : pathsOfGitOperation(record)
}

/* Stage 7: one model call can produce two distinct Git operations. Each keeps its own durable identity, its
 * own key, its own state history and its own recovery record, and each still names the call that made it.
 * The table's UNIQUE is on (project_id, invocation_id), so the key has to name what the call did; the call
 * itself stays as data on the record. These tests read what was stored - they add nothing to the schema.
 */

const requestsForCall = (repo: string, commitId: string): GitOperationRequest[] => [
  { kind: "commit", absolute: path.resolve(repo), operationId: commitId },
  pushRequestFromCall({ operationId: commitId }, path.resolve(repo))
]

test("one call that commits and then publishes records both operations, each with a key of its own", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const call = "inv-1"
    const requests = requestsForCall(harness.repo, prepared.operationId)
    const grant = OperationAuthorization.issue(HOST, requests)
    assert.equal(claimGitRequests(grant, requests, HOST), true, "the call was approved for both requests of its own")
    const committed = await harness.service.commit(prepared.operationId, grant, { invocationId: call })
    if ("code" in committed) 
{
 assert.fail(`the commit should have run: ${JSON.stringify(committed)}`); return 
}
    const published = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in published) 
{
 assert.fail(`the send should have run: ${JSON.stringify(published)}`); return 
}

    const durable = harness.durable
    assert.ok(durable !== undefined, "the host has a project store here")
    const rows = await durable!.listOperations({ limit: 20 })
    assert.equal(rows.length, 2, "both operations are stored; neither answers with the other's row")
    const commitRow = rows.find((row) => row.kind === "commit")!
    const pushRow = rows.find((row) => row.kind === "push")!
    assert.equal(commitRow.id, prepared.operationId, "the commit keeps the identity the prepare call gave it")
    assert.notEqual(pushRow.id, commitRow.id, "and the send has an identity of its own")
    assert.equal(commitRow.invocationId, operationKeyOf(call, "commit", commitRow.id), "the key names what this call did")
    assert.equal(pushRow.invocationId, operationKeyOf(call, "push", pushRow.id))
    assert.notEqual(commitRow.invocationId, pushRow.invocationId, "one call id cannot hold both rows under the UNIQUE pair")
    assert.equal(originatingCallOf(commitRow), call, "each record still names the call that made it")
    assert.equal(originatingCallOf(pushRow), call)
    assert.deepEqual([commitRow.state, pushRow.state], ["succeeded", "succeeded"])
    assert.equal(commitsIn(harness.repo), 2, "one commit was made, and the send published that commit")
    const records = harness.writes.filter((entry) => entry.event === "record")
    assert.ok(records.every((entry) => entry.seenFromAnotherConnection === entry.state), "each record committed on its own, so no transaction is open across a git process")
  }, { mode: "commit-and-push" }, { durable: true, remote: true, plainCommit: "commit-and-push" })
})

test("replaying that call answers each phase with the record it already has, and writes nothing new", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const call = "inv-1"
    const requests = requestsForCall(harness.repo, prepared.operationId)
    const grant = OperationAuthorization.issue(HOST, requests)
    claimGitRequests(grant, requests, HOST)
    const committed = await harness.service.commit(prepared.operationId, grant, { invocationId: call })
    if ("code" in committed) 
{
 assert.fail(JSON.stringify(committed)); return 
}
    const published = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in published) 
{
 assert.fail(JSON.stringify(published)); return 
}

    const againCommit = await harness.service.commit(prepared.operationId, grant, { invocationId: call })
    if ("code" in againCommit) 
{
 assert.fail(`the replay should have answered from state: ${JSON.stringify(againCommit)}`); return 
}
    assert.equal(againCommit.duplicate, true, "a call for an operation that already ended is a status check")
    const againPush = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in againPush) 
{
 assert.fail(`the replay should have answered from state: ${JSON.stringify(againPush)}`); return 
}
    assert.equal(againPush.duplicate, true)
    assert.equal(againPush.operationId, published.operationId, "and it answers for the send's own record, not for the commit's")

    const durable = harness.durable
    assert.ok(durable !== undefined)
    assert.equal((await durable!.listOperations({ limit: 20 })).length, 2, "no third record was written")
    assert.equal(harness.writes.filter((entry) => entry.event === "record").length, 2, "and nothing was written twice")
    assert.equal(commitsIn(harness.repo), 2, "nothing was committed again")
  }, { mode: "commit-and-push" }, { durable: true, remote: true, plainCommit: "commit-and-push" })
})

test("a send the remote refused is settled from what the ref holds, and cannot repeat the commit it published", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const call = "inv-1"
    const remote = harness.remote as string
    const hook = path.join(remote, "hooks", "pre-receive")
    fs.mkdirSync(path.dirname(hook), { recursive: true })
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n")
    fs.chmodSync(hook, 0o755)

    const commitGrant = OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(harness.repo), operationId: prepared.operationId }])
    const committed = await harness.service.commit(prepared.operationId, commitGrant, { invocationId: call })
    if ("code" in committed) 
{
 assert.fail(`the commit should have run: ${JSON.stringify(committed)}`); return 
}

    const grant = OperationAuthorization.issue(HOST, [pushRequestFromCall({ operationId: prepared.operationId }, path.resolve(harness.repo))])
    const failed = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in failed) 
{
 assert.fail(`the send should have answered as a failure: ${JSON.stringify(failed)}`); return 
}
    assert.equal(failed.state, "failed", "the read says nothing landed on a remote that refused the receive")

    const sendRecord = harness.store.records().find((record) => record.kind === "push")
    const commitRecord = harness.store.get(prepared.operationId)
    assert.ok(sendRecord !== undefined && sendRecord.kind === "push", JSON.stringify(sendRecord))
    assert.ok(commitRecord !== undefined && commitRecord.kind === "commit", JSON.stringify(commitRecord))
    assert.equal((commitRecord as { state: string }).state, "succeeded", "a failed send leaves the commit record as it was")
    assert.notEqual((sendRecord as { id: string }).id, prepared.operationId, "the send owns its own record")

    // A second call that names the same arguments as the first answers for the send's own record.
    const replay = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in replay) 
{
 assert.fail(JSON.stringify(replay)); return 
}
    assert.equal(replay.duplicate, true)
    assert.equal(replay.state, "failed", "and the answer is still the failure the read proved")
    assert.equal(commitsIn(harness.repo), 2, "recovery never manufactures a commit")
    // Recovery reads for the send alone: it settles from what the ref holds and never reaches back into the commit.
    const recoveredSend = await harness.service.recover((sendRecord as { id: string }).id, { invocationId: call })
    if ("code" in recoveredSend) 
{
 assert.fail(JSON.stringify(recoveredSend)); return 
}
    assert.equal(recoveredSend.state, "failed", "the read still says nothing landed")
    assert.ok(recoveredSend.inspected.includes(harness.remote as string), `recovery answered for the send's own destination: ${recoveredSend.inspected}`)
    assert.equal(harness.store.get(prepared.operationId)?.state, "succeeded", "and the commit record is untouched by it")
    assert.equal((sendRecord as { id: string }).id, recoveredSend.operationId, "the send's own record, not the commit's")
  }, { mode: "commit-and-push" }, { durable: true, remote: true, plainCommit: "commit-and-push" })
})

test("a send that cannot be proved stays its own record and is recovered without touching the commit", async () => 
{
  const base = scratch("git-transaction-ambiguous-send-")
  const nowhere = path.join(base, "not-a-repo")
  fs.mkdirSync(nowhere, { recursive: true })
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const call = "inv-1"
    const requests = requestsForCall(harness.repo, prepared.operationId)
    const grant = OperationAuthorization.issue(HOST, requests)
    assert.equal(claimGitRequests(grant, requests, HOST), true, "both requests of this call were answered for on their own")
    const committed = await harness.service.commit(prepared.operationId, grant, { invocationId: call })
    if ("code" in committed) 
{
 assert.fail(JSON.stringify(committed)); return 
}
    const published = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in published) 
{
 assert.fail(`the send should have answered as an unreadable remote: ${JSON.stringify(published)}`); return 
}
    assert.equal(published.state, "uncertain", "what cannot be proved stays uncertain; it is not read as a success")

    const durable = harness.durable
    assert.ok(durable !== undefined)
    const rows = await durable!.listOperations({ limit: 20 })
    assert.equal(rows.length, 2, "the commit and the send are two records, each with its own key")
    const commitRow = rows.find((row) => row.kind === "commit")!
    const pushRow = rows.find((row) => row.kind === "push")!
    assert.deepEqual([commitRow.state, pushRow.state], ["succeeded", "uncertain"], "the unproven send does not move the commit's record")
    assert.equal(originatingCallOf(commitRow), call)
    assert.equal(originatingCallOf(pushRow), call)

    // Recovery reads the send on its own record, from repository state, and never reaches back into the commit.
    const recovered = await harness.service.recover(pushRow.id, { invocationId: call })
    if ("code" in recovered) 
{
 assert.fail(JSON.stringify(recovered)); return 
}
    assert.equal(recovered.operationId, pushRow.id, "recovery answers for the send's own record")
    assert.equal((recovered as { state?: string }).state, "uncertain", "and keeps what the read could not prove")
    assert.ok((recovered as { reason?: string }).reason !== undefined, `the recovery says why it stays uncertain: ${JSON.stringify(recovered)}`)
    assert.equal((await durable!.operation(commitRow.id))!.state, "succeeded", "the commit record is untouched by it")
    assert.equal(commitsIn(harness.repo), 2, "nothing was committed again")

    // A replay of the same call answers from state without sending anything again.
    const before = harness.writes.length
    const runningBefore = harness.writes.filter((entry) => entry.state === "running").length
    const again = await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    if ("code" in again) 
{
 assert.fail(JSON.stringify(again)); return 
}
    assert.equal(again.duplicate, true, "a second call for an operation that is already settled answers as a status check")
    assert.equal(again.operationId, pushRow.id, "and it answers for the send's own record, not the commit's")
    assert.equal(harness.writes.filter((entry) => entry.state === "running").length, runningBefore, "the send ran once for this call; the replayed call ran nothing")
    assert.ok(harness.writes.slice(before).every((entry) => entry.seenFromAnotherConnection === entry.state), "each write completed on its own; no transaction spans a send")
    assert.equal((await durable!.listOperations({ limit: 20 })).length, 2, "and the replay wrote no third record")
  }, { mode: "commit-and-push", approved: true, destination: { remote: nowhere, branch: "main" } }, { durable: true })
  fs.rmSync(base, { recursive: true, force: true })
})


test("recovery cannot repeat a commit that already succeeded", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const committed = await commitWith(harness, prepared.operationId)
    if ("code" in committed) 
{
 assert.fail(JSON.stringify(committed)); return 
}
    const recovered = await harness.service.recover(prepared.operationId, { invocationId: "inv-1" })
    if ("code" in recovered) 
{
 assert.fail(JSON.stringify(recovered)); return 
}
    assert.equal(recovered.state, "succeeded", "the record answers from the state it already had")
    assert.ok((recovered.inspected ?? "").includes("answered from the state it already had"), recovered.inspected)
    assert.equal(commitsIn(harness.repo), 2, "nothing was committed again")

    const durable = harness.durable
    assert.ok(durable !== undefined)
    const row = await durable!.operation(prepared.operationId)
    assert.ok(row !== undefined)
    assert.equal(row!.state, "succeeded", "the stored record still holds what it recorded")
    const wrongMove = await durable!.settleOperation(prepared.operationId, "prepared", "succeeded")
    if (wrongMove.ok) 
{
 assert.fail("a compare-and-set that does not match the row must refuse"); return 
}
    assert.equal(wrongMove.ok, false)
    assert.equal(commitsIn(harness.repo), 2, "and the refusal changed nothing")
  }, {}, { durable: true })
})

test("a key another kind already holds is refused, not answered with the wrong record", async () => 
{
  const base = scratch("git-transaction-key-collision-")
  const repository = new TodoRepository(path.join(base, ".moriarty", "project.sqlite"))
  const scope = { projectFingerprint: "key-collision-project", conversationId: "conversation-a", writer: "conversation-a" }
  try 
{
    await repository.initialize()
    await repository.getList(scope)
    const store = repository.gitStore(scope)
    const session = await store.recordSession({
      id: "s1",
      conversationId: scope.conversationId,
      hostKey: HOST,
      repositoryTop: path.join(base, "repo"),
      headBefore: "head-1",
      branchBefore: "main",
      realIndexDigest: "index-1",
      restrictions: {}
    })
    const commit = await store.recordOperation({
      id: "op-commit",
      sessionId: session.id,
      conversationId: scope.conversationId,
      hostKey: HOST,
      invocationId: operationKeyOf("inv-1", "commit", "op-commit"),
      kind: "commit",
      state: "prepared",
      repositoryTop: path.join(base, "repo"),
      request: { operationId: "op-commit", callInvocationId: "inv-1" },
      result: {}
    })
    assert.equal(commit.invocationId, "inv-1:commit")
    // The same call id cannot hold a second row: the send is a different operation and must not be answered from the commit.
    let refused = false
    try 
{
      await store.recordOperation({
        id: "op-push",
        sessionId: session.id,
        conversationId: scope.conversationId,
        hostKey: HOST,
        invocationId: commit.invocationId,
        kind: "push",
        state: "prepared",
        repositoryTop: path.join(base, "repo"),
        request: { operationId: "op-push", callInvocationId: "inv-1" },
        result: {}
      })
    }
 catch (error) 
{
      refused = true
      assert.ok(String(error).includes("cannot be answered from it"), String(error))
    }
    assert.equal(refused, true, "the collision is reported, not quietly resolved")
    const push = await store.recordOperation({
      id: "op-push",
      sessionId: session.id,
      conversationId: scope.conversationId,
      hostKey: HOST,
      invocationId: operationKeyOf("inv-1", "push", "op-push"),
      kind: "push",
      state: "prepared",
      repositoryTop: path.join(base, "repo"),
      request: { operationId: "op-push", callInvocationId: "inv-1" },
      result: {}
    })
    assert.equal(push.invocationId, "inv-1:push")
    assert.equal(originatingCallOf(push), "inv-1", "both records keep the call they came from")
    const rows = await store.listOperations({ limit: 20 })
    assert.deepEqual(rows.map((row) => row.kind).sort(), ["commit", "push"], "both survive")
  }
 finally 
{
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a grant covering the commit alone carries no send on the same call", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const commitOnly = OperationAuthorization.issue(HOST, [{ kind: "commit", absolute: path.resolve(harness.repo), operationId: prepared.operationId }])
    const committed = await harness.service.commit(prepared.operationId, commitOnly, { invocationId: "inv-1" })
    if ("code" in committed) 
{
 assert.fail(JSON.stringify(committed)); return 
}
    const refused = await harness.service.push({ operationId: prepared.operationId }, commitOnly, { invocationId: "inv-2" })
    if (!("code" in refused)) 
{
 assert.fail(`a commit grant must not carry a send: ${JSON.stringify(refused)}`); return 
}
    assert.equal((refused as { code?: string }).code, "git_push_not_authorized", "what was answered for the request is what carries it")
  }, { mode: "commit-and-push" }, { durable: true, remote: true, plainCommit: "commit-and-push" })
})

test("a replayed call answers with the record it already has, not with another kind's row", async () => 
{
  await withHarness(async (harness) => 
{
    const prepared = await prepareWith(harness, { paths: ["a.ts"], message: "the agent's change" })
    const call = "inv-1"
    const requests = requestsForCall(harness.repo, prepared.operationId)
    const grant = OperationAuthorization.issue(HOST, requests)
    claimGitRequests(grant, requests, HOST)
    await harness.service.commit(prepared.operationId, grant, { invocationId: call })
    await harness.service.push({ operationId: prepared.operationId }, grant, { invocationId: call })
    const byCall = harness.store.byInvocation(call, "commit")
    assert.ok(byCall !== undefined && byCall.kind === "commit", JSON.stringify(byCall))
    assert.equal((byCall as { id: string }).id, prepared.operationId, "the commit's own row is found for the commit phase")
    const byPushCall = harness.store.byInvocation(call, "push")
    assert.ok(byPushCall !== undefined && byPushCall.kind === "push", JSON.stringify(byPushCall))
    assert.notEqual((byPushCall as { id: string }).id, (byCall as { id: string }).id, "and the send's row is found for the send phase")
  }, { mode: "commit-and-push" }, { durable: true, remote: true, plainCommit: "commit-and-push" })
})
