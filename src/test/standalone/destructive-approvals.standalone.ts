import assert from "node:assert/strict"
import { test } from "node:test"
import path from "path"

import { DestructiveApprovalMemento,DestructiveApprovalStore } from "../../extension/chat/destructive-approvals"

const memento = (): DestructiveApprovalMemento & { data: Record<string, unknown> } => 
{
  const data: Record<string, unknown> = {}
  return {
    data,
    get: <T>(key: string) => data[key] as T | undefined,
    update: async (key: string, value: unknown) => 
{
 data[key] = value 
}
  }
}

test("first deletion is allowed once by policy and is not represented by persistent approval state", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project")
  assert.equal(store.allows("remove", "/project/untracked.ts"), true)
  assert.equal(store.projectApprovals().length, 0)
})

test("successful recreation and later deletion retain conversation-relative deletion history", async () => 
{
  const mem = memento()
  const first = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  assert.equal(first.allows("remove", "/project/a.ts"), true)
  await first.recordSuccessfulAutomaticDeletion("/project/a.ts")

  const recreated = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  assert.equal(recreated.allows("remove", "/project/a.ts"), false)

  await recreated.recordSuccessfulAutomaticDeletion("/project/a.ts")
  const reloaded = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  assert.equal(reloaded.allows("remove", "/project/a.ts"), false)
})

test("same file starts fresh in a new conversation and equivalent paths share identity", async () => 
{
  const mem = memento()
  const first = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  await first.recordSuccessfulAutomaticDeletion("/project/a.ts")

  const next = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-b")
  assert.equal(next.allows("remove", path.join("/project", ".", "a.ts")), true)

  const reloaded = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  assert.equal(reloaded.allows("remove", "/project/a.ts"), false)
})

test("switching A to B and back to A preserves A history without sharing B history", async () => 
{
  const mem = memento()
  const a = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  await a.recordSuccessfulAutomaticDeletion("/project/a.ts")

  const b = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-b")
  assert.equal(b.allows("remove", "/project/a.ts"), true)
  await b.recordSuccessfulAutomaticDeletion("/project/b.ts")

  const backA = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  assert.equal(backA.allows("remove", "/project/a.ts"), false)
  assert.equal(backA.allows("remove", "/project/b.ts"), true)

  const bAgain = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-b")
  assert.equal(bAgain.allows("remove", "/project/b.ts"), false)
})

test("failed or skipped deletion does not consume first deletion allowance", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project")
  assert.equal(store.allows("remove", "/project/a.ts"), true)
  // A failed or skipped operation calls neither add nor recordSuccessfulDeletion.
  assert.equal(store.allows("remove", "/project/a.ts"), true)
})

test("first deletion policy can be disabled and never grants outside-project identities", async () => 
{
  const mem = memento()
  const disabled = new DestructiveApprovalStore(mem, () => "/project", () => false)
  assert.equal(disabled.allows("remove", "/project/a.ts"), false)

  const outside = new DestructiveApprovalStore(mem, () => "/project")
  assert.equal(outside.allows("remove", "/other/a.ts"), false)
})

test("session approval survives later calls but not a recreated store", async () => 
{
  const mem = memento()
  const first = new DestructiveApprovalStore(mem, () => "/project", () => false)
  await first.add("remove", "/project/untracked.ts", "session")
  assert.equal(first.allows("remove", "/project/untracked.ts"), true)

  const next = new DestructiveApprovalStore(mem, () => "/project", () => false)
  assert.equal(next.allows("remove", "/project/untracked.ts"), false)
})

test("project approval survives store recreation and matches operation and resource", async () => 
{
  const mem = memento()
  const first = new DestructiveApprovalStore(mem, () => "/project", () => false)
  await first.add("remove", "/project/untracked.ts", "project")

  const next = new DestructiveApprovalStore(mem, () => "/project", () => false)
  assert.equal(next.allows("remove", "/project/untracked.ts"), true)
  assert.equal(next.allows("move", "/project/untracked.ts"), false)
  assert.equal(next.allows("remove", "/project/other.ts"), false)
  assert.equal(next.allows("remove", path.join("/project", "untracked.ts")), true)
})

test("project approval does not cross project homes and can be revoked", async () => 
{
  const mem = memento()
  const alpha = new DestructiveApprovalStore(mem, () => "/alpha")
  await alpha.add("delete-recreate", "/alpha/new.ts", "project")
  assert.equal(alpha.allows("delete-recreate", "/alpha/new.ts"), true)

  const beta = new DestructiveApprovalStore(mem, () => "/beta")
  assert.equal(beta.allows("delete-recreate", "/alpha/new.ts"), false)

  assert.equal(await alpha.revokeProject((grant) => grant.operation === "delete-recreate"), 1)
  assert.equal(alpha.allows("delete-recreate", "/alpha/new.ts"), false)
})

test("denial adds no approval and no unrelated operation is authorized", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project", () => false)
  assert.equal(store.allows("remove", "/project/untracked.ts"), false)
  assert.equal(store.allows("move", "/project/untracked.ts"), false)
  assert.equal(store.allows("rename", "/project/untracked.ts"), false)
  assert.equal(store.projectApprovals().length, 0)
})

test("authoritative deletion decisions distinguish first, subsequent, and independent approval reasons", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")

  const first = store.authorizeDeletion("/project/a.ts", { gitRecoverable: true, gitStatus: "recoverable" })
  assert.equal(first.authorized, true)
  assert.equal(first.normalizedIdentity, "a.ts")
  assert.equal(first.previousAutomaticDeletionCount, 0)
  assert.match(first.exactReason, /first deletion/)

  await store.recordSuccessfulAutomaticDeletion("/project/a.ts")
  const subsequent = store.authorizeDeletion("/project/a.ts", { gitRecoverable: true, gitStatus: "recoverable" })
  assert.equal(subsequent.authorized, false)
  assert.equal(subsequent.previousAutomaticDeletionCount, 1)
  assert.equal(
    subsequent.approvalReason,
    "a.ts has already been deleted once automatically. Approval is required for subsequent deletion operations in this session."
  )

  const gitGuard = store.authorizeDeletion("/project/a.ts", {
    gitRecoverable: false,
    gitStatus: "unrecoverable",
    independentReason: "Git cannot currently recover this file"
  })
  assert.equal(gitGuard.authorized, false)
  assert.equal(gitGuard.approvalReason, "a.ts has already been deleted once automatically. Approval is required for subsequent deletion operations in this session.\n(git has no copy of it as it is now)")

  const different = store.authorizeDeletion("/project/b.ts", { gitRecoverable: true, gitStatus: "recoverable" })
  assert.equal(different.authorized, true)
  assert.equal(different.previousAutomaticDeletionCount, 0)
})

test("Git unrecoverability and first-deletion auto-allow produce independent reasons", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")

  const untracked = store.authorizeDeletion("/project/untracked.ts", {
    gitRecoverable: false,
    gitStatus: "unrecoverable",
    independentReason: "Git cannot currently recover this file"
  })
  assert.equal(untracked.authorized, false)
  assert.equal(untracked.automaticDeletion, false)
  assert.equal(untracked.previousAutomaticDeletionCount, 0)
  assert.equal(untracked.approvalReason, "Git cannot currently recover this file")

  await store.recordSuccessfulAutomaticDeletion("/project/untracked.ts")
  const deletedAgain = store.authorizeDeletion("/project/untracked.ts", {
    gitRecoverable: false,
    gitStatus: "unrecoverable",
    independentReason: "Git cannot currently recover this file"
  })
  assert.equal(deletedAgain.authorized, false)
  assert.equal(deletedAgain.automaticDeletion, false)
  assert.equal(deletedAgain.previousAutomaticDeletionCount, 1)
  assert.equal(
    deletedAgain.approvalReason,
    "untracked.ts has already been deleted once automatically. Approval is required for subsequent deletion operations in this session.\n(git has no copy of it as it is now)"
  )
})

test("explicit approval does not become an automatic successful deletion", async () => 
{
  const mem = memento()
  const store = new DestructiveApprovalStore(mem, () => "/project", () => true, () => "conversation-a")
  await store.add("remove", "/project/approved.ts", "session")

  const granted = store.authorizeDeletion("/project/approved.ts", {
    gitRecoverable: true,
    gitStatus: "recoverable"
  })
  assert.equal(granted.authorized, true)
  assert.equal(granted.automaticDeletion, false)
  assert.match(granted.exactReason, /session authorization/)
})
