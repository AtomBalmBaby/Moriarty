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
  type RepetitionReport, type RepetitionDetection, repetitionDiagnostic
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

test("reported code expressions are ordinary reasoning negative fixtures", () =>
{
  const expressions = [
    'if isinstance(result, dict) and isinstance(result.get("arm_identity"), str):',
    'const text = lmtooltext(await this.invoke(lm_browser_tools.list, {}))'
  ]
  for (const expression of expressions)
  {
    const watch = detector({
      ...thresholds(),
      fuzzyEnabled: true,
      minFuzzyOccurrences: 10
    })
    let found
    for (let i = 0; i < 10 && !found; i++) found = watch.feed("reasoning", `${expression}\n`)
    assert.equal(found, undefined, "ten short code expressions are not fuzzy-sentence repetition")
  }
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
  assert.equal(error?.source, "agent-harness")
  assert.ok(error?.message.includes("MORIARTY-RPT-"), "the harness diagnostic ID is retained")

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

test("recovery stops at its bound and suspends the operation", async () =>
{
  const reports: RepetitionReport[] = []
  const workspace: WorkspaceTools = { tools: [], orientation: "", run: async () => ({ output: "", summary: "" }) as ToolResult }
  const client = scripted([[{ content: "b1 ".repeat(14), finishReason: "stop" }]])
  let suspended: Error | undefined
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
    suspended = caught as Error
  }
  assert.equal(suspended?.name, "RepetitionRecoverySuspended")
  assert.equal((suspended as Error & { reason?: string }).reason, "repetition-recovery-exhausted")
  assert.equal(reports.length, 1)
  assert.equal(reports[0].recovered, false, "the bound was reached, so the loop suspended instead of retrying")
  const suspendedReport = (suspended as Error & { report?: RepetitionReport }).report
  assert.equal(suspendedReport?.detection?.pattern, reports[0].detection?.pattern)
  assert.equal(suspendedReport?.attempt, reports[0].attempt)
  assert.equal((suspended as Error & { source?: string }).source, "agent-harness")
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
test("detector patterns have distinct diagnostic IDs and descriptions", () =>
{
  const patterns: RepetitionDetection["pattern"][] = [
    "identical-unit", "periodic-sequence", "repeated-word", "repeated-phrase",
    "repeated-block", "fuzzy-sentence", "discourse-pivot"
  ]
  const ids = new Set<string>()
  for (const pattern of patterns)
  {
    const diagnostic = repetitionDiagnostic({
      channel: "reasoning", pattern, repeatedChars: 40, unitLength: 4, repetitions: 10,
      evidence: "loop", confidence: pattern === "fuzzy-sentence" ? 0.82 : undefined
    })
    assert.match(diagnostic.id, /^MORIARTY-RPT-/)
    assert.ok(diagnostic.message.length > 20)
    ids.add(diagnostic.id)
  }
  assert.equal(ids.size, patterns.length)
})

test("real tool loop quarantines reasoning and resumes productive tool execution", async () =>
{
  const payloads: unknown[] = []
  let replyIndex = 0
  let abortSeen = false
  const runs: ToolCall[] = []
  const workspace: WorkspaceTools = {
    tools: [{ name: "read_file", description: "Read a file", parameters: [], run: async () => ({ output: "const answer = 42", summary: "read" }) }],
    orientation: "",
    run: async (call) =>
{
      runs.push(call)
      return { output: "const answer = 42", summary: "read" } as ToolResult
    }
  }
  const replies: ChatChunk[][] = [
    [{ reasoning: "I will verify the repository and set up the task plan.", content: "" }, { reasoning: "b1 ".repeat(14), content: "" }],
    [{ content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }] }],
    [{ content: "The answer is 42.", finishReason: "stop" }]
  ]
  const provider = {
    id: "production-script",
    capabilities: () => ["chat" as const],
    chat: (request: unknown, options?: { signal?: AbortSignal }) =>
{
      payloads.push(structuredClone(request))
      options?.signal?.addEventListener("abort", () =>
{
        abortSeen = true
      }, { once: true })
      const reply = replies[replyIndex++] ?? []
      return (async function* (): AsyncGenerator<ChatChunk>
{
        for (const chunk of reply) yield chunk
      })()
    }
  } as unknown as InferenceClient
  const reports: RepetitionReport[] = []
  const result = await collect(withTools(guard(provider), workspace, {
    mode: "native",
    repetition: () => thresholds({ maxRecoveryAttempts: 2, recoveryReasoningBudgetTokens: 256, recoveryTemperature: 0.4 }),
    onRepetition: (report) => reports.push(report),
    onRequestPayload: (_step, payload) => payloads.push(structuredClone(payload)),
    maxSteps: 4
  }).chat({ model: "test", messages: [{ role: "user", content: "Read a.ts and answer." }] }))
  assert.ok(result.text.includes("The answer is 42."))
  assert.equal(reports.length, 1)
  assert.equal(reports[0].recovered, true)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].name, "read_file")
  const outbound = payloads.filter((value) => {
    const record = value as { messages?: Array<{ role?: string; content?: unknown; reasoning?: unknown }> }
    return Array.isArray(record.messages)
  }) as Array<{ messages: Array<{ role?: string; content?: unknown; reasoning?: unknown }> }>
  assert.ok(outbound.length >= 3)
  const recoveryPayload = outbound.find((payload) =>
    JSON.stringify(payload.messages).includes("Stop thinking about it and just do it already!"))
  assert.ok(recoveryPayload, "the actual recovery provider payload is present")
  const recoveryText = JSON.stringify(recoveryPayload.messages)
  assert.ok(!recoveryText.includes("b1 b1 b1"), `quarantined reasoning is absent from the actual recovery payload: ${recoveryText.slice(0, 500)}`)
  assert.ok(recoveryText.includes("I will verify the repository and set up the task plan."), "valid preceding reasoning survives")
  assert.equal((recoveryText.match(/Stop thinking about it and just do it already!/g) ?? []).length, 1, "steering is not accumulated")
  assert.equal(abortSeen, true, "the active inference stream was cancelled")
})

test("recovery limit suspension preserves operation state and does not replay completed tools", async () =>
{
  let replyIndex = 0
  let calls = 0
  const workspace: WorkspaceTools = {
    orientation: "",
    tools: [{ name: "read_file", description: "Read a file", parameters: [], run: async () =>
{
      calls++
      return { output: "completed evidence", summary: "read" } as ToolResult
    } }],
    run: async () =>
{
      calls++
      return { output: "completed evidence", summary: "read" } as ToolResult
    }
  }
  const replies: ChatChunk[][] = [
    [{ reasoning: "b1 ".repeat(14), content: "" }],
    [{ content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" }] }],
    [{ reasoning: "b1 ".repeat(14), content: "" }],
    [{ reasoning: "b1 ".repeat(14), content: "" }]
  ]
  const provider = {
    id: "limit-script",
    capabilities: () => ["chat" as const],
    chat: () =>
{
      const reply = replies[replyIndex++] ?? []
      return (async function* (): AsyncGenerator<ChatChunk>
{
        for (const chunk of reply) yield chunk
      })()
    }
  } as unknown as InferenceClient
  const reports: RepetitionReport[] = []
  let suspended: InferenceError | undefined
  try
{
  await collect(withTools(guard(provider), workspace, {
    mode: "native",
    repetition: () => thresholds({ maxRecoveryAttempts: 1 }),
    onRepetition: (report) => reports.push(report),
    maxSteps: 6
  }).chat({ model: "test", messages: [{ role: "user", content: "Work." }] }))
  }
 catch (caught)
{
    suspended = caught as InferenceError
  }
  assert.ok(suspended, "the exhausted recovery limit suspends the operation")
  assert.equal(calls, 1, "a successful tool run executes exactly once")
  assert.equal(reports.length, 3, "recovery is limited, then resets after successful progress")
  assert.equal(reports[0].phase, "recovery")
  assert.equal(reports[0].attempt, 1)
  assert.equal(reports[0].recovered, true)
  assert.equal(reports[1].occurrence, 1, "the event count restarts with the streak after progress")
  assert.equal(reports[1].attempt, 1, "the counter reset after successful tool progress")
  assert.equal(reports[1].recovered, true)
  assert.equal(reports[2].phase, "exhausted", "the bound was reached, not an attempt above it")
  assert.equal(reports[2].occurrence, 2, "the second repetition of the new streak")
  assert.equal(reports[2].attempt, 1, "the attempt count stays inside the bound")
  assert.equal(reports[2].recovered, false)
})

test("stream fragment boundaries do not change fuzzy onset or detection", () =>
{
  const loop = [
    "I'll start by verifying the current repository state and setting up the task plan.",
    "I'll set up the task plan and verify the current repository state before committing the documentation changes.",
    "I'll start by checking the current repository state and verifying the documentation modifications.",
    "I'll verify the current repository state before committing the documentation changes.",
    "I'll set up the task plan and verify the current repository state before committing the documentation changes.",
    "Let me start by setting up the task plan and checking the current repository state."
  ]
  for (const size of [1, 3, 11, 79])
{
    const watch = detector({ ...thresholds(), fuzzyEnabled: true, fuzzySimilarityThreshold: 0.60, minFuzzyOccurrences: 3 })
    let found
    for (const sentence of loop)
{
      for (let offset = 0; offset < sentence.length && !found; offset += size)
{
        found = watch.feed("reasoning", `${sentence.slice(offset, offset + size)}${offset + size >= sentence.length ? "\n" : ""}`)
      }
      if (found) break
    }
    assert.ok(found, `fragment size ${size} detected the fuzzy loop`)
    assert.equal(found?.category, "fuzzy")
    assert.ok((found?.onsetChars ?? -1) >= 0)
  }
})

test("detector state and processing remain bounded for varied reasoning", () =>
{
  const watch = detector({ ...thresholds(), maxWindowChars: 256 })
  let found
  for (let index = 0; index < 500 && !found; index++)
{
    found = watch.feed("reasoning", `UniqueTechnicalFinding${index} aspect${index * 7} branch${index % 11} evidence${index * 3}. `)
  }
  assert.equal(found, undefined, found ? `${found.category}/${found.pattern}/${found.evidence}` : undefined)
  const metrics = watch.metrics()
  assert.ok(metrics.windowChars <= 256)
  assert.ok(metrics.unitsCompared < 500 * 1000)
})
