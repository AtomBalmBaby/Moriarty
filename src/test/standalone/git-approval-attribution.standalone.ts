/**
 * What an approval is, and what it is not: the answer to a request the agent made. It records no
 * contribution, and a change the agent wrote keeps its own author even when it only ran because the
 * user allowed it. These cases read scratch repositories under /tmp through the same store the chat
 * feeds: the edit ledger, the change record a reply leaves, and the save the editor reports. Nothing
 * here commits anything except where a case says so outright, and no case reaches a real remote.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { ReplyChanges } from "../../extension/chat/reply-changes"
import { contentDigest, createGitBaselineStore, GitRefusal, GitSessionCapture } from "../../extension/git/baseline"
import { createGitConfigSource, DEFAULT_GIT_PROJECT_CONFIG, GitProjectConfig } from "../../extension/git/config"
import { resolveCommitAttribution } from "../../extension/git/identity"
import {
  ABSENT_STATE_DIGEST,
  createGitOwnershipIndex,
  factFromApprovalDecision,
  factFromEditOperation,
  factFromSourceSave,
  factsFromReplyChangeRecord,
  GitOwnershipIndex,
  OWNERSHIP_OF_PROVENANCE,
  provenanceOfSave
} from "../../extension/git/ownership"

const CONVERSATION = "conversation-approval"
const MORIARTY = { name: "Moriarty", email: "moriarty@example.org" }
const HUMAN = { name: "Ada Human", email: "ada@example.com" }

const scratch = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

const refused = (decision: unknown): GitRefusal => 
{
  assert.ok(typeof decision === "object" && decision !== null && typeof (decision as GitRefusal).code === "string", `expected a refusal, got ${String(decision)}`)
  return decision as GitRefusal
}

const git = (cwd: string, args: string[]): string => execFileSync("git", ["--no-pager", ...args], { cwd, stdio: "pipe" }).toString()

/** A scratch repository with one commit, a project home beside it, and the ownership index the chat would build on its baseline. */
const withIndex = async (prefix: string, files: Record<string, string>, run: (ctx: { root: string; index: GitOwnershipIndex; write: (file: string, content: string) => void; remove: (file: string) => void }) => Promise<void>): Promise<void> => 
{
  const home = scratch(prefix)
  fs.mkdirSync(path.join(home, ".moriarty"), { recursive: true })
  const root = path.join(home, "repo")
  fs.mkdirSync(root)
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "T"])
  git(root, ["config", "user.email", "t@example.com"])
  const write = (file: string, content: string): void => 
{
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  for (const [file, content] of Object.entries(files)) write(file, content)
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "first"])

  const capture = await createGitBaselineStore(createGitConfigSource(home), { hostKey: "local|approval" }).capture(CONVERSATION, root)
  assert.ok(!("code" in capture), `the baseline should have been read: ${JSON.stringify(capture)}`)
  const index = createGitOwnershipIndex(capture as GitSessionCapture)
  try 
{
    await run({ root, index, write, remove: (file: string) => fs.rmSync(path.join(root, file)) })
  }
 finally 
{
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** One agent-created file, recorded the way the chat records it: the ledger operation first, then the save the editor reports. */
const agentCreate = (index: GitOwnershipIndex, root: string, file: string, content: string): string => 
{
  const digest = contentDigest(content)
  const operation = { id: "operation-create", target: file, mode: "apply" as const, preDigest: ABSENT_STATE_DIGEST, postDigest: digest }
  const recorded = index.note(factFromEditOperation(CONVERSATION, operation, path.join(root, file)))
  assert.ok(!("code" in recorded), JSON.stringify(recorded))
  return digest
}

test("an approval records no contribution, and a denial records nothing at all", async () => 
{
  await withIndex("git-approval-none-", { "a.ts": "original\n" }, async ({ root, index, write }) => 
{
    const file = "test/regression.standalone.ts"
    const content = "the regression the agent wrote\n"
    write(file, content)
    const digest = agentCreate(index, root, file, content)
    assert.equal(index.change(file)?.ownership, "agent", "what the agent created is its own work")

    // The user's answer to the request: run, or skip. Neither is a change to the file.
    const denial = refused(index.note(factFromApprovalDecision("denied", path.join(root, file), CONVERSATION)))
    assert.equal(denial.code, "git_ownership_not_a_change", denial.summary)
    assert.match(denial.output, /permission is not authorship/i, denial.output)
    const approval = refused(index.note(factFromApprovalDecision("approved", path.join(root, file), CONVERSATION)))
    assert.equal(approval.code, "git_ownership_not_a_change", approval.summary)

    const change = index.change(file)
    assert.ok(change)
    assert.equal(change?.ownership, "agent", "answering the prompt changed nothing, so nothing was added for it")
    const claim = index.claimFor(file)
    assert.ok("allowed" in claim && claim.allowed, JSON.stringify(claim))
    assert.equal(OWNERSHIP_OF_PROVENANCE[provenanceOfSave("user")], "external", "a save the user wrote is not read as the agent's work")
    assert.equal(digest, contentDigest(content))
  })
})

test("the save that lands an approved change keeps the agent's contribution", async () => 
{
  await withIndex("git-approval-save-", { "a.ts": "original\n" }, async ({ root, index, write }) => 
{
    const file = "test/regression.standalone.ts"
    const content = "the regression the agent wrote\n"
    write(file, content)
    agentCreate(index, root, file, content)

    // The user approves, the editor saves what the agent wrote. The approval permitted it; it did not write it.
    const landed = index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(content), {}, "agent_operation"))
    assert.ok(!("code" in landed), JSON.stringify(landed))
    assert.equal((landed as { ownership: string }).ownership, "agent", "the same contribution read from a second host source")
    assert.equal(index.change(file)?.superseded, undefined, "nothing was superseded; the file is still wholly the agent's")

    // The same save arriving again names the state the index already knew: it confirms it, it does not add an owner.
    const again = index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(content), {}, "agent_operation"))
    assert.ok(!("code" in again))
    assert.equal((again as { ownership: string }).ownership, "agent")
  })
})

test("a save that wrote something the agent did not write is still the user's contribution", async () => 
{
  await withIndex("git-approval-user-", { "a.ts": "original\n" }, async ({ root, index, write }) => 
{
    const file = "test/regression.standalone.ts"
    const content = "the regression the agent wrote\n"
    write(file, content)
    agentCreate(index, root, file, content)

    // The user changed the file themselves after approving; that is theirs and is not claimed by the agent.
    const theirs = "the regression, with the user's own line added\n"
    write(file, theirs)
    const changed = index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(theirs)))
    assert.ok(!("code" in changed))
    assert.equal((changed as { ownership: string }).ownership, "mixed", "two contributions, and the file is not wholly either one")
    const claim = refused(index.claimFor(file))
    assert.equal(claim.code, "git_mixed_ownership", JSON.stringify(claim))
  })
})

test("what a path held before it was emptied does not survive its recreation", async () => 
{
  await withIndex("git-approval-recreate-", { "a.ts": "original\n" }, async ({ root, index, write, remove }) => 
{
    const file = "test/regression.standalone.ts"
    const created = "the regression the agent wrote\n"
    write(file, created)
    agentCreate(index, root, file, created)

    // A save read as the user's contribution for content the user added: at this point the path is mixed.
    const theirs = created + "a line the user wrote\n"
    write(file, theirs)
    index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(theirs)))
    assert.equal(refused(index.claimFor(file)).code, "git_mixed_ownership", JSON.stringify(index.change(file)))

    // The agent empties the path, then fills it again with its own lines. Both changes are host-recorded.
    const deletion = new ReplyChanges(root)
    await deletion.touch(path.join(root, file))
    remove(file)
    const deleted = await deletion.record()
    assert.ok(deleted)
    const deleteFact = factsFromReplyChangeRecord(deleted!, CONVERSATION)[0]
    assert.equal(deleteFact.postDigest, ABSENT_STATE_DIGEST, "the record names what the reply left: nothing")
    index.note(deleteFact)

    const recreated = "what the agent wrote after the path was emptied\n"
    const rewrite = new ReplyChanges(root)
    await rewrite.touch(path.join(root, file))
    write(file, recreated)
    const made = await rewrite.record()
    assert.ok(made)
    for (const fact of factsFromReplyChangeRecord(made!, CONVERSATION)) index.note(fact)

    const now = index.change(file)
    assert.ok(now)
    assert.equal(now.ownership, "agent", "the file holds what the agent wrote after it was emptied")
    assert.deepEqual(
      now.superseded,
      [{ origin: "edit_ledger", ownership: "agent" }, { origin: "source_save", ownership: "external" }],
      "what the path held before is kept as history, not claimed as what it holds now"
    )
    const claim = index.claimFor(file)
    assert.ok("allowed" in claim && claim.allowed, JSON.stringify(claim))
  })
})

test("a verified save-time transformation stays agent-owned and a later independent edit stays human-owned", async () => 
{
  await withIndex("git-save-transform-", { "a.ts": "original\n" }, async ({ root, index, write }) => 
{
    const file = "test/transformed.ts"
    const intended = "export const value=1\n"
    write(file, intended)
    const operation = { id: "operation-transform", target: file, mode: "apply" as const, preDigest: ABSENT_STATE_DIGEST, postDigest: contentDigest(intended) }
    index.note(factFromEditOperation(CONVERSATION, operation, path.join(root, file)))

    const actual = "export const value = 1\n"
    write(file, actual)
    const transformed = index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(actual), {}, "agent_operation"))
    assert.ok(!("code" in transformed), JSON.stringify(transformed))
    assert.equal((transformed as { ownership: string }).ownership, "agent")

    const human = "export const value = 1\n// a human edit\n"
    write(file, human)
    const independent = index.note(factFromSourceSave(path.join(root, file), CONVERSATION, contentDigest(human), {}, "user"))
    assert.ok(!("code" in independent), JSON.stringify(independent))
    assert.equal(index.change(file)?.ownership, "mixed")
  })
})

test("an approval does not make anyone an author of the work it permitted", async () => 
{
  const config: GitProjectConfig = {
    ...DEFAULT_GIT_PROJECT_CONFIG,
    workflow: { mode: "local-commits", plainCommit: "commit-only" },
    identity: { tagging: true, email: { value: MORIARTY.email }, human: { name: HUMAN.name, email: { value: HUMAN.email } } }
  }
  // A file the agent created and the user only approved: the host proved this session made the change.
  const answer = resolveCommitAttribution({ config, environment: {}, gitConfig: { "user.name": "T", "user.email": "t@example.com" }, agentWork: true, scope: [{ path: "test/regression.standalone.ts", ownership: "agent", confidence: "verified" }] })
  assert.equal(answer.state, "resolved", JSON.stringify(answer))
  if (answer.state === "refused") return
  assert.deepEqual(answer.attribution.author, MORIARTY)
  assert.deepEqual(answer.attribution.committer, { name: "T", email: "t@example.com" })
  assert.deepEqual(answer.attribution.coAuthors, [], "configured human work is not inferred from approval alone")

  // With no human configured, an approval adds nobody.
  const alone = resolveCommitAttribution({ config: { ...config, identity: { tagging: true, email: { value: MORIARTY.email }, human: undefined } }, environment: {}, gitConfig: { "user.name": "T", "user.email": "t@example.com" }, agentWork: true, scope: [{ path: "test/regression.standalone.ts", ownership: "agent", confidence: "verified" }] })
  assert.equal(alone.state, "resolved", JSON.stringify(alone))
  if (alone.state === "refused") return
  assert.deepEqual(alone.attribution.coAuthors, [], "no co-author is added for a decision that permitted the change")
})
