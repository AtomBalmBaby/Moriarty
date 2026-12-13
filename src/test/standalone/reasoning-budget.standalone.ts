/**
 * Reasoning and the answer are two separate allocations. A provider that is
 * asked for a count is told how long the model may think, on its own; the answer
 * gets its own allowance beside it; and the context plan holds both back before
 * it says what a prompt may take. Nothing here runs a real server.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { API_PROVIDERS } from "../../common/constants"
import {
  normalizeProvider,
  normalizeReasoningEffort,
  supportsReasoningTokenBudget
} from "../../common/provider-validation"
import {
  combinedGenerationTokens,
  DEFAULT_OUTPUT_ALLOWANCE_TOKENS,
  normalizeReasoningBudget,
  parseOutputAllowance,
  REASONING_BUDGET_OPTIONS,
  REASONING_BUDGET_TOKENS,
  reasoningBudgetLevelOf,
  resolveOutputAllowance
} from "../../common/reasoning-budget"
import { MoriartyProvider } from "../../common/types"
import { ChatChunk, ChatMessage, ChatRequest, InferenceClient } from "../../extension/inference"
import { buildStreamingRequest } from "../../extension/inference/adapters/fluency"
import { ContextDiagnostics, DEFAULT_CHARS_PER_TOKEN, planContext } from "../../extension/tools/budget"
import { GENERATION_LIMIT_DEFAULTS, generationLimitsFrom, withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

type WireParameters = {
  reasoning_budget_tokens?: number
  reasoning_effort?: string
  max_tokens?: number
}

/** What a test asks the adapter for, on top of the request it is already given. */
type WireRequest = Partial<Omit<ChatRequest, "model" | "messages">>

const strata: MoriartyProvider = {
  id: "strata-test",
  label: "Strata",
  modelName: "qwen3-coder",
  provider: API_PROVIDERS.OpenAICompatible,
  type: "chat",
  apiHostname: "mycroft",
  apiPort: 8081,
  apiProtocol: "http",
  apiPath: "/v1"
}

const localServer: MoriartyProvider = {
  ...strata,
  id: "local-test",
  label: "Local",
  apiHostname: "localhost",
  apiPort: 11434
}

const ollama: MoriartyProvider = {
  ...strata,
  id: "ollama-test",
  label: "Ollama",
  provider: API_PROVIDERS.Ollama,
  apiPort: 11434
}

const conversation: ChatMessage[] = [{ role: "user", content: "Read this." }]

const wire = (provider: MoriartyProvider, parameters: WireRequest = {}): WireParameters =>
  buildStreamingRequest(provider, conversation, parameters) as unknown as WireParameters

const collect = async (stream: AsyncIterable<ChatChunk>) => 
{
  for await (const chunk of stream) void chunk
}

const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })

const limits = (maxOutputTokens: number) => () => ({
  maxDurationSeconds: 0,
  noProgressSeconds: 0,
  maxOutputTokens
})

test("the ladder is the five counts the picker offers, and only those", () => 
{
  assert.deepStrictEqual(
    REASONING_BUDGET_OPTIONS.map((option) => [option.level, option.label, option.tokens]),
    [
      ["low", "Low", 2048],
      ["medium", "Medium", 4096],
      ["high", "High", 6144],
      ["ultra", "Ultra", 8192],
      ["maximum", "Maximum", 65536]
    ]
  )
  assert.deepStrictEqual(REASONING_BUDGET_TOKENS, {
    low: 2048,
    medium: 4096,
    high: 6144,
    ultra: 8192,
    maximum: 65536
  })
  for (const option of REASONING_BUDGET_OPTIONS) 
  {
    assert.strictEqual(normalizeReasoningBudget(option.tokens), option.tokens, `${option.label} keeps its own count`)
    assert.strictEqual(reasoningBudgetLevelOf(option.tokens), option.level, `${option.label} names its own rung`)
    assert.strictEqual(
      normalizeReasoningBudget(String(option.tokens)),
      option.tokens,
      "a figure typed as text is the same rung"
    )
  }
  assert.strictEqual(normalizeReasoningBudget(5000), undefined, "a count off the ladder is not a rung")
  assert.strictEqual(normalizeReasoningBudget(0), undefined)
  assert.strictEqual(normalizeReasoningBudget("high"), undefined, "an effort word is not a budget")
  assert.strictEqual(normalizeReasoningBudget(undefined), undefined)
})

test("the answer allowance is Auto, an explicit count, or the server's own limit", () => 
{
  assert.strictEqual(parseOutputAllowance("auto"), "auto")
  assert.strictEqual(parseOutputAllowance("Auto"), "auto")
  assert.strictEqual(parseOutputAllowance("  AUTO "), "auto")
  assert.strictEqual(parseOutputAllowance(""), "auto")
  assert.strictEqual(parseOutputAllowance(undefined), "auto")
  assert.strictEqual(parseOutputAllowance(4096), 4096)
  assert.strictEqual(parseOutputAllowance("0"), 0)
  assert.strictEqual(parseOutputAllowance("nonsense"), "auto", "a mistyped figure is Auto, never a silent zero")
  assert.strictEqual(parseOutputAllowance(-5), "auto", "a negative figure is not an allowance")

  assert.strictEqual(resolveOutputAllowance("auto", 4096), 4096, "Auto matches the reasoning budget")
  assert.strictEqual(
    resolveOutputAllowance("auto", undefined),
    DEFAULT_OUTPUT_ALLOWANCE_TOKENS,
    "Auto with no budget to match is the default"
  )
  assert.strictEqual(resolveOutputAllowance(8192, 4096), 8192, "an explicit count is not widened by the budget")
  assert.strictEqual(resolveOutputAllowance(0, 4096), 0, "zero asks the server for its own limit")
})

test("the combined figure is thinking plus the answer, and stops where the server defines the answer", () => 
{
  assert.strictEqual(combinedGenerationTokens(undefined, 6144), 6144, "with no budget the allowance is the figure")
  assert.strictEqual(combinedGenerationTokens(4096, 4096), 8192, "Auto answers with the budget beside it")
  assert.strictEqual(combinedGenerationTokens(2048, 6144), 8192)
  assert.strictEqual(combinedGenerationTokens(65536, 0), undefined, "a server-defined answer is not ours to add to")
  assert.strictEqual(combinedGenerationTokens(undefined, 0), undefined)
  assert.strictEqual(combinedGenerationTokens(undefined, undefined), undefined)
})

test("a token-budget provider keeps the picker's count and no effort word", () => 
{
  assert.ok(supportsReasoningTokenBudget(strata), "Strata is asked for a count")
  assert.strictEqual(supportsReasoningTokenBudget(localServer), false)

  const kept = normalizeProvider({ ...strata, reasoningBudgetTokens: 6144 })
  assert.strictEqual(kept.reasoningBudgetTokens, 6144)
  assert.strictEqual(kept.reasoningEffort, undefined, "no effort word sits beside a budget")
  assert.strictEqual(kept.reasoningEffortAuto, undefined)

  const offLadder = normalizeProvider({ ...strata, reasoningBudgetTokens: 5000 })
  assert.strictEqual(offLadder.reasoningBudgetTokens, undefined, "a count the picker cannot show is not kept")

  const auto = normalizeProvider({ ...strata, reasoningEffortAuto: true, reasoningBudgetTokens: 6144 })
  assert.strictEqual(auto.reasoningEffortAuto, true)
  assert.strictEqual(auto.reasoningBudgetTokens, undefined, "Auto asks for no budget")
})

test("every other provider keeps the effort behaviour it always had", () => 
{
  const effort = normalizeProvider({ ...ollama, reasoningEffort: "medium" })
  assert.strictEqual(effort.reasoningEffort, "medium")
  assert.strictEqual(effort.reasoningBudgetTokens, undefined)

  const auto = normalizeProvider({ ...ollama, reasoningEffort: "medium", reasoningEffortAuto: true })
  assert.strictEqual(auto.reasoningEffort, undefined)
  assert.strictEqual(auto.reasoningEffortAuto, true)

  const stray = normalizeProvider({ ...ollama, reasoningBudgetTokens: 4096 })
  assert.strictEqual(stray.reasoningBudgetTokens, undefined, "a budget is not kept where a count is not asked for")

  assert.strictEqual(normalizeReasoningEffort(API_PROVIDERS.Ollama, "high"), "high")
  assert.strictEqual(normalizeReasoningEffort(API_PROVIDERS.OpenAICompatible, "xhigh"), "xhigh")
  assert.strictEqual(normalizeReasoningEffort(API_PROVIDERS.OpenAICompatible, "ultra"), undefined, "an effort word is not a budget rung")
})

test("Strata is told the budget on its own, and the two together as one generation figure", () => 
{
  const budgeted = wire(strata, { reasoningBudgetTokens: 4096, maxTokens: 4096 })
  assert.strictEqual(budgeted.reasoning_budget_tokens, 4096, "the budget travels independently")
  assert.strictEqual(budgeted.max_tokens, 8192, "the answer's allowance beside it is what is asked for")

  const serverAnswer = wire(strata, { reasoningBudgetTokens: 2048 })
  assert.strictEqual(serverAnswer.reasoning_budget_tokens, 2048)
  assert.strictEqual(serverAnswer.max_tokens, undefined, "a server-defined answer is not capped by a combined figure")

  const noBudget = wire(strata, { maxTokens: 6144 })
  assert.strictEqual(noBudget.reasoning_budget_tokens, undefined)
  assert.strictEqual(noBudget.max_tokens, 6144, "with no budget the allowance is asked for as it always was")

  const nothing = wire(strata)
  assert.strictEqual(nothing.reasoning_budget_tokens, undefined)
  assert.strictEqual(nothing.max_tokens, undefined, "no allowance asks for no figure at all")

  const configured = normalizeProvider({ ...strata, reasoningBudgetTokens: 6144 })
  const fromProvider = wire(configured, { maxTokens: 6144 })
  assert.strictEqual(fromProvider.reasoning_budget_tokens, 6144, "the provider's own budget is asked for")
  assert.strictEqual(fromProvider.max_tokens, 12288, "and the answer's allowance is added to it")

  const autoProvider = normalizeProvider({ ...strata, reasoningEffortAuto: true })
  const auto = wire(autoProvider, { maxTokens: 4096 })
  assert.strictEqual(auto.reasoning_budget_tokens, undefined, "Auto asks no budget")
  assert.strictEqual(auto.max_tokens, 4096)
})

test("the effort word is not sent to a provider asked for a count, and the budget is not sent to any other", () => 
{
  const effort = wire(strata, { reasoningEffort: "high", reasoningBudgetTokens: 4096 })
  assert.strictEqual(effort.reasoning_effort, undefined, "the dropdown was repurposed: no effort word goes with a count")

  const plain = wire(localServer, { reasoningBudgetTokens: 4096, maxTokens: 4096, reasoningEffort: "high" })
  assert.strictEqual(plain.reasoning_budget_tokens, undefined, "the budget is not sent where a count is not asked for")
  assert.strictEqual(plain.max_tokens, 4096, "the allowance alone is what that provider is asked for")
  assert.strictEqual(plain.reasoning_effort, "xhigh", "the effort word still goes to that provider, as it always has")
})

test("the plan holds thinking and the answer apart, and the prompt budget is what both leave", () => 
{
  const alone = planContext(131_072, 131_072, 6144)
  assert.strictEqual(alone.reasoningTokens, 0)
  assert.deepStrictEqual([alone.reserved, alone.margin, alone.limit], [6144, 13_107, 111_821])
  assert.strictEqual(alone.admissionLimit, alone.limit, "the admission limit is the capacity boundary the reserve leaves")
  assert.ok(alone.threshold < alone.admissionLimit, "the compaction trigger is policy below that boundary")

  const both = planContext(131_072, 131_072, 6144, DEFAULT_CHARS_PER_TOKEN, 4096)
  assert.strictEqual(both.reasoningTokens, 4096, "thinking is its own allocation")
  assert.strictEqual(both.effectiveOutputTokens, 6144, "the answer keeps its own allocation")
  assert.strictEqual(both.reserved, 10_240, "both are held back together")
  assert.strictEqual(both.limit, 131_072 - 13_107 - 4096 - 6144, "the prompt budget is what both leave")
  assert.strictEqual(both.admissionLimit, both.limit, "the admission limit is the budget both allocations leave")
  assert.ok(both.threshold < both.admissionLimit, "the compaction trigger is policy below that boundary")
  assert.strictEqual(both.outputCapped, false, "nothing was squeezed at this size")
})

test("a budget beside the answer's reserve takes its share of the room, and says what is left", () =>
{
  const squeezed = planContext(8192, 131_072, 6144, DEFAULT_CHARS_PER_TOKEN, 6144)
  const margin = Math.floor(8192 * 0.1)
  const room = 8192 - margin - 512
  assert.strictEqual(squeezed.reasoningTokens, 6144, "the budget the room can hold is what is reserved for thinking")
  assert.strictEqual(squeezed.effectiveOutputTokens, room - 6144, "the answer is left what the room leaves beside the budget")
  assert.strictEqual(squeezed.reserved, room, "both allocations fill the room")
  assert.strictEqual(squeezed.limit, 512, "the prompt budget is what is left, never negative")
  assert.strictEqual(squeezed.outputCapped, true, "the answer's reserve was squeezed and says so")

  const beyond = planContext(4096, 131_072, 6144, DEFAULT_CHARS_PER_TOKEN, 65536)
  const beyondMargin = Math.floor(4096 * 0.1)
  assert.strictEqual(
    beyond.reasoningTokens,
    4096 - beyondMargin - 512,
    "a budget past the window reserves only the room it has"
  )
  assert.strictEqual(beyond.effectiveOutputTokens, 0, "the answer is left nothing beside a budget that fills the room")
  assert.strictEqual(beyond.limit, 512, "and the prompt budget is still the floor, not a negative figure")
})

test("the setting resolves against the budget, and the server's own limit stays the server's", () => 
{
  assert.deepStrictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: "auto" }, 4096),
    { maxDurationSeconds: 900, noProgressSeconds: 300, maxOutputTokens: 4096, outputAllowanceExplicit: false },
    "Auto matches the reasoning budget, and is an automatic calculation, not the operator's explicit figure"
  )
  assert.deepStrictEqual(
    generationLimitsFrom({ ...GENERATION_LIMIT_DEFAULTS, outputTokens: "auto" }),
    { maxDurationSeconds: 900, noProgressSeconds: 300, maxOutputTokens: DEFAULT_OUTPUT_ALLOWANCE_TOKENS, outputAllowanceExplicit: false },
    "Auto with no budget is the default, as before"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 2048 }, 65536).maxOutputTokens,
    2048,
    "an explicit allowance is never widened by the budget"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 2048 }, 65536).outputAllowanceExplicit,
    true,
    "a positive whole number is the operator's explicit reservation"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: "1234" }, undefined).outputAllowanceExplicit,
    true,
    "a numeric string setting is explicit too"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 0 }, 4096).maxOutputTokens,
    0,
    "zero keeps the server's own limit"
  )
  assert.strictEqual(
    generationLimitsFrom({ durationSeconds: 900, noProgressSeconds: 300, outputTokens: 0 }, 4096).outputAllowanceExplicit,
    false,
    "zero asks for no reservation, so its planning is automatic"
  )
})

test("the loop sends the budget beside the answer's allowance and reserves both", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-reasoning-budget-"))
  const seen: ChatRequest[] = []
  const entries: ContextDiagnostics[] = []
  const client = {
    id: "budgeted",
    chat(request: ChatRequest) 
    {
      seen.push(request)
      return (async function* (): AsyncGenerator<ChatChunk> 
      {
        yield { content: "Done." }
      })()
    }
  } as unknown as InferenceClient
  try 
  {
    await collect(
      withTools(client, workspaceTools(root), {
        mode: "native",
        contextWindow: () => 131_072,
        generationLimits: limits(4096),
        reasoningBudgetTokens: 4096,
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(seen[0].reasoningBudgetTokens, 4096, "the budget goes to the provider on its own")
    assert.strictEqual(seen[0].maxTokens, 4096, "the answer's allowance is not folded into the budget")
    assert.strictEqual(entries[0].reasoningTokens, 4096)
    assert.strictEqual(entries[0].effectiveOutputTokens, 4096)
    assert.strictEqual(entries[0].reserved, 8192, "both allocations are held back together")
    assert.strictEqual(entries[0].promptBudget, 131_072 - 13_107 - 4096 - 4096)
    assert.ok(!/used|consumed/i.test(entries[0].reason), `the reservation is never called context in use: ${entries[0].reason}`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("with no budget the loop plans and asks exactly as it did before", async () => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-no-budget-"))
  const seen: ChatRequest[] = []
  const entries: ContextDiagnostics[] = []
  const client = {
    id: "unbudgeted",
    chat(request: ChatRequest) 
    {
      seen.push(request)
      return (async function* (): AsyncGenerator<ChatChunk> 
      {
        yield { content: "Done." }
      })()
    }
  } as unknown as InferenceClient
  try 
  {
    await collect(
      withTools(client, workspaceTools(root), {
        mode: "native",
        contextWindow: () => 131_072,
        generationLimits: limits(6144),
        onContext: (entry) => entries.push(entry)
      }).chat(ask("Say something brief."))
    )
    assert.strictEqual(seen[0].reasoningBudgetTokens, undefined, "nothing is asked for where no budget was given")
    assert.strictEqual(seen[0].maxTokens, 6144)
    assert.strictEqual(entries[0].reasoningTokens, 0)
    assert.strictEqual(entries[0].reserved, 6144)
    assert.strictEqual(entries[0].promptBudget, 111_821)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})