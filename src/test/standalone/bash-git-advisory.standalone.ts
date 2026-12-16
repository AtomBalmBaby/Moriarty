import * as assert from "node:assert"
import { test } from "node:test"

import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { withTools } from "../../extension/tools/loop"
import type { ToolResult, WorkspaceTools } from "../../extension/tools/workspace"

const ask = (content: string): ChatRequest => ({ model: "test", messages: [{ role: "user", content }] })

const clientWithCalls = (expressions: string[]): InferenceClient => {
  let index = 0
  return {
    id: "bash-git-advisory",
    chat(_request: ChatRequest) {
      return (async function* (): AsyncGenerator<ChatChunk> {
        if (index < expressions.length) {
          const expression = expressions[index++]
          yield {
            content: "",
            toolCalls: [{ id: `call-${index}`, name: "bash", arguments: JSON.stringify({ expression }) }],
            finishReason: "stop"
          }
        }
        else
        {
          yield { content: "Done.", finishReason: "stop" }
        }
      })()
    }
  } as unknown as InferenceClient
}

const tools: WorkspaceTools = {
  tools: [{ name: "bash", description: "Bash", parameters: [], run: async () => ({ output: "git output", summary: "bash · git" }) }],
  orientation: "",
  run: async () => ({ output: "git output", summary: "bash · git" } as ToolResult)
}

const collect = async (stream: AsyncIterable<ChatChunk>): Promise<{ text: string; payload: string }> => {
  let text = ""
  let payload = ""
  for await (const chunk of stream)
  {
    text += chunk.content
  }
  return { text, payload }
}

test("Git through Bash advisory is once per conversation and resets for a new conversation", async () => {
  const consumed = new Map<string, boolean>()
  const options = {
    mode: "native" as const,
    maxSteps: 3,
    conversationId: () => "conversation-a",
    gitBashAdvisoryConsumed: (id: string) => consumed.get(id) === true,
    consumeGitBashAdvisory: (id: string) => { consumed.set(id, true) }
  }
  const firstClient = clientWithCalls(['bash.run("git status")'])
  const firstRequests: ChatRequest[] = []
  const observingClient = {
    ...firstClient,
    chat(request: ChatRequest, inferenceOptions?: unknown) {
      firstRequests.push(structuredClone(request))
      return firstClient.chat(request, inferenceOptions as never)
    }
  } as unknown as InferenceClient
  await collect(withTools(observingClient, tools, options).chat(ask("Check Git.")))
  assert.ok(consumed.get("conversation-a") === true)
  assert.ok(JSON.stringify(firstRequests).includes("Use the git tool, 4head."))

  const resetClient = clientWithCalls(['bash.run("git status")'])
  const resetRequests: ChatRequest[] = []
  const resetObserver = {
    ...resetClient,
    chat(request: ChatRequest, inferenceOptions?: unknown) {
      resetRequests.push(structuredClone(request))
      return resetClient.chat(request, inferenceOptions as never)
    }
  } as unknown as InferenceClient
  await collect(withTools(resetObserver, tools, {
    ...options,
    conversationId: () => "conversation-b"
  }).chat(ask("Check another conversation.")))

  assert.ok(resetRequests.length >= 2)
  assert.ok(JSON.stringify(resetRequests[1]).includes("Use the git tool, 4head."))
})
