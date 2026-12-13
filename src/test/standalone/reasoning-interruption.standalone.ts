import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { buildReasoningInterruptionContinuationRequest } from "../../extension/chat/generation"
import {
  CooperativeReasoningMonitor,
  DEFAULT_REASONING_INTERRUPTION_CONFIG,
  DEFAULT_REASONING_INTERRUPTION_PROMPT,
  findNaturalReasoningBoundary,
  parseReasoningInterruptionConfig
} from "../../extension/chat/reasoning-interruption"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { buildStreamingRequest } from "../../extension/inference/adapters/fluency"
import { withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

test("the feature is disabled by default and its prompt is safe task commentary", () => 
{
  assert.equal(DEFAULT_REASONING_INTERRUPTION_CONFIG.uninterruptedSeconds, 0)
  assert.match(DEFAULT_REASONING_INTERRUPTION_PROMPT, /in-progress status/i)
  assert.doesNotMatch(DEFAULT_REASONING_INTERRUPTION_PROMPT, /task complete|finished|ask the user|change/i)
})

test("project config parsing accepts seconds and a bounded prompt", () => 
{
  const reading = parseReasoningInterruptionConfig({
    state: "effective",
    reading: {
      path: "/project/.moriarty/config.json",
      source: "config.json",
      document: {
        reasoningInterruption: {
          uninterruptedSeconds: 45,
          prompt: "Share a short progress update and keep working."
        }
      }
    }
  })
  assert.deepEqual(reading.config, {
    uninterruptedSeconds: 45,
    prompt: "Share a short progress update and keep working."
  })
  assert.equal(reading.problem, undefined)
})

test("invalid project config values fail closed to the disabled default", () => 
{
  const reading = parseReasoningInterruptionConfig({
    state: "effective",
    reading: {
      path: "/project/.moriarty/config.json",
      source: "config.json",
      document: {
        reasoningInterruption: {
          uninterruptedSeconds: -1,
          prompt: ""
        }
      }
    }
  })
  assert.equal(reading.config.uninterruptedSeconds, 0)
  assert.equal(reading.config.prompt, DEFAULT_REASONING_INTERRUPTION_PROMPT)
  assert.match(reading.problem?.reason ?? "", /uninterruptedSeconds/)
  assert.match(reading.problem?.reason ?? "", /prompt/)
})

test("paragraph and completed-sentence boundaries are identified; partial sentences wait", () => 
{
  assert.deepEqual(findNaturalReasoningBoundary("I found a lead.\n\nNext"), {
    index: 17,
    kind: "paragraph"
  })
  assert.deepEqual(findNaturalReasoningBoundary("I found a lead. Next"), {
    index: 16,
    kind: "sentence"
  })
  assert.equal(findNaturalReasoningBoundary("I am still compar"), undefined)
})

test("setting interval to zero cancels a pending interruption without dispatch", () => 
{
  let now = 1000
  const monitor = new CooperativeReasoningMonitor(
    { uninterruptedSeconds: 1, prompt: "Progress update." },
    () => now
  )
  monitor.recordPrefill(100, 100, 80, 250)
  assert.equal(monitor.observeReasoning("I am considering the next step.\n\n").kind, "none")
  now = 2100
  assert.equal(monitor.updateConfig({ uninterruptedSeconds: 0, prompt: "Changed." }).kind, "cancelled")
  assert.equal(monitor.metrics().dispatched, false)
  assert.equal(monitor.metrics().cancelled, true)
})

test("a dispatched interruption records timing, prompt reuse, continuation prefill and outputs", () => 
{
  let now = 5000
  const monitor = new CooperativeReasoningMonitor(
    { uninterruptedSeconds: 1, prompt: "Progress update." },
    () => now
  )
  monitor.recordPrefill(1000, 1200, 900, 400)
  monitor.observeReasoning("I am checking one detail.")
  now = 6200
  monitor.observeReasoning(" The evidence is consistent.")
  now = 6400
  const decision = monitor.observeReasoning("I can continue from this point.\n\n")
  assert.equal(decision.kind, "dispatch")
  if (decision.kind !== "dispatch") throw new Error("expected dispatch")
  assert.equal(decision.metrics.reasoningDurationMs, 1400)
  assert.equal(decision.metrics.naturalBoundaryWaitMs, 200)
  assert.equal(decision.metrics.promptTokensBefore, 1200)
  assert.equal(decision.metrics.cachedPromptTokensBefore, 900)
  assert.equal(decision.metrics.newlyProcessedPromptTokensBefore, 300)

  monitor.beginContinuation()
  monitor.recordPrefill(1200, 1240, 1100, 550)
  monitor.recordContinuationReasoning("I will resume the implementation.")
  monitor.recordContinuationContent("Progress update: I am continuing.")
  const finalMetrics = monitor.metrics()
  assert.equal(finalMetrics.promptTokensAfter, 1240)
  assert.equal(finalMetrics.cachedPromptTokensAfter, 1100)
  assert.equal(finalMetrics.newlyProcessedPromptTokensAfter, 140)
  assert.equal(finalMetrics.additionalPrefillMs, 550)
  assert.equal(finalMetrics.reasoningResumesCoherently, true)
  assert.equal(finalMetrics.commentaryProduced, true)
})

test("prefill and tool-call/response activity never dispatch a reasoning interruption", () => 
{
  let now = 0
  const monitor = new CooperativeReasoningMonitor(
    { uninterruptedSeconds: 1, prompt: "Progress update." },
    () => now
  )
  monitor.recordPrefill(50, 100, 75, 100)
  now = 2000
  monitor.protectToolOrResponse()
  assert.equal(monitor.observeReasoning("A sentence.").kind, "cancelled")
  assert.equal(monitor.metrics().dispatched, false)
})


test("a mocked stream is resent with accumulated reasoning and the configurable prompt", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-reasoning-interruption-"))
  fs.writeFileSync(path.join(root, "keep.txt"), "keep\n")
  const requests: ChatRequest[] = []
  const metrics: Array<{ dispatched: boolean; promptTokensAfter?: number }> = []
  let calls = 0
  const client = {
    id: "mock",
    chat(request: ChatRequest) 
{
      requests.push(structuredClone(request))
      calls++
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (calls === 1) 
{
          yield {
            content: "",
            promptProgress: { total: 1200, cache: 900, processed: 1200, timeMs: 400 }
          }
          yield { content: "", reasoning: "I have enough context. \n\n" }
          await new Promise((resolve) => setTimeout(resolve, 3))
          yield { content: "", reasoning: "This is the next completed sentence. " }
        }
 else 
{
          yield {
            content: "",
            promptProgress: { total: 1240, cache: 1100, processed: 1240, timeMs: 550 }
          }
          yield { content: "", reasoning: "Continuing from the same intent." }
          yield { content: "Progress update: continuing the original task.", finishReason: "stop" }
        }
      })()
    }
  } as unknown as InferenceClient

  let text = ""
  for await (const chunk of withTools(client, workspaceTools(root), {
    mode: "text",
    maxSteps: 2,
    reasoningInterruption: () => ({
      uninterruptedSeconds: 0.001,
      prompt: "Briefly state progress, then continue unchanged."
    }),
    onReasoningInterruption: (metric) => metrics.push({
      dispatched: metric.dispatched,
      promptTokensAfter: metric.promptTokensAfter
    })
  }).chat({
    model: "mock",
    messages: [{ role: "user", content: "Preserve the task." }]
  })) 
{
    text += chunk.content
  }

  assert.equal(calls, 2)
  assert.match(text, /Progress update/)
  assert.equal(requests[1].messages.some((message) => message.role === "assistant"), true)
  assert.equal(
    requests[1].messages.some((message) =>
      String(message.content ?? "").includes("Briefly state progress")
    ),
    true
  )
  assert.equal(metrics.length >= 1, true)
  assert.equal(metrics[0].dispatched, true)
  assert.equal(requests[0].strataPrefix, undefined)
  assert.deepEqual(requests[1].strataPrefix, { messages: requests[0].messages.length })
  const reasoning = requests[1].messages.find((message) =>
    message.role === "assistant" &&
    typeof message.reasoning_content === "string"
  )
  assert.match(String(reasoning?.reasoning_content ?? ""), /I have enough context/)
  assert.match(String(reasoning?.reasoning_content ?? ""), /This is the next completed sentence/)
})

test("direct reasoning continuation pins the original outgoing message boundary", () => 
{
  const strata = {
    id: "strata",
    label: "Strata",
    provider: "openai-compatible",
    type: "chat",
    modelName: "mock",
    apiPort: 8081
  } as never
  const original: ChatRequest = {
    model: "mock",
    messages: [{ role: "user", content: "Preserve this task." }]
  }
  const continuation = buildReasoningInterruptionContinuationRequest(
    original,
    strata,
    "Accumulated reasoning.",
    "Share a brief progress update."
  )

  assert.deepEqual(continuation.strataPrefix, { messages: 2 })
  assert.deepEqual(continuation.messages.at(-2), {
    role: "assistant",
    content: "",
    reasoning: "Accumulated reasoning.",
    reasoning_content: "Accumulated reasoning."
  })
  assert.deepEqual(continuation.messages.at(-1), {
    role: "user",
    content: "Share a brief progress update."
  })

  const body = buildStreamingRequest(strata, continuation.messages, continuation) as unknown as {
    strata_prefix?: { messages: number }
  }
  assert.deepEqual(body.strata_prefix, { messages: 2 })
})

test("strata_prefix is not serialized for unrelated OpenAI-compatible providers", () => 
{
  const generic = {
    id: "generic",
    label: "Generic",
    provider: "openai-compatible",
    type: "chat",
    modelName: "mock",
    apiHostname: "other.example",
    apiPort: 8080
  } as never
  const request: ChatRequest = {
    model: "mock",
    messages: [{ role: "user", content: "No Strata prefix." }],
    strataPrefix: { messages: 1 }
  }
  const body = buildStreamingRequest(generic, request.messages, request) as unknown as {
    strata_prefix?: unknown
  }
  assert.equal("strata_prefix" in body, false)
})
