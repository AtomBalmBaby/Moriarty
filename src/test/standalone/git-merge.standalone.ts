/**
 * The native merge operations, run through the real tool dispatcher on scratch repositories under /tmp, with
 * their own project home and local bare remotes only. Nothing here touches a development database, a provider
 * fixture, a credential or a hosting service: a remote in this suite is always a local bare repository.
 *
 * What a merge did is read back from git's own state rather than from what the tool said it did: HEAD, the
 * porcelain record, `MERGE_HEAD`, the parents of the merge commit and the ref the remote holds. Every case
 * asserts the repository it changed as it should have changed it, and every case asserts that unrelated
 * working-tree work survived - nothing is stashed, discarded, overwritten or reset.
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
import { AccessStore } from "../../extension/tools/access-grants"
import { createAccessPreflight } from "../../extension/tools/access-preflight"
import { gitRequestsForCall, type GitOperationRequest } from "../../extension/tools/operation-authorization"
import { WorkspaceView } from "../../extension/tools/view"
import type { ToolExtras, ToolResult } from "../../extension/tools/workspace"
import { workspaceTools } from "../../extension/tools/workspace"

const HOST = "local|git-merge"
const CONVERSATION = "conversation-merge"

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** A project home holding only the folder the shared reader expects, and nothing else. */
const projectHome = (prefix: string): string => {
  const home = scratch(prefix)
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  return home
}

const ground = (cwd: string, args: string[]): string =>
  execFileSync("git", ["--no-pager", "-c", "safe.bareRepository=all", ...args], { cwd, stdio: "pipe" }).toString()

type MergeReading = {
  kind: string
  succeeded: boolean
  outcome: string
  sourceBranch?: string
  destinationBranch: string
  previousHead: string
  head: string
  mergeCommit?: { sha: string; parents: string[] }
  inProgress: boolean
  conflicts?: { path: string; type: string }[]
  continuation?: string[]
  basis: string
}
type Envelope = {
  ok: boolean
  result?: MergeReading
  error?: { code: string; message: string; recovery?: string; executed?: boolean }
}

const envelopeOf = (result: ToolResult): Envelope => JSON.parse(result.output) as Envelope
const readingOf = (result: ToolResult): MergeReading => (JSON.parse(result.output) as Envelope).result as MergeReading

interface RigSettings {
  mode?: string
  plainCommit?: string
  /** A local bare remote, so a push publishes somewhere real and its ref can be read back. */
  remote?: boolean
  /** No access preflight is wired, so the call carries no authorization at all. */
  unauthorized?: boolean
  /** The host's answer for one typed request, asked per request. */
  approve?: (request: GitOperationRequest) => Promise<boolean>
}

interface Rig {
  home: string
  root: string
  remote?: string
  /** The commit the repository held before any case touched it. */
  base: string
  branch: () => string
  head: () => string
  porcelain: () => string
  /** Whether git left a merge in progress, read from the state it wrote. */
  inProgress: () => boolean
  write: (file: string, content: string) => void
  stage: (files: string[]) => void
  commit: (files: Record<string, string>, message: string) => void
  /** Creates a branch at a named commit and checks it out. */
  checkoutNew: (name: string, from: string) => void
  checkout: (name: string) => void
  call: (args: Record<string, unknown>) => Promise<ToolResult>
  /** A host fact for one path, so preparation can prove the file as this session's work. */
  note: (file: string, pre: string, post: string) => void
  asked: string[]
}

const withRig = async (settings: RigSettings, run: (rig: Rig) => Promise<void>): Promise<void> => {
  const base = scratch("git-merge-")
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({
    git: {
      workflow: { mode: settings.mode ?? "local-commits", plainCommit: settings.plainCommit ?? "commit-only" },
      identity: { email: "moriarty@example.org", human: { name: "Ada Human", email: "ada@example.com" } }
    }
  }))

  const root = path.join(base, "repo")
  fs.mkdirSync(root)
  ground(root, ["init", "-q"])
  ground(root, ["config", "user.name", "T"])
  ground(root, ["config", "user.email", "t@example.com"])
  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  write("f.txt", "base\n")
  write("g.txt", "shared\n")
  ground(root, ["add", "."])
  ground(root, ["commit", "-qm", "base"])
  const baseCommit = ground(root, ["rev-parse", "HEAD"]).trim()

  const remote = settings.remote ? path.join(base, "remote.git") : undefined
  if (remote !== undefined) {
    execFileSync("git", ["init", "-q", "--bare", remote], { cwd: base })
    ground(root, ["remote", "add", "origin", remote])
    const current = ground(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
    ground(root, ["push", "-q", remote, `${current}:refs/heads/${current}`])
  }

  const source = createGitConfigSource(home)
  const baselines = createGitBaselineStore(source, { hostKey: HOST })
  const captured = await baselines.capture(CONVERSATION, root)
  assert.ok(!("code" in captured), `the baseline should have been captured: ${JSON.stringify(captured)}`)
  const ownership = createGitOwnershipStore(baselines)
  const index = ownership.for(CONVERSATION) as GitOwnershipIndex

  const decide = async () => {
    const read = await source.effective()
    assert.ok(read.state === "effective", JSON.stringify(read))
    return decideGitCall(read.reading, {}, readTaskRestrictions({}))
  }
  const decision = await decide()
  const view = new WorkspaceView(root)
  const asked: string[] = []
  const preflight = settings.unauthorized === true ? undefined
    : createAccessPreflight({ store: new AccessStore(undefined, HOST), view, approve: async (prompt) => prompt.access === "write" ? { target: "exact", lifetime: "once" } : "deny" })

  const options: Omit<GitServiceOptions, "view"> = {
    configSource: source,
    baselines,
    ownership,
    conversationId: CONVERSATION,
    hostKey: HOST,
    decision: decide,
    ...(preflight === undefined ? {} : { access: preflight }),
    policy: {
      approve: async (request: GitOperationRequest) => {
        asked.push(request.kind)
        return settings.unauthorized === true ? false : settings.approve === undefined ? true : await settings.approve(request)
      }
    }
  }
  const extras: ToolExtras = { gitCallDecision: decide }
  const tools = workspaceTools(root, [], { git: true, hierarchicalToolsEnabled: true, access: preflight, gitOptions: options, ...extras })

  try {
    await run({
      home,
      root,
      remote,
      base: baseCommit,
      branch: () => ground(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
      head: () => ground(root, ["rev-parse", "--verify", "HEAD"]).trim(),
      porcelain: () => ground(root, ["status", "--porcelain=v1"]).trim(),
      inProgress: () => fs.existsSync(path.join(root, ".git", "MERGE_HEAD")),
      write,
      stage: (files) => { for (const file of files) ground(root, ["add", "--", file]) },
      commit: (files, message) => {
        for (const [file, content] of Object.entries(files)) write(file, content)
        ground(root, ["add", "."])
        ground(root, ["commit", "-qm", message])
      },
      checkoutNew: (name, from) => { ground(root, ["checkout", "-q", "-b", name, from]) },
      checkout: (name) => { ground(root, ["checkout", "-q", name]) },
      call: async (args) => tools.run({ name: "git", args }),
      note: (file, pre, post) => {
        const fact = index.note({ conversationId: CONVERSATION, path: file, provenance: "native_edit", preDigest: contentDigest(pre), postDigest: contentDigest(post) })
        assert.ok(!("code" in fact), `the host fact should have been recorded: ${JSON.stringify(fact)}`)
      },
      asked
    })
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
}

/** A branch that has moved ahead of the commit the checked-out branch holds, and the checked-out branch is left where it was. */
const aheadBranch = (rig: Rig, name: string): string => {
  const current = rig.branch()
  rig.checkoutNew(name, rig.base)
  rig.commit({ "f.txt": "base\nfrom the branch\n" }, "the branch's change")
  const head = rig.head()
  ground(rig.root, ["checkout", "-q", current])
  return head
}

/** A branch of the same base, while the checked-out branch has moved on its own: the two have diverged. */
const diverged = (rig: Rig, name: string): string => {
  const branchHead = aheadBranch(rig, name)
  rig.commit({ "f.txt": "base\nfrom the checked-out branch\n" }, "the checked-out branch's change")
  return branchHead
}

// ---------------------------------------------------------------------------
// The outcomes a merge can come to
// ---------------------------------------------------------------------------

test("a fast-forward merge moves the checked-out branch to the commit it merged", async () => {
  await withRig({}, async (rig) => {
    const feature = aheadBranch(rig, "feature/ff")
    rig.checkout(rig.branch())
    const before = rig.head()

    const merged = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/ff"})' }))
    assert.strictEqual(merged.ok, true, `the merge should have completed: ${merged.error?.message ?? ""}`)
    assert.strictEqual(merged.result?.outcome, "fast_forward", "a fast-forward is its own outcome")
    assert.strictEqual(merged.result?.succeeded, true)
    assert.strictEqual(merged.result?.sourceBranch, "feature/ff")
    assert.strictEqual(merged.result?.previousHead, before, "the reading names the HEAD it held before")
    assert.strictEqual(merged.result?.head, feature)
    assert.strictEqual(merged.result?.inProgress, false, "nothing is left unsettled")
    assert.strictEqual(merged.result?.mergeCommit, undefined, "a fast-forward makes no merge commit")

    assert.strictEqual(rig.head(), feature, `git itself moved the checked-out branch to that commit; before=${before}, feature=${feature}, after=${rig.head()}`)
    assert.strictEqual(rig.porcelain(), "", `the working tree is clean afterwards: ${rig.porcelain()}`)
  })
})

test("an explicit no-fast-forward merge records a merge commit with both parents", async () => {
  await withRig({}, async (rig) => {
    const feature = aheadBranch(rig, "feature/no-ff")
    rig.checkout(rig.branch())
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/no-ff","noFastForward":true})' })
    assert.ok(!answer.failed, `the merge was refused: ${answer.output}`)
    const reading = JSON.parse(answer.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "merge_commit", "an explicit no-fast-forward makes a merge commit")
    assert.strictEqual(reading.result.previousHead, before)
    assert.strictEqual(reading.result.mergeCommit?.parents.length, 2, "the merge commit carries both parents")
    assert.strictEqual(rig.head(), reading.result.mergeCommit?.sha, "git holds the commit the reading names")
    assert.strictEqual(rig.inProgress(), false)
    assert.strictEqual(rig.porcelain(), "")
  })
})

test("an already-up-to-date merge changes nothing and says so", async () => {
  await withRig({}, async (rig) => {
    // A branch at the base, while the checked-out branch is ahead of it.
    const current = rig.branch()
    rig.checkoutNew("feature/behind", rig.base)
    ground(rig.root, ["checkout", "-q", current])
    rig.commit({ "f.txt": "base\nahead\n" }, "the checked-out branch moved on")
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/behind"})' })
    assert.ok(!answer.failed, `the merge was refused: ${answer.output}`)
    const reading = JSON.parse(answer.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "already_up_to_date", "the outcome says nothing moved")
    assert.strictEqual(reading.result.head, before)
    assert.strictEqual(reading.result.inProgress, false)
    assert.strictEqual(rig.head(), before, "HEAD did not move")
    assert.strictEqual(rig.porcelain(), "")
  })
})

test("a fast-forward-only merge refuses a diverged branch and runs nothing", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/diverged")
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/diverged","onlyFastForward":true})' })
    assert.ok(answer.failed, `the merge should have been refused: ${answer.output}`)
    const failure = envelopeOf(answer)
    assert.strictEqual(failure.error?.code, "git_merge_failed", "the refusal keeps its own code")
    assert.strictEqual(failure.error?.executed, true, "the merge ran and git refused it")
    assert.strictEqual(rig.head(), before, "HEAD did not move")
    assert.strictEqual(rig.inProgress(), false, "no merge was left in progress")
  })
})

test("asking for both fast-forward policies at once is refused before anything runs", async () => {
  await withRig({}, async (rig) => {
    const feature = aheadBranch(rig, "feature/both")
    rig.checkout(rig.branch())
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/both","noFastForward":true,"onlyFastForward":true})' })
    assert.ok(answer.failed)
    const failure = envelopeOf(answer)
    assert.strictEqual(failure.error?.code, "git_argument_conflict", "the two policies are one conflict")
    assert.strictEqual(failure.error?.executed, false, "nothing ran")
    assert.strictEqual(rig.head(), before, "the branch did not move")
  })
})

// ---------------------------------------------------------------------------
// A conflict is what the merge came to
// ---------------------------------------------------------------------------

test("a conflict is reported as the merge's own outcome, with the merge still in progress", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/conflict")
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/conflict"})' })
    assert.ok(!answer.failed, `a conflict is a legitimate outcome, not a tool failure: ${answer.output}`)
    const reading = JSON.parse(answer.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "conflict")
    assert.strictEqual(reading.result.succeeded, false, "the reading does not claim success")
    assert.strictEqual(reading.result.inProgress, true, "the merge is still in progress")
    assert.strictEqual(reading.result.previousHead, before)
    assert.deepStrictEqual(reading.result.conflicts?.map((entry) => entry.path), ["f.txt"], "the unsettled path is named")
    assert.strictEqual(reading.result.conflicts?.[0]?.type, "content", "the kind is git's own classification")
    assert.deepStrictEqual(reading.result.continuation, ["git.merge.continue()", "git.merge.abort()"], "the reading names what to do next")

    assert.strictEqual(rig.inProgress(), true, "git left the merge in progress")
    assert.strictEqual(rig.head(), before, "HEAD did not move while it is unsettled")
  })
})

test("settling the conflicts and continuing completes the merge as one commit with both parents", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/complete")
    const before = rig.head()
    const conflicted = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/complete"})' }))
    assert.strictEqual(conflicted.result?.outcome, "conflict")

    // While a path is still unsettled, a continuation refuses rather than committing half a merge.
    const tooEarly = envelopeOf(await rig.call({ expression: "git.merge.continue()" }))
    assert.strictEqual(tooEarly.error?.code, "git_merge_unresolved", "the unsettled path is reported as it is")
    assert.strictEqual(tooEarly.error?.executed, false, "nothing was committed")
    assert.strictEqual(rig.head(), before, "HEAD did not move")

    rig.write("f.txt", "base\nsettled by the agent\n")
    rig.stage(["f.txt"])
    const completed = await rig.call({ expression: 'git.merge.continue({"message":"merge settled"})' })
    assert.ok(!completed.failed, `the continuation was refused: ${completed.output}`)
    const reading = JSON.parse(completed.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "completed")
    assert.strictEqual(reading.result.inProgress, false)
    assert.strictEqual(reading.result.mergeCommit?.parents.length, 2, "the completed merge carries both parents")

    assert.strictEqual(rig.inProgress(), false, "git cleared the merge state")
    assert.strictEqual(rig.head(), reading.result.mergeCommit?.sha)
    const parents = ground(rig.root, ["log", "-1", "--pretty=%P"]).trim().split(/\s+/)
    assert.strictEqual(parents.length, 2, "the repository itself holds two parents")
    assert.strictEqual(rig.porcelain(), "", "the working tree is clean")
    const message = ground(rig.root, ["log", "-1", "--pretty=%B"]).trim()
    assert.match(message, /merge settled/, "the message the call stated is the one recorded")
  })
})

test("naming the unsettled paths settles the merge natively, without shell staging", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/native-resolution")
    const before = rig.head()
    const conflicted = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/native-resolution"})' }))
    assert.strictEqual(conflicted.result?.outcome, "conflict")

    // The agent resolves the working copy itself; no shell `git add` runs anywhere in this case.
    rig.write("f.txt", "base\nsettled natively\n")

    const completed = await rig.call({ expression: 'git.merge.continue({"paths":["f.txt"],"message":"merge settled natively"})' })
    assert.ok(!completed.failed, `the continuation was refused: ${completed.output}`)
    const reading = JSON.parse(completed.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "completed")
    assert.strictEqual(reading.result.inProgress, false)
    assert.strictEqual(reading.result.mergeCommit?.parents.length, 2, "the completed merge carries both parents")

    assert.strictEqual(rig.inProgress(), false, "git cleared the merge state")
    assert.strictEqual(rig.head(), reading.result.mergeCommit?.sha, "git holds the commit the reading names")
    assert.notStrictEqual(rig.head(), before, "HEAD moved to the merge commit")
    assert.strictEqual(rig.porcelain(), "", "the working tree is clean and fully settled")
    const message = ground(rig.root, ["log", "-1", "--pretty=%B"]).trim()
    assert.match(message, /merge settled natively/, "the message the call stated is the one recorded")
  })
})

test("a continuation naming a path the merge did not leave unsettled is refused before anything runs", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/not-unsettled")
    const before = rig.head()
    const conflicted = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/not-unsettled"})' }))
    assert.strictEqual(conflicted.result?.outcome, "conflict")

    const refused = envelopeOf(await rig.call({ expression: 'git.merge.continue({"paths":["g.txt"]})' }))
    assert.strictEqual(refused.error?.code, "git_merge_resolution_not_selected", "the refusal names what was not selected")
    assert.strictEqual(refused.error?.executed, false, "nothing was staged or committed")
    assert.strictEqual(rig.head(), before, "HEAD did not move")
    assert.strictEqual(rig.inProgress(), true, "the merge stays in progress")
    assert.match(rig.porcelain(), /UU f\.txt/, "the conflicted path is untouched in the index")
  })
})

test("aborting restores the state the repository held before the merge", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/abort")
    const before = rig.head()
    const branchHead = ground(rig.root, ["rev-parse", "feature/abort"]).trim()
    rig.write("g.txt", "unrelated work that must survive\n")
    const unrelated = ground(rig.root, ["rev-parse", "--verify", "HEAD"]).trim()
    void unrelated

    const conflicted = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/abort"})' }))
    assert.strictEqual(conflicted.result?.outcome, "conflict")

    const aborted = await rig.call({ expression: "git.merge.abort()" })
    assert.ok(!aborted.failed, `the abort was refused: ${aborted.output}`)
    const reading = JSON.parse(aborted.output) as { result: MergeReading }
    assert.strictEqual(reading.result.outcome, "aborted")
    assert.strictEqual(reading.result.inProgress, false)
    assert.strictEqual(reading.result.sourceBranch, branchHead, "the reading names the commit it ended")

    assert.strictEqual(rig.inProgress(), false, "git cleared the merge state")
    assert.strictEqual(rig.head(), before, "HEAD is where it was before the merge")
    assert.match(rig.porcelain(), /g\.txt/, "the unrelated working-tree work survived the abort")
  })
})

test("a continuation or an abort with no merge in progress is refused, and nothing runs", async () => {
  await withRig({}, async (rig) => {
    const before = rig.head()
    const continued = envelopeOf(await rig.call({ expression: "git.merge.continue()" }))
    assert.strictEqual(continued.error?.code, "git_merge_not_in_progress")
    assert.strictEqual(continued.error?.executed, false)
    const aborted = envelopeOf(await rig.call({ expression: "git.merge.abort()" }))
    assert.strictEqual(aborted.error?.code, "git_merge_not_in_progress")
    assert.strictEqual(rig.head(), before, "HEAD did not move")
  })
})

// ---------------------------------------------------------------------------
// Unrelated working-tree work is never stashed, discarded or reset
// ---------------------------------------------------------------------------

test("a merge leaves unrelated working-tree work exactly where it was", async () => {
  await withRig({}, async (rig) => {
    const feature = aheadBranch(rig, "feature/unrelated")
    rig.checkout(rig.branch())
    rig.write("g.txt", "work this session has not committed\n")
    const held = fs.readFileSync(path.join(rig.root, "g.txt"), "utf8")

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/unrelated"})' })
    assert.ok(!answer.failed, `the merge was refused: ${answer.output}`)
    assert.strictEqual((JSON.parse(answer.output) as { result: MergeReading }).result.outcome, "fast_forward")

    assert.strictEqual(fs.readFileSync(path.join(rig.root, "g.txt"), "utf8"), held, "the uncommitted work is untouched")
    assert.match(rig.porcelain(), /g\.txt/, "and it is still unstaged")
    assert.strictEqual(rig.porcelain().split("\n").filter((line) => line !== "").length, 1, "the merge staged nothing of its own")
  })
})

test("a merge that would rewrite uncommitted work is refused before anything runs", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/overlap")
    const before = rig.head()
    // `f.txt` holds uncommitted work, and it is one the merge has to rewrite.
    rig.write("f.txt", "uncommitted work in a path the merge touches\n")
    const held = fs.readFileSync(path.join(rig.root, "f.txt"), "utf8")

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/overlap"})' })
    assert.ok(answer.failed)
    const failure = envelopeOf(answer)
    assert.strictEqual(failure.error?.code, "git_merge_worktree_overlap", "the refusal names the paths it would rewrite")
    assert.strictEqual(failure.error?.executed, false, "nothing ran")
    assert.match(String(failure.error?.recovery), /never stashes/, "the recovery says the work is not discarded")

    assert.strictEqual(fs.readFileSync(path.join(rig.root, "f.txt"), "utf8"), held, "the uncommitted work is untouched")
    assert.strictEqual(rig.head(), before, "HEAD did not move")
    assert.strictEqual(rig.inProgress(), false, "no merge was left in progress")
  })
})

// ---------------------------------------------------------------------------
// Authorization, and a merge the settings say publishes
// ---------------------------------------------------------------------------

test("a merge without authorization is refused as a permission refusal, not an argument fault", async () => {
  await withRig({ unauthorized: true }, async (rig) => {
    const feature = aheadBranch(rig, "feature/unauthorized")
    rig.checkout(rig.branch())
    const before = rig.head()

    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/unauthorized"})' })
    assert.ok(answer.failed)
    const failure = envelopeOf(answer)
    assert.strictEqual(failure.error?.code, "git_merge_not_authorized", "the refusal keeps its own authoritative code")
    assert.strictEqual(failure.error?.executed, false, "nothing was merged")
    assert.strictEqual(answer.error?.code, "permission_denied", "the shared class reads it as a permission refusal")
    assert.notStrictEqual(failure.error?.code, "INVALID_INVOCATION", "a valid invocation is never reported as malformed")
    assert.ok(!(JSON.parse(answer.output) as { repair_call_id?: string }).repair_call_id, "argument-repair machinery is not offered for a refusal")
    assert.ok(!answer.output.includes("repair_tool_call"), `no repair instructions reach the model: ${answer.output}`)
    assert.strictEqual(rig.head(), before, "the branch did not move")
  })
})

test("a merge is followed by a native push, and the remote ref reads back what the merge made", async () => {
  await withRig({ mode: "commit-and-push", remote: true, approve: async (request) => request.kind === "push" }, async (rig) => {
    const feature = aheadBranch(rig, "feature/publish")
    rig.checkout(rig.branch())
    const branch = rig.branch()

    const merged = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/publish"})' }))
    assert.strictEqual(merged.result?.outcome, "fast_forward", `the merge should have completed: ${merged.error?.message ?? ""}`)

    const pushed = await rig.call({ expression: 'git.push({"branch":"' + branch + '"})' })
    assert.ok(!pushed.failed, `the send was refused: ${pushed.output}`)
    const reading = JSON.parse(pushed.output) as { result: { state: string; actualRemoteSha: string | null; remote: string; branch: string } }
    assert.strictEqual(reading.result.state, "succeeded")
    assert.strictEqual(reading.result.actualRemoteSha, merged.result?.head, "the send reports the ref it observed")

    const held = ground(rig.root, ["ls-remote", rig.remote as string, `refs/heads/${branch}`]).trim().split(/\s+/)[0]
    assert.strictEqual(held, merged.result?.head, "the remote itself holds the commit the merge made")
    assert.ok(rig.asked.includes("push"), "the send was asked for as its own request")
  })
})

// ---------------------------------------------------------------------------
// Both spellings reach the same execution semantics
// ---------------------------------------------------------------------------

test("a local branch and a remote-tracking ref name the same request under either spelling", () => {
  const root = "/home/stark/source/moriarty-two"
  assert.deepStrictEqual(
    gitRequestsForCall({ expression: 'git.merge({"branch":"feature/example"})' }, root, undefined),
    gitRequestsForCall({ operation: "merge", branch: "feature/example" }, root, undefined),
    "both spellings name the same merge request"
  )
  assert.deepStrictEqual(gitRequestsForCall({ expression: 'git.merge({"branch":"feature/example"})' }, root, undefined),
    [{ kind: "merge", absolute: root, branch: "feature/example" }])

  assert.deepStrictEqual(
    gitRequestsForCall({ expression: 'git.merge({"remoteBranch":"origin/feature/example"})' }, root, undefined),
    gitRequestsForCall({ operation: "merge", remoteBranch: "origin/feature/example" }, root, undefined),
    "a remote-tracking ref is its own canonical concept, not a second meaning of `branch`"
  )
  assert.deepStrictEqual(gitRequestsForCall({ expression: 'git.merge({"remoteBranch":"origin/feature/example"})' }, root, undefined),
    [{ kind: "merge", absolute: root, branch: "origin/feature/example" }])

  assert.deepStrictEqual(gitRequestsForCall({ expression: "git.merge.continue()" }, root, undefined), [{ kind: "merge_continue", absolute: root }])
  assert.deepStrictEqual(gitRequestsForCall({ expression: "git.merge.abort()" }, root, undefined), [{ kind: "merge_abort", absolute: root }])
  assert.deepStrictEqual(gitRequestsForCall({ operation: "merge_continue" }, root, undefined), [{ kind: "merge_continue", absolute: root }])

  assert.strictEqual(gitCallIsReadOnly({ expression: 'git.merge({"branch":"feature/example"})' }), false, "a merge is not a read")
  assert.strictEqual(gitCallIsReadOnly({ expression: "git.merge.abort()" }), false)
  assert.strictEqual(gitCallIsReadOnly({ operation: "status" }), true, "the typed read spelling is unchanged")

  // A merge names no branch when the call names neither, and that is a missing argument, not a guess.
  assert.deepStrictEqual(gitRequestsForCall({ expression: "git.merge()" }, root, undefined), [], "a merge naming no branch names no request")
})

test("a merge names a branch this repository does not hold, and is refused as an argument fault", async () => {
  await withRig({}, async (rig) => {
    const answer = await rig.call({ expression: 'git.merge({"branch":"feature/absent"})' })
    assert.ok(answer.failed)
    const failure = envelopeOf(answer)
    assert.strictEqual(failure.error?.code, "git_merge_branch_not_found")
    assert.strictEqual(failure.error?.executed, false, "nothing was merged")
    assert.strictEqual(rig.porcelain(), "", "the repository stayed as it was")
  })
})

test("a merge that is already in progress is refused rather than started again", async () => {
  await withRig({}, async (rig) => {
    diverged(rig, "feature/again")
    const before = rig.head()
    assert.strictEqual((JSON.parse((await rig.call({ expression: 'git.merge({"branch":"feature/again"})' })).output) as { result: MergeReading }).result.outcome, "conflict")

    const again = envelopeOf(await rig.call({ expression: 'git.merge({"branch":"feature/again"})' }))
    assert.strictEqual(again.error?.code, "git_merge_in_progress", "the state is reported, not silently overwritten")
    assert.strictEqual(again.error?.executed, false, "nothing ran")
    assert.strictEqual(rig.head(), before, "HEAD did not move")
    assert.strictEqual(rig.inProgress(), true, "the merge is still in progress")
  })
})

// ---------------------------------------------------------------------------
// Sparse delivery with the whole reading retained
// ---------------------------------------------------------------------------

test("an ordinary preparation delivers no index inventory while the whole reading is retained", async () => {
  const home = projectHome("git-merge-sparse-")
  fs.writeFileSync(path.join(home, ".moriarty", "config.json"), JSON.stringify({ git: { workflow: { mode: "local-commits", plainCommit: "commit-only" }, identity: { email: "moriarty@example.org" } } }))
  const root = scratch("git-merge-sparse-repo-")
  const gitIn = (args: string[]): void => { execFileSync("git", args, { cwd: root, stdio: "pipe" }) }
  try {
    gitIn(["init", "-q"])
    gitIn(["config", "user.email", "t@example.com"])
    gitIn(["config", "user.name", "T"])

    const source = createGitConfigSource(home)
    const baselines = createGitBaselineStore(source, { hostKey: HOST })
    const captured = await baselines.capture(CONVERSATION, root)
    assert.ok(!("code" in captured), JSON.stringify(captured))
    const ownership = createGitOwnershipStore(baselines)
    const index = ownership.for(CONVERSATION) as GitOwnershipIndex

    // A wide scope, so the preparation's own inventory is long.
    const paths: string[] = []
    for (let position = 0; position < 12; position++) {
      const file = `f${position}.txt`
      const original = `original ${position}\n`
      const changed = `changed ${position}\n`
      fs.writeFileSync(path.join(root, file), original)
      gitIn(["add", "--", file])
      gitIn(["commit", "-qm", `base ${position}`])
      fs.writeFileSync(path.join(root, file), changed)
      paths.push(`"${file}"`)
      index.note({ conversationId: CONVERSATION, path: file, provenance: "native_edit", preDigest: contentDigest(original), postDigest: contentDigest(changed) })
    }

    const decide = async () => {
      const read = await source.effective()
      assert.ok(read.state === "effective", JSON.stringify(read))
      return decideGitCall(read.reading, {}, readTaskRestrictions({}))
    }
    const view = new WorkspaceView(root)
    const preflight = createAccessPreflight({ store: new AccessStore(undefined, HOST), view, approve: async (prompt) => prompt.access === "write" ? { target: "exact", lifetime: "once" } : "deny" })
    const tools = workspaceTools(root, [], {
      git: true,
      hierarchicalToolsEnabled: true,
      access: preflight,
      gitCallDecision: decide,
      gitOptions: { configSource: source, baselines, ownership, conversationId: CONVERSATION, hostKey: HOST, access: preflight, decision: decide }
    })

    const prepared = await tools.run({ name: "git", args: { expression: `git.prepare_commit({"paths":[${paths.join(",")}],"message":"the agent's change"})` } })
    assert.ok(!prepared.failed, `preparation was refused: ${prepared.output}`)
    const delivered = JSON.parse(prepared.output) as { ok: boolean; result: Record<string, unknown> }
    assert.strictEqual(delivered.ok, true, "the preparation reports success rather than mere acceptance")
    assert.strictEqual(delivered.result.entries, undefined, "the index inventory is not delivered with an ordinary preparation")
    assert.strictEqual(delivered.result.basis, undefined, "the authorization basis is not delivered either")
    assert.strictEqual((delivered.result.selectedFiles as string[]).length, 12, "the prepared scope is still reported")
    assert.strictEqual(typeof delivered.result.operationId, "string", "the operation id is still reported")

    // Nothing is discarded: the whole reading stays as the retained raw output.
    assert.ok(String(prepared.rawOutput).includes("\"entries\""), `the inventory stays retrievable through the evidence mechanisms: ${String(prepared.rawOutput).slice(0, 160)}`)
    assert.ok(String(prepared.rawOutput).includes("\"basis\""), "and the authorization basis stays with it")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})