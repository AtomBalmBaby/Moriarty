import assert from "assert"
import Module from "module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { Conversation } from "../../common/types"
import type { ConversationHistory as ConversationHistoryType } from "../../extension/chat/conversation-history"

const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: () => undefined }),
    onDidChangeConfiguration: () => ({ dispose() 
{} })
  },
  window: { createOutputChannel: () => ({ appendLine() 
{}, append() 
{}, show() 
{}, dispose() 
{} }) },
  EventEmitter: class 
{
    event = () => ({ dispose() 
{} })
    fire() 
{}
    dispose() 
{}
  }
}

type ModuleLoader = { _load: (request: string, ...rest: unknown[]) => unknown }
const loader = Module as unknown as ModuleLoader
const originalLoad = loader._load
loader._load = function (request: string, ...rest: unknown[]) 
{
  return request === "vscode" ? vscodeStub : originalLoad.call(this, request, ...rest)
}
// Required after the vscode stub is installed, so it cannot be a hoisted import.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ConversationHistory } = require("../../extension/chat/conversation-history") as {
  ConversationHistory: typeof ConversationHistoryType
}

loader._load = originalLoad

const message = (role: "user" | "assistant", content: string) => ({ role, content }) as never

const conversation = (id: string, title: string, messages = [message("user", `${title} question`), message("assistant", "answer")]): Conversation =>
  ({ id, title, messages }) as Conversation

const harness = (stored: Record<string, Conversation>, activeId: string, titleReply = "Locate run_command", activity: { text: string; steps: unknown[] } = { text: "", steps: [] }) => 
{
  const state = new Map<string, unknown>([
    ["moriarty.conversations", stored],
    ["moriarty.active-conversation", stored[activeId]]
  ])
  const emitted: Array<{ name: string; payload: unknown }> = []
  const prompts: string[] = []
  const context = {
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => 
{
        state.set(key, value)
      }
    }
  }
  const handlers: Record<string, (payload: unknown) => unknown> = {}
  const bridge = {
    handleAll(table: Record<string, (payload: unknown) => unknown>) {
      Object.assign(handlers, table)
      return this
    },
    emit: (name: string, payload: unknown) => emitted.push({ name, payload })
  }
  const chat = {
    replying: false,
    replyActivity: () => activity,
    discardReply() 
{},
    generateSimpleCompletion: async (prompt: string) => 
{
      prompts.push(prompt)
      return titleReply
    }
  }
  const history = new ConversationHistory(context as never, bridge as never, chat as never)
  const saved = () => state.get("moriarty.conversations") as Record<string, Conversation>
  const active = () => state.get("moriarty.active-conversation") as Conversation
  return { history, saved, active, emitted, prompts, dispatch: (name: string, payload: unknown) => handlers[name]?.(payload) }
}

test("a late save for a non-active conversation writes its own record and leaves the active one alone", async () => 
{
  const b = conversation("conv-b", "Conversation B")
  const { history, saved, active } = harness({ "conv-a": conversation("conv-a", "Draft A"), "conv-b": b }, "conv-b")
  await history.saveConversation(conversation("conv-a", "Draft A", [message("user", "where is run_command defined?"), message("assistant", "in workspace.ts")]))
  assert.equal(saved()["conv-a"].title, "Locate run_command")
  assert.equal(saved()["conv-a"].messages.length, 2)
  assert.equal(saved()["conv-b"].messages.length, b.messages.length, "conversation B keeps its own messages")
  assert.equal(saved()["conv-b"].title, "Conversation B")
  assert.equal(active().id, "conv-b", "a save for another conversation does not change the active one")
  assert.equal(active().messages[0].content, "Conversation B question")
})

test("the title model receives the saved conversation's first exchange and its title lands on that conversation", async () => 
{
  const { history, saved, prompts } = harness({ "conv-a": conversation("conv-a", "Draft A") }, "conv-a")
  await history.saveConversation(conversation("conv-a", "Draft A", [message("user", "where is run_command defined?"), message("assistant", "in workspace.ts")]))
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Message 1: "where is run_command defined\?"/)
  assert.match(prompts[0], /Message 2: "in workspace.ts"/)
  assert.equal(saved()["conv-a"].title, "Locate run_command")
})

test("a pinned title is kept and the model is not asked again", async () => 
{
  const pinned = { ...conversation("conv-a", "Pinned by user"), pinnedTitle: true }
  const { history, saved, prompts } = harness({ "conv-a": pinned }, "conv-a")
  await history.saveConversation(conversation("conv-a", "x", [message("user", "q"), message("assistant", "a")]))
  assert.equal(prompts.length, 0)
  assert.equal(saved()["conv-a"].title, "Pinned by user")
})

test("saving the active conversation refreshes the active record and emits it", async () => 
{
  const { history, saved, active, emitted } = harness({ "conv-a": conversation("conv-a", "Draft A") }, "conv-a")
  await history.saveConversation(conversation("conv-a", "Draft A", [message("user", "q"), message("assistant", "a")]))
  assert.equal(active().title, "Locate run_command")
  assert.equal(active().messages.length, 2)
  assert.equal(saved()["conv-a"].messages.length, 2)
  assert.ok(emitted.some((event) => (event.payload as Conversation)?.id === "conv-a"))
})

test("startup with no active conversation emits no active record and clears stale state", () => 
{
  const { history, emitted, active } = harness({ "conv-a": conversation("conv-a", "Draft A") }, "conv-a")
  history.resetConversation()
  assert.equal(active(), undefined)
  assert.ok(emitted.some((event) =>
    event.name === "moriarty.set-active-conversation" && event.payload === undefined
  ))
})

test("startup restoration emits the stored active conversation once", () => 
{
  const stored = conversation("conv-a", "Restored")
  const { history, active, emitted } = harness({ "conv-a": stored }, "conv-a")
  history.getActiveConversation()
  assert.equal(active()?.id, "conv-a")
  assert.equal(
    emitted.filter((event) =>
      event.name === "moriarty.set-active-conversation" &&
      (event.payload as Conversation)?.id === "conv-a"
    ).length,
    1
  )
})

test("large conversation history migrates to global storage and leaves globalState empty", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-conversations-"))
  const stored = conversation("conv-disk", "Disk")
  const state = new Map<string, unknown>([
    ["moriarty.conversations", { "conv-disk": stored }],
    ["moriarty.active-conversation", stored]
  ])
  const context = {
    globalStorageUri: { fsPath: root },
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => 
{
        state.set(key, value)
      }
    }
  }
  const bridge = { handleAll() 
{
 return this 
}, emit() 
{} }
  const chat = {
    replying: false,
    discardReply() 
{},
    generateSimpleCompletion: async () => "Updated conversation",
    hydrateConversationChanges: (value: Conversation | undefined) => value
  }
  const history = new ConversationHistory(context as never, bridge as never, chat as never)

  assert.equal(history.getConversations()?.["conv-disk"].id, "conv-disk")
  assert.equal(fs.existsSync(path.join(root, "conversations.json")), true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(state.get("moriarty.conversations"), undefined)

  await history.saveConversation(conversation("conv-disk", "Updated", [
    message("user", "q"),
    message("assistant", "a")
  ]))
  const disk = JSON.parse(fs.readFileSync(path.join(root, "conversations.json"), "utf8")) as Record<string, Conversation>
  assert.equal(disk["conv-disk"].messages.length, 2)
  fs.rmSync(root, { recursive: true, force: true })
})

test("a reload persists the reply being written's activity and asks no model for a title", async () => {
  const stored: Record<string, Conversation> = {
    "conv-a": { id: "conv-a", title: "Draft A", messages: [message("user", "question")] }
  }
  const step = { id: "s1", name: "run_command", summary: "running a command", status: "running" }
  const { history, saved, prompts } = harness(stored, "conv-a", "Locate run_command", { text: "streamed so far", steps: [step] })
  await history.persistBeforeReload()
  const messages = saved()["conv-a"].messages
  assert.equal(messages.length, 2, "the reply being written is kept with the conversation")
  assert.equal(messages[1].role, "assistant")
  assert.equal(messages[1].content, "streamed so far")
  assert.equal(messages[1].toolSteps?.length, 1, "the tool steps gathered so far are kept with it")
  assert.equal(messages[1].meta?.stopped, true, "the unfinished reply is marked as cut short")
  assert.equal(prompts.length, 0, "the reload save initiates no inference request")
  assert.equal(saved()["conv-a"].messages[0].role, "user", "no artificial user turn is created")
})

test("settleSaves waits for a save dispatched through the established handler", async () => {
  const { history, saved, dispatch } = harness({ "conv-a": conversation("conv-a", "Draft A") }, "conv-a")
  dispatch("moriarty.save-conversation", conversation("conv-a", "Draft A", [message("user", "q"), message("assistant", "a")]))
  await history.settleSaves()
  assert.equal(saved()["conv-a"].messages[0].content, "q", "the dispatched save completed before the reload began")
  assert.equal(saved()["conv-a"].title, "Locate run_command", "the dispatched save's title landed")
})
