import * as assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { GitApprovalStore } from "../../extension/chat/git-approval-store"

test("Git push approvals distinguish one, session and project lifetimes", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "git-approval-store-"))
  const values = new Map<string, unknown>()
  const memento = {
    get<T>(key: string): T | undefined 
{
 return values.get(key) as T | undefined 
},
    async update(key: string, value: unknown): Promise<void> 
{
 values.set(key, value) 
}
  }
  const repository = path.join(directory, "repo")
  fs.mkdirSync(repository)
  const project = path.join(directory, "project")
  const store = new GitApprovalStore(memento, () => project, () => "conversation-a")

  assert.equal(store.allows("push", repository), false)
  let prompts = 0
  if (!store.allows("push", repository)) prompts++
  await store.add("push", repository, "session")
  assert.equal(store.allows("push", repository), true)
  if (!store.allows("push", repository)) prompts++
  assert.equal(prompts, 1, "the second matching push is approved without another prompt")
  await store.add("push", repository, "session")
  assert.equal(store.allows("push", repository), true)
  assert.equal(store.allows("commit", repository), false)
  assert.equal(store.allows("push", path.join(directory, "other")), false)

  const otherConversation = new GitApprovalStore(memento, () => project, () => "conversation-b")
  assert.equal(otherConversation.allows("push", repository), false)

  await store.add("push", repository, "project")
  assert.equal(store.allows("push", repository), true)
  const reloaded = new GitApprovalStore(memento, () => project, () => "conversation-a")
  assert.equal(reloaded.allows("push", repository), true)
  fs.rmSync(directory, { recursive: true, force: true })
})

test("session grants survive conversation reopening but not conversation switching", async () => 
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "git-approval-session-"))
  const values = new Map<string, unknown>()
  const memento = {
    get<T>(key: string): T | undefined 
{
 return values.get(key) as T | undefined 
},
    async update(key: string, value: unknown): Promise<void> 
{
 values.set(key, value) 
}
  }
  const repository = path.join(directory, "outer", "nested")
  fs.mkdirSync(repository, { recursive: true })
  const project = path.join(directory, "project")

  const first = new GitApprovalStore(memento, () => project, () => "conversation-open")
  await first.add("push", repository, "session")

  const reopened = new GitApprovalStore(memento, () => project, () => "conversation-open")
  assert.equal(reopened.allows("push", repository), true)

  const switched = new GitApprovalStore(memento, () => project, () => "conversation-other")
  assert.equal(switched.allows("push", repository), false)
  fs.rmSync(directory, { recursive: true, force: true })
})

test("narrow approval buttons wrap and keep full labels readable", () => 
{
  const cssPath = path.resolve(process.cwd(), "src/webview/styles/tool-steps.module.css")
  const css = fs.readFileSync(cssPath, "utf8")
  assert.match(css, /\.actions\s*\{[^}]*flex-wrap:\s*wrap/)
  assert.match(css, /\.run,[\s\S]*\.skip\s*\{[^}]*white-space:\s*nowrap/)
})
