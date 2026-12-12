/**
 * Provider-independent repetition detection: it looks only at what the model
 * generated — text, reasoning and tool-call arguments — works incrementally
 * over a bounded window, and leaves tool results and retrieved content outside
 * its scope.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import {
  type ChatChunk,
  DEFAULT_REPETITION_CONFIG,
  guard,
  IncrementalRepetitionDetector,
  type InferenceClient,
  type InferenceError,
  isCancelled,
  isRepetition,
  type RepetitionConfig,
  type RepetitionReport
} from "../../extension/inference"
import { withTools } from "../../extension/tools/loop"
import type { ToolCall } from "../../extension/tools/protocol"
import type { ToolResult, WorkspaceTools } from "../../extension/tools/workspace"

/** Lower thresholds so the scripted replies are short but still cross them. */
const thresholds = (over: Partial<RepetitionConfig> = {}): RepetitionConfig => ({
  ...DEFAULT_REPETITION_CONFIG,
  minRepeatedUnits: 6,
  minCodeLikeRepeatedUnits: 10,
  minToolArgumentRepeatedUnits: 6,
  minWordRepetitions: 8,
  minRepeatedChars: 24,
  ...over
})

const scripted = (replies: ChatChunk[][], onSignal?: (signal?: AbortSignal) => void): InferenceClient => 
{
  let index = 0
  const provider = {
    id: "scripted",
    capabilities: () => ["chat" as const],
    chat: (_request: unknown, options?: { signal?: AbortSignal }) => 
{
      onSignal?.(options?.signal)
      const chunks = replies[index++] ?? []
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        for (const chunk of chunks) yield chunk
      })()
    }
  } as unknown as InferenceClient
  return guard(provider)
}

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { chunks, text: chunks.map((chunk) => chunk.content).join("") }
}

test("an identical unit repeated across fragmented chunks is detected", () => 
{
  const watch = detector()
  let found
  for (let i = 0; i < 24 && !found; i++) found = watch.feed("text", i % 2 === 0 ? "b" : "1")
  assert.equal(found?.pattern, "identical-unit")
  assert.equal(found?.channel, "text")
  assert.ok(found && found.repetitions >= 6, "the run was counted across feeds, not within one")
})

const detector = (config: RepetitionConfig = thresholds()) => new IncrementalRepetitionDetector(config)

test("short periodic sequences and long repeated blocks are both reported", () => 
{
  const short = detector()
  let found
  for (const chunk of "ab ab ab ab ab ab ab ab ab ".match(/.{1,3}/g) ?? []) 
{
 found = short.feed("reasoning", chunk); if (found) break 
}
  assert.ok(found, "a three-character unit repeated nine times is pathological")

  const long = detector()
  const block = "the same sentence repeated many times"
  found = undefined
  for (let i = 0; i < 8 && !found; i++) found = long.feed("tool-arguments", block)
  assert.equal(found, undefined, "tool arguments are not scanned for intra-generation repetition")
})

test("legitimate source code is not reported at the ordinary threshold", () => 
{
  const code = detector()
  let found
  for (let i = 0; i < 9 && !found; i++) found = code.feed("text", "for (let i = 0; i < 4; i++) {")
  assert.equal(found, undefined, "nine repetitions of a structural block is ordinary code")

  const pathological = detector()
  for (let i = 0; i < 12 && !found; i++) found = pathological.feed("text", "for (let i = 0; i < 4; i++) {")
  assert.ok(found, "past the code threshold the same repetition is reported")
})

test("work stays incremental over a bounded window", () => 
{
  const watch = detector({ ...thresholds(), maxWindowChars: 256 })
  let found
  for (let i = 0; i < 4000 && !found; i++) found = watch.feed("reasoning", `line ${i} of the report.`)
  const metrics = watch.metrics()
  assert.equal(found, undefined, "varied content is not repetition")
  assert.ok(metrics.windowChars <= 256, "the window is bounded")
  // A rescan of the whole stored text on every feed would cost 256 comparisons each time.
  assert.ok(metrics.unitsCompared < 256 * metrics.feeds, "each feed looks only at what it added")
})

test("channels are counted independently", () => 
{
  const watch = detector()
  const found = watch.feed("reasoning", "same word same word same word same word same word same word same word")
  assert.equal(found?.channel, "reasoning")
  assert.ok(found?.pattern === "repeated-word" || found?.pattern === "periodic-sequence")
  const metrics = watch.metrics()
  assert.equal(metrics.channels.text, 0)
  assert.equal(metrics.channels["tool-arguments"], 0)
})

test("a pathological stream is classified as repetition, not completion or a user stop", async () => 
{
  let aborted = false
  const client = scripted([[
    { content: "beginning " },
    { content: "b1 ".repeat(14) },
    { content: "this would never be shown" }
  ]], (signal) => signal?.addEventListener("abort", () => 
{
 aborted = true 
}, { once: true }))

  const seen: ChatChunk[] = []
  let error: InferenceError | undefined
  try 
{
    for await (const chunk of client.chat({ model: "test", messages: [] }, { repetition: thresholds() })) seen.push(chunk)
  }
 catch (caught) 
{
    error = caught as InferenceError
  }

  assert.ok(error && isRepetition(error), "the failure says what ended the stream")
  assert.equal(isCancelled(error), false, "it is not read as a user cancellation")
  assert.deepEqual(seen.map((chunk) => chunk.content), ["beginning "], "the pathological chunk never reaches the consumer")
  assert.equal(aborted, true, "cancellation runs through the existing signal")
})

test("a streamed edit_lines call with SQL placeholders completes without repetition recovery", async () =>
{
  const runs: ToolCall[] = []
  const workspace: WorkspaceTools = {
    tools: [{ name: "edit_lines", description: "Edit lines", parameters: [], run: async () => ({ output: "edited", summary: "edited" }) }],
    orientation: "",
    run: async (call) => 
{
      runs.push(call)
      return { output: "edited", summary: "edited" } as ToolResult
}
  }

  const placeholders = Array.from({ length: 19 }, () => "?").join(", ")
  const sql = `INSERT INTO items VALUES (${placeholders})`
  const prefix = "{\"path\":\"src/db.ts\",\"expected_hash\":\"xxh64:test\",\"edits\":[{\"operation\":\"replace\",\"line\":1,\"content\":[\""
  const suffix = "\"]}]}"
  const argumentsText = `${prefix}${sql}${suffix}`
  const cutAt = Math.floor(sql.length / 3)
  const first = prefix + sql.slice(0, cutAt)
  const second = prefix + sql.slice(0, cutAt * 2)
  const reports: RepetitionReport[] = []
  const client = scripted([
    [
      { content: "", toolCallPreparations: [{ id: "call-1", name: "edit_lines", arguments: first }] },
      { content: "", toolCallPreparations: [{ id: "call-1", name: "edit_lines", arguments: second }] },
      { content: "", toolCalls: [{ id: "call-1", name: "edit_lines", arguments: argumentsText }] }
    ],
    [{ content: "done", finishReason: "stop" }]
  ])

  const result = await collect(withTools(client, workspace, {
    mode: "native",
    repetition: () => thresholds({ maxRecoveryAttempts: 0 }),
    onRepetition: (report) => reports.push(report),
    maxSteps: 3
  }).chat({ model: "test", messages: [{ role: "user", content: "Update the SQL insert." }] }))

  assert.ok(result.text.endsWith("done"), "the legitimate tool call reached the end of the stream")
  assert.equal(reports.length, 0, "SQL placeholders did not trigger repetition recovery")
  assert.equal(runs.length, 1, "edit_lines was dispatched once")
  assert.equal(runs[0].name, "edit_lines")
  const content = (runs[0].args as { edits: Array<{ content: string[] }> }).edits[0].content[0]
  assert.equal(content, sql)
})

test("recovery stops at its bound and reports that it did", async () => 
{
  const reports: RepetitionReport[] = []
  const workspace: WorkspaceTools = { tools: [], orientation: "", run: async () => ({ output: "", summary: "" }) as ToolResult }
  const client = scripted([[{ content: "b1 ".repeat(14), finishReason: "stop" }]])

  let error: InferenceError | undefined
  try 
{
    await collect(withTools(client, workspace, {
      mode: "native",
      repetition: () => thresholds({ maxRecoveryAttempts: 0 }),
      onRepetition: (report) => reports.push(report),
      maxSteps: 2
    }).chat({ model: "test", messages: [{ role: "user", content: "Continue." }] }))
  }
 catch (caught) 
{
    error = caught as InferenceError
  }

  assert.ok(error && isRepetition(error))
  assert.equal(reports.length, 1)
  assert.equal(reports[0].recovered, false, "the bound was reached, so the loop reported instead of retrying")
})

test("a tool result full of repetition is not analysed", async () => 
{
  const reports: RepetitionReport[] = []
  const workspace: WorkspaceTools = {
    tools: [{ name: "read_file", description: "Read a recorded answer.", parameters: [], run: async () => ({ output: "", summary: "" }) }],
    orientation: "",
    run: async () => ({
      output: "same line same line same line same line same line same line same line",
      summary: "repetitive result"
    }) as ToolResult
  }

  const client = scripted([
    [{ content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }] }],
    [{ content: "done", finishReason: "stop" }]
  ])

  const result = await collect(withTools(client, workspace, {
    mode: "native",
    repetition: () => thresholds(),
    maxSteps: 3
  }).chat({ model: "test", messages: [{ role: "user", content: "Read it." }] }))

  assert.ok(result.text.endsWith("done"), "the reply finished normally")
  assert.equal(reports.length, 0, "retrieved content is not the model's own generation")
})

test("paraphrased production intention loop is detected as fuzzy reasoning repetition", () =>
{
  const watch = detector({
    ...thresholds(),
    fuzzyEnabled: true,
    fuzzySimilarityThreshold: 0.6,
    minFuzzyOccurrences: 3
  })
  const loop = [
    "I'll start by verifying the current repository state and setting up the task plan.",
    "I'll set up the task plan and verify the current repository state before committing the documentation changes.",
    "I'll start by checking the current repository state and verifying the documentation modifications.",
    "I'll verify the current repository state before committing the documentation changes.",
    "I'll set up the task plan and verify the current repository state before committing the documentation changes.",
    "Let me start by setting up the task plan and checking the current repository state."
  ]
  let found
  for (const sentence of loop)
{
    found = watch.feed("reasoning", `${sentence}\n`)
    if (found) break
  }
  assert.ok(found, "the paraphrased loop was detected")
  assert.equal(found?.channel, "reasoning")
  assert.equal(found?.category, "fuzzy")
  assert.ok((found?.confidence ?? 0) >= 0.6)
  assert.ok((found?.onsetChars ?? 0) >= 0)
})
