/**
 * Stage 7: how a window is shared out, what the utilization threshold is
 * compared against, what a repeated call may not do, and what each number is a
 * claim about. Real plan, real tool loop, real dispatch, real recording path.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { recordToolResult } from "../../extension/chat/tool-evidence"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { resolveCapacity } from "../../extension/inference/context-window"
import { DEFAULT_EVIDENCE_STORAGE_LIMITS, TodoRepository, workspaceProjectFingerprint } from "../../extension/todos/repository"
import { prepareProjectTodoStorage, resolveProjectTodoStorage } from "../../extension/todos/sqlite"
import { ContextDiagnostics, DEFAULT_CHARS_PER_TOKEN, planContext, TokenEstimator } from "../../extension/tools/budget"
import { storedResultAnswerer } from "../../extension/tools/evidence"
import { generationLimitsFrom, ResultBudget, ToolStep, withTools } from "../../extension/tools/loop"
import { EditSink, WorkspaceTools, workspaceTools } from "../../extension/tools/workspace"

type Call = { id: string; name: string; arguments: string }
type Reply = string | { text?: string; calls?: Call[] }

const scripted = (replies: Reply[]) => 
{
  const client = {
    id: "scripted",
    chat() 
{
      const next = replies.shift() ?? ""
      const reply = typeof next === "string" ? { text: next } : next
      return (async function* (): AsyncGenerator<ChatChunk> 
{
        if (reply.calls) yield { content: "", toolCalls: reply.calls, finishReason: "stop" }
        if (reply.text) yield { content: reply.text }
      })()
    }
  } as unknown as InferenceClient
  return client
}

const collect = async (stream: AsyncIterable<ChatChunk>) =>
 {
   const chunks: ChatChunk[] = []
   for await (const chunk of stream) chunks.push(chunk)
   return chunks.map((chunk) => chunk.content).join("")
 }

const workspace = (files: Record<string, string>) => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-stage7-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

/** A file under the read line limit whose whole read is about `chars` characters. */
const sourceFile = (chars: number) => 
{
  const line = "y".repeat(700)
  return Array.from({ length: Math.floor(chars / 704) }, (_, i) => `${i}: ${line}`).join("\n")
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })
const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })
const historyOf = (chars: number): ChatRequest["messages"] => [{ role: "user", content: "x".repeat(chars) }]
const limitsFor = (outputTokens: number, explicit = false) => () => ({ maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: outputTokens, outputAllowanceExplicit: explicit })

const recordedWorkspace = async (files: Record<string, string>, conversationId: string) => 
{
  const root = workspace(files)
  const projectHome = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const database = await prepareProjectTodoStorage(projectHome)
  const repository = new TodoRepository(database, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId, writer: conversationId }
  await repository.initialize()
  await repository.getList(scope)
  return { root, repository, scope }
}

/**
 * The production wiring a recorded result carries: the hook that names its observation, and the boundary's answer
 * for it. Without both, compaction cannot prove the content can be recovered afterwards, so bodies are preserved
 * rather than compacted; a test of compaction must therefore supply what the production path supplies.
 */
const recordedTools = async (root: string, conversationId: string) =>
{
  const projectHome = resolveProjectTodoStorage([{ scheme: "file", fsPath: root }])
  const database = await prepareProjectTodoStorage(projectHome)
  const repository = new TodoRepository(database, DEFAULT_EVIDENCE_STORAGE_LIMITS, () => [root])
  const scope = { projectFingerprint: workspaceProjectFingerprint([`file://${root}`]), conversationId, writer: conversationId }
  await repository.initialize()
  await repository.getList(scope)
  const access = await repository.evidenceAccess(scope)
  let taken = 0
  return {
    repository,
    access,
    hooks: {
      onToolResult: async (call: Parameters<typeof recordToolResult>[1], result: Parameters<typeof recordToolResult>[2]) =>
      {
        const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: `${conversationId}-${taken++}` })
        return observation.id
      },
      projectionFacts: (ids: readonly string[]) => access.projectionFacts(ids)
    }
  }
}

const preTrimOf = (entry: ContextDiagnostics) =>
  entry.estimatedPromptTokens + entry.removed.olderResults.tokens + entry.removed.freshResults.tokens

test("a 128K window with a 6144 output reserve plans a prompt budget that does not look exhausted at 30K", async () => 
{
  const plan = planContext(131_072, 131_072, 6144)
  assert.deepStrictEqual([plan.window, plan.margin, plan.reserved, plan.limit], [131_072, 13_107, 6144, 111_821])
  assert.strictEqual(plan.admissionLimit, plan.limit, "the admission limit is the capacity boundary left after reserve and margin")
  assert.ok(plan.threshold < plan.admissionLimit, "the compaction trigger is policy below that boundary, never the boundary itself")
  const root = workspace({ "a.ts": sourceFile(85_000) })
  try 
{
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, "Done."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 131_072,
        generationLimits: limitsFor(6144),
        onContext: (entry) => entries.push(entry)
      }).chat({ model: "m", messages: [...historyOf(90_000), { role: "user", content: "Read a.ts." }] })
    )
    assert.ok(entries.length > 0, "the loop reported its requests")
    for (const entry of entries) 
{
      assert.strictEqual(entry.reserved, 6144, `request ${entry.request}: the reserve is its own fact`)
      assert.strictEqual(entry.margin, 13_107, `request ${entry.request}: the margin is its own fact`)
      assert.strictEqual(entry.promptBudget, plan.limit, "the planning budget is reported apart from raw capacity")
      assert.ok(entry.promptBudget < entry.capacity.tokens, "the planning budget is never raw capacity")
      assert.ok(!/used|consumed/i.test(entry.reason), `the reservation is never described as used context: ${entry.reason}`)
    }
    const last = entries[entries.length - 1]
    assert.ok(last.estimatedPromptTokens < last.threshold, `${last.estimatedPromptTokens} tokens of a ${last.threshold}-token budget is not exhaustion`)
    assert.strictEqual(last.exhausted, false, "a request that fits its budget is not called exhausted")
    assert.ok(last.removed.olderResults.results === 0 && last.removed.freshResults.results === 0, "nothing was trimmed for a request that fits")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an output maximum larger than the window is reported as a reservation problem, not as context usage", async () => 
{
  const plan = planContext(4096, 131_072, 6144)
  assert.deepStrictEqual(plan.reservation, {
    setting: "moriarty.chatInferenceMaxOutputTokens",
    configured: 6144,
    effective: 1024,
    cannotFit: true,
    explicit: false
  })
  const root = workspace({})
  try 
{
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 4096,
        generationLimits: limitsFor(6144),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(entries[0].exhausted, false, "A request that fits within the budget is not called exhausted")
    assert.ok(!/used|consumed/i.test(entries[0].reason), `The reservation is named as such: ${entries[0].reason}`)
    assert.match(entries[0].reason, /moriarty\.chatInferenceMaxOutputTokens asks 6144 tokens for the reply, and 1024 is what fits/)
    assert.strictEqual(entries[0].effectiveOutputTokens, 1024, "The automatic answer reservation is held to its sensible share of the window; the shortfall is reported")

    const refusedPlan = planContext(512, 131_072, 6144)
    assert.strictEqual(refusedPlan.limit, 0, "no budget is reported when nothing can be planned")
    assert.ok(refusedPlan.refused !== undefined && /cannot fit/.test(refusedPlan.refused), "the plan refuses and says why")
    const refused: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 512,
        generationLimits: limitsFor(6144),
        onContext: (entry) => refused.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(refused[0].exhausted, false, "a refused plan is not reported as an exhausted context")
    assert.strictEqual(refused[0].remainingTokens, 0, "no negative budget is reported")
    assert.match(refused[0].reason, /cannot fit/)
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an explicit configured reservation beyond the automatic share is respected, not capped", async () => 
{
  const plan = planContext(65_536, 100_000, 40_000, DEFAULT_CHARS_PER_TOKEN, 0, { outputAllowanceExplicit: true })
  assert.strictEqual(plan.effectiveOutputTokens, 40_000, "the explicit figure is asked for as configured, beyond the automatic share ceiling")
  assert.strictEqual(plan.outputCapped, false, "nothing was capped at this size")
  assert.strictEqual(plan.reservation.explicit, true)
  assert.strictEqual(plan.limit, 18_983, "the prompt keeps what the window leaves beside the explicit reservation")
  // The automatic path still holds a figure to its sensible share of the window.
  assert.strictEqual(planContext(65_536, 100_000, 40_000).effectiveOutputTokens, 16_384, "an automatic reservation keeps the share ceiling")
  const root = workspace({})
  try 
  {
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 65_536,
        generationLimits: limitsFor(40_000, true),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(entries[0].configuredOutputTokens, 40_000, "the configured figure is reported as asked")
    assert.strictEqual(entries[0].effectiveOutputTokens, 40_000, "the loop planned the explicit reservation as configured")
    assert.strictEqual(entries[0].outputCapped, false)
    assert.strictEqual(entries[0].outputAllowanceExplicit, true, "the record keeps the distinction between explicit and automatic")
    assert.strictEqual(entries[0].reserved, 40_000, "the reservation is its own fact")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an explicit reservation that cannot fit reports the genuine capacity limitation without silently reducing the figure", async () => 
{
  const plan = planContext(65_536, 100_000, 60_000, DEFAULT_CHARS_PER_TOKEN, 0, { outputAllowanceExplicit: true })
  assert.strictEqual(plan.effectiveOutputTokens, 58_471, "the reservation is held to the room beside the smallest usable prompt")
  assert.strictEqual(plan.reservation.cannotFit, true, "the configured figure cannot fit; the limitation is reported")
  assert.strictEqual(plan.reservation.configured, 60_000, "the configured figure is not silently reduced")
  assert.strictEqual(plan.limit, 512, "the prompt keeps its smallest usable budget")
  const root = workspace({})
  try 
  {
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 65_536,
        generationLimits: limitsFor(60_000, true),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(entries[0].configuredOutputTokens, 60_000, "the configured figure travels as the operator asked it")
    assert.match(entries[0].reason, /asks 60000 tokens for the reply, and 58471 is what fits/, "the genuine capacity limitation is named")
    assert.ok(!/used|consumed/i.test(entries[0].reason), "the reservation is named as such, not as context in use")
    assert.strictEqual(entries[0].outputAllowanceExplicit, true)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an explicit reservation is held to the provider's stated output allowance", async () => 
{
  const plan = planContext(65_536, 100_000, 50_000, DEFAULT_CHARS_PER_TOKEN, 0, { outputAllowanceExplicit: true, providerOutputTokens: 4_096 })
  assert.strictEqual(plan.effectiveOutputTokens, 4_096, "the reservation respects the provider's verified limit")
  assert.strictEqual(plan.outputCapped, true, "the configured figure exceeds the provider's stated allowance; it says so")
  assert.strictEqual(plan.reservation.cannotFit, false, "the room beside the prompt is sufficient; the provider limit is the binding one")
  assert.strictEqual(plan.limit, 54_887, "the prompt keeps the room beside the provider's allowance")
  const root = workspace({})
  try 
  {
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => ({ tokens: 65_536, source: "configured", confirmed: true, assumed: false, basis: "user-setting", outputTokens: 4_096, considered: [] }),
        generationLimits: limitsFor(50_000, true),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(entries[0].effectiveOutputTokens, 4_096, "the loop planned the reservation to the provider's stated allowance")
    assert.match(entries[0].reason, /provider states a 4096-token maximum output allowance/, "the verified provider limitation is named")
    assert.strictEqual(entries[0].configuredOutputTokens, 50_000, "the configured figure is reported as asked, not silently rewritten")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an automatic answer allowance keeps the share ceiling and the prompt keeps its budget", async () => 
{
  // The regression the real chat path caught: Auto's resolved figure is an automatic
  // calculation and must keep the sensible share, or the prompt budget collapses.
  const root = workspace({})
  try 
  {
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 12_288,
        generationLimits: () => generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: "auto" }),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(entries[0].configuredOutputTokens, 6_144, "Auto resolves to its default figure and is reported as such")
    assert.strictEqual(entries[0].effectiveOutputTokens, 3_072, "the automatic reservation is held to its sensible share of the window")
    assert.strictEqual(entries[0].outputAllowanceExplicit, false, "the record distinguishes automatic from explicit")
    assert.ok(entries[0].promptBudget > 0 && entries[0].promptBudget < entries[0].capacity.tokens, "the prompt budget survives beside the reservation")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("the projector trims against the budget left after reserve and margin, not raw capacity", async () => 
{
  const window = 131_072
  const plan = planContext(window, 131_072, 6144)
  // Sized so the request is over its budget but nowhere near the raw window.
  const historyChars = Math.round((plan.admissionLimit + 4000) * DEFAULT_CHARS_PER_TOKEN) - 2 * 85_000
  const root = workspace({ "a.ts": sourceFile(85_000), "b.ts": sourceFile(85_000) })
    const recorded = await recordedTools(root, "stage7-trim-budget")
  try 
{
    const entries: ContextDiagnostics[] = []
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, "Done."]), workspaceTools(root, [], { evidence: { access: recorded.access } }), {
        mode: "native",
        contextWindow: () => window,
        generationLimits: limitsFor(6144),
        onContext: (entry) => entries.push(entry),
        ...recorded.hooks
      }).chat({ model: "m", messages: [...historyOf(historyChars), { role: "user", content: "Read both." }] })
    )
    const last = entries[entries.length - 1]
    const beforeTrim = preTrimOf(last)
    assert.ok(last.removed.olderResults.results > 0, `the request over its budget was trimmed: ${last.reason}`)
    assert.ok(beforeTrim > last.promptBudget, `${beforeTrim} is over the planning budget of ${last.promptBudget}`)
    assert.ok(beforeTrim < last.capacity.tokens, `${beforeTrim} never reached raw capacity, so raw capacity is not what triggered trimming`)
    assert.ok(last.estimatedPromptTokens <= last.promptBudget, "it stopped at the planning budget")
    assert.strictEqual(last.exhausted, false, "trimmed back inside the budget is not exhaustion")
  }
 finally 
{
    recorded.repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("tool definitions and the closing prompt are counted in the utilization the threshold compares against", async () => 
{
  const window = 131_072
  const root = workspace({ "a.ts": sourceFile(85_000), "b.ts": sourceFile(85_000) })
  try 
{
    const parts: Array<{ chars: number; schemas: number; closing: number }> = []
    const entries: ContextDiagnostics[] = []
    const tools = workspaceTools(root)
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, { calls: [read("3", "a.ts")] }, "Done."]), tools, {
        mode: "native",
        contextWindow: () => window,
        maxSteps: 3,
        generationLimits: limitsFor(6144),
        requestContext: () => "Stage 7 task state.",
        onContext: (entry) => entries.push(entry),
        onRequest: (chars, _step, _mode, _tokens, breakdown) => 
{
          const row = (name: string) => breakdown.rows.find((line) => line.row === name)?.chars ?? 0
          parts.push({ chars, schemas: row("schemas"), closing: row("closing") })
        }
      }).chat({ model: "m", messages: [...historyOf(40_000), { role: "user", content: "Read both." }] })
    )
    assert.ok(parts.length > 0 && parts.length === entries.length, "each request reported both its parts and its estimate")
    const estimator = new TokenEstimator()
    for (let i = 0; i < parts.length; i++) 
{
      assert.ok(
        Math.abs(entries[i].estimatedPromptTokens - estimator.tokens(parts[i].chars)) <= 1,
        `request ${i + 1}: the estimate compared against the threshold is the whole request`
      )
    }
    const offered = parts.find((part) => part.schemas > 0)
    const closing = parts.find((part) => part.closing > 0)
    assert.ok(offered !== undefined, "the tool definitions counted in what was compared")
    assert.ok(closing !== undefined, "the closing prompt counted in what was compared")
    assert.ok(entries.some((entry) => entry.threshold < entry.capacity.tokens), "the threshold it was compared against is the budget, not raw capacity")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a tool-result ceiling holds at its maximum at a 256K window and does not omit what the window plainly allows", async () => 
{
  const plan = planContext(262_144, 1_000_000, 200_000)
  assert.strictEqual(plan.resultChars, 173_015, "the share of the window, inside the ceiling")
  assert.strictEqual(planContext(400_000, 1_000_000, 6144).resultChars, 200_000, "the ceiling holds where a bigger window would exceed it")
  const root = workspace({ "a.ts": sourceFile(150_000) })
  try 
{
    const budgets: ResultBudget[] = []
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, "Done."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => 262_144,
        generationLimits: limitsFor(200_000),
        onBudget: (entry) => budgets.push(entry)
      }).chat({ model: "m", messages: [...historyOf(30_000), { role: "user", content: "Read a.ts." }] })
    )
    assert.ok(budgets.length > 0, "the result was budgeted")
    assert.strictEqual(budgets[0].reason, "kept whole", `a result the window plainly allows is kept: ${budgets[0].reason}`)
    assert.ok(!budgets.some((entry) => entry.reason === "omitted: no room"), "nothing was omitted for lack of room")
  }
 finally 
{
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a provider that counts tokens very differently corrects the estimate within its clamp and moves the result budget", () => 
{
  const estimator = new TokenEstimator()
  assert.strictEqual(estimator.charsPerToken, DEFAULT_CHARS_PER_TOKEN)
  estimator.observe(10_000, 5_000)
  assert.strictEqual(estimator.charsPerToken, 2, "a denser counting is learned from the server's own count")
  assert.strictEqual(planContext(131_072, 1_000_000, 6144, estimator.charsPerToken).resultChars, 52_428)
  estimator.observe(10_000, 8_000)
  assert.strictEqual(estimator.charsPerToken, 2, "the clamp's lower end holds")
  const loose = new TokenEstimator()
  loose.observe(12_000, 1_000)
  assert.strictEqual(loose.charsPerToken, 6, "the clamp's upper end holds")
  assert.strictEqual(planContext(131_072, 1_000_000, 6144, loose.charsPerToken).resultChars, 157_286)
})

test("a repeated read-only call with unchanged source version does not execute the tool", async () => 
{
  const { root, repository, scope } = await recordedWorkspace({ "a.ts": "MARKER\nline 1 of a\nline 2 of a\n" }, "stage7-repeat-visible")
  try 
{
    const access = await repository.evidenceAccess(scope)
    const base = workspaceTools(root, [], { evidence: { access } })
    const ran: string[] = []
    const tools: WorkspaceTools = { ...base, run: async (call, context) => 
{
 ran.push(call.name); return base.run(call, context) 
} }
    const steps: ToolStep[] = []
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "a.ts")] }, "Done."]), tools, {
        mode: "native",
        contextWindow: () => 131_072,
        onStep: (step) => steps.push(step),
        onToolResult: async (call, result) => 
{
          const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: `stage7-visible-${ran.length}` })
          return observation.id
        }
      }).chat(ask("Read a.ts, then read it again."))
    )
    assert.deepStrictEqual(ran, ["read_file"], `the repeat was answered without executing: ${ran.join(", ")}`)
    assert.ok(steps[1].summary.includes("not run again"), steps[1].summary)
    const observations = await repository.projectObservations(scope, { toolName: "read_file" })
    assert.strictEqual(observations.length, 1, "one invocation recorded; a guarded repeat records none")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a compacted result stays answerable from stored evidence without executing the tool again", async () => 
{
  const MIN_FRESH_CHARS = 400
  const { root, repository, scope } = await recordedWorkspace(
    { "a.ts": sourceFile(2000), "b.ts": sourceFile(2000) },
    "stage7-compacted"
  )
  try 
{
    const access = await repository.evidenceAccess(scope)
    const base = workspaceTools(root, [], { evidence: { access } })
    const ran: string[] = []
    const tools: WorkspaceTools = { ...base, run: async (call, context) => 
{
 ran.push(call.name); return base.run(call, context) 
} }
    const steps: ToolStep[] = []
    const budgets: ResultBudget[] = []
    const ids: string[] = []
    await collect(
      withTools(scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, { calls: [read("3", "a.ts")] }, "Done."]), tools, {
        mode: "native",
        contextWindow: () => 8192,
        maxSteps: 6,
        reuseStoredResult: storedResultAnswerer(access),
        projectionFacts: (observationIds) => access.projectionFacts(observationIds),
        registeredTools: ["read_file", "query_evidence"],
        onBudget: (entry) => budgets.push(entry),
        onStep: (step) => steps.push(step),
        onToolResult: async (call, result) => 
{
          const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: `stage7-compacted-${ran.length}` })
          ids.push(observation.id)
          return observation.id
        }
      }).chat({ model: "m", messages: [...historyOf(8_000), { role: "user", content: "Read a.ts, then b.ts, then a.ts again." }] })
    )
    // With room for at least MIN_FRESH_CHARS of content the plan cuts the result; a cut record is what lookup can serve.
    const carried = budgets.find((entry) => entry.reason === "older result trimmed" || entry.reason === "cut to remaining room")
    assert.ok(carried !== undefined, `the first result was compacted: ${JSON.stringify(budgets.map((b) => b.reason))}`)
    assert.ok((carried?.budgeted ?? 0) >= MIN_FRESH_CHARS, `a cut leaves at least ${MIN_FRESH_CHARS} characters of content, not only a notice: ${carried?.budgeted}`)
    assert.deepStrictEqual(ran, ["read_file", "read_file"], `the projection itself executed nothing: ${ran.join(", ")}`)
    const answered = steps.find((step) => step.summary.includes("answered from stored evidence"))
    assert.ok(answered !== undefined, `the compacted repeat was answered from the store: ${steps.map((s) => s.summary).join(" | ")}`)
    const observations = await repository.projectObservations(scope, { toolName: "read_file" })
    assert.strictEqual(observations.length, 2, "no second observation for an answer served from storage")
    const span = await access.range(ids[0], {})
    assert.equal(span.state, "retained", "lookup still serves the record the answer came from")
    assert.ok((span.text ?? "").length > 0, "and the bytes it reports are the ones stored")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("a result with no room for MIN_FRESH_CHARS is reported as omitted, and the repeat is refused with what lookup actually reports", async () => 
{
  const MIN_FRESH_CHARS = 400
  const runCase = async (historyChars: number, registeredTools: readonly string[]) => 
{
    const { root, repository, scope } = await recordedWorkspace(
      { "a.ts": sourceFile(2000), "b.ts": sourceFile(2000) },
      `stage7-no-room-${historyChars}`
    )
    try 
{
      const access = await repository.evidenceAccess(scope)
      const base = workspaceTools(root, [], { evidence: { access } })
      const ran: string[] = []
      const tools: WorkspaceTools = { ...base, run: async (call, context) => 
{
 ran.push(call.name); return base.run(call, context) 
} }
      const steps: ToolStep[] = [], budgets: ResultBudget[] = [], ids: string[] = []
      const collected = await collect(
        withTools(scripted([{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, { calls: [read("3", "a.ts")] }, "Done."]), tools, {
          mode: "native",
          contextWindow: () => 8192,
          maxSteps: 6,
          reuseStoredResult: storedResultAnswerer(access),
          // The production path asks the real boundary whether each recorded result can still be recovered.
          projectionFacts: (observationIds) => access.projectionFacts(observationIds),
          registeredTools,
          onBudget: (entry) => budgets.push(entry),
          onStep: (step) => steps.push(step),
          onToolResult: async (call, result) => 
{
            const observation = await recordToolResult({ repository, scope }, call, result, { invocationId: `stage7-no-room-${ran.length}` })
            ids.push(observation.id)
            return observation.id
          }
        }).chat({ model: "m", messages: [...historyOf(historyChars), { role: "user", content: "Read a.ts, then b.ts, then a.ts again." }] })
      )
      // Read what lookup reports while the record is still open, before the case's database is closed.
      const lookup = await access.range(ids[0] ?? "", {})
      repository.close()
      return { ran, steps, budgets, lookup, said: collected }
    }
 finally 
{
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  // Sized so the room left beside the conversation is smaller than MIN_FRESH_CHARS, which is the
  // precondition for a result being left out for lack of room, while the request carrying the
  // omission still fits under the hard admission limit. Every recorded result now carries the identity the
  // store can be pointed at, and that line is part of what each one costs, so the history is sized against
  // what the results are delivered as rather than against their bodies alone.
  const withRetrieval = await runCase(8_200, ["read_file", "query_evidence"])
  const dropped = withRetrieval.budgets.filter((entry) => entry.reason === "omitted: no room")
  assert.ok(dropped.length > 0, `no room for ${MIN_FRESH_CHARS} characters of content, so the result was dropped: ${JSON.stringify(withRetrieval.budgets.map((b) => b.reason))}`)
  assert.ok(dropped.every((entry) => entry.retained === false), "a dropped result is reported as not carried in this request")
  assert.deepStrictEqual(withRetrieval.ran, ["read_file", "read_file"], `the repeat was refused, not executed again: ${withRetrieval.ran.join(", ")}`)
  // The repeat is not run again, and what it is answered with is what the store can actually serve. Because the
  // result in the conversation now names the observation it is an account of, the reuse path answers the repeat
  // from stored evidence instead of leaving it out: the model is given content it can verify, not a pointer to
  // something it cannot have.
  const answered = withRetrieval.steps.find((step) => step.summary.includes("not run again"))
  assert.ok(answered !== undefined, `the repeat is answered rather than run again: ${JSON.stringify(withRetrieval.steps.map((s) => s.summary))}`)
  assert.ok(!answered!.output.includes("did not fit in the model's context"), `it is not reported as content the model lacks: ${answered!.output.slice(0, 200)}`)
  assert.ok(withRetrieval.lookup.state === "retained", `the store can actually serve what it was answered with: ${withRetrieval.lookup.state}`)
  // Rule 6, on the state that is reachable at this size: with no retrieval tool on this reply's set the
  // pressure still leaves a result out and still refuses the repeat, but nothing reported names a tool the
  // reply does not have. A refusal step is only reported when there is a retrieval pointer to withhold;
  // what is asserted here is that no tool outside the registered set is ever named.
  const withoutRetrieval = await runCase(9_000, ["read_file"])
  assert.ok(withoutRetrieval.budgets.some((entry) => entry.reason === "omitted: no room"), `pressure still leaves a result out without a retrieval tool: ${JSON.stringify(withoutRetrieval.budgets.map((b) => b.reason))}`)
  assert.deepStrictEqual(withoutRetrieval.ran, ["read_file", "read_file"], `the repeat is refused, not executed again: ${withoutRetrieval.ran.join(", ")}`)
  const reported = [...withoutRetrieval.steps.map((step) => `${step.summary}\n${step.output}`), ...withoutRetrieval.budgets.map((entry) => entry.reason)].join("\n")
  assert.ok(!reported.includes("query_evidence"), `no tool outside this reply's registered set is named: ${reported.slice(0, 400)}`)
})

test("a side-effecting call is never replayed by a projection or compaction decision", async () => 
{
  const { root, repository, scope } = await recordedWorkspace({ "a.ts": "one\n" }, "stage7-side-effect")
  try 
{
    const access = await repository.evidenceAccess(scope)
    const ran: string[] = []
    const edits: EditSink = {
      mode: "apply",
      read: async (file) => fs.readFileSync(file, "utf8"),
      edit: async () => ({ ok: true, message: "not used here" }),
      create: async (file, content) => 
{
        ran.push("create_file")
        fs.writeFileSync(file, content)
        return { ok: true, message: "written", persisted: true }
      }
    }
    const base = workspaceTools(root, [], { edits, evidence: { access } })
    const steps: ToolStep[] = []
    const call = (id: string): Call => ({ id, name: "create_file", arguments: JSON.stringify({ path: `${id}.txt`, content: `made ${id}` }) })
    await collect(
      withTools(scripted([{ calls: [call("1")] }, { calls: [call("2")] }, "Done."]), base, {
        mode: "native",
        // The request must be admitted for this case to mean anything: the six tool definitions and the
        // 6000-character history put the first request near 4.1K prompt tokens, so a 4096-token window
        // refuses it at the admission gate and no tool ever runs. 8192 leaves room for the request itself
        // while still being far too small for the writes to be replayed from the store.
        contextWindow: () => 8192,
        reuseStoredResult: storedResultAnswerer(access),
        onStep: (step) => steps.push(step),
        onToolResult: async (named, result) => 
{
          const observation = await recordToolResult({ repository, scope }, named, result, { invocationId: `stage7-write-${ran.length}` })
          return observation.id
        }
      }).chat({ model: "m", messages: [...historyOf(6000), { role: "user", content: "Make two files." }] })
    )
    assert.deepStrictEqual(ran, ["create_file", "create_file"], `both writes ran; nothing was replayed by projection: ${ran.join(", ")}`)
    assert.ok(!steps.some((step) => step.summary.includes("not run again")), `a write is never answered from a previous call: ${steps.map((s) => s.summary).join(" | ")}`)
    const observations = await repository.projectObservations(scope, { toolName: "create_file" })
    assert.strictEqual(observations.length, 2, "both invocations are recorded as what actually ran")
  }
 finally 
{
    repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("exhausted means still over budget after trimming, not the estimate before trimming", async () => 
{
  const window = 131_072
  const plan = planContext(window, 131_072, 6144)
  const root = workspace(
    Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`${name}.ts`, sourceFile(85_000)]))
  )
    const recorded = await recordedTools(root, "stage7-exhausted")
  try 
{
    const entries: ContextDiagnostics[] = []
    const replies: Reply[] = [{ calls: [read("1", "a.ts")] }, { calls: [read("2", "b.ts")] }, { calls: [read("3", "c.ts")] }, { calls: [read("4", "d.ts")] }, { calls: [read("5", "e.ts")] }, "Done."]
    await collect(
      withTools(scripted(replies), workspaceTools(root, [], { evidence: { access: recorded.access } }), {
        mode: "native",
        contextWindow: () => window,
        generationLimits: limitsFor(6144),
        onContext: (entry) => entries.push(entry),
        ...recorded.hooks
      }).chat({ model: "m", messages: [...historyOf(10_000), { role: "user", content: "Read all five." }] })
    )
    const trimmed = entries.filter((entry) => entry.removed.olderResults.results > 0)
    assert.ok(trimmed.length > 0, "older results were trimmed")
    const entry = trimmed[trimmed.length - 1]
    assert.ok(preTrimOf(entry) > entry.capacity.tokens, `${preTrimOf(entry)} exceeded the raw window before trimming`)
    assert.ok(entry.estimatedPromptTokens <= entry.threshold, "it came back inside the budget")
    assert.strictEqual(entry.exhausted, false, "an estimate that was over the window before trimming is not exhaustion")

    const stuck: ContextDiagnostics[] = []
    await collect(
      withTools(scripted(["Answered."]), workspaceTools(root), {
        mode: "native",
        contextWindow: () => window,
        generationLimits: limitsFor(6144),
        onContext: (entry2) => stuck.push(entry2)
      }).chat({ model: "m", messages: [...historyOf(Math.round((plan.limit + 2000) * DEFAULT_CHARS_PER_TOKEN)), { role: "user", content: "Answer." }] })
    )
    assert.ok(stuck[0].estimatedPromptTokens > plan.limit, "nothing could be trimmed back")
    assert.strictEqual(stuck[0].exhausted, true, "what is still over budget after trimming is what exhaustion means")
    assert.match(stuck[0].reason, /still over budget after trimming/)
  }
 finally 
{
    recorded.repository.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("confirmed, assumed and advertised capacities are reported distinctly, and a warning appears only below the agent minimum", async () => 
{
  const big = resolveCapacity({ confirmed: [{ source: "runtime", tokens: 262_144 }], advertised: 1_048_576 }, { mode: "auto" }, 65_536)
  assert.strictEqual(big.warning, undefined, "a window at or above the minimum is not a warning")
  assert.deepStrictEqual([big.tokens, big.confirmed, big.assumed, big.basis], [262_144, true, false, "server-confirmed"])
  assert.strictEqual(big.advertised, 1_048_576, "the model's own maximum stays advertised, never the planning capacity")
  const small = resolveCapacity({ confirmed: [{ source: "configured", tokens: 32_768 }] }, { mode: "auto" }, 65_536)
  assert.ok(small.assumed === false, "what a server stated is still confirmed")
  assert.match(small.warning ?? "", /below the 65536-token minimum/)
  const assumed = resolveCapacity({ confirmed: [] }, { mode: "auto" }, 131_072)
  assert.deepStrictEqual([assumed.confirmed, assumed.assumed, assumed.basis], [false, true, "assumed-default"])
  assert.match(assumed.warning ?? "", /No server confirmed/)
  assert.ok(!/memory|VRAM|physical|loaded to hold/i.test(assumed.warning ?? ""), `the warning names an assumption, not a physical measurement: ${assumed.warning}`)
  const user = resolveCapacity({ confirmed: [{ source: "runtime", tokens: 65_536 }] }, { mode: "override", tokens: 131_072 }, 65_536)
  assert.deepStrictEqual([user.tokens, user.source, user.basis, user.assumed], [131_072, "override", "user-setting", true])
  assert.ok(!/memory|VRAM|physical/i.test(user.warning ?? ""), `the override is reported as the user's own figure: ${user.warning}`)
  const slots = resolveCapacity({ confirmed: [{ source: "runtime", tokens: 32_768 }], slots: 4 }, { mode: "auto" }, 65_536)
  assert.deepStrictEqual([slots.tokens, slots.slots], [32_768, 4], "the slot count stays informational; planning uses the per-slot figure")
})
