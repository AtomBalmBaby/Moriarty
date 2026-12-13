/**
 * What the trace says a tool-loop request is made of. Every row is measured
 * from what is sent, so the rows must add up to the characters of the
 * request, whichever mode, step, or instruction file it has.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { ContextDiagnostics, DEFAULT_CHARS_PER_TOKEN, planContext, TokenEstimator } from "../../extension/tools/budget"
import {
  BreakdownRow,
  buildBreakdown,
  formatCountedTokens,
  formatFullRequestTrace,
  formatRequestBreakdown,
  groupDigits,
  RequestBreakdown,
  RowChars
} from "../../extension/tools/context-breakdown"
import { steeringMessage, ToolMode, withTools } from "../../extension/tools/loop"
import { FINAL_ANSWER_PROMPT, toolDefinition } from "../../extension/tools/protocol"
import { toolInstructionCatalog } from "../../extension/tools/tool-instructions"
import { workspaceTools } from "../../extension/tools/workspace"

type Call = { id: string; name: string; arguments: string }
type Reply = string | { text?: string; calls?: Call[]; usage?: { promptTokens?: number } }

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
        if (reply.text) yield { content: reply.text }
        if (reply.calls) yield { content: "", toolCalls: reply.calls, finishReason: "stop" }
        if (reply.usage) yield { content: "", usage: reply.usage }
      })()
    }
  } as unknown as InferenceClient
  return { client, requests }
}

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  for await (const _ of stream) void _
}

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-breakdown-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })
const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })
const withSystem = (content: string, question: string): ChatRequest => ({
  model: "m",
  messages: [
    { role: "system", content },
    { role: "user", content: question }
  ]
})

/** Every request's characters and breakdown, as the loop reports them. */
const recorder = () => 
{
  const seen: { chars: number; breakdown: RequestBreakdown }[] = []
  const counted: { step: number; tokens: number }[] = []
  return {
    seen,
    counted,
    options: {
      onRequest: (chars: number, _step: number, _mode: ToolMode, _tokens: number, breakdown: RequestBreakdown) =>
        seen.push({ chars, breakdown }),
      onRequestCounted: (step: number, _breakdown: RequestBreakdown, promptTokens: number) =>
        counted.push({ step, tokens: promptTokens })
    }
  }
}

const chars = (breakdown: RequestBreakdown, row: BreakdownRow) => breakdown.rows.find((line) => line.row === row)!.chars

const assertAddsUp = (seen: { chars: number; breakdown: RequestBreakdown }[]) => 
{
  assert.ok(seen.length > 0, "the loop reported its requests")
  for (const { chars: sent, breakdown } of seen) 
{
    assert.strictEqual(breakdown.chars, sent, "the rows add up to the characters sent")
    assert.ok(breakdown.rows.every((line) => line.chars >= 0), "no row is negative")
  }
}

const zeros = (over: Partial<RowChars>): RowChars => ({
  system: 0,
  toolInstructions: 0,
  projectInstructions: 0,
  schemas: 0,
  context: 0,
  history: 0,
  calls: 0,
  results: 0,
  closing: 0,
  ...over
})

test("a native request names its system prompt, schemas, context, history, calls and results", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const tools = workspaceTools(root)
  const context = "Task: read a.ts.\nTODO: 1 of 2 done."
  const { client, requests } = scripted([{ calls: [read("1", "a.ts")] }, { text: "a.ts exports a.", usage: { promptTokens: 4321 } }])
  const rec = recorder()
  await collect(
    withTools(client, tools, { mode: "native", requestContext: () => context, ...rec.options }).chat(
      withSystem("You are moriarty.", "Read a.ts.")
    )
  )
  assertAddsUp(rec.seen)
  const [first, second] = rec.seen.map((entry) => entry.breakdown)

  assert.strictEqual(chars(first, "system"), "You are moriarty.".length + 2, "agent instructions, and the separator after them")
  assert.strictEqual(chars(first, "context"), 0, "dynamic TODO state is conversation history, not a rewritten system prompt")
  const effectiveTools = tools.tools.map((tool) => toolInstructionCatalog.applyToTool(tool))
  assert.strictEqual(chars(first, "schemas"), JSON.stringify(effectiveTools.map(toolDefinition)).length, "the schemas the loop sends")
  assert.strictEqual(chars(first, "history"), "Read a.ts.".length + context.length, "the question and appended state are history")
  assert.strictEqual(chars(first, "results"), 0)

  const toolMessage = requests[1].messages.find((m) => m.role === "tool")
  assert.strictEqual(chars(second, "results"), String(toolMessage?.content).length, "the tool result is results")
  assert.strictEqual(chars(second, "calls"), "read_file".length + read("1", "a.ts").arguments.length, "the call the model made")
  assert.strictEqual(chars(second, "history"), "Read a.ts.".length + context.length, "appended state and the question remain history")
  assert.deepStrictEqual(rec.counted, [{ step: 1, tokens: 4321 }], "the server's count is set against the second request")
})

test("the closing request offers no schemas and carries the closing prompt", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done without a closing prompt."])
  const rec = recorder()
  await collect(withTools(client, workspaceTools(root), { mode: "native", maxSteps: 1, ...rec.options }).chat(ask("Read.")))
  assertAddsUp(rec.seen)
  const [offered, closing] = rec.seen.map((entry) => entry.breakdown)
  assert.ok(chars(offered, "schemas") > 0)
  assert.strictEqual(chars(closing, "schemas"), 0, "no tools on the last request")
  assert.strictEqual(chars(closing, "closing"), FINAL_ANSWER_PROMPT.length, "the closing prompt is its own turn after a native result")
})

test("text-mode steering counts as history, and the result it follows stays results", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const steer = "Also check b.ts."
  const queue = [steer]
  const { client, requests } = scripted([
    "```tool\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"a.ts\"}}\n```",
    "Done."
  ])
  const rec = recorder()
  await collect(
    withTools(client, workspaceTools(root), { mode: "text", steering: () => queue.splice(0), ...rec.options }).chat(ask("Read."))
  )
  assertAddsUp(rec.seen)
  const [, question, reply, result] = requests[1].messages
  const said = steeringMessage([steer])
  const second = rec.seen[1].breakdown
  assert.strictEqual(chars(second, "results"), String(result.content).length - (2 + said.length), "the result, without the steering")
  assert.strictEqual(
    chars(second, "history"),
    String(question.content).length + String(reply.content).length + 2 + said.length,
    "the question, the reply, and what the user said"
  )
  assert.strictEqual(chars(second, "schemas"), 0, "text mode describes the tools in the system prompt")
  assert.strictEqual(chars(second, "calls"), 0, "text-mode calls are in the reply text")
})

test("the rows add up when instructions and context end in whitespace, in both modes", async () => 
{
  for (const mode of ["native", "text"] as const) 
{
    const root = workspace({ "a.ts": "one\n" })
    const tools = { ...workspaceTools(root), instructions: { path: "AGENTS.md", text: "Be brief.\n\n\n" } }
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done."])
    const rec = recorder()
    await collect(
      withTools(client, tools, { mode, requestContext: () => "Task: read a.ts.\n\n", ...rec.options }).chat(
        withSystem("You are moriarty.\n", "Read.")
      )
    )
    assertAddsUp(rec.seen)
    assert.ok(chars(rec.seen[0].breakdown, "projectInstructions") > 0, `${mode}: the project instructions have their own row`)
  }
})

test("a request with no system message still adds up, with nothing in the system row", async () => 
{
  const root = workspace({ "a.ts": "one\n" })
  const { client } = scripted(["Done."])
  const rec = recorder()
  await collect(withTools(client, workspaceTools(root), { mode: "text", ...rec.options }).chat(ask("Hi.")))
  assertAddsUp(rec.seen)
  assert.strictEqual(chars(rec.seen[0].breakdown, "system"), 0)
})

test("the grouping of digits reads as people write numbers", () => 
{
  assert.strictEqual(groupDigits(0), "0")
  assert.strictEqual(groupDigits(999), "999")
  assert.strictEqual(groupDigits(1000), "1,000")
  assert.strictEqual(groupDigits(10100), "10,100")
  assert.strictEqual(groupDigits(1234567), "1,234,567")
})

test("each row rounds up to tokens, and the total is the sum of the rows", () => 
{
  const breakdown = buildBreakdown(zeros({ system: 10, schemas: 7 }), 3)
  assert.strictEqual(breakdown.rows.find((line) => line.row === "system")?.tokens, 4)
  assert.strictEqual(breakdown.rows.find((line) => line.row === "schemas")?.tokens, 3)
  assert.strictEqual(breakdown.tokens, 7)
  assert.strictEqual(breakdown.chars, 17)
  assert.strictEqual(breakdown.charsPerToken, 3)
})

test("the full request trace is the whole request, and says when it was cut", () => 
{
  const payload = { mode: "native", messages: [{ role: "user", content: "Read a.ts." }], tools: [{ name: "read_file" }] }
  const text = formatFullRequestTrace(0, payload)
  assert.match(text, /^\[Context\] tool-loop request 1 full payload \(native; Moriarty-side, not provider-serialized; \d+ chars\)$/m)
  assert.deepEqual(JSON.parse(text.split("\n").slice(1).join("\n")), { messages: payload.messages, tools: payload.tools })
  const long = { mode: "text", messages: [{ role: "user", content: "x".repeat(500) }], tools: [] }
  const cut = formatFullRequestTrace(2, long, 100)
  assert.match(cut, /^\[Context\] tool-loop request 3 /)
  assert.match(cut, /… truncated at 100 of [\d,]+ chars$/)
  assert.ok(cut.length < 300, "the cut keeps the log bounded")
})

test("the trace block lists each part with tokens and characters, then a total", () => 
{
  const breakdown = buildBreakdown(
    zeros({ system: 3600, schemas: 8400, context: 2700, history: 3000, results: 12600 }),
    3
  )
  const text = formatRequestBreakdown(9, "native", breakdown)
  assert.match(text, /^\[Context\] tool-loop request 9 \(native, ~3\.0 chars per token\)$/m)
  assert.match(text, /^ {2}system \/ agent instructions\s+1,200 tokens\s+\(\s*3,600 chars\)$/m)
  assert.match(text, /^ {2}tool schemas\s+2,800 tokens\s+\(\s*8,400 chars\)$/m)
  assert.match(text, /^ {2}TODO \/ evidence context\s+900 tokens\s+\(\s*2,700 chars\)$/m)
  assert.match(text, /^ {2}tool results\s+4,200 tokens\s+\(\s*12,600 chars\)$/m)
  assert.match(text, /^ {2}-+$/m)
  assert.match(text, /^ {2}total\s+10,100 tokens\s+\(\s*30,300 chars\)$/m)
})

test("ordinary tool-loop requests preserve the provider-bound prefix and append changed state", async () => 
{
  const root = workspace({ "a.ts": "export const a = 1\n" })
  const tools = workspaceTools(root)
  let plan = "[current_plan]\nstep 1"
  const { client, requests } = scripted([
    { calls: [read("1", "a.ts")] },
    { text: "done", usage: { promptTokens: 200 } }
  ])
  await collect(
    withTools(client, tools, {
      mode: "native",
      requestContext: () => plan
    }).chat(withSystem("You are moriarty.", "Read a.ts."))
  )

  assert.strictEqual(requests.length, 2)
  const first = requests[0].messages
  const second = requests[1].messages
  assert.deepStrictEqual(second.slice(0, first.length), first, "ordinary continuation keeps the existing ordered prefix")
  assert.strictEqual(first[0].role, "system")
  assert.ok(typeof first[0].content === "string" && first[0].content.startsWith("You are moriarty."),
    "the static system instructions remain the system prefix")
  assert.ok(second.some((message) => typeof message.content === "string" && message.content.includes("step 1")))

  plan = "[current_plan]\nstep 2"
  const changed = scripted([
    { calls: [read("2", "a.ts")] },
    { text: "done", usage: { promptTokens: 220 } }
  ])
  await collect(
    withTools(changed.client, tools, {
      mode: "native",
      requestContext: () => plan
    }).chat(withSystem("You are moriarty.", "Read a.ts."))
  )
  const changedFirst = changed.requests[0].messages
  assert.ok(changedFirst.some((message) => typeof message.content === "string" && message.content.includes("step 2")))
})

test("the server's count is set against the breakdown's estimate", () => 
{
  const breakdown = buildBreakdown(zeros({ system: 30900 }), 3)
  assert.strictEqual(breakdown.tokens, 10300)
  assert.strictEqual(
    formatCountedTokens(9, breakdown, 10000),
    "[Context] tool-loop request 9 · server counted 10,000 prompt tokens; breakdown estimated 10,300 (+3.0%)"
  )
  assert.strictEqual(
    formatCountedTokens(9, breakdown, 11000),
    "[Context] tool-loop request 9 · server counted 11,000 prompt tokens; breakdown estimated 10,300 (-6.4%)"
  )
})

test("the utilization the threshold compares against counts the tool definitions and the closing prompt", async () => 
{
  const window = 131_072
  const plan = planContext(window, 131_072, 6144)
  const estimator = new TokenEstimator()
  const limits = () => ({ maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 6144 })
  const root = workspace({ "a.ts": "one\n" })
  const tools = workspaceTools(root)

  // A conversation that fits its budget on its own and only crosses the threshold because the tool
  // definitions are part of the request.
  const schemasChars = JSON.stringify(tools.tools.map(toolDefinition)).length
  const schemasHistory = Math.round((plan.threshold - Math.ceil(estimator.tokens(schemasChars) / 2)) * DEFAULT_CHARS_PER_TOKEN)
  const toolDefs: ContextDiagnostics[] = []
  const { client } = scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "a.ts")] }, "Done."])
  await collect(
    withTools(client, tools, {
      mode: "native",
      maxSteps: 3,
      contextWindow: () => window,
      generationLimits: limits,
      requestContext: () => "",
      onContext: (entry) => toolDefs.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(schemasHistory) }, { role: "user", content: "Read a.ts." }] })
  )
  const counted = toolDefs[0]
  assert.ok(counted !== undefined && counted.threshold > 0, "the first request was measured against its threshold")
  assert.ok(estimator.tokens(schemasHistory) < counted.threshold, "the conversation alone fit inside the threshold")
  assert.ok(counted.estimatedPromptTokens > counted.threshold, `${counted.estimatedPromptTokens} crossed only because the tool definitions are counted`)

  // The same for the request that offers no schemas and carries the closing prompt.
  const closingChars = FINAL_ANSWER_PROMPT.length
  // A closing request offers no tool definitions, so its own composition is what it must be budgeted against: the
  // history and the closing prompt. Sizing it against the schemas-bearing request instead makes the earlier request
  // cross first and ends the run before the closing request is ever measured.
  const closingHistory = Math.round((plan.threshold - 10) * DEFAULT_CHARS_PER_TOKEN)
  const closingRun: ContextDiagnostics[] = []
  const { client: closingClient } = scripted(["Done."])
  await collect(
    withTools(closingClient, tools, {
      mode: "native",
      maxSteps: 0,
      contextWindow: () => window,
      generationLimits: limits,
      requestContext: () => "",
      onContext: (entry) => closingRun.push(entry)
    }).chat({ model: "m", messages: [{ role: "user", content: "x".repeat(closingHistory) }, { role: "user", content: "Read a.ts." }] })
  )
  const last = closingRun[0]
  assert.ok(last !== undefined, `the closing request was measured: ${JSON.stringify(closingRun.map((entry) => entry.request))}`)
  assert.ok(last.estimatedPromptTokens > last.threshold, `${last.estimatedPromptTokens} is over the threshold of ${last.threshold}`)
  assert.ok(estimator.tokens(closingHistory) < last.threshold, "the conversation alone fit inside the closing request's threshold")
  assert.ok(last.threshold < last.capacity.tokens, "the threshold it crossed is a configured percent of the context capacity, not a reduced budget")
})
