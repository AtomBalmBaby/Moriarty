import * as assert from "node:assert"
import { test } from "node:test"

import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { isGitBashCommand, withTools } from "../../extension/tools/loop"
import type { ToolResult, WorkspaceTools } from "../../extension/tools/workspace"

const REFUSAL = "Use the git tool, 4head."
const ask = (content: string): ChatRequest => ({ model: "test", messages: [{ role: "user", content }] })

const clientWithCall = (expression: string): InferenceClient => {
  let sent = false
  return {
    id: "bash-git-refusal",
    chat(request: ChatRequest) {
      return (async function* (): AsyncGenerator<ChatChunk> {
        if (!sent) {
          sent = true
          yield {
            content: "",
            toolCalls: [{ id: "bash-call", name: "bash", arguments: JSON.stringify({ expression }) }],
            finishReason: "stop"
          }
        } else {
          const toolMessage = request.messages.find((message) => message.role === "tool")
          if (toolMessage) {
            assert.strictEqual(toolMessage.content, REFUSAL)
          }
          yield { content: "Done.", finishReason: "stop" }
        }
      })()
    }
  } as unknown as InferenceClient
}

test("Git Bash detector covers valid and malformed expressions", () => {
  assert.strictEqual(isGitBashCommand('bash.run("git status")'), true)
  assert.strictEqual(isGitBashCommand("bash.run(git status)"), true)
  assert.strictEqual(isGitBashCommand("git status"), true)
  assert.strictEqual(isGitBashCommand("echo ok"), false)
})

test("first Bash Git invocation is refused exactly and subsequent invocation proceeds", async () => {
  const consumed = new Map<string, boolean>()
  let executions = 0
  const tools: WorkspaceTools = {
    tools: [{
      name: "bash",
      description: "Bash",
      parameters: [],
      run: async () => {
        executions++
        return { output: "git output", summary: "bash · git", executed: true }
      }
    }],

    orientation: "",
    run: async () => {
      executions++
      return { output: "git output", summary: "bash · git", executed: true } as ToolResult
    }
  }
  const options = {
    mode: "native" as const,
    maxSteps: 3,
    conversationId: () => "conversation-a",
    gitBashFirstRefusalConsumed: (id: string) => consumed.get(id) === true,
    consumeGitBashFirstRefusal: (id: string) => { consumed.set(id, true) }
  }

  await withTools(clientWithCall('bash.run("git status")'), tools, options).chat(ask("Check Git."))
  assert.strictEqual(executions, 0)




})

test("malformed raw Git invocation is refused once and a new conversation resets eligibility", async () => {
  const consumed = new Map<string, boolean>()
  let executions = 0
  const tools: WorkspaceTools = {
    tools: [{ name: "bash", description: "Bash", parameters: [], run: async () => ({ output: "git output", summary: "bash · git", executed: true }) }],
    orientation: "",
    run: async () => { executions++; return { output: "git output", summary: "bash · git", executed: true } }
  }
  const makeOptions = (conversationId: string) => ({
    mode: "native" as const,
    maxSteps: 3,
    conversationId: () => conversationId,
    gitBashFirstRefusalConsumed: (id: string) => consumed.get(id) === true,
    consumeGitBashFirstRefusal: (id: string) => { consumed.set(id, true) }
  })

  await withTools(clientWithCall("bash.run(git status)"), tools, makeOptions("conversation-b")).chat(ask("Raw malformed Git."))
  assert.strictEqual(executions, 0)


  await withTools(clientWithCall('bash.run("git status")'), tools, makeOptions("conversation-c")).chat(ask("New conversation."))
  assert.strictEqual(executions, 0)

})
