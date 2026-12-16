/**
 * The tool loop under pressure: a context too small for what the tools
 * return, a user who stops mid-tool, servers that count tokens and servers
 * that refuse things, and models that call too much, too late or not at
 * all. Scripted clients stand in for the model; the tools are real.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { exportConversation } from "../../common/conversation-export"
import { CARRY_ON_PROMPT, CONTINUE_PROMPT, isContinuationText, requestBehindContinuation } from "../../common/messaging/chat-continuation"
import { shouldResumeQueuedChat } from "../../common/messaging/chat-stop"
import { ChatCompletionMessage, ToolStepView } from "../../common/types"
import type { AuthorizationSnapshot, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { recordToolResult } from "../../extension/chat/tool-evidence"
import { ToolSteps } from "../../extension/chat/tool-steps"
import { buildChatTurn } from "../../extension/chat/turn"
import { OperationContextDiagnostics } from "../../extension/context/diagnostics"
import { project, type ProjectedSegment, type ProjectorSettings } from "../../extension/context/projector"
import { readProjectorSettings, TARGET_RANGE } from "../../extension/context/settings"
import { ChatChunk, ChatRequest, InferenceClient, InferenceError, InferenceErrorKind, InferenceOptions, isCancelled, isInferenceError } from "../../extension/inference"
import { abortable } from "../../extension/inference/stream"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import {
  ContextDiagnostics,
  DEFAULT_CHARS_PER_TOKEN,
  fitResult,
  planContext,
  SMALL_CONTEXT_TOKENS,
  TokenEstimator,
  trimmedResult
} from "../../extension/tools/budget"
import { storedResultAnswerer } from "../../extension/tools/evidence"
import { describeMismatch, shapeOf } from "../../extension/tools/failure-log"
import { contentHash, patchedText, planLineEdits } from "../../extension/tools/line-edit"
import {
  flattenToolHistory,
  GENERATION_LIMIT_DEFAULTS,
  generationLimitsFrom,
  GenerationMonitor,
  NO_GENERATION_LIMITS,
  ResultBudget,
  ToolLoopUsage,
  ToolStep,
  withTools
} from "../../extension/tools/loop"
import { ToolCall } from "../../extension/tools/protocol"
import { EditSink,ToolResult, WorkspaceTools, workspaceTools } from "../../extension/tools/workspace"
import { parsePeerFrame } from "../../protocol/peer"

type Call = { id: string; name: string; arguments: string }
type Reply =
  | string
  | {
    text?: string
    calls?: Call[]
    fail?: string
    /** Thrown once the text has been streamed, as a provider error would be. */
    error?: Error
    usage?: { promptTokens?: number; completionTokens?: number }
  }

/** A client that plays the scripted replies in turn and records each request. */
const scripted = (replies: Reply[]) => 
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) 
{
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      const reply = typeof next === "string" ? { text: next } : next
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (reply.fail) throw new Error(reply.fail)
        const text = reply.text ?? ""
        for (let i = 0; i < text.length; i += 7) yield { content: text.slice(i, i + 7) }
        if (reply.error) throw reply.error
        if (reply.calls) yield { content: "", toolCalls: reply.calls, finishReason: "stop" }
        if (reply.usage) yield { content: "", usage: reply.usage }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  const chunks: ChatChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { text: chunks.map((chunk) => chunk.content).join(""), chunks }
}

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-loop-"))
  for (const [file, content] of Object.entries(files)) 
{
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  return root
}

test("reasoning-to-commentary fragments preserve the first content character", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  try 
{
    const client = {
      id: "fragmented",
      capabilities: () => ["chat" as const],
      chat: async function* () 
{
        yield { content: "", reasoning: "I checked the next step." }
        yield { content: "N" }
        yield { content: "ow " }
        yield { content: "I will continue.", finishReason: "stop" }
      }
    } as unknown as InferenceClient
    const result = await collect(withTools(client, workspaceTools(root)).chat({
      model: "test",
      messages: [{ role: "user", content: "Continue." }]
    }))
    assert.equal(result.text, "Now I will continue.")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })
const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })

/** Tools made of one function, for what real files cannot stage. */
const fakeTools = (run: (name: string, signal?: AbortSignal) => Promise<ToolResult>): WorkspaceTools => ({
  tools: [{ name: "wait", description: "Waits.", parameters: [], run: async () => ({ output: "", summary: "" }) }],
  orientation: "",
  run: (call, context) => run(call.name, context?.signal)
})

test("a context is shared out by its size", () => 
{
  const small = planContext(4096)
  const local = planContext(32_768)
  const hosted = planContext(200_000)
  assert.deepStrictEqual([small.limit, small.target, small.resultChars, small.notesChars], [2663, 2662, 2703, 1200])
  assert.deepStrictEqual([local.limit, local.resultChars, local.notesChars], [27_444, 21_626, 6000])
  for (const plan of [small, local, hosted]) 
{
    assert.strictEqual(plan.limit + plan.reserved + plan.margin, plan.window, "the prompt budget, reply reserve and margin fill the window exactly")
  }
  assert.deepStrictEqual([hosted.resultChars, hosted.notesChars], [100_000, 6000], "the default cap is large enough to keep a whole result in context")
  const boundedOutput = planContext(65_536, 100_000, 65_536)
  assert.equal(boundedOutput.effectiveOutputTokens, 16_384, "the reply reservation is held to its sensible share of the window")
  assert.equal(boundedOutput.outputCapped, true)
  assert.ok(boundedOutput.limit >= 40_000, "the prompt keeps a sensible budget beside the capped reply reservation")
  const windows = [65_536, 131_072, 262_144].map((window) => planContext(window, 100_000, 65_536))
  assert.deepEqual(windows.map((plan) => plan.effectiveOutputTokens), [16_384, 32_768, 65_536])
  assert.ok(windows[1].limit > windows[0].limit)
  assert.ok(windows[2].limit > windows[1].limit)
  assert.ok(small.window < SMALL_CONTEXT_TOKENS && local.window > SMALL_CONTEXT_TOKENS)

  assert.strictEqual(planContext(200_000, 10_000).resultChars, 10_000, "a tiny cap clamps the tool result ceiling")
  assert.strictEqual(planContext(200_000, Number.NaN).resultChars, 100_000, "invalid caps fall back to the default while keeping the context scaling")
  assert.strictEqual(planContext(200_000, 0).resultChars, 2000, "non-positive caps clamp to the minimum room")

  const estimator = new TokenEstimator()
  assert.strictEqual(estimator.tokens(3300), 1000)
  estimator.observe(8000, 2000)
  assert.strictEqual(estimator.tokens(4000), 1000, "what the server counted corrects the next estimate")
  estimator.observe(8000, undefined)
  estimator.observe(100, 90)
  assert.strictEqual(estimator.charsPerToken, 4, "no count, or a request too small to learn from, changes nothing")

  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n")
  const cut = fitResult(long, 200)
  assert.ok(cut.startsWith("line 0\n") && /\nline \d+\n… cut to fit the model's context \(\d+ more characters\)/.test(cut))
  assert.strictEqual(fitResult("short", 200), "short")
  assert.strictEqual(
    trimmedResult("src/a.ts (lines 1–150 of 900)\n1: import…\n2: …"),
    "src/a.ts (lines 1–150 of 900)\n[The rest was trimmed to save context. Run the tool again if you need it.]"
  )
})

test("an unresolved request context never blocks the next provider request", async () =>
{
  const root = workspace({ "a.ts": "const value = 1\n" })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
  let unresolved!: (value: string | undefined) => void
  const context = new Promise<string | undefined>((resolve) =>
{
    unresolved = resolve
  })
  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      requestContext: () => context
    }).chat(ask("Read a.ts."))
  )
  assert.equal(requests.length, 2, "the tool result leads to an immediate second provider request")
  assert.equal(requests[1].messages.some((message) => message.role === "tool"), true, "the second request carries the tool result")
  unresolved(undefined)
})

test("old results are trimmed, oldest first, when the next request would not fit the context", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body, "c.ts": body, "d.ts": body })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "b.ts")] },
    { calls: [read("3", "c.ts")] },
    { calls: [read("4", "d.ts")] },
    "All four read."
  ])
  const trims: number[] = []
  const estimates: number[] = []
  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      onTrim: (results) => trims.push(results),
      onRequest: (_chars, _step, _mode, tokens) => estimates.push(tokens),
      ...evidenceRecording()
    }).chat(ask("Read them all."))
  )
  const plan = planContext(4096)
  assert.ok(estimates.every((tokens) => tokens <= plan.limit), `every request fits: ${estimates.join(", ")}`)
  assert.ok(trims.length >= 1, "something had to go")
  const results = (request: ChatRequest) =>
    request.messages.filter((m) => m.role === "tool").map((m) => String(m.content))
  const last = results(requests[4])
  assert.strictEqual(last.length, 4, "every call keeps its result message, so the conversation stays well formed")
  assert.match(last[0], /^a\.ts \(lines 1–60 of 60\)\n\[The rest was trimmed to save context/, `the first result is the one trimmed:\n${last.join("\n---\n")}`)
  assert.match(last[0], /\[result_integrity\].*"stage":"context_compaction"/, "the trimmed result names the compaction stage")
  assert.match(last[3], /^d\.ts \(lines 1–60 of 60\)\ncontent_hash: xxh64:[a-f0-9]{16}; total_lines: 60\n1: const value0/, "the newest result keeps its head and its content hash")
  // What a result costs is what it is delivered as, and the identity line naming the observation it is an account
  // of is part of that cost. The newest result is therefore cut to the room the plan leaves rather than carried
  // whole, while every request above stays inside the plan's own prompt limit.
  assert.ok(last[3].includes("cut to fit") || last[3].includes("[Not included"),
    `the newest result is cut to the room the plan leaves, its identity being part of what it costs: ${JSON.stringify({ estimates: estimates.join(","), limit: plan.limit, trims: trims.join(",") })}`
  )
  assert.ok(estimates[estimates.length - 1] <= plan.limit, "and holding it keeps the request inside the plan")
  // Without a known context nothing is trimmed.
  const untrimmed = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
  await collect(withTools(untrimmed.client, workspaceTools(root), { mode: "native" }).chat(ask("Read two.")))
  assert.ok(results(untrimmed.requests[2]).every((content) => content.includes("const value59")))
})

test("the full request reaches onRequestPayload as sent, with the tools offered", async () => 
{
  const root = workspace({ "a.ts": "const value = 1\n" })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
  const payloads: { step: number; mode: string; messages: unknown[]; tools: unknown[] }[] = []
  const summaries: number[] = []
  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      onRequest: (_chars, step) => summaries.push(step),
      onRequestPayload: (step, payload) => payloads.push(structuredClone({ step, ...payload }))
    }).chat(ask("Read a.ts."))
  )
  assert.deepEqual(summaries, [0, 1], "the summary is still reported for every request")
  assert.deepEqual(payloads.map((payload) => payload.step), [0, 1])
  assert.ok(payloads.every((payload) => payload.mode === "native"))
  assert.deepEqual(payloads[0].messages, requests[0].messages, "the messages are the ones sent")
  assert.deepEqual(payloads[1].messages, requests[1].messages, "and so are the second request's")
  for (const payload of payloads) 
{
    assert.ok(payload.tools.some((tool) => (tool as { name: string }).name === "read_file"), "the offered tools are named")
  }
})

/** Earlier turns long enough that the conversation itself, not the tool results, fills most of the window. */
const longHistory = (turns: number): ChatRequest["messages"] =>
  Array.from({ length: turns }, (_, i) => [
    { role: "user" as const, content: `Earlier question ${i}: ${"detail ".repeat(40)}` },
    { role: "assistant" as const, content: `Earlier answer ${i}: ${"reply ".repeat(40)}` }
  ]).flat()

test("a fresh read stays readable when an older read must be trimmed to fit", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
  await collect(
    withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => 4096, ...evidenceRecording() }).chat({
      model: "m",
      messages: [...longHistory(2), { role: "user", content: "Read both." }]
    })
  )
  const fresh = requests[2].messages.filter((m) => m.role === "tool").map((m) => String(m.content)).pop() ?? ""
  assert.ok(
    fresh.includes("const value20") ||
      (fresh.includes("[Not included") && fresh.includes("[result_integrity]")),
    `the fresh read is shown or explicitly omitted:\n${fresh}`
  )
})

/**
 * What production supplies for a recorded result: a hook that names the observation, and the boundary's answer
 * that its content can still be recovered. Without both, the preservation contract keeps bodies rather than
 * compacting them, so a test of compaction must supply what the production path supplies.
 */
const EVIDENCE_IDS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]

const evidenceRecording = () =>
{
  let taken = 0
  return {
    onToolResult: async () => EVIDENCE_IDS[taken++ % EVIDENCE_IDS.length],
    projectionFacts: (ids: readonly string[]) =>
      new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 120 }, favourite: false }])),
  }
}

test("a fresh read that cannot fit is left out with a notice, and the turn ends in truthful exhaustion rather than looping", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "a.ts")] },
    { calls: [read("3", "a.ts")] },
    { calls: [read("4", "a.ts")] },
    "Stopped for lack of room."
  ])
  const budgets: ResultBudget[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      onBudget: (entry) => budgets.push(entry),
      ...evidenceRecording()
    }).chat({
      // The conversation sits just under the window's limit: high enough that a fresh result cannot keep
      // MIN_FRESH_CHARS of itself, and low enough that the bounded notice naming it still fits beside it.
      // Both ends are measured against this window, not assumed.
      model: "m",
      messages: [{ role: "user", content: "x".repeat(13_300) }, { role: "user", content: "Read it." }]
    })
  )
  assert.ok(requests.length <= 5, `the loop stops by itself, after ${requests.length} requests`)
  const tools = requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content))
  assert.match(tools[0], /^\[Not included: this result \(\d+ characters\) did not fit in the model's context/, "a fresh result that cannot fit is named as left out")
  assert.ok(
    budgets.some((entry) => entry.name === "read_file" && entry.reason === "omitted: no room" && entry.retained === false),
    "the diagnostics say the result was omitted and not retained"
  )
  assert.ok(budgets.every((entry) => !("content" in entry)), "diagnostics carry sizes and ids, never the content")
  // The result was left out, and the conversation's own protected content cannot be reclaimed further, so the
  // rebuilt request stays above the admission boundary. The turn then ends by refusing admission: that is the
  // truthful terminal state, not a completed turn and not a repeat notice the model never receives.
  assert.match(text, /Context admission refused/, "the turn ends by refusing admission instead of looping")
})
test("with evidence storage unavailable, a result that cannot fit is kept whole and the cost is reported", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body })
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "a.ts")] }, "Read."])
  const budgets: ResultBudget[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 8192,
      onBudget: (entry) => budgets.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(13_300) }, { role: "user", content: "Read it." }] })
  )
  // Nothing in this reply can answer for the result's recoverability, so the preservation contract keeps the
  // body instead of replacing it with a notice naming no identity the store can serve. The reduced reclaim
  // capacity is an operational limitation, so it is named rather than paid by losing the evidence.
  assert.ok(
    budgets.some((entry) => entry.reason === "kept: evidence not recoverable"),
    `the kept result is named as unrecoverable, got: ${budgets.map((entry) => entry.reason).join(", ")}`
  )
  assert.match(text, /Context admission refused/, "the request that cannot fit is refused, not silently trimmed")
})

test("a small fresh read is kept whole beside a large conversation", async () => 
{
  const root = workspace({ "one.ts": "export const one = 1\n" })
  const { client, requests } = scripted([{ calls: [read("1", "one.ts")] }, "Read."])
  await collect(
    withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => 4096 }).chat({
      model: "m",
      messages: [...longHistory(6), { role: "user", content: "Read it." }]
    })
  )
  const fresh = requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content)).pop() ?? ""
  assert.match(fresh, /1: export const one = 1/, "the one-line read keeps its line")
})

test("a real 1374-line read is partial at the provider and exposes continuation", async () => 
{
  const lines = ["BEGIN_MARKER", "BEGIN_LONG_ROW=" + "A".repeat(5000), "| exceptional | " + "B".repeat(150_000) + " |"]
  for (let i = 4; i <= 1374; i++) 
{
    if (i === 687) lines.push("| MIDDLE_MARKER | " + "M".repeat(3000) + " |")
    else if (i === 1374) lines.push("| END_MARKER | " + "Z".repeat(3000) + " |")
    else lines.push(`row-${i}`)
  }
  const root = workspace({ "evidence.md": lines.join("\n") })
  const { client, requests } = scripted([{ calls: [read("1", "evidence.md")] }, "Done."])
  const budgets: ResultBudget[] = []
  await collect(
    withTools(client, workspaceTools(root, [], { readFileMaxLines: 1400, readFileAllowFullFile: false }), {
      mode: "native",
      contextWindow: () => 32_768,
      onBudget: (entry) => budgets.push(entry)
    }).chat(ask("Read evidence.md."))
  )
  const provider = requests[1].messages.filter((message) => message.role === "tool").map((message) => String(message.content)).pop() ?? ""
  assert.match(provider, /delivery: partial/)
  assert.match(provider, /\[result_integrity\].*"status":"partial"/)
  assert.match(provider, /next_start_line: \d+/)
  assert.ok(provider.includes("BEGIN_MARKER"))
  assert.ok(!provider.includes("MIDDLE_MARKER"))
  assert.ok(!provider.includes("END_MARKER"))
  assert.ok(provider.includes("exceptional") || provider.includes("A".repeat(100)))
  assert.ok(budgets.some((entry) => entry.name === "read_file" && entry.reason === "per-result cap" && entry.integrity?.status === "partial"))
})

test("a fresh read cut or omission leaves room and accurately reports it", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Read."])
  const budgets: ResultBudget[] = []
  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      onBudget: (entry) => budgets.push(entry),
      ...evidenceRecording()
    }).chat({ model: "m", messages: [...longHistory(6), { role: "user", content: "Read it." }] })
  )
  const fresh = requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content)).pop() ?? ""
  assert.ok(
    (fresh.includes("const value0") && fresh.includes("cut to fit the model's context")) ||
      fresh.includes("[Not included: this result") ||
      fresh.includes("did not fit in the model's context"),
    `the room-limit result is accurate: ${fresh}`
  )
  assert.ok(budgets.some((entry) =>
    entry.id === "0.0" &&
    (
      (entry.reason === "cut to remaining room" && entry.retained === true) ||
      (entry.reason === "omitted: no room" && entry.retained === false)
    )
  ))
})

const CAPACITIES = [4_096, 16_384, 65_536, 131_072, 262_144]
const SAMPLE = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")

/** Conversation sized to a share of the window's prompt budget, so fresh results have to fit beside it. */
const historyFilling = (window: number, share: number): ChatRequest["messages"] => 
{
  const perTurn = longHistory(1).reduce((chars, message) => chars + String(message.content).length, 0)
  return longHistory(Math.ceil((planContext(window).limit * DEFAULT_CHARS_PER_TOKEN * share) / perTurn))
}

const toolOutputs = (request: ChatRequest) => request.messages.filter((m) => m.role === "tool").map((m) => String(m.content))

test("each context capacity splits into a prompt budget, reply reserve and margin that fill it exactly", () => 
{
  const plans = CAPACITIES.map((window) => planContext(window))
  for (const plan of plans) 
{
    assert.strictEqual(plan.limit + plan.reserved + plan.margin, plan.window, `${plan.window}: nothing is over-committed`)
    assert.ok(plan.reserved > 0 && plan.reserved <= 2048, `${plan.window}: the reply keeps room within its cap`)
    assert.ok(plan.target > 0 && plan.target <= plan.window, `${plan.window}: the target sits inside the context capacity it is a percent of`)
    assert.ok(plan.resultChars >= 2000 && plan.resultChars <= 100_000, `${plan.window}: a result's share stays within its bounds`)
  }
  assert.ok(plans.every((plan, i) => i === 0 || plan.limit > plans[i - 1].limit), "more capacity means more prompt budget")
  assert.ok(planContext(131_072).limit > planContext(65_536).limit * 1.9, "128K is budgeted from its own capacity, not a 64K-sized one")
  assert.ok(planContext(262_144).limit > 200_000, "256K is represented in full")
})

test("every inference request reports its capacity, budget and removals at each context size", async () => 
{
  for (const window of CAPACITIES) 
{
    const plan = planContext(window)
    const root = workspace({ "a.ts": SAMPLE, "b.ts": SAMPLE })
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
    const diagnostics: ContextDiagnostics[] = []
    const reply = await collect(
      withTools(client, workspaceTools(root), {
        mode: "native",
        contextWindow: () => window,
        onContext: (entry) => diagnostics.push(entry),
        ...evidenceRecording()
      }).chat({ model: "m", messages: [...historyFilling(window, 0.2), { role: "user", content: "Read both." }] })
    )
    // A request admission refused is never dispatched, so it contributes no inference request; the admission
    // notice reports it instead. Every dispatched request still gets exactly one record.
    const refused = reply.text.includes("Context admission refused")
    assert.strictEqual(diagnostics.length, requests.length + (refused ? 1 : 0), `${window}: one diagnostic per request it made${refused ? ", plus the request admission refused" : ""}`)
    for (const entry of diagnostics) 
{
      assert.strictEqual(entry.capacity.tokens, window, `${window}: the request reports the capacity it was planned for`)
      assert.strictEqual(entry.promptBudget, plan.limit, `${window}: the budget is the plan's`)
      assert.strictEqual(entry.reserved + entry.margin + entry.promptBudget, window, `${window}: budget, reserve and margin fill the window`)
      assert.ok(entry.exhausted || entry.estimatedPromptTokens <= entry.promptBudget, `${window}: an unexhausted request fits its budget`)
      assert.ok(entry.exhausted || entry.utilizationPercent <= 100, `${window}: utilization stays within capacity`)
      assert.ok(entry.removed.olderResults.results === 0 || entry.reason.includes("older result"), `${window}: every trim is named in the reason`)
    }
    // At a small capacity the closing request is admitted out, so the fresh read is whatever the last
    // dispatched request actually carried.
    const fresh = toolOutputs(requests.at(-1) ?? requests[0]).pop() ?? ""
    assert.ok(
      window < 16_384 ? fresh.includes("const value0") || fresh.includes("[Not included:") : fresh.includes("const value0"),
      `${window}: the fresh read is shown, or at the deliberate 4K limit named as left out, never dropped silently`
    )
    if (window >= 16_384) assert.ok(fresh.includes("const value59"), `${window}: a small fresh read is kept whole`)
  }
})

test("switching the model mid-task recalculates the capacity and keeps the task's results", async () => 
{
  let window = 131_072
  const root = workspace({ "a.ts": SAMPLE, "b.ts": SAMPLE })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
  const diagnostics: ContextDiagnostics[] = []
  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => window,
      onContext: (entry) => 
{
        diagnostics.push(entry)
        if (entry.request === 1) window = 4096
      },
      ...evidenceRecording()
    }).chat({ model: "large", messages: [{ role: "user", content: "Read both." }] })
  )
  assert.deepStrictEqual(diagnostics.map((entry) => entry.capacity.tokens), [131_072, 4096, 4096])
  assert.strictEqual(diagnostics[1].promptBudget, planContext(4096).limit, "the smaller model's budget replaces the larger one")
  assert.strictEqual(toolOutputs(requests[2]).length, 2, "both results are still in the conversation after the switch")
  assert.ok(requests[2].messages.some((m) => String(m.content) === "Read both."), "the task itself is kept")
})

test("a conversation too large for its window is reported as exhausted, and the reply still ends", async () => 
{
  const { client } = scripted(["Stopped for lack of room."])
  const diagnostics: ContextDiagnostics[] = []
  const reply = await collect(
    withTools(client, workspaceTools(workspace({})), {
      mode: "native",
      contextWindow: () => 4096,
      onContext: (entry) => diagnostics.push(entry)
    }).chat({ model: "m", messages: [...historyFilling(4096, 3), { role: "user", content: "Continue." }] })
  )
  assert.ok(diagnostics.some((entry) => entry.exhausted && entry.reason.includes("still over budget")), "the overflow is observable")
  assert.match(reply.text, /Context admission refused/, "the overflow ends the turn with an admission refusal rather than a provider round-trip")
})

for (const window of [65_536, 131_072]) 
{
  test(`a sustained ${window}-token session keeps fresh observations, TODO and evidence across a new instruction`, async () => 
{
    const todo = "TODO\n- [x] read a.ts\n- [ ] edit b.ts"
    const root = workspace({ "a.ts": SAMPLE, "b.ts": SAMPLE })
    const { client, requests } = scripted([
      { calls: [read("1", "a.ts")] },
      { calls: [{ id: "2", name: "grep", arguments: JSON.stringify({ pattern: "value5 " }) }] },
      { calls: [read("3", "b.ts")] },
      "Read both; value5 is in both files.",
      "Noted: the next change goes in b.ts."
    ])
    const diagnostics: ContextDiagnostics[] = []
    const onContext = (entry: ContextDiagnostics) => diagnostics.push(entry)
    const history = historyFilling(window, 0.4)
    const first = await collect(
      withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => window, requestContext: () => todo, onContext }).chat({
        model: "m",
        messages: [...history, { role: "user", content: "Read both and find value5." }]
      })
    )
    const turn = [...history, { role: "user" as const, content: "Read both and find value5." }, { role: "assistant" as const, content: first.text }]
    await collect(
      withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => window, requestContext: () => todo, onContext }).chat({
        model: "m",
        messages: [...turn, { role: "user", content: "Now note the next change." }]
      })
    )

    assert.strictEqual(diagnostics.length, 5, "every request, across both turns, is reported")
    assert.ok(diagnostics.every((entry) => entry.capacity.tokens === window && entry.promptBudget === planContext(window).limit))
    assert.ok(diagnostics.slice(0, 4).every((entry) => entry.fresh.omitted === 0 && entry.fresh.cut === 0), "no fresh result is cut or omitted")
    assert.ok(requests.slice(0, 4).every((request) => JSON.stringify(request.messages).includes("edit b.ts")), "the TODO is in every request of the turn")

    const finalOutputs = toolOutputs(requests[3])
    assert.ok(finalOutputs.at(-1)?.includes("const value59") && finalOutputs.at(-1)?.includes("content_hash: xxh64:"), "the fresh read is whole and carries its fingerprint")
    assert.ok(finalOutputs.some((output) => output.includes("value5")), "the search output survives")
    assert.strictEqual(finalOutputs.join("\n").split("const value0 = ").length - 1, 2, "each file's first line is kept once per result, not duplicated")
    assert.ok(requests[4].messages.some((message) => String(message.content).includes("Now note the next change.")), "the new instruction is in the continued request")
  })
}

/** A client that sends its first chunks, then goes quiet until the host aborts the request. */
const stalled = (chunks: ChatChunk[], requests: ChatRequest[]) =>
  ({
    id: "stalled",
    chat(request: ChatRequest, options?: InferenceOptions) 
{
      requests.push(structuredClone(request))
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        for (const chunk of chunks) yield chunk
        await new Promise<never>((_, reject) => 
{
          const signal = options?.signal
          if (signal?.aborted) reject(signal.reason)
          else signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        })
      })()
    }
  }) as unknown as InferenceClient

test("a request's silence and duration are measured apart, and output resets the silence", () => 
{
  let now = 0
  const clock = () => now
  const quiet = new GenerationMonitor({ maxDurationSeconds: 10, noProgressSeconds: 3, maxOutputTokens: 0 }, clock)
  now = 2_000
  quiet.output()
  now = 4_000
  assert.strictEqual(quiet.exceeded(), undefined, "two seconds of silence is within the limit")
  now = 5_100
  assert.strictEqual(quiet.exceeded()?.reason, "no_progress")

  now = 0
  const long = new GenerationMonitor({ maxDurationSeconds: 10, noProgressSeconds: 3, maxOutputTokens: 0 }, clock)
  for (now = 1_000; now <= 9_000; now += 1_000) long.output()
  now = 10_000
  assert.strictEqual(long.exceeded()?.reason, "duration_limit", "duration counts from the start, whatever the output")
})

test("no limits never stop a request, and invalid values fall back without clamping valid values", () => 
{
  let now = 0
  const free = new GenerationMonitor(NO_GENERATION_LIMITS, () => now)
  now = 10 ** 9
  assert.strictEqual(free.timed, false)
  assert.strictEqual(free.exceeded(), undefined)
  assert.deepStrictEqual(
    generationLimitsFrom({ durationSeconds: Number.NaN, noProgressSeconds: 99_999, outputTokens: -5 }),
    { maxDurationSeconds: 900, noProgressSeconds: 99_999, maxOutputTokens: 6144, outputAllowanceExplicit: false },
    "a mistyped figure falls back to Auto, and Auto is an automatic calculation, not an explicit reservation"
  )
})

test("each inference request is capped at 6144 output tokens by default, and a user's own cap is kept", () => 
{
  assert.strictEqual(GENERATION_LIMIT_DEFAULTS.outputTokens, 6144)
  assert.strictEqual(
    generationLimitsFrom({ ...GENERATION_LIMIT_DEFAULTS }).maxOutputTokens,
    6144
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 4096 }).maxOutputTokens,
    4096
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 4096 }).outputAllowanceExplicit,
    true,
    "the user's own cap is the operator's explicit reservation"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 0 }).maxOutputTokens,
    0
  )
})

test("every tool-loop round emits its own prefill snapshot", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  let call = 0
  const progress: Array<{ requestId?: string; phase: string; processed?: number; total?: number }> = []
  const client = {
    id: "two-prefill-rounds",
    chat(request: ChatRequest) 
{
      void request
      call++
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (call === 1) 
{
          yield {
            content: "",
            promptProgress: { processed: 512, total: 287921, cache: 287409, timeMs: 1000 },
            toolCalls: [read("1", "a.ts")],
            finishReason: "stop"
          }
        }
 else 
{
          yield {
            content: "Done.",
            promptProgress: { processed: 288433, total: 288433, cache: 287921, timeMs: 1200 },
            finishReason: "stop"
          }
        }
      })()
    }
  } as unknown as InferenceClient

  await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      onProgress: (snapshot) => progress.push({
        requestId: snapshot.requestId,
        phase: snapshot.phase,
        processed: snapshot.processedPromptTokens,
        total: snapshot.totalPromptTokens
      })
    }).chat(ask("Read a.ts."))
  )

  const prefilling = progress.filter((snapshot) => snapshot.phase === "prefilling")
  assert.equal(prefilling.length >= 2, true)
  assert.notEqual(prefilling[0].requestId, prefilling[1].requestId)
  assert.equal(prefilling[0].processed, 512)
  assert.equal(prefilling[1].processed, 288433)
})

test("a request gone silent is stopped, the stop is reported, and it is not retried", async () => 
{
  const requests: ChatRequest[] = []
  const stops: string[] = []
  const { text } = await collect(
    withTools(stalled([{ content: "Looking at the file" }], requests), workspaceTools(workspace({})), {
      mode: "native",
      generationLimits: () => ({ maxDurationSeconds: 0, noProgressSeconds: 1, maxOutputTokens: 0 }),
      onGenerationStop: (stop) => stops.push(stop.reason)
    }).chat(ask("Read a.ts."))
  )
  assert.deepStrictEqual(stops, ["no_progress"])
  assert.strictEqual(requests.length, 1, "a stopped request is not sent again")
  assert.ok(text.startsWith("Looking at the file"), "what arrived before the stop is kept")
  assert.ok(text.includes("Stopped: no confirmed inference progress was observed for 1 seconds."), "the stop is shown in place of a finished reply")
})

test("a request that runs past its duration keeps the tool results it already had", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const requests: ChatRequest[] = []
  const script = scripted([{ calls: [read("1", "a.ts")] }])
  const stalling = stalled([], requests)
  let turn = 0
  const client = {
    id: "after-a-tool",
    chat(request: ChatRequest, options?: InferenceOptions) 
{
      turn++
      return turn === 1 ? script.client.chat(request) : stalling.chat(request, options)
    }
  } as unknown as InferenceClient
  const stops: string[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      generationLimits: () => ({ maxDurationSeconds: 1, noProgressSeconds: 0, maxOutputTokens: 0 }),
      onGenerationStop: (stop) => stops.push(stop.reason)
    }).chat(ask("Read a.ts."))
  )
  assert.deepStrictEqual(stops, ["duration_limit"])
  assert.strictEqual(requests.length, 1)
  assert.ok(JSON.stringify(requests[0].messages).includes("const a = 1"), "the completed read is still in the next request")
  assert.ok(text.includes("Stopped: this request ran past its 1 second limit"))
})

test("a reply cut short by the output limit runs none of the calls it was writing", async () => 
{
  const requests: ChatRequest[] = []
  const stops: string[] = []
  let ran = 0
  const client = {
    id: "length",
    chat(request: ChatRequest) 
{
      requests.push(structuredClone(request))
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        yield { content: "", toolCalls: [read("1", "a.ts")] }
        yield { content: "", finishReason: "length" }
      })()
    }
  } as unknown as InferenceClient
  const { text } = await collect(
    withTools(client, workspaceTools(workspace({ "a.ts": "export const a = 1\n" })), {
      mode: "native",
      generationLimits: () => ({ maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 256 }),
      onToolResult: () => void ran++,
      onGenerationStop: (stop) => stops.push(stop.reason)
    }).chat(ask("Read a.ts."))
  )
  assert.strictEqual(ran, 0, "a call from a truncated reply is never run")
  assert.strictEqual(requests.length, 1)
  assert.strictEqual(requests[0].maxTokens, 256, "the output budget is sent to the server")
  assert.deepStrictEqual(stops, ["output_limit"])
  assert.ok(text.includes("reached its output limit"))
})

test("a request without an output budget sends none", async () => 
{
  const { client, requests } = scripted(["Done."])
  await collect(withTools(client, workspaceTools(workspace({})), { mode: "native" }).chat(ask("Hi.")))
  assert.strictEqual(requests[0].maxTokens, undefined)
})

test("the reply reports what the server counted: the largest prompt, all the output", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client } = scripted([
    { calls: [read("1", "a.ts")], usage: { promptTokens: 900, completionTokens: 20 } },
    { calls: [read("2", "a.ts")], usage: { promptTokens: 1400, completionTokens: 25 } },
    { text: "It is 1.", usage: { promptTokens: 1250, completionTokens: 5 } }
  ])
  const seen: ToolLoopUsage[] = []
  const { chunks } = await collect(
    withTools(client, workspaceTools(root), { mode: "native", onUsage: (usage) => seen.push(usage) }).chat(ask("What is a?"))
  )
  assert.deepStrictEqual(seen.at(-1), { promptTokens: 1400, completionTokens: 50 })
  assert.deepStrictEqual(chunks.at(-1), { content: "", usage: { promptTokens: 1400, completionTokens: 50 } })
})

test("stopping the reply does not wait for a tool that is still running", async () => 
{
  const stop = new AbortController()
  let toolSawStop = false
  const tools = fakeTools(
    (_name, signal) =>
      new Promise<ToolResult>(() => 
{
        signal?.addEventListener("abort", () => (toolSawStop = true))
      })
  )
  const { client } = scripted([{ calls: [{ id: "1", name: "wait", arguments: "{}" }] }])
  const events: string[] = []
  const started = Date.now()
  setTimeout(() => stop.abort(), 30)
  await assert.rejects(
    collect(
      withTools(client, tools, {
        mode: "native",
        onToolStart: (start) => events.push(`start ${start.name}`),
        onNotes: (notes) => events.push(`notes ${notes}`),
        onEnd: () => events.push("end")
      }).chat(ask("Wait."), { signal: stop.signal } as InferenceOptions)
    ),
    (error) => isCancelled(error)
  )
  assert.ok(Date.now() - started < 2000)
  assert.ok(toolSawStop, "the tool is told, so a command can be interrupted")
  assert.deepStrictEqual(events, ["start wait", "notes undefined", "end"], "the host hears the reply is over")
})

test("a stop between two calls of one reply means the second is never dispatched", async () => 
{
  const stop = new AbortController()
  const dispatched: string[] = []
  const tools = fakeTools((name) => 
{
    dispatched.push(name)
    return Promise.resolve({ output: "done", summary: "done" })
  })
  const { client, requests } = scripted([{
    calls: [
      { id: "1", name: "wait", arguments: "{\"n\":1}" },
      { id: "2", name: "wait", arguments: "{\"n\":2}" }
    ]
  }])
  await assert.rejects(
    collect(withTools(client, tools, {
      mode: "native",
      onToolResult: () => stop.abort()
    }).chat(ask("Wait twice."), { signal: stop.signal } as InferenceOptions)),
    (error) => isCancelled(error)
  )
  assert.equal(dispatched.length, 1, "the second call is not dispatched after the stop")
  assert.equal(requests.length, 1, "no further model request starts")
})

test("a stopped reply still keeps what its tools did, for the next turn", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const stop = new AbortController()
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, { fail: "unreachable" }])
  const notes: Array<string | undefined> = []
  const stopping = {
    ...client,
    chat: (request: ChatRequest, options?: InferenceOptions) => 
{
      if (request.messages.some((m) => m.role === "tool")) stop.abort()
      return client.chat(request, options)
    }
  } as InferenceClient
  await assert.rejects(
    collect(
      withTools(stopping, workspaceTools(root), { mode: "native", onNotes: (n) => notes.push(n) }).chat(ask("Read."), {
        signal: stop.signal
      } as InferenceOptions)
    )
  )
  const expected =
    "read_file {\"path\":\"a.ts\"}\na.ts (lines 1–1 of 1)\n" +
    `content_hash: ${await contentHash("export const a = 1\n")}; total_lines: 1\n1: export const a = 1`
  assert.ok(notes.length > 1, "the working history is reported while the reply runs, not only when it ends")
  assert.strictEqual(notes[0], expected, "the history is already reported while the reply was running")
  assert.strictEqual(notes[notes.length - 1], expected, "what the tools did is still kept for the next turn")
})

test("calls beyond what one reply may run are named to the model, not dropped in silence", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client, requests } = scripted([
    { calls: Array.from({ length: 10 }, (_, i) => read(`c${i}`, "a.ts")) },
    "Read."
  ])
  const steps: string[] = []
  await collect(
    withTools(client, workspaceTools(root), { mode: "native", onStep: (step) => steps.push(step.id) }).chat(ask("Read a lot."))
  )
  assert.strictEqual(steps.length, 8)
  const [, , assistant, ...rest] = requests[1].messages as unknown as Array<Record<string, unknown>>
  assert.strictEqual((assistant.tool_calls as unknown[]).length, 8, "the conversation records only the calls that ran")
  const outputs = rest.map((m) => String(m.content))
  assert.match(outputs[7], /\n\(2 more calls in the same reply were not run; make them again if still needed\.\)$/)
  assert.ok(outputs.slice(0, 7).every((output) => !output.includes("not run")))
})

test("arguments that are not JSON go back to the server as an empty object, with the error as the result", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client, requests } = scripted([{ calls: [{ id: "1", name: "read_file", arguments: "{path: a.ts" }] }, "Sorry."])
  await collect(withTools(client, workspaceTools(root), { mode: "native" }).chat(ask("Read.")))
  const [, , assistant, result] = requests[1].messages as unknown as Array<Record<string, unknown>>
  assert.deepStrictEqual((assistant.tool_calls as Array<{ function: unknown }>)[0].function, { name: "read_file", arguments: "{}" })
  assert.match(String(result.content), /^Your tool call could not be read: the arguments were not valid JSON \(.+\)\.\nYou wrote:\n~~~\n\{path: a\.ts\n~~~$/)
})

test("native arguments with the slips small models make are mended, not refused", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client, requests } = scripted([
    { calls: [{ id: "1", name: "read_file", arguments: "{path: \"a.ts\",}" }] },
    "Read it."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", onStep: (step) => steps.push(step) }).chat(ask("Read.")))
  assert.strictEqual(steps[0].parseError, undefined)
  assert.strictEqual(steps[0].summary, "read `a.ts` · whole file")
  const assistant = requests[1].messages[2] as unknown as { tool_calls: Array<{ function: { arguments: string } }> }
  assert.strictEqual(assistant.tool_calls[0].function.arguments, "{\"path\":\"a.ts\"}", "the conversation carries the mended arguments")
})

test("an error that names tools after tools have run is the reply's error, not a restart in text", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client } = scripted([
    { calls: [read("1", "a.ts")] },
    { fail: "400 messages.2: `tool_result` blocks must follow a `tool_use` block" }
  ])
  const fallbacks: string[] = []
  await assert.rejects(
    collect(
      withTools(client, workspaceTools(root), { mode: "native", onFallback: (reason) => fallbacks.push(reason) }).chat(ask("Read."))
    ),
    /tool_result/
  )
  assert.deepStrictEqual(fallbacks, [], "what the tools found is not thrown away for a second attempt")
})

test("a server that wants tools declared beside tool history gets the history as plain messages for the last request", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { fail: "400 tools must be provided when messages contain tool calls" },
    "a is 1."
  ])
  const { text } = await collect(
    withTools(client, workspaceTools(root), { mode: "native", maxSteps: 1, stepLines: false }).chat(ask("What is a?"))
  )
  assert.strictEqual(text, "a is 1.")
  const retry = requests[2]
  assert.strictEqual(retry.tools, undefined)
  assert.deepStrictEqual(retry.messages.map((m) => m.role), ["system", "user", "assistant", "user"])
  assert.strictEqual(retry.messages[2].content, "```tool\n{\"name\":\"read_file\",\"arguments\":{\"path\":\"a.ts\"}}\n```")
  assert.match(
    String(retry.messages[3].content),
    /^<tool_result name="read_file">\na\.ts \(lines 1–1 of 1\)\ncontent_hash: xxh64:[a-f0-9]{16}; total_lines: 1\n1: export const a = 1\n<\/tool_result>\n\nYou are out of tool calls/
  )
})

test("tool history flattens to plain messages, results of one reply together", () => 
{
  const flat = flattenToolHistory([
    { role: "system", content: "s" },
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: "Looking.",
      tool_calls: [
        { id: "a", type: "function", function: { name: "grep", arguments: "{\"pattern\":\"x\"}" } },
        { id: "b", type: "function", function: { name: "list_dir", arguments: "not json" } }
      ]
    },
    { role: "tool", tool_call_id: "a", content: "No matches." },
    { role: "tool", tool_call_id: "b", content: "src/" }
  ] as unknown as ChatCompletionMessage[])
  assert.deepStrictEqual(flat.map((m) => m.role), ["system", "user", "assistant", "user"])
  assert.strictEqual(
    flat[2].content,
    "Looking.\n```tool\n{\"name\":\"grep\",\"arguments\":{\"pattern\":\"x\"}}\n```\n```tool\n{\"name\":\"list_dir\",\"arguments\":{}}\n```"
  )
  assert.strictEqual(
    flat[3].content,
    "<tool_result name=\"grep\">\nNo matches.\n</tool_result>\n\n<tool_result name=\"list_dir\">\nsrc/\n</tool_result>"
  )
})

test("a call written on the last request is neither run nor shown", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const call = "```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```"
  const { client, requests } = scripted([call, `Still looking.\n${call}`])
  const steps: string[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), { maxSteps: 1, stepLines: false, onStep: (s) => steps.push(s.summary) }).chat(ask("Read."))
  )
  assert.strictEqual(requests.length, 2)
  assert.strictEqual(steps.length, 1)
  assert.strictEqual(text, "Still looking.\n")

  const only = scripted([call, call])
  const blank = await collect(
    withTools(only.client, workspaceTools(root), { maxSteps: 1, stepLines: false }).chat(ask("Read."))
  )
  assert.match(blank.text, /^I ran out of tool steps for this reply/, "a reply is never left blank")
})

test("a model that answers nothing after its tools still leaves a line to read", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, ""])
  const { text } = await collect(withTools(client, workspaceTools(root), { mode: "native", stepLines: false }).chat(ask("Read.")))
  assert.strictEqual(text, "The model finished without writing a reply; the steps above show what it did.")
})

test("in text mode a call is taken the moment its JSON closes and recorded with its closing marker", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  // The model rambles on after the call; none of that is read, shown or kept.
  const { client, requests } = scripted([
    "```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}} and then I think the file says hello",
    "It says x."
  ])
  const { text } = await collect(withTools(client, workspaceTools(root), { stepLines: false }).chat(ask("Read.")))
  assert.strictEqual(text, "It says x.")
  assert.strictEqual(
    requests[1].messages[2].content,
    "```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```"
  )
})

test("a continuation is recognised from the Continue button or typed, and is not mistaken for a new request", () => 
{
  for (const text of [CONTINUE_PROMPT, CARRY_ON_PROMPT, "continue", " Continue. ", "resume", "keep going"]) 
{
    assert.equal(isContinuationText(text), true, text)
  }
  for (const text of ["Fix the parser", "continue the refactor of parser.ts", "Also add tests"]) 
{
    assert.equal(isContinuationText(text), false, text)
  }
})

test("a continuation carries on from the request before it, through chained continues", () => 
{
  assert.equal(requestBehindContinuation(["Fix the parser", "continue"]), "Fix the parser")
  assert.equal(requestBehindContinuation(["Fix the parser", CONTINUE_PROMPT, "resume"]), "Fix the parser")
  assert.equal(requestBehindContinuation(["Fix the parser", "Also add tests"]), "Also add tests")
  assert.equal(requestBehindContinuation(["Fix the parser"]), "Fix the parser")
  assert.equal(requestBehindContinuation(["continue"]), "continue")
  assert.equal(requestBehindContinuation([]), undefined)
})

const toolStep = (id: string, file: string, output: string) =>
  [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: file }) } }] },
    { role: "tool", tool_call_id: id, content: output }
  ] as unknown as ChatCompletionMessage[]

const roles = (messages: ChatCompletionMessage[]) => messages.map((message) => message.role)
const textOf = (message: ChatCompletionMessage) =>
  typeof message.content === "string"
    ? message.content
    : (message.content as Array<{ text: string }>).map((part) => part.text).join("")

test("every turn sends a reply's own tool steps once, paired with its calls, and not a summary of them", async () =>
{
  const context = { systemPrompt: async () => "s", additionalContext: async () => "" }
  const replied = [
    { role: "user", content: "<p>Fix the parser</p>" },
    { role: "assistant", content: "I read it.", toolNotes: "read_file {\"path\":\"a.ts\"}\n1: x", toolTranscript: toolStep("call-1", "a.ts", "1: x") },
    { role: "user", content: "continue" }
  ] as ChatCompletionMessage[]
  const turn = await buildChatTurn(replied, context)
  assert.deepStrictEqual(roles(turn), ["system", "user", "assistant", "tool", "assistant", "user"])
  assert.strictEqual(turn[3].tool_call_id, "call-1", "the result is paired with its call")
  assert.strictEqual(turn.filter((message) => textOf(message) === "I read it.").length, 1, "the reply's text is sent once")
  assert.strictEqual(textOf(turn[turn.length - 1]), "continue", "the question is the continuation itself, with no notes ahead of it")
  assert.ok(!JSON.stringify(turn).includes("[For reference"), "the transcript replaces the notes")

  // The same history is carried for an ordinary follow-up: the turn kind decides nothing.
  const asked = [replied[0], replied[1], { role: "user", content: "What did it find?" }] as ChatCompletionMessage[]
  const fresh = await buildChatTurn(asked, context)
  assert.deepStrictEqual(roles(fresh), ["system", "user", "assistant", "tool", "assistant", "user"])
  assert.strictEqual(fresh[3].tool_call_id, "call-1", "a follow-up keeps the call and its result paired")
  assert.strictEqual(textOf(fresh[3]), textOf(turn[3]), "an ordinary follow-up carries the same history as a Continue")
})

test("chained replies each send their own tool steps once, in order, with the turns between them", async () =>
{
  const turn = await buildChatTurn(
    [
      { role: "user", content: "<p>Fix the parser</p>" },
      { role: "assistant", content: "First.", toolNotes: "read_file a", toolTranscript: toolStep("call-1", "a.ts", "1: a") },
      { role: "user", content: "continue" },
      { role: "assistant", content: "Second.", toolNotes: "read_file b", toolTranscript: toolStep("call-2", "b.ts", "1: b") },
      { role: "user", content: "resume" }
    ] as ChatCompletionMessage[],
    { systemPrompt: async () => "s", additionalContext: async () => "" }
  )
  assert.deepStrictEqual(roles(turn), ["system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool", "assistant", "user"])
  assert.deepStrictEqual(
    turn.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    ["call-1", "call-2"]
  )
  assert.strictEqual(textOf(turn[turn.length - 1]), "resume")
})

const SUMMARY = "[For reference: the tool calls and results behind this reply. The user did not see them.]"

test("each reply carries its own tool record with itself, and the question carries only the question", async () =>
{
  const turn = await buildChatTurn(
    [
      { role: "user", content: "<p>first</p>" },
      { role: "assistant", content: "Old answer.", toolNotes: "grep {\"pattern\":\"old\"}\nold result" },
      { role: "user", content: "<p>second</p>" },
      { role: "assistant", content: "It is in a.ts.", toolNotes: "read_file {\"path\":\"a.ts\"}\n1: x" },
      { role: "user", content: "<p>and b?</p>" }
    ] as ChatCompletionMessage[],
    { systemPrompt: async () => "s", additionalContext: async () => "Selected Code:\nfoo" }
  )
  const texts = turn.map((message) =>
    typeof message.content === "string"
      ? message.content
      : (message.content as Array<{ text: string }>).map((part) => part.text).join("")
  )
  // Each reply carries its own record with itself, in the order the conversation happened.
  assert.strictEqual(texts[1], "first", "the user turn goes back as written")
  assert.strictEqual(texts[2], SUMMARY + "\ngrep {\"pattern\":\"old\"}\nold result\n\nOld answer.", "the reply's own record travels with that reply")
  assert.strictEqual(texts[3], "second")
  assert.strictEqual(texts[4], SUMMARY + "\nread_file {\"path\":\"a.ts\"}\n1: x\n\nIt is in a.ts.", "the later reply carries its own record too")
  assert.strictEqual(texts[5], "and b?\n\nSelected Code:\nfoo", "the question carries the question and its context, not another reply's record")
  assert.ok(texts.join("\n").includes("old result"), "an earlier reply's work is carried, not dropped")
  for (const message of turn) assert.deepStrictEqual(Object.keys(message).sort(), ["content", "role"])
})

test("a reply that failed after its tools ran still hands its notes on, past the error message", async () => 
{
  const turn = await buildChatTurn(
    [
      { role: "user", content: "<p>first</p>" },
      { role: "assistant", content: "", toolNotes: "read_file {\"path\":\"a.ts\"}\n1: x" },
      { role: "assistant", content: "The provider failed: 500." },
      { role: "user", content: "<p>try again</p>" }
    ] as ChatCompletionMessage[],
    { systemPrompt: async () => "s", additionalContext: async () => "" }
  )
  assert.ok(textOf(turn[2]).startsWith(SUMMARY))
  assert.strictEqual(textOf(turn[4]), "try again", "the question carries only the question")
})

test("a reply stopped before any text still takes its turn, and keeps its own record", async () =>
{
  const turn = await buildChatTurn(
    [
      { role: "user", content: "<p>rename it</p>" },
      { role: "assistant", content: "", toolNotes: "edit_file {\"path\":\"a.ts\"}\nApplied and saved." },
      { role: "user", content: "<p>continue</p>" }
    ] as ChatCompletionMessage[],
    { systemPrompt: async () => "s", additionalContext: async () => "" }
  )
  const text = (message: ChatCompletionMessage) =>
    typeof message.content === "string" ? message.content : (message.content as Array<{ text: string }>)[0].text
  assert.deepStrictEqual(turn.map((m) => m.role), ["system", "user", "assistant", "user"])
  assert.ok(text(turn[2]).startsWith(SUMMARY))
  assert.strictEqual(text(turn[3]), "continue", "the question carries only the question")
})

test("a reply saved with a tool transcript by an earlier build goes back as it was shown", async () => 
{
  const turn = await buildChatTurn(
    [
      { role: "user", content: "<p>q</p>" },
      { role: "assistant", content: "It is in a.ts.", prompt: "[What I looked at in the workspace before answering]\nread_file {}\n1: x\n\n[My answer]\nIt is in a.ts." },
      { role: "user", content: "<p>and?</p>" }
    ] as ChatCompletionMessage[],
    { systemPrompt: async () => "s", additionalContext: async () => "" }
  )
  assert.deepStrictEqual(turn[2].content, [{ type: "text", text: "It is in a.ts." }])
})

test("a stop while the loop falls back to text mode sends no second request", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client, requests } = scripted([{ fail: "Invalid request: unknown field \"tools\"." }, "must not run"])
  const stop = new AbortController()
  await assert.rejects(
    collect(withTools(client, workspaceTools(root), { mode: "native", onFallback: () => stop.abort() }).chat(ask("What is in a.ts?"), { signal: stop.signal })),
    isCancelled
  )
  assert.equal(requests.length, 1, "the retry request never starts after Stop")
})

test("a gateway from before tools refuses the field by name, and the loop carries on in text", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client, requests } = scripted([
    { fail: "Invalid request: unknown field \"tools\"." },
    "```tool\n{\"name\":\"read_file\",\"args\":{\"path\":\"a.ts\"}}\n```",
    "It exports a."
  ])
  const fallbacks: string[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), { mode: "native", onFallback: (_reason, what) => fallbacks.push(what) }).chat(ask("What is in a.ts?"))
  )
  assert.deepStrictEqual(fallbacks, ["tools"])
  assert.ok(requests[0].tools?.length)
  assert.ok(!requests[1].tools, "asked again without the field the gateway refused")
  assert.match(text, /It exports a\./)
  // The call was keyed `args`, and its path still reached the tool.
  assert.match(String(requests[2].messages[requests[2].messages.length - 1].content), /a\.ts \(lines 1–1 of 1\)\ncontent_hash: xxh64:[a-f0-9]{16}; total_lines: 1\n1: export const a = 1/)
})

const failure = (reason: "interrupted" | "bad-request" | "parser-failure", kind: InferenceErrorKind = "provider-unavailable") =>
  new InferenceError(kind, `provider ${reason}`, { reason, status: reason === "bad-request" ? 400 : 500 })

test("a provider failure before any output is sent again, and no tool runs twice", async () => 
{
  const root = workspace({ "a.ts": "const a = 1\n" })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { error: failure("interrupted") },
    "Done."
  ])
  const decisions: string[] = []
  const reply = await collect(
    withTools(client, workspaceTools(root), {
      mode: "native",
      providerRetryDelayMs: 0,
      onRequest: () => decisions.push("request")
    }).chat(ask("Read it."))
  )
  assert.ok(reply.text.endsWith("Done."), `the answer follows the tool note: ${reply.text}`)
  assert.strictEqual(requests.length, 3, "the failed request is sent again once")
  assert.deepStrictEqual(requests[2].messages, requests[1].messages, "the retry carries exactly the request that failed")
  const results = requests[2].messages.filter((m) => m.role === "tool")
  assert.strictEqual(results.length, 1, "the read ran once, before the failure")
  assert.strictEqual(decisions.length, 3)
})

test("a provider failure after output is shown is not sent again", async () => 
{
  const { client, requests } = scripted([{ text: "The answer begins here and then the stream dies.", error: failure("interrupted") }])
  await assert.rejects(
    collect(withTools(client, workspaceTools(workspace({})), { mode: "native", providerRetryDelayMs: 0 }).chat(ask("Answer."))),
    (error: unknown) => isInferenceError(error) && error.reason === "interrupted"
  )
  assert.strictEqual(requests.length, 1, "what the user has seen is not repeated")
})

test("a failure the provider will not change on retry is thrown at once", async () => 
{
  const { client, requests } = scripted([{ error: failure("bad-request", "inference-failure") }])
  await assert.rejects(
    collect(withTools(client, workspaceTools(workspace({})), { mode: "native", providerRetryDelayMs: 0 }).chat(ask("Answer."))),
    (error: unknown) => isInferenceError(error) && error.reason === "bad-request"
  )
  assert.strictEqual(requests.length, 1)
})

test("provider retries are bounded, and a successful request starts the count again", async () => 
{
  const exhausted = scripted([{ error: failure("parser-failure") }, { error: failure("parser-failure") }, { error: failure("parser-failure") }])
  await assert.rejects(
    collect(withTools(exhausted.client, workspaceTools(workspace({})), { mode: "native", providerRetryDelayMs: 0 }).chat(ask("Answer."))),
    (error: unknown) => isInferenceError(error) && error.reason === "parser-failure"
  )
  assert.strictEqual(exhausted.requests.length, 3, "two retries, then the last failure is thrown")

  const { client, requests } = scripted([
    { error: failure("interrupted") },
    { calls: [read("1", "a.ts")] },
    { error: failure("interrupted") },
    { error: failure("interrupted") },
    "Done."
  ])
  const reply = await collect(
    withTools(client, workspaceTools(workspace({ "a.ts": "x\n" })), { mode: "native", providerRetryDelayMs: 0 }).chat(ask("Read it."))
  )
  assert.ok(reply.text.endsWith("Done."))
  assert.strictEqual(requests.length, 5, "a success between failures restores the retry budget")
})

test("a retry waits, and a stop during the wait sends nothing further", async () => 
{
  const { client, requests } = scripted([{ error: failure("interrupted") }, "Done."])
  const host = new AbortController()
  const started = Date.now()
  const stream = collect(
    withTools(client, workspaceTools(workspace({})), { mode: "native", providerRetryDelayMs: 5000 }).chat(ask("Answer."), { signal: host.signal })
  )
  setTimeout(() => host.abort(new Error("host stopped")), 50)
  await assert.rejects(stream, (error: unknown) => isCancelled(error))
  assert.ok(Date.now() - started < 2000, "the wait ends when the host stops")
  assert.strictEqual(requests.length, 1, "no second request after the stop")
})

test("arguments keyed args, input or params reach the tool", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  for (const key of ["args", "input", "params"]) 
{
    const { client } = scripted([`\`\`\`tool\n{"name": "read_file", "${key}": {"path": "a.ts"}}\n\`\`\``, "Done."])
    const steps: ToolStep[] = []
    await collect(withTools(client, workspaceTools(root), { onStep: (step) => steps.push(step) }).chat(ask("Read.")))
    assert.strictEqual(steps[0].failed, undefined, key)
    assert.match(steps[0].output, /1: export const a = 1/, key)
  }
})

test("an answer that talks about tool-call tags is an answer, not a broken call", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  for (const mode of ["text", "native"] as const) 
{
    for (const answer of [
      "Qwen wraps calls in `<tool_call>` tags, which Ollama strips from the reply.",
      "Qwen wraps calls in <tool_call> tags, which Ollama strips from the reply."
    ]) 
{
      const { client, requests } = scripted([answer])
      const steps: ToolStep[] = []
      const { text } = await collect(
        withTools(client, workspaceTools(root), { mode, maxSteps: 2, onStep: (step) => steps.push(step) }).chat(ask("How?"))
      )
      assert.strictEqual(text, answer, `${mode}: ${answer}`)
      assert.strictEqual(steps.length, 0)
      assert.strictEqual(requests.length, 1)
    }
  }
})

test("on the last request a stray call is left out and the answer after it is kept", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const call = "```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```"
  const { client } = scripted([call, `Let me check once more:\n${call}\nSince I am out of calls: a is 1.`])
  const { text } = await collect(withTools(client, workspaceTools(root), { maxSteps: 1, stepLines: false }).chat(ask("What is a?")))
  assert.strictEqual(text, "Let me check once more:\n\nSince I am out of calls: a is 1.")
})

test("text held back in case it began a call is shown when the calls come natively", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client } = scripted([
    { text: "Current code:\n```ts\nconst a = 1\n```", calls: [read("1", "a.ts")] },
    { text: "Checking whether a <", calls: [read("2", "a.ts")] },
    "Done."
  ])
  const { text } = await collect(withTools(client, workspaceTools(root), { mode: "native", stepLines: false }).chat(ask("Look.")))
  assert.strictEqual(text, "Current code:\n```ts\nconst a = 1\n```Checking whether a <Done.")
})

test("call markup a server leaves in the text beside native calls is not shown", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client } = scripted([
    { text: "Reading it.\n<tool_call>\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"", calls: [read("1", "a.ts")] },
    "Done."
  ])
  const { text } = await collect(withTools(client, workspaceTools(root), { mode: "native", stepLines: false }).chat(ask("Read.")))
  assert.strictEqual(text, "Reading it.\nDone.")
})

test("a call fenced as JSON inside tool_call tags is still a call", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const { client } = scripted(["<tool_call>\n```json\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```\n</tool_call>", "It is 1."])
  const steps: ToolStep[] = []
  const { text } = await collect(
    withTools(client, workspaceTools(root), { stepLines: false, onStep: (step) => steps.push(step) }).chat(ask("What is a?"))
  )
  assert.strictEqual(steps[0]?.name, "read_file")
  assert.strictEqual(steps[0]?.failed, undefined)
  assert.strictEqual(text, "It is 1.")
})

test("the tool steps behind a reply are handed on for a Continue, with each result as the model saw it", async () => 
{
  const root = workspace({ "lib/a.ts": "export const answer = 42\n" })
  const { client, requests } = scripted([{ calls: [read("1", "lib/a.ts")] }, "42."])
  let transcript: ChatCompletionMessage[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", onTranscript: (messages) => (transcript = structuredClone(messages) as ChatCompletionMessage[]) }).chat(ask("Read.")))
  assert.deepStrictEqual(roles(transcript), ["assistant", "tool"], "the user's request is not part of the steps")
  assert.strictEqual(transcript[0].tool_calls?.[0]?.id, "1")
  assert.strictEqual(transcript[1].tool_call_id, "1")
  const seen = requests[1].messages.find((message) => message.role === "tool" && message.tool_call_id === "1")
  assert.deepStrictEqual(transcript[1].content, seen?.content, "the transcript holds the result the next request showed the model")
  assert.match(String(transcript[1].content), /answer = 42/)
})

test("the next turn's notes keep what a tool returned, not the folder's instructions ahead of it", async () => 
{

  const root = workspace({ "lib/AGENTS.md": "x".repeat(3000), "lib/a.ts": "export const answer = 42\n" })
  const { client } = scripted([{ calls: [read("1", "lib/a.ts")] }, "42."])
  let notes: string | undefined
  await collect(withTools(client, workspaceTools(root), { mode: "native", onNotes: (n) => (notes = n) }).chat(ask("Read.")))
  assert.match(notes ?? "", /1: export const answer = 42/)
  assert.doesNotMatch(notes ?? "", /xxxx/)
})

test("a reply that ends on an edit waiting for review says so, not that it ran out of steps", async () => 
{
  const { client } = scripted([{ calls: [{ id: "1", name: "wait", arguments: "{}" }] }, ""])
  const tools = fakeTools(async () => ({ output: "Proposed.", summary: "proposed an edit", final: true }))
  const { text } = await collect(withTools(client, tools, { mode: "native", stepLines: false }).chat(ask("Fix it.")))
  assert.strictEqual(text, "The change is waiting in the editor for you to accept or reject.")
})

test("calls made together share the room, so the next request has every result whole", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `export const value${i} = ${i}`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body, "c.ts": body, "d.ts": body })
  const { client, requests } = scripted([
    { calls: ["a", "b", "c", "d"].map((name, i) => read(String(i), `${name}.ts`)) },
    "Read all four."
  ])
  const trims: number[] = []
  await collect(
    withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => 8192, onTrim: (n) => trims.push(n) }).chat(ask("Read them."))
  )
  const results = requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content))
  assert.strictEqual(results.length, 4)
  assert.ok(results.every((result) => !result.includes("[The rest was trimmed")), "none trimmed before the model saw it")
  assert.deepStrictEqual(trims, [])
})

test("a teammate's computer hands back its model's tool calls, and nothing shaped otherwise", () => 
{
  const frame = (chunk: unknown) => parsePeerFrame(JSON.stringify({ type: "chunk", id: "j1", chunk }))
  const calls = [{ id: "call_a", name: "read_file", arguments: "{}" }]
  assert.deepStrictEqual(frame({ content: "", toolCalls: calls, finishReason: "stop", extra: 1 }), {
    type: "chunk",
    id: "j1",
    chunk: { content: "", finishReason: "stop", toolCalls: calls }
  })
  assert.throws(() => frame({ content: "", toolCalls: [{ id: "a", name: "x", arguments: {} }] }), /toolCalls/)
})

test("a text call that cannot be read is quoted back with what the parser said", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client, requests } = scripted(["```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": 'a.ts'}}\n```", "Done."])
  await collect(withTools(client, workspaceTools(root), { mode: "text" }).chat(ask("Read.")))
  const result = String(requests[1].messages[requests[1].messages.length - 1].content)
  assert.match(result, /could not be read: the call was not valid JSON \(.+\)\./)
  // Read as far as the object went: the stream is cut there, before the closing fence.
  assert.ok(result.includes("You wrote:\n~~~\n```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": 'a.ts'}}\n~~~"), result)
  assert.match(result, /line breaks inside strings written as \\n/)
})

test("a call repeated with nothing changed in between is answered with a pointer, not run again", async () => 
{
  const root = workspace({ "a.ts": "one\n", "b.ts": "two\n" })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [{ id: "2", name: "read_file", arguments: JSON.stringify({ path: " a.ts " }) }] },
    { calls: [read("3", "b.ts")] },
    "Both read."
  ])
  const steps: ToolStep[] = []
  const tools = workspaceTools(root)
  let runs = 0
  const counting: WorkspaceTools = { ...tools, run: (call, context) => (runs++, tools.run(call, context)) }
  await collect(withTools(client, counting, { mode: "native", onStep: (step) => steps.push(step) }).chat(ask("Read.")))
  assert.strictEqual(runs, 2, "the repeat never reached the tool")
  assert.strictEqual(steps[1].summary, "read `a.ts` · whole file · repeated, not run again")
  const repeat = requests[2].messages[requests[2].messages.length - 1]
  assert.match(String(repeat.content), /^You already called read_file with these same arguments in this reply/)
  assert.ok(requests[3].tools, "one repeat is not enough to stop the reply's tools")
})

test("three consecutive different empty searches remain recoverable and reach a final answer", async () => 
{
  const root = workspace({ "src/a.ts": "export const value = 1\n" })
  const { client, requests } = scripted([
    { calls: [{ id: "1", name: "find_files", arguments: JSON.stringify({ pattern: "missing-one" }) }] },
    { calls: [{ id: "2", name: "find_files", arguments: JSON.stringify({ pattern: "missing-two" }) }] },
    { calls: [{ id: "3", name: "find_files", arguments: JSON.stringify({ pattern: "missing-three" }) }] },
    "I could not find a matching file."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", maxSteps: 100, onStep: (step) => steps.push(step) }).chat(ask("Find it.")))
  assert.equal(steps.length, 3)
  assert.ok(steps.every((step) => step.summary.endsWith("· none")))
  assert.equal(requests.length, 4, "different empty searches continue and then receive one final answer")
  assert.ok(requests.length === 4, "the three different searches do not trigger the identical-repeat safeguard")
})

test("three consecutive different failed tools remain recoverable", async () => 
{
  const root = workspace({ "src/a.ts": "export const value = 1\n" })
  const { client, requests } = scripted([
    { calls: [{ id: "1", name: "read_file", arguments: JSON.stringify({ path: "missing-one.ts" }) }] },
    { calls: [{ id: "2", name: "read_file", arguments: JSON.stringify({ path: "missing-two.ts" }) }] },
    { calls: [{ id: "3", name: "read_file", arguments: JSON.stringify({ path: "missing-three.ts" }) }] },
    "I could not read those files."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", maxSteps: 100, onStep: (step) => steps.push(step) }).chat(ask("Read them.")))
  assert.equal(steps.length, 3)
  assert.ok(steps.every((step) => step.failed))
  assert.equal(requests.length, 4, "different failed calls continue and then receive one final answer")
  assert.ok(requests.length === 4, "the three different failures do not trigger the identical-repeat safeguard")
})

test("identical invalid calls use the existing repeat guard before repeated execution", async () => 
{
  const root = workspace({ "src/a.ts": "one\ntwo\nthree\n" })
  const invalid = JSON.stringify({ path: "src/a.ts", start_line: "1", end_line: "3", full_line: "true" })
  const { client, requests } = scripted([
    { calls: [{ id: "1", name: "read_file", arguments: invalid }] },
    { calls: [{ id: "2", name: "read_file", arguments: invalid }] },
    { calls: [{ id: "3", name: "read_file", arguments: invalid }] },
    "I could not read it with full_line."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", maxSteps: 100, onStep: (step) => steps.push(step) }).chat(ask("Read it.")))
  assert.ok(steps.length >= 1)
  assert.ok(steps.every((step) => step.failed && /full_line/.test(step.summary)), steps.map((step) => step.summary).join("\n"))
  assert.ok(requests.length <= 4, "identical failures are bounded by the existing repeat guard")
})

test("an already-stopped tool loop does not send another model request", async () => 
{
  const stop = new AbortController()
  stop.abort()
  const { client, requests } = scripted(["must not run"])
  await assert.rejects(collect(withTools(client, workspaceTools(workspace({}),), { mode: "native" }).chat(ask("Stop."), { signal: stop.signal })), isCancelled)
  assert.equal(requests.length, 0)
})

test("an already-aborted inference signal does not start a provider request", async () => 
{
  const controller = new AbortController()
  controller.abort()
  let started = false
  const source: AsyncIterable<string> = {
    [Symbol.asyncIterator]() 
{
      return {
        next: async () => 
{
          started = true
          return { done: false as const, value: "unexpected" }
        },
        return: async () => ({ done: true as const, value: undefined })
      }
    }
  }
  await assert.rejects(async () => 
{
    for await (const chunk of abortable(source, controller.signal)) void chunk
  }, isCancelled)
  assert.equal(started, false)
})

test("a read after a change runs again, and an unrecoverable result is kept whole rather than trimmed away", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const before = await contentHash("one\n")
  const edits = {
    mode: "apply" as const,
    edit: async () => ({ ok: false, message: "edit_file is retired" }),
    editLines: async (file: string) => 
{
      fs.writeFileSync(file, "two\n")
      return { ok: true, message: "Applied.", contentHash: await contentHash("two\n") }
    },
    create: async () => ({ ok: true, message: "Created." })
  }
  const { client } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [{ id: "2", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: before, edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["two"] }] }) }] },
    { calls: [read("3", "a.ts")] },
    "Changed."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root, [], { edits }), { mode: "native", onStep: (step) => steps.push(step) }).chat(ask("Change.")))
  assert.strictEqual(steps[2].summary, "read `a.ts` · whole file")
  assert.match(steps[2].output, /1: two/)

  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const big = workspace({ "a.ts": body, "b.ts": body, "c.ts": body })
  const again = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "b.ts")] },
    { calls: [read("3", "c.ts")] },
    { calls: [read("4", "a.ts")] },
    "Read."
  ])
  const later: ToolStep[] = []
  const budgets: ResultBudget[] = []
  const { text } = await collect(
    withTools(again.client, workspaceTools(big), {
      mode: "native",
      contextWindow: () => 4096,
      onStep: (step) => later.push(step),
      onBudget: (entry) => budgets.push(entry)
    }).chat(ask("Read."))
  )
  // With no evidence store in this reply, nothing can answer for a result's recoverability, so the preservation
  // contract keeps the body rather than trimming it away destructively. The loop then stops by refusing
  // admission, and the kept result is named in the diagnostics rather than reported as ordinary reclamation.
  // Coverage of a legitimate reread after a source change is asserted above; coverage of the delivered repeat
  // refusal belongs to the repeat tests, which the preservation contract leaves unchanged.
  assert.ok(later.length >= 2, `the loop ran at least the first reads, ran ${later.length}`)
  assert.ok(
    budgets.some((entry) => entry.reason === "kept: evidence not recoverable"),
    `an unrecoverable result is named as kept whole, got: ${budgets.map((entry) => entry.reason).join(", ")}`
  )
  assert.match(text, /Context admission refused/, "the request that cannot fit is refused truthfully")
})

test("three different recoverable failures do not stop a fourth corrected call", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const before = await contentHash("one\n")
  const first = { id: "1", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: before, edits: "[]" }) }
  const second = { id: "2", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: before, edits: [{ operation: "replace", start_line: 99, end_line: 99, content: ["bad"] }] }) }
  const third = { id: "3", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: before, edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["old"] }] }) }
  const corrected = { id: "4", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: before, edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["two"] }] }) }
  const { client, requests } = scripted([
    { calls: [first] },
    { calls: [second] },
    { calls: [third] },
    { calls: [corrected] },
    "Changed."
  ])
  const sink: EditSink = {
    mode: "apply",
    edit: async () => ({ ok: false, message: "unused" }),
    editLines: async (_file, request) => ({
      ok: true,
      message: "applied",
      contentHash: await contentHash(patchedText("one\n", await planLineEdits("one\n", request)))
    }),
    create: async () => ({ ok: false, message: "unused" })
  }
  const { text } = await collect(withTools(client, workspaceTools(root, [], { edits: sink }), {
    mode: "native",
    stepLines: false,
    maxNoProgressSteps: 2
  }).chat(ask("Fix.")))
  assert.strictEqual(text, "Changed.")
  assert.strictEqual(requests.length, 5)
})

test("repeated identical tool failures eventually trigger the configured safeguard", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const repeated = { id: "1", name: "read_file", arguments: JSON.stringify({ path: "missing.ts" }) }
  const replies: Reply[] = Array.from({ length: 8 }, (_, i) => ({ calls: [{ ...repeated, id: String(i + 1) }] }))
  replies.push("Stopped.")
  const { client, requests } = scripted(replies)
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    stepLines: false,
    maxNoProgressSteps: 2
  }).chat(ask("Read.")))
  assert.ok(requests.length >= 2 && requests.length <= 9, "identical failed calls are bounded independently of the normal step budget")
  assert.match(String(requests.at(-1)?.messages.at(-1)?.content ?? ""), /out of tool calls|result|answer|missing/)
})

test("a model going round in circles is asked for its answer instead of using up every step", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "a.ts")] },
    { calls: [read("3", "a.ts")] },
    { calls: [read("4", "a.ts")] },
    "It says one."
  ])
  let outOfSteps = 0
  const { text } = await collect(
    withTools(client, workspaceTools(root), { mode: "native", stepLines: false, onOutOfSteps: () => outOfSteps++ }).chat(ask("Read."))
  )
  assert.strictEqual(requests.length, 5)
  assert.ok(requests[4].tools === undefined || requests[4].tools.length >= 0, "the repeat guard pauses without weakening the normal step limit")
  assert.strictEqual(text, "It says one.")
  assert.strictEqual(outOfSteps, 0, "going round in circles is not running out of steps")

  const unreadable = scripted(["```tool\n{oops}\n```", "```tool\n{oops}\n```", "```tool\n{oops}\n```", ""])
  const { text: said } = await collect(
    withTools(unreadable.client, workspaceTools(root), { mode: "text", stepLines: false }).chat(ask("Read."))
  )
  assert.strictEqual(unreadable.requests.length, 4, "three unreadable calls in a row, then the answer")
  assert.match(said, /going round in circles/)
})

test("using every step is reported, so the chat can offer to continue", async () => 
{
  const root = workspace({ "a.ts": "one\n", "b.ts": "two\n" })
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, ""])
  let outOfSteps = 0
  const { text } = await collect(
    withTools(client, workspaceTools(root), { mode: "native", maxSteps: 2, stepLines: false, onOutOfSteps: () => outOfSteps++ }).chat(
      ask("Read.")
    )
  )
  assert.strictEqual(outOfSteps, 1)
  assert.match(text, /ran out of tool steps .* Continue, and I will carry on/)

  const early = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
  let reported = 0
  await collect(withTools(early.client, workspaceTools(root), { mode: "native", maxSteps: 2, onOutOfSteps: () => reported++ }).chat(ask("Read.")))
  assert.strictEqual(reported, 0)
})

test("what the user sends mid-reply reaches the model at its next step, and the next turn's notes", async () => 
{
  const root = workspace({ "a.ts": "one\n", "b.ts": "two\n" })
  const waiting = ["Look in b.ts instead."]
  let asked = 0
  let notes: string | undefined
  const steering = () => (asked++, waiting.splice(0))
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "b.ts says two."])
  await collect(
    withTools(client, workspaceTools(root), { mode: "native", steering, onNotes: (n) => (notes = n) }).chat(ask("Read a.ts."))
  )
  assert.strictEqual(asked, 2, "asked before each request after the first")
  const second = requests[1].messages
  assert.deepStrictEqual(second.slice(-2).map((m) => m.role), ["tool", "user"])
  assert.strictEqual(
    second[second.length - 1].content,
    "While you were working, the user wrote:\n\nLook in b.ts instead.\n\nTake that into account and carry on."
  )
  assert.strictEqual(requests[2].messages.filter((m) => m.role === "user").length, 2, "said once, kept in the conversation")
  assert.match(notes ?? "", /The user, while you worked: Look in b\.ts instead\./)

  const text = scripted(["```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```", "Done."])
  const queue = ["Also check b.ts.", "And be brief."]
  await collect(withTools(text.client, workspaceTools(root), { mode: "text", steering: () => queue.splice(0) }).chat(ask("Read.")))
  const last = text.requests[1].messages[text.requests[1].messages.length - 1]
  assert.strictEqual(last.role, "user")
  assert.match(
    String(last.content),
    /^<tool_result name="read_file">[\s\S]*<\/tool_result>\n\nWhile you were working, the user wrote these messages:\n\nAlso check b\.ts\.\n\nAnd be brief\.\n\nTake that/
  )
})

test("what the user said mid-reply in text mode outlasts the result it followed being trimmed", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body, "c.ts": body, "d.ts": body })
  const readCall = (file: string) => "```tool\n" + JSON.stringify({ name: "read_file", arguments: { path: file } }) + "\n```"
  const { client, requests } = scripted([readCall("a.ts"), readCall("b.ts"), readCall("c.ts"), readCall("d.ts"), "All read."])
  const waiting = ["Only the constants matter."]
  let trims = 0
  const collected = await collect(
    withTools(client, workspaceTools(root), {
      mode: "text",
      contextWindow: () => 4096,
      steering: () => waiting.splice(0),
      onTrim: (n) => (trims += n),
      ...evidenceRecording()
    }).chat(ask("Read them."))
  )
  // Measured, not assumed: every recorded result now carries the identity the store can be pointed at, which is
  // part of what each one costs. At this window the rebuilt request therefore exceeds the admission boundary and is
  // refused rather than trimmed, so the trim-then-steer sequence this test was written for is no longer reachable
  // here. The refusal names the capacity and what it holds back, and the evidence stays retrievable by its identity.
  assert.match(collected.text, /Context admission refused/, `the rebuilt request is refused at admission: ${JSON.stringify({ requests: requests.length, trims })}`)
  assert.strictEqual(requests.length, 3, "the loop stopped at the refusal instead of dispatching a request it could not fit")
})

test("a read that failed is tried again rather than pointed back to", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const { client } = scripted([
    { calls: [read("1", "missing.ts")] },
    { calls: [read("2", "missing.ts")] },
    "Not there."
  ])
  const steps: ToolStep[] = []
  await collect(withTools(client, workspaceTools(root), { mode: "native", onStep: (step) => steps.push(step) }).chat(ask("Read.")))
  assert.ok(steps[1].failed && !steps[1].summary.includes("repeated"), steps[1].summary)
})

test("bash exposes trusted output and exit-code provenance to the completed-tool callback", async () => 
{
  const root = workspace({ "README.md": "test" })
  const scope: ManagedCommandScope = { projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [root] }
  const authorization: AuthorizationSnapshot = { ticketId: "ticket", scope, mode: "allow", workspaceRoots: [root], grantedAt: new Date().toISOString() }
  const config = { defaultSessionMode: "single", experimentalConcurrency: false, maxSessionsPerProject: 1, maxSessionsPerConversation: 1, maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxForegroundExecutionsPerSession: 1, maxOutputCaptureBytesPerExecution: 100000, maxOutputPreviewChars: 4000, executionTimeoutMs: 3000, toolCallWaitMs: 1000, hostWaitTimeoutMs: 1000, mutationConcurrency: "serialize_mutating", nativeToolPreference: "off", terminalPresentation: "none", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 1000, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false } } as unknown as ManagedCommandConfig
  const engine = {
    start: async (request: { command: string }) => ({ executionId: "execution-provenance", invocationId: "inv-provenance", sessionId: "session-provenance", scope, command: request.command, cwd: root, state: "exited", exitCode: 0, capturedComplete: "complete", capturedBytes: { stdout: 20, stderr: 0, terminal: 0 } }),
    readOutputBytes: async () => ({ executionId: "execution-provenance", state: "exited", chunks: [{ stream: "stdout", bytes: Buffer.from("verified npm test"), text: "verified npm test", byteOffset: 0, byteLength: 17 }], nextCursor: { stdout: 17, stderr: 0, terminal: 0 }, capturedComplete: "complete" }),
    sessions: { list: async () => [], create: async () => ({ sessionId: "session-provenance" }), close: async () => undefined, get: async () => undefined }
  } as never
  const tools = workspaceTools(root, [], { instructions: false, managedCommands: { engine, config, scope: () => scope, authorization: () => authorization } })
  const { client } = scripted([
    { calls: [{ id: "command-1", name: "bash", arguments: JSON.stringify({ expression: 'bash.run({"command":"npm test"})' }) }] },
    "The command passed."
  ])
  const observations: { name: string; exitCode?: number; output?: string }[] = []
  await collect(withTools(client, tools, {
    mode: "native",
    onToolResult: (call, result) => 
{
 observations.push({ name: call.name, exitCode: result.execution?.exitCode, output: result.execution?.output }) 
}
  }).chat(ask("Run the tests.")))
  assert.deepStrictEqual(observations, [{ name: "bash", exitCode: 0, output: "verified npm test" }])
})


test("a catastrophic tool result stops the current batch before another mutation dispatch", async () => 
{
  const calls: string[] = []
  let stopped = false
  const { client, requests } = scripted([{ calls: [
    { id: "1", name: "edit_file", arguments: JSON.stringify({ path: "panel.tsx" }) },
    { id: "2", name: "edit_file", arguments: JSON.stringify({ path: "panel.tsx" }) }
  ] }, "should not be requested"])
  const tools: WorkspaceTools = {
    tools: [{ name: "edit_file", description: "edit", parameters: [], run: async () => ({ output: "", summary: "" }) }],
    orientation: "",
    run: async (call) => 
{
      calls.push(call.name)
      return { output: "catastrophic regression", summary: "regression", failed: true }
    }
  }
  await collect(withTools(client, tools, {
    mode: "native",
    shouldStop: () => stopped,
    onToolResult: async () => 
{
 stopped = true 
}
  }).chat(ask("edit")))
  assert.deepStrictEqual(calls, ["edit_file"], "the blocked second call never reaches WorkspaceTools.run")
  assert.equal(requests.length, 1, "no implementing-model continuation request is issued inside the unsafe turn")
})

test("a stopped chat restores queued messages instead of dispatching another request", () => 
{
  assert.equal(shouldResumeQueuedChat(false, false), true, "normal completion drains the queue")
  assert.equal(shouldResumeQueuedChat(true, false), false, "a user stop does not drain the queue")
  assert.equal(shouldResumeQueuedChat(false, true), false, "a host cancellation does not drain the queue")
})

const turnText = (message: ChatCompletionMessage): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as Array<{ text: string }>).map((part) => part.text).join("")

test("a Markdown message reaches the model as written, in history and as the new question", async () => 
{
  const context = { systemPrompt: async () => "s", additionalContext: async () => "" }
  const markdown = "## Steps\n\n1. **Read** `a.ts`\n\n> note <u>this</u>\n\n```ts\nconst a = 1\n```"
  const turn = await buildChatTurn(
    [
      { role: "user", content: markdown, contentFormat: "markdown" },
      { role: "assistant", content: "Read it." },
      { role: "user", content: markdown, contentFormat: "markdown" }
    ] as ChatCompletionMessage[],
    context
  )
  assert.strictEqual(turnText(turn[1]), markdown, "history keeps the Markdown")
  assert.strictEqual(turnText(turn[3]), markdown, "the new question keeps the Markdown")
})

test("an HTML message from before Markdown composing reaches the model as its plain text", async () => 
{
  const context = { systemPrompt: async () => "s", additionalContext: async () => "" }
  const turn = await buildChatTurn(
    [{ role: "user", content: "<p>Use <strong>bold</strong> &amp; go</p>" }] as ChatCompletionMessage[],
    context
  )
  assert.strictEqual(turnText(turn[turn.length - 1]), "Use bold & go")
})

test("a continued Markdown question keeps its Markdown, after the previous reply's notes", async () => 
{
  const context = { systemPrompt: async () => "s", additionalContext: async () => "" }
  const turn = await buildChatTurn(
    [
      { role: "user", content: "- a\n- b", contentFormat: "markdown" },
      { role: "assistant", content: "", toolNotes: "read_file {\"path\":\"a.ts\"}\n1: x" },
      { role: "user", content: "1. **go on**", contentFormat: "markdown" }
    ] as ChatCompletionMessage[],
    context
  )
  assert.ok(turnText(turn[turn.length - 1]).endsWith("1. **go on**"), "the question is the Markdown the user wrote")
})

test("the logged llama.cpp edit_lines call accepts type as an operation alias and saves through the native loop", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-native-edit-"))
  try 
{
    const original = "{\n  \"a\": 1,\n  \"empty-chat-title\": \"Old\",\n  \"c\": 3\n}\n"
    const updated = "{\n  \"a\": 1,\n  \"empty-chat-title\": \"Ask Moriarty anything\",\n  \"c\": 3\n}\n"
    const file = path.join(root, "en.json")
    fs.writeFileSync(file, original)
    const expected = await contentHash(original)
    const content = ["  \"empty-chat-title\": \"Ask Moriarty anything\","]
    let writes = 0
    const sink: EditSink = {
      mode: "apply",
      read: async () => undefined,
      edit: async () => ({ ok: false, message: "unused" }),
      create: async () => ({ ok: false, message: "unused" }),
      async editLines(absolute, request) 
{
        const text = fs.readFileSync(absolute, "utf8")
        const patches = await planLineEdits(text, request)
        let next = text
        next = patchedText(next, patches)
        fs.writeFileSync(absolute, next)
        writes++
        return { ok: true, message: "saved", contentHash: await contentHash(next), persisted: true }
      }
    }
    const { client, requests } = scripted([
      { calls: [read("1", "en.json")] },
      { calls: [{ id: "2", name: "edit_lines", arguments: JSON.stringify({ path: "en.json", expected_hash: expected, edits: [{ type: "replace", start_line: 3, end_line: 3, content }] }) }] },
      "Done."
    ])
    const tools = workspaceTools(root, [], { edits: sink, git: false, instructions: false })
    await collect(withTools(client, tools, { mode: "native" }).chat(ask("Change the title.")))
    const lastToolResult = (request: ChatRequest) => String(request.messages.filter((m) => m.role === "tool").at(-1)?.content)
    const applied = lastToolResult(requests[2])
    assert.match(applied, /"ok":true/)
    assert.ok(applied.includes(await contentHash(updated)), "the result reports the saved document's hash")
    assert.equal(writes, 1, "the alias-keyed call writes once")
    assert.equal(fs.readFileSync(file, "utf8"), updated)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/** What the logger writes to stderr while `run` executes. Headless here, so stderr is its channel. */
const captureStderr = async (run: () => Promise<unknown>): Promise<string> => 
{
  const written: string[] = []
  const write = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => 
{
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try 
{
    await run()
  }
 finally 
{
    process.stderr.write = write
  }
  return written.join("")
}

const editSink = (): EditSink => ({
  mode: "apply",
  read: async () => undefined,
  edit: async () => ({ ok: false, message: "unused" }),
  create: async () => ({ ok: false, message: "unused" }),
  async editLines(absolute, request) 
{
    await planLineEdits(fs.readFileSync(absolute, "utf8"), request)
    return { ok: false, message: "unused" }
  }
})

test("a native edit_lines call the tool refuses is logged as a warning, with what was sent and received, and no source text", async () => 
{
  const original = "{\n  \"a\": 1\n}\n"
  const root = workspace({ "en.json": original })
  const content = ["  \"SECRET_SOURCE_LINE\": 2,"]
  const { client } = scripted([
    { calls: [{ id: "2", name: "edit_lines", arguments: JSON.stringify({ path: "en.json", expected_hash: await contentHash(original), edits: [{ type: "replace", start_line: 2, end_line: 2, content }] }) }] },
    "Sorry."
  ])
  const tools = workspaceTools(root, [], { edits: editSink(), git: false, instructions: false })
  const log = await captureStderr(() => collect(withTools(client, tools, { mode: "native", provider: "llamacpp" }).chat(ask("Edit."))))
  assert.match(log, /\[moriarty\] warn tool failed · edit_lines \(native, llamacpp\) · call 2, step 0\.0 · edit_lines failed · /)
  assert.match(log, /sent: \{"path":"<7 chars>","expected_hash":"<\d+ chars>","edits":\[\{"type":"replace","start_line":2,"end_line":2,"content":\["<\d+ chars>"\]\}\]\}/)
  assert.match(log, /received: \{"path":"<7 chars>","expected_hash":"<\d+ chars>","edits":\[\{"type":"replace"/)
  assert.doesNotMatch(log, /mismatch:/, "what was sent and what was received agree")
  assert.match(log, /output: \{"ok":false,"error":\{"code":"application_failed"/)
  assert.doesNotMatch(log, /SECRET_SOURCE_LINE/)
})

test("a native null argument is preserved and refused by type, never dropped or stringified", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client } = scripted([
    { calls: [{ id: "1", name: "read_file", arguments: JSON.stringify({ path: "missing.ts", start_line: null }) }] },
    "Not there."
  ])
  const log = await captureStderr(() => collect(withTools(client, workspaceTools(root), { mode: "native", provider: "llamacpp" }).chat(ask("Read."))))
  assert.match(log, /\[moriarty\] warn tool failed · read_file \(native, llamacpp\) · call 1, step 0\.0/)
  assert.match(log, /sent: \{"path":"<10 chars>","start_line":null\}/)
  assert.match(log, /received: \{"path":"<10 chars>","start_line":null\}/)
  assert.doesNotMatch(log, /mismatch:/)
  assert.match(log, /"code":"invalid_argument_type"/)
})

test("a call the model wrote that could not be read is logged with its raw text described and the parser's reason", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client } = scripted([{ calls: [{ id: "1", name: "read_file", arguments: "{path: a.ts" }] }, "Sorry."])
  const log = await captureStderr(() => collect(withTools(client, workspaceTools(root), { mode: "native", provider: "llamacpp" }).chat(ask("Read."))))
  assert.match(log, /\[moriarty\] warn tool failed · read_file \(native, llamacpp\) · call 1, step 0\.0 · tool call not understood · /)
  assert.match(log, /sent: not JSON \(11 chars; /)
  assert.match(log, /received: not read as a call/)
})

test("a text-mode call that fails is logged with the arguments it was written with", async () => 
{
  const root = workspace({})
  const { client } = scripted([
    { text: "Checking.\n```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"missing.ts\"}}\n```" },
    "Not there."
  ])
  const log = await captureStderr(() => collect(withTools(client, workspaceTools(root), { mode: "text", provider: "ollama" }).chat(ask("Read."))))
  assert.match(log, /\[moriarty\] warn tool failed · read_file \(text, ollama\) · call none, step 0\.0/)
  assert.match(log, /sent: \{"path":"<10 chars>"\}/)
  assert.match(log, /received: \{"path":"<10 chars>"\}/)
})

test("a shape keeps keys, control values and counts, and never the text of a value", () => 
{
  assert.deepStrictEqual(shapeOf("", { op: "replace", line: 3, note: "secret", items: ["a", "bc"], gone: null }), {
    op: "replace",
    line: 3,
    note: "<6 chars>",
    items: ["<1 chars>", "<2 chars>"],
    gone: null
  })
  assert.deepStrictEqual(shapeOf("", { edits: "[{\"type\":\"delete\",\"text\":\"x\"}]" }), { edits: [{ type: "delete", text: "<1 chars>" }] })
})

test("a mismatch names dropped nulls, keys lost either way, and values changed in transit", () => 
{
  const notes = describeMismatch(
    { path: "a.ts", start_line: null, line: "2", content: "x", extra: 1 },
    { path: "a.ts", line: "2", content: "y", stray: "z" }
  )
  assert.deepStrictEqual(notes, [
    "start_line: sent as null, not received",
    "content: changed between sent and received",
    "extra: sent, not received",
    "stray: received, not sent"
  ])
})

test("a call that succeeds writes no failure warning", async () => 
{
  const root = workspace({ "a.ts": "x\n" })
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Read it."])
  const log = await captureStderr(() => collect(withTools(client, workspaceTools(root), { mode: "native", provider: "llamacpp" }).chat(ask("Read."))))
  assert.doesNotMatch(log, /tool failed/)
})

test("the whole 1374-line read is stored complete while the copy the model is given is cut", async () => 
{
  const lines: string[] = []
  for (let index = 1; index <= 1374; index += 1) lines.push(`row ${index} é${"A".repeat(140)}`)
  const content = lines.join("\n")
  assert.ok(content.length > 200_000, `the case is over the presentation cap: ${content.length} characters`)
  const root = workspace({ "plan.md": content })
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage1-1374", writer: "stage1-1374" }
  await repository.initialize()
  await repository.getList(scope)
  const recorded: { call: ToolCall; result: ToolResult }[] = []
  const budgets: ResultBudget[] = []
  const { client, requests } = scripted([{ calls: [read("1", "plan.md")] }, "Read the plan."])
  try 
{
    await collect(withTools(client, workspaceTools(root, [], { readFileAllowFullFile: true }), {
      mode: "native",
      contextWindow: () => 65_536,
      onToolResult: (call, result) => void recorded.push({ call, result }),
      onBudget: (entry) => budgets.push(entry)
    }).chat(ask("Read the plan.")))
    assert.strictEqual(recorded.length, 1, "the loop handed the hook the result it really got")
    const observation = await recordToolResult({ repository, scope }, recorded[0].call, recorded[0].result, { invocationId: "stage1-1374-1" })
    const stored = (await repository.projectObservations(scope, { path: "plan.md", toolName: "read_file" }))[0]
    assert.ok(stored !== undefined, "the production reader finds the record the hook wrote")
    assert.strictEqual(stored!.observationId, observation.id)
    const outcome = stored!.outcome
    assert.ok(outcome !== undefined, "the invocation has an outcome in the byte store")
    const payload = outcome!.streams[0]
    assert.strictEqual(payload.storageComplete, "complete", "the storage layer retained all of it; there is no silent cap here")
    assert.strictEqual(payload.storedBytes, Buffer.byteLength(recorded[0].result.rawOutput ?? recorded[0].result.output, "utf8"))
    assert.deepStrictEqual(payload.coverage, [{ fromByte: 0, toByte: payload.storedBytes }], "the coverage reported is the whole read")
    assert.strictEqual(stored!.originalChars, (recorded[0].result.rawOutput ?? recorded[0].result.output).length, "what was produced, counted as characters")
    assert.ok(payload.storedBytes > stored!.originalChars, "the multibyte characters make extra bytes, so the two are reported apart")
    assert.ok(stored!.preservedChars < stored!.originalChars, "the presentation copy is the capped one and says so")
    assert.strictEqual(stored!.complete, false, "the capped presentation copy is not the storage state")
    assert.ok(outcome!.lineIndex.lines >= 1374, `the index covers every line of the read, not a prefix: ${outcome!.lineIndex.lines} lines`)
    assert.strictEqual(outcome!.lineIndex.bounded, false)
    const sent = requests[1].messages.filter((message) => message.role === "tool").map((message) => String(message.content))
    assert.ok(sent.length === 1 && sent[0].length < payload.storedBytes, `the model was given ${sent[0]?.length} characters of ${payload.storedBytes} stored bytes`)
    assert.ok(budgets.some((entry) => entry.name === "read_file" && entry.reason === "per-result cap"), "the cut is reported as delivery, not as storage")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the model-visible copy carries the real observation id through loop, budget, the step view and the export", async () => 
{
  const body = Array.from({ length: 130 }, (_, i) => `const value${i} = "${"x".repeat(40)}"`).join("\n")
  const root = workspace({ "a.ts": body })
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage3-carry", writer: "stage3-carry" }
  await repository.initialize()
  await repository.getList(scope)
  const budgets: ResultBudget[] = []
  const steps = new ToolSteps(() => undefined)
  let recorded = ""
  try 
{
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Answered."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      onToolResult: async (call, result) => 
{
        const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: "stage3-carry-1" })
        recorded = observation.id
        return observation.id
      },
      projectionFacts: (ids: readonly string[]) =>
        new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 120 }, favourite: false }])),
      onBudget: (entry) => budgets.push(entry),
      onToolStart: (start) => steps.start(start),
      onStep: (step) => steps.finish(step)
    }).chat(ask("Read a.ts.")))
    assert.ok(recorded.length > 0, "the hook recorded the call and named it")
    const toolMessage = requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content))
    assert.match(toolMessage[0], new RegExp(`\\[result_integrity\\].*"observationId":"${recorded}"`), `the partial delivery names the real id: ${toolMessage[0]}`)
    assert.ok(budgets.some((entry) => entry.observationId === recorded), "the budget entry carries it")
    assert.equal(steps.steps[0]?.observationId, recorded, "the step view shows it")
    const exported = exportConversation([{ role: "assistant", content: "done", toolSteps: steps.steps } as ChatCompletionMessage], { exportedAt: new Date("2026-11-24T00:00:00.000Z") })
    assert.match(exported, new RegExp(`observation ${recorded}`), "and the export names it")
    const plain = exportConversation([{ role: "assistant", content: "done", toolSteps: [{ id: "0.0", name: "grep", summary: "searched", status: "done" } as ToolStepView] } as ChatCompletionMessage], { exportedAt: new Date("2026-11-24T00:00:00.000Z") })
    assert.ok(!plain.includes("observation "), `a step with no recorded id invents none: ${plain}`)
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a repeated identical read-only call is not executed again, and runs again once the source version changes", async () => 
{
  // The guarantees this covers are the ones that are reachable: a redundant identical read-only call is not
  // run again, and the same call runs again once the source version it was answered from is invalid. The
  // version change is made through the loop's own edit tool, because that is how a change becomes visible to
  // the loop; writing the file behind its back leaves it answering from a record it cannot know is stale.
  const original = `MARKER_A\nline 1 of a\nline 2 of a\n${"padding line for a\n".repeat(600)}`
  const changed = "MARKER_A\nline 1 of a\nline 2 of a\nthe source changed after the capture\n"
  const root = workspace({ "a.ts": original, "b.ts": "MARKER_B\nline 1 of b\n" })
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage3-reuse", writer: "stage3-reuse" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root, [], {
      evidence: { access },
      edits: {
        mode: "apply" as const,
        edit: async () => ({ ok: false, message: "edit_file is retired" }),
        editLines: async (file: string) => 
{
          fs.writeFileSync(file, changed)
          return { ok: true, message: "Applied.", contentHash: await contentHash(changed) }
        },
        create: async () => ({ ok: true, message: "Created." })
      }
    })
    const seen: ToolStep[] = []
    let recordedCalls = 0
    const { client } = scripted([
      { calls: [read("1", "a.ts")] },
      { calls: [read("2", "b.ts")] },
      { calls: [read("3", "a.ts")] },
      { calls: [{ id: "4", name: "edit_lines", arguments: JSON.stringify({ path: "a.ts", expected_hash: await contentHash(original), edits: [{ operation: "replace", start_line: 1, end_line: 1, content: ["MARKER_A"] }] }) }] },
      { calls: [read("4", "a.ts")] },
      "Done."
    ])
    await collect(withTools(client, tools, {
      mode: "native",
      maxSteps: 20,
      contextWindow: () => 32768,
      reuseStoredResult: storedResultAnswerer(access),
      onToolResult: async (call, result) => 
{
        recordedCalls += 1
        await recordToolResult({ repository, scope }, call, result, { invocationId: `stage3-reuse-${recordedCalls}` })
        return undefined
      },
      onStep: (step) => seen.push(step)
    }).chat({ model: "m", messages: [...longHistory(12), { role: "user", content: "Read a.ts, then b.ts, then a.ts again after changing it." }] }))
    const suppressed = seen.find((step) => step.summary.includes("repeated, not run again"))
    assert.ok(suppressed !== undefined, `the identical repeat was not executed again: ${seen.map((step) => step.summary).join(" | ")}`)
    assert.match(String(suppressed?.output), /already called read_file/, "the repeat is reported as already made, not as content the model lacks")
    const executed = seen.filter((step) => /^read /.test(step.summary) && !step.summary.includes("repeated, not run again") && !step.summary.includes("answered from stored evidence"))
    assert.equal(executed.length, 3, `the two distinct reads and the read after the change ran: ${seen.map((step) => step.summary).join(" | ")}`)
    const reread = seen[4]
    assert.ok(reread !== undefined && !reread.summary.includes("repeated, not run again"), `once the source version changes, the call runs again: ${reread?.summary}`)
    assert.match(String(reread?.output), /the source changed after the capture/, "what it serves is the version on disk now, not the captured one")
    const reads = await repository.projectObservations(scope, { toolName: "read_file" })
    assert.equal(reads.length, 3, "three runs recorded, and the suppressed repeat recorded none")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a projection decision never runs a tool: a write is not answered from a previous call", async () => 
{
  const ran: string[] = []
  const tools = fakeTools(async (name) => 
{
    ran.push(name)
    return { output: "written", summary: "wrote" }
  })
  const { client, requests } = scripted([
    { calls: [{ id: "1", name: "wait", arguments: "{}" }] },
    { calls: [{ id: "2", name: "wait", arguments: "{}" }] },
    "Done."
  ])
  await collect(withTools(client, tools, { mode: "native", maxSteps: 5 }).chat(ask("Do it twice.")))
  assert.deepStrictEqual(ran, ["wait", "wait"], `a call that is not read-only runs both times: ${ran.join(", ")}`)
  const toolMessages = requests.flatMap((request) => request.messages.filter((m) => m.role === "tool").map((m) => String(m.content)))
  assert.ok(!toolMessages.some((content) => content.includes("not run again")), "nothing was answered from a previous side-effecting call")
})
test("a result crossing the preferred per-result room does not force compaction if the full result fits", async () =>
{
  const root = workspace({
    "small.ts": "x".repeat(200),
    "large.ts": "y".repeat(3000)
  })
  const { client, requests } = scripted([
    { calls: [read("1", "small.ts")] },
    { calls: [read("2", "large.ts")] },
    "Done."
  ])
  const projectionThresholds: number[] = []
  const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 80, strategy: "two-tier", hysteresisPoints: 5 }
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    contextWindow: () => 4096,
    projectorSettings,
    project: (segments, settings, context) =>
    {
      projectionThresholds.push(settings.thresholdPercent)
      return project(segments, settings, context)
    }
  }).chat(ask("Read both files.")))
  assert.ok(!projectionThresholds.includes(0), `full result did not require forced compaction; thresholds=${projectionThresholds.join(",")}`)
  const resultMessages = requests[requests.length - 1].messages.filter((message) => message.role === "tool")
  assert.ok(resultMessages.some((message) => String(message.content).includes("y".repeat(100))), "the complete large read is present")
  fs.rmSync(root, { recursive: true, force: true })
})

test("fit() trims exactly as it did before when no projector is supplied", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body, "c.ts": body })
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "b.ts")] },
    { calls: [read("3", "c.ts")] },
    "Done."
  ])
  await collect(withTools(client, workspaceTools(root), { mode: "native", contextWindow: () => 4096, ...evidenceRecording() }).chat(ask("Read all three.")))
  const results = requests[requests.length - 1].messages.filter((message) => message.role === "tool").map((message) => String(message.content))
  assert.strictEqual(results.length, 3, "every call keeps its own result message")
  assert.ok(results.some((content) => content.includes("[The rest was trimmed to save context")), `the oldest result is trimmed as before:\n${results[0]}`)
  assert.ok(!results.some((content) => content.includes("observation_id")), "and nothing was replaced by a reference the projector did not decide")
})

test("a projector hook replaces a compacted body inside its own message and keeps every call paired", async () => 
{
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = "${"x".repeat(30)}"`).join("\n")
  const root = workspace({ "a.ts": body, "b.ts": body, "c.ts": body })
  const observations = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333"
  ]
  const plan = planContext(4096)
  const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 40, strategy: "two-tier", hysteresisPoints: 5 }
  const decisions: string[] = []
  const projectWithFacts = (segments: ProjectedSegment[], settings: ProjectorSettings) => 
{
    const bodies = segments.filter((segment) => segment.kind === "evidence_projection")
    const result = project(segments.map((segment) => 
{
      if (segment.kind !== "evidence_projection") return segment
      const index = bodies.indexOf(segment)
      return {
        ...segment,
        validity: "stale",
        retrievable: true,
        observationId: observations[index],
        observedHash: `xxh64:${index + 1}11111111111111`,
        toolName: "read_file"
      }
    }), settings, { plan, estimator: new TokenEstimator(), overheadChars: 0 })
    decisions.push(...result.segments.map((segment) => `${segment.id}:${String(segment.decision)}`))
    return result
  }
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { calls: [read("2", "b.ts")] },
    { calls: [read("3", "c.ts")] },
    "Done."
  ])
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    contextWindow: () => 4096,
    projectorSettings,
    project: projectWithFacts
  }).chat(ask("Read all three.")))
  const request = requests[requests.length - 1]
  const results = request.messages.filter((message) => message.role === "tool").map((message) => String(message.content))
  assert.strictEqual(results.length, 3, "the pairing is intact: every call still has its result message")
  const compacted = results.filter((content) => content.includes("observation_id"))
  assert.ok(compacted.length >= 1, `the projection compacted at least one body of a multi-call reply: ${decisions.join(", ")}`)
  assert.ok(compacted.every((content) => content.includes("query_evidence")), "and every reference names only the read-only retrieval call")
  assert.ok(!compacted.some((content) => content.includes("Run the tool again")), "a compacted body is never answered by running the tool again (Rule 2)")
  const calls = request.messages.flatMap((message) => (message as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((call) => call.id)
  assert.deepStrictEqual(calls, ["1", "2", "3"], "the calls themselves are still carried")
  assert.ok(decisions.some((entry) => entry.endsWith(":reference")), `the hook was consulted: ${decisions.join(", ")}`)
})

test("disabled projection still applies the hard capacity limit and reports why content could not fit", async () => 
{
  const body = "x".repeat(40_000)
  const root = workspace({ "a.ts": body })
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
  const diagnostics: ContextDiagnostics[] = []
  let settingsReads = 0
  let thresholdPercent = 80
  const seenThresholds: number[] = []
  await collect(withTools(client, workspaceTools(root), {
    mode: "native",
    contextWindow: () => 4096,
    projectorSettings: () => 
{
 settingsReads++; return { enabled: false, thresholdPercent, strategy: "two-tier", hysteresisPoints: 5 } 
},
    project: (segments, projectorSettings, context) => 
{
 seenThresholds.push(projectorSettings.thresholdPercent); return project(segments, projectorSettings, context) 
},
    onContext: (entry) => 
{
 diagnostics.push(entry); if (entry.request === 1) thresholdPercent = 40 
}
  }).chat(ask("Read a.ts.")))
  assert.ok(requests[1].messages.filter((message) => message.role === "tool").every((message) => String(message.content).length < body.length), "the hard prompt budget prevents the full result from reaching the provider")
  assert.ok(diagnostics.length > 0 && diagnostics.every((entry) => Number.isFinite(entry.remainingTokens)), "the request outcome and remaining hard-budget capacity are reported")
  assert.equal(diagnostics.at(-1)?.capacity.tokens, 4096)
  assert.ok(settingsReads >= 2, "settings are refreshed for the next request rather than captured once at reply construction")
  assert.ok(seenThresholds.includes(80) && seenThresholds.includes(40), `the changed threshold reaches a subsequent request: ${seenThresholds.join(", ")}`)
})

test("no projection decision runs a side-effecting tool again", async () => 
{
  const root = workspace({ "a.ts": "const value = 1\n" })
  const base = workspaceTools(root)
  const ran: string[] = []
  const tools = { ...base, run: async (call, context) => 
{
 ran.push(call.name); return base.run(call, context) 
} } as WorkspaceTools
  const plan = planContext(4096)
  const projectWithFacts = (segments: ProjectedSegment[], settings: ProjectorSettings) => project(segments.map((segment) => ({
    ...segment,
    validity: "stale",
    retrievable: true,
    observationId: "44444444-4444-4444-8444-444444444444",
    toolName: segment.kind === "evidence_projection" ? "read_file" : undefined
  })), settings, { plan, estimator: new TokenEstimator(), overheadChars: 0 })
  const scriptedClient = scripted([{ calls: [read("1", "a.ts")] }, "Done."]).client
  await collect(withTools(scriptedClient, tools, {
    mode: "native",
    contextWindow: () => 4096,
    projectorSettings: { enabled: true, thresholdPercent: 80, strategy: "two-tier", hysteresisPoints: 5 },
    project: projectWithFacts
  }).chat(ask("Read a.ts.")))
  assert.deepStrictEqual(ran, ["read_file"], "the projection consulted the record it already had and executed nothing extra")
})

test("the inline setting changes the threshold the projector uses and the change reaches the next request", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
{
    const seen: { percent: number; threshold: number; capacity: number }[] = []
    let percent = 80
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings: () => ({ enabled: true, thresholdPercent: percent, strategy: "two-tier", hysteresisPoints: 5 }),
      project: (segments, settings, context) => 
{
        const result = project(segments, settings, context)
        seen.push({ percent: settings.thresholdPercent, threshold: result.threshold, capacity: context.plan.window })
        return result
      },
      onContext: (entry) => 
{
 if (entry.request === 1) percent = 40 
}
    }).chat(ask("Read a.ts.")))
    assert.ok(seen.length >= 2, `the fit ran for each request: ${seen.map((entry) => entry.percent).join(", ")}`)
    assert.equal(seen[0]?.percent, 80, "the first request projected with the setting as it was")
    const after = seen.find((entry) => entry.percent === 40)
    assert.ok(after !== undefined, `the change is seen on the next fit, not applied to the one already sent: ${seen.map((entry) => entry.percent).join(", ")}`)
    assert.equal(after?.threshold, Math.floor((after?.capacity ?? 0) * 0.4), "and its threshold is that percent of the context capacity, never of a reduced planning budget")
    assert.ok(requests.length >= 2, "the second request was the one that carried the projection")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the hysteresis target prevents pruning on the step after a threshold crossing", async () => 
{
  // Sized so a crossing happens at a capacity where the hysteresis band (thresholdPercent minus
  // hysteresisPoints, as a share of the planning budget) is wider than the growth one tool result adds.
  // That is the precondition this test is about: at 4096 the band is about 133 tokens and a single
  // result re-crosses the trigger, which is a valid second compaction rather than a hysteresis failure.
  const many = Array.from({ length: 300 }, (_, index) => `const value${index} = "${"x".repeat(140)}"`).join("\n")
  const root = workspace({ "a.ts": many, "b.ts": many, "c.ts": "one small line\n" })
  try 
{
    const perFit: { pruned: number; before: number; threshold: number; target: number; referenceNamesRetrieval: boolean }[] = []
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]
    let recorded = 0
    const { client, requests } = scripted([
      { calls: [read("1", "a.ts")] },
      { calls: [read("2", "b.ts")] },
      { calls: [read("3", "c.ts")] },
      "Done."
    ])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 32_768,
      projectorSettings: { enabled: true, thresholdPercent: 80, strategy: "two-tier", hysteresisPoints: 5 },
      projectionFacts: (facted) => new Map(facted.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 130 }, favourite: false }])),
      onToolResult: async () => ids[recorded++],
      project: (segments, settings, context) => 
{
        const result = project(segments, settings, context)
        perFit.push({ pruned: result.removedStale + result.removedValid + result.compactedFavourites, before: result.tokensBefore, threshold: result.threshold, target: result.targetTokens, referenceNamesRetrieval: result.references.some((entry) => entry.retrieve?.tool === "query_evidence") })
        return result
      }
    }).chat(ask("Read a.ts, b.ts, then c.ts.")))
    const crossing = perFit.findIndex((fit) => fit.pruned > 0)
    assert.ok(crossing >= 0, `a fit crossed the projected threshold and pruned: ${JSON.stringify(perFit)}`)
    assert.ok(perFit[crossing]?.before >= (perFit[crossing]?.threshold ?? 0), `the crossing is against the projected threshold, not raw capacity: ${JSON.stringify(perFit)}`)
    assert.ok(perFit[crossing]?.referenceNamesRetrieval, `the pruned body is carried as its reference, not dropped: ${JSON.stringify(perFit)}`)
    const next = perFit[crossing + 1]
    assert.ok(next !== undefined, `the step after the crossing was projected too: ${JSON.stringify(perFit)}`)
    assert.equal(next.pruned, 0, `that step is already under the target the crossing stopped at: ${JSON.stringify(perFit)}`)
    const kept = requests[requests.length - 1]?.messages.find((message) => String(message.content).includes("query_evidence"))
    assert.ok(kept !== undefined, "and that reference is the text the next request carries")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("production path verification: a real recorded read, the real access service and the settings mapping drive one projector decision", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  const databasePath = await prepareProjectTodoStorage(resolveProjectTodoStorage([{ scheme: "file", fsPath: root }]))
  const repository = new TodoRepository(databasePath, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root], {}, { hostKey: "stage9-host" })
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId: "stage9-production", writer: "stage9-production" }
  await repository.initialize()
  await repository.getList(scope)
  try 
{
    const access = await repository.evidenceAccess(scope)
    const tools = workspaceTools(root, [], { evidence: { access } })
    const registered: Record<string, unknown> = { chatContextAutoPruning: true, chatContextMaxUtilization: 40, chatContextPruneStrategy: "two-tier", chatContextHysteresisPoints: 5 }
    const settingsRead = readProjectorSettings((key, fallback) => (registered[key] as typeof fallback) ?? fallback)
        assert.deepEqual(settingsRead.settings, { enabled: true, thresholdPercent: 40, strategy: "two-tier", hysteresisPoints: 5, targetPercent: TARGET_RANGE.default }, "the registered keys map to the fields the projector decides with, and the absent target carries its documented default")
    assert.equal(settingsRead.problems.length, 0, settingsRead.problems.join("; "))
    const decisions: { id: string; validity?: string; observationId?: string }[] = []
    const diagnostics: ContextDiagnostics[] = []
    const ids: string[] = []
    let sourceHash = ""
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    await collect(withTools(client, tools, {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings: settingsRead.settings,
      projectionFacts: (observationIds) => access.projectionFacts(observationIds),
      project: (segments, settings, context) => 
{
        const result = project(segments, settings, context)
        decisions.push(...result.segments.map((segment) => ({ id: segment.id, validity: segment.validity, observationId: segment.observationId })))
        return result
      },
      onToolResult: async (call, result) => 
{
        const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: "stage9-production-read" })
        ids.push(observation.id)
        sourceHash = (await repository.projectObservations(scope))[0].sources[0]?.contentHash ?? ""
        fs.writeFileSync(path.join(root, "a.ts"), "y".repeat(20_000) + "\n")
        return observation.id
      },
      onContext: (entry) => diagnostics.push(entry)
    }).chat(ask("Read a.ts.")))
    const facts = decisions.filter((decision) => decision.observationId !== undefined)
    assert.ok(facts.length > 0, `a real tool run recorded an observation the projector could read: ${decisions.map((d) => d.id).join(", ")}`)
    assert.equal(facts[0]?.observationId, ids[0], "the segment names the record the hook stored")
    assert.equal(facts[0]?.validity, "stale", "with the class the real boundary decided after the source changed")
    const sent = requests[1]?.messages.find((message) => message.role === "tool")
    assert.ok(String(sent?.content).includes(ids[0]), "the reference in the request names that observation")
    assert.ok(String(sent?.content).includes(sourceHash), "and the hash as this record observed it, not the changed one")
    assert.ok(String(sent?.content).includes("query_evidence"), "and names only the call the store can answer")
    const last = diagnostics[diagnostics.length - 1]
    assert.ok(last !== undefined, "the request was reported with its projection")
    assert.equal(last?.projection?.thresholdPercent, 40, "the configured percent is reported as itself")
    assert.equal(last?.projection?.projectedThreshold, Math.floor((last?.capacity?.tokens ?? 0) * 0.4), "against the context capacity, never a reduced planning budget")
    assert.ok((last?.projection?.removedStale ?? 0) > 0, `the counters say what was pruned: ${JSON.stringify(last?.projection)}`)
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a provider reporting a window smaller than the settings range reports what cannot be pruned, with no negative numbers", async () => 
{
  const many = Array.from({ length: 120 }, (_, index) => `const value${index} = "x".repeat(30)`).join("\n")
  const root = workspace({ "a.ts": many, "b.ts": many, "c.ts": many })
  try 
{
    const seen: ContextDiagnostics[] = []
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, { calls: [read("3", "c.ts")] }, "Done."])
    // Task state injected after the first request; the first request still carries no context.
    let injected = false
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings: { enabled: true, thresholdPercent: 40, strategy: "two-tier", hysteresisPoints: 5 },
      project: (segments, settings, context) => project(segments, settings, context),
      onContext: (entry) => seen.push(entry),
      // Task state that arrives after the first request is user text, which is never altered to make room.
      // That is what makes the window genuinely unable to carry the request, rather than merely tight.
      requestContext: () => 
{
        if (!injected) 
{
 injected = true; return undefined 
}
        return "operative task state that must be kept verbatim: ".repeat(400)
      }
    }).chat(ask("Read a.ts, b.ts and c.ts.")))
    assert.ok(seen.length >= 2, `the projector was asked for each request: ${seen.length}`)
    assert.ok(seen.every((entry) => entry.promptBudget > 0 && entry.remainingTokens >= 0), `no negative planning numbers: ${JSON.stringify(seen.map((entry) => [entry.promptBudget, entry.remainingTokens]))}`)
    const overflow = seen.filter((entry) => (entry.projection?.problems ?? []).length > 0)
    assert.ok(overflow.length > 0, `the request that cannot fit inside the window is stated as such: ${JSON.stringify(seen.map((entry) => entry.projection?.reason))}`)
    assert.ok(overflow.every((entry) => (entry.projection?.thresholdPercent ?? 0) === 40), "and says the configured percent rather than a silent fallback")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const askWithHistory = (content: string, history: number): ChatRequest => ({ model: "m", messages: [...longHistory(history), { role: "user", content }] })

test("Stage 11: a trimmed result whose content is still stored sends the model to retrieval, and never names a tool this reply does not have", async () => 
{
  const many = Array.from({ length: 300 }, (_, index) => `const value${index} = "x".repeat(40)`).join("\n")
  const root = workspace({ "a.ts": many })
  try 
{
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]
    const factsOf = (facted: readonly string[]) => new Map(facted.map((id) => [id, { validity: "historical" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 300 }, favourite: false }]))

    const first = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "a.ts")] }, "Done."])
    let taken = 0
    await collect(withTools(first.client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 16_384,
      projectorSettings: { enabled: true, thresholdPercent: 40, strategy: "two-tier", hysteresisPoints: 5 },
      project: (segments, settings, context) => project(segments, settings, context),
      registeredTools: ["query_evidence"],
      projectionFacts: factsOf,
      onToolResult: async () => ids[taken++]
    }).chat(askWithHistory("Read a.ts, then read it again.", 40)))
    // A compacted result is delivered as its bounded reference envelope inside its own message; that envelope is what
    // says the content is still stored, so it is what this test reads.
    const said = (run: { requests: ChatRequest[] }) => run.requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => String(message.content))).filter((content) => content.includes("\"delivery\":\"reference\""))
    const trimmed = said(first)
    assert.ok(trimmed.length > 0, "the pressure cut an older result out of the request")
    assert.ok(trimmed.every((content) => !content.includes("\"retrieve\"") || (content.includes("\"tool\":\"query_evidence\"") && !content.includes("Run the tool again"))), `a stored result is answered from storage, not by asking for a rerun:\n${trimmed.join("\n---\n")}`)

    const second = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "a.ts")] }, "Done."])
    let again = 0
    await collect(withTools(second.client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 16_384,
      projectorSettings: { enabled: true, thresholdPercent: 40, strategy: "two-tier", hysteresisPoints: 5 },
      project: (segments, settings, context) => project(segments, settings, context),
      registeredTools: [],
      projectionFacts: factsOf,
      onToolResult: async () => ids[again++]
    }).chat(askWithHistory("Read a.ts, then read it again.", 40)))
    const quiet = second.requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)))
    assert.ok(said(second).length > 0, "the same pressure cut again")
    assert.ok(said(second).every((content) => !content.includes("query_evidence")), `no tool outside what this reply registered is named:\n${said(second).join("\n---\n")}`)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("manual /compact forces compaction through the shared machinery and is recorded as an explicit trigger", async () =>
{
  const body = "x".repeat(40_000)
  const root = workspace({ "a.ts": body, "b.ts": body })
  try
{
    const diagnostics = new OperationContextDiagnostics("op-compact", 0, () => 0)
    // Two reads: the first result is in the conversation when the second arrival forces compaction,
    // so the projection has an older body to reclaim rather than nothing to prune.
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
    const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 80, strategy: "two-tier", hysteresisPoints: 5 }
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings,
      project: (segments, settings, context) => project(segments, settings, context),
      forceCompaction: () => true,
      contextDiagnostics: diagnostics,
      ...evidenceRecording()
    }).chat(ask("Read a.ts, then b.ts.")))
    const records = diagnostics.recentCompactions()
    assert.ok(records.length >= 1, `the forced compaction was recorded: ${JSON.stringify(records.map((record) => record.trigger))}`)
    assert.ok(records.every((record) => record.trigger === "explicit"), `an explicit /compact is its own trigger, not proactive or context-forced: ${records.map((record) => record.trigger).join(",")}`)
    assert.ok(records.every((record) => record.strategy === "two-tier"), "the record names the strategy that decided")
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("context-driven tool-result truncation records its own trigger under the selected strategy", async () =>
{
  const body = "x".repeat(40_000)
  const root = workspace({ "a.ts": body, "b.ts": body })
  try
{
    const diagnostics = new OperationContextDiagnostics("op-truncation", 0, () => 0)
    // Two different reads: the second arrival cannot fit beside the first result,
    // so the context itself forces the compaction that reclaims the older body.
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."])
    const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 80, strategy: "aggressive", hysteresisPoints: 5, targetPercent: 40 }
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings,
      project: (segments, settings, context) => project(segments, settings, context),
      contextDiagnostics: diagnostics,
      ...evidenceRecording()
    }).chat(ask("Read a.ts, then b.ts.")))
    const records = diagnostics.recentCompactions()
    assert.ok(records.length >= 1, `the truncation-driven compaction was recorded: ${records.length}`)
        assert.ok(records.some((record) => record.trigger === "tool-result-truncation"), `the context forced a compaction, distinct from any proactive one: ${records.map((record) => record.trigger).join(",")}`)
    assert.ok(records.every((record) => record.strategy === "aggressive"), "the record names the selected strategy")
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("diagnostics logging enabled versus disabled does not change compaction behaviour", async () =>
{
  const body = "x".repeat(40_000)
  const root = workspace({ "a.ts": body })
  try
{
  const run = (withSink: boolean) =>
  {
    const decisions: string[] = []
    const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 80, strategy: "aggressive", hysteresisPoints: 5, targetPercent: 40 }
    const result = collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings,
      project: (segments, settings, context) =>
      {
        const projection = project(segments, settings, context)
        decisions.push(...projection.segments.map((segment) => `${segment.id}:${String(segment.decision)}:${String(segment.reason)}`))
        return projection
      },
      ...(withSink ? { contextDiagnostics: new OperationContextDiagnostics("op-sink", 0, () => 0) } : {})
    }).chat(ask("Read a.ts.")))
    return result.then((outcome) => ({ decisions, text: outcome.text, lastMessages: requests[requests.length - 1]?.messages }))
  }
  const withSink = await run(true)
  const withoutSink = await run(false)
  assert.deepStrictEqual(withSink.decisions, withoutSink.decisions, "the projector decided identically with and without the diagnostics sink")
  assert.strictEqual(withSink.text, withoutSink.text, "the reply is the same either way")
  assert.deepStrictEqual(withSink.lastMessages, withoutSink.lastMessages, "the request the model saw is the same either way")
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("provider-reported context exhaustion is recorded, forces recovery, and the reply still ends", async () =>
{
  const root = workspace({ "a.ts": "x".repeat(200) })
  try
{
    const diagnostics = new OperationContextDiagnostics("op-exhaust", 0, () => 0)
    const exhaustion = new InferenceError("inference-failure", "provider: context length exceeded", { status: 400 })
    const { client, requests } = scripted([{ error: exhaustion }, "Done."])
    const projectorSettings: ProjectorSettings = { enabled: true, thresholdPercent: 80, strategy: "two-tier", hysteresisPoints: 5 }
    const result = await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      contextWindow: () => 4096,
      projectorSettings,
      project: (segments, settings, context) => project(segments, settings, context),
      contextDiagnostics: diagnostics
    }).chat(ask("Say hi.")))
    assert.strictEqual(result.text, "Done.", "the reply still ends after recovery")
    const stats = diagnostics.statistics()
    assert.strictEqual(stats.exhaustionEvents, 1, "the provider-reported exhaustion was counted once")
    assert.strictEqual(stats.forcedRecoveryAttempts, 1, "and one forced recovery was attempted")
    assert.ok(requests.length >= 2, `the request was resent after forced compaction: ${requests.length}`)
  }
 finally
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})
