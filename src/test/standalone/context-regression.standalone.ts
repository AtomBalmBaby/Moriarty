/**
 * The December 15 production context regression, reproduced through the real request lifecycle and not through the
 * pure projector alone.
 *
 * What the incident reported: automatic compaction reclaimed very little near the trigger; after a pause, reload and
 * resume two requests climbed from 146,760 to 233,684 tokens; the next request was refused at admission; the operation
 * was still classified as completed; and an explicit `/compact` reduced the prompt dramatically while recording zero
 * compactions and zero reclaimed tokens.
 *
 * These cases measure the mechanisms behind those observations in the current integrated build: whether automatic
 * compaction acts at the effective trigger across iterations, whether a compaction that reclaims nothing is recorded at
 * all, what the token increase between requests and across a resume actually is, what a refused request does to the
 * terminal classification, and whether an armed explicit compaction is recorded.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { project, type ProjectorSettings } from "../../extension/context/projector"
import { OperationContextDiagnostics } from "../../extension/context/diagnostics"
import { OperationLifecycle } from "../../extension/chat/operation-lifecycle"
import { ChatChunk, ChatRequest, InferenceClient } from "../../extension/inference"
import { planContext, type ContextDiagnostics } from "../../extension/tools/budget"
import { withTools } from "../../extension/tools/loop"
import { workspaceTools } from "../../extension/tools/workspace"

const UUID = "11111111-1111-4111-8111-111111111111"
const BODY_MARK = "x".repeat(200)

const settings = (over: Partial<ProjectorSettings> = {}): ProjectorSettings => ({
  enabled: true,
  thresholdPercent: 80,
  strategy: "two-tier",
  hysteresisPoints: 5,
  ...over
})

const recoverable = (ids: readonly string[]): Map<string, { validity: "current"; retrievable: boolean; storedRange: { fromLine: number; toLine: number }; favourite: boolean }> =>
  new Map(ids.map((id) => [id, { validity: "current" as const, retrievable: true, storedRange: { fromLine: 1, toLine: 400 }, favourite: false }]))

type Call = { id: string; name: string; arguments: string }

const scripted = (replies: (string | { calls?: Call[] })[]) => 
{
  const requests: ChatRequest[] = []
  const client = {
    id: "scripted",
    chat(request: ChatRequest) 
    {
      requests.push(structuredClone(request))
      const next = replies.shift() ?? ""
      return (async function* (): AsyncGenerator<ChatChunk> 
      {
        if (typeof next === "string") 
        {
          yield { content: next, finishReason: "stop" }
          return
        }
        if (next.calls) yield { content: "", toolCalls: next.calls, finishReason: "stop" }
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-context-regression-"))
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content)
  return root
}

const read = (id: string, file: string): Call => ({ id, name: "read_file", arguments: JSON.stringify({ path: file }) })
const ask = (content: string): ChatRequest => ({ model: "m", messages: [{ role: "user", content }] })
const charsOf = (messages: readonly { content?: unknown }[]): number =>
  messages.reduce((sum, message) => sum + String(message.content ?? "").length, 0)

/**
 * 1. Automatic compaction at the effective trigger, across tool-loop iterations.
 *
 * The request crosses the trigger compaction acts at, reclaims down to the stop, and the decision is recorded with
 * what it reclaimed. This is the behaviour the incident's compactions 4 and 5 should have had.
 */
test("production: automatic compaction crosses the effective trigger, reclaims to the stop, and records its decision", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const window = 20_000
    const plan = planContext(window)
    const diagnostics = new OperationContextDiagnostics("op-regression-1", 0, () => 0)
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done." ])
    const result = await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => window,
      // A low trigger keeps the configured figure inside the admission boundary, so the proactive trigger is what acts.
      projectorSettings: settings({ thresholdPercent: 20 }),
      project,
      registeredTools: ["query_evidence"],
      projectionFacts: (observationIds) => recoverable(observationIds),
      onToolResult: async () => UUID,
      contextDiagnostics: diagnostics
    }).chat(ask("Read a.ts.")))

    assert.ok(plan.effectiveThresholdTokens > 0, "the trigger compaction acts at a real figure")
    const recorded = diagnostics.recentCompactions()
    assert.ok(recorded.length > 0, `a compaction decision was recorded: ${JSON.stringify(recorded)}`)
    const last = recorded[recorded.length - 1]
    assert.ok(last !== undefined, "the decision is readable")
    assert.strictEqual(last.trigger, "proactive", `the proactive trigger acted, not a forced path: ${last.trigger}`)
    assert.ok(last.tokensReclaimed > 0, `the compaction reclaimed tokens: ${last.tokensReclaimed}`)
    assert.ok(last.promptTokensAfter <= plan.effectiveTargetTokens, `it came to rest at or under the stop (${last.promptTokensAfter} against ${plan.effectiveTargetTokens})`)
    assert.strictEqual(last.targetAchieved, true, "and the stop was reached")
    assert.ok(!result.text.includes("Context admission refused"), "the request was admitted rather than refused")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 2. A compaction that reclaims nothing is recorded with its shortfall, never invisible.
 *
 * The incident reported zero compactions while the request climbed to the boundary. When every prunable body is kept
 * because the boundary cannot answer for it, the compaction still ran and still reported a shortfall; recording only
 * successful reclamations hides the only fact the operator needs.
 */
test("production: a compaction that reclaims nothing is recorded with its shortfall, never invisible", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const diagnostics = new OperationContextDiagnostics("op-regression-2", 0, () => 0)
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done." ])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 20_000,
      projectorSettings: settings({ thresholdPercent: 20 }),
      project,
      // The boundary answers nothing, so nothing is proved recoverable and nothing may be reclaimed.
      projectionFacts: () => new Map(),
      onToolResult: async () => UUID,
      contextDiagnostics: diagnostics
    }).chat(ask("Read a.ts.")))

    const recorded = diagnostics.recentCompactions()
    assert.ok(recorded.length > 0, `the compaction that ran above the trigger is recorded: ${JSON.stringify(recorded.map((entry) => [entry.trigger, entry.tokensReclaimed]))}`)
    const last = recorded[recorded.length - 1]
    assert.ok(last !== undefined, "the decision is readable")
    assert.strictEqual(last.tokensReclaimed, 0, "it reclaimed nothing, and says so")
    assert.strictEqual(last.promptTokensAfter, last.promptTokensBefore, "and the prompt size is unchanged, never reported as reclaimed")
    assert.ok(last.shortfallReason !== undefined || (last.problems?.length ?? 0) > 0, `the reason it reclaimed nothing is reported: ${last.shortfallReason ?? JSON.stringify(last.problems)}`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 3. An admission refusal is not classified as a completed operation.
 *
 * The refused request is delivered as its refusal and the turn ends; the lifecycle must not announce success for an
 * operation that could not continue.
 */
test("production: an admission refusal is not classified as a completed operation", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(60_000) })
  try 
  {
    const terminal: { outcome: string; reason?: string }[] = []
    const lifecycle = new OperationLifecycle(
      () => undefined,
      (_operationId, outcome, reason) => terminal.push({ outcome, reason })
    )
    const diagnostics: ContextDiagnostics[] = []
    const { client } = scripted(["Done." ])
    const reply = await lifecycle.run(async () => 
    {
      const collected = await collect(withTools(client, workspaceTools(root), {
        mode: "native",
        maxResultChars: 200_000,
        contextWindow: () => 4096,
        projectorSettings: settings(),
        project,
        projectionFacts: () => new Map(),
        onToolResult: async () => UUID,
        onContext: (entry) => diagnostics.push(entry),
        onContextRefusal: (detail) => lifecycle.refuse(`context admission refused: ${detail}`)
      }).chat(ask("z".repeat(40_000))))
      return collected.text
    })

    assert.match(reply ?? "", /Context admission refused/, "the refusal is what the caller receives")
    assert.ok(diagnostics.length > 0, "the request was recorded")
    const last = diagnostics[diagnostics.length - 1]
    assert.ok(last !== undefined && last.exhausted, "the request itself is classified as not fitting")
    const settled = terminal[terminal.length - 1]
    assert.ok(settled !== undefined, "the operation reached a terminal")
    assert.notStrictEqual(settled.outcome, "completed", `an operation that could not continue is not completed: ${JSON.stringify(settled)}`)
    assert.match(String(settled.reason ?? ""), /admission/, `the terminal names why: ${JSON.stringify(settled)}`)
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 4. What the token increase actually is.
 *
 * Within one operation the increase between two consecutive requests is the result the loop appended between them:
 * real prompt content, never a duplicated body. Across a pause, reload and resume the increase is something else: the
 * host hands the persisted transcript back, so a body compaction had replaced is carried again in full. That is
 * restoration of transcript content, not evidence being duplicated or re-run.
 */
test("production: the increase within an operation is the appended result, and across a resume it is the restored transcript", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    // Within one operation, at a capacity where nothing is compacted: the growth is the appended result.
    const open = scripted([{ calls: [read("1", "a.ts")] }, "Done." ])
    await collect(withTools(open.client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 200_000,
      projectorSettings: settings(),
      project,
      registeredTools: ["query_evidence"],
      projectionFacts: (observationIds) => recoverable(observationIds),
      onToolResult: async () => UUID
    }).chat(ask("Read a.ts.")))

    const first = open.requests[0]
    const second = open.requests[1]
    assert.ok(first !== undefined && second !== undefined, "two requests were dispatched inside one operation")
    const toolMessages = (second?.messages ?? []).filter((message) => message.role === "tool").map((message) => String(message.content ?? ""))
    assert.strictEqual(toolMessages.length, 1, `exactly one result was appended between them: ${toolMessages.length}`)
    const growth = charsOf(second?.messages ?? []) - charsOf(first?.messages ?? [])
    assert.ok(growth >= (toolMessages[0]?.length ?? 0), `the growth is the appended result itself (${growth} characters)`)
    assert.strictEqual((second?.messages ?? []).filter((message) => String(message.content ?? "").includes(BODY_MARK)).length, 1, "no result body is carried twice")

    // An operation that compacts, then a resumed operation handed the transcript the host persisted.
    const compacting = scripted([{ calls: [read("1", "a.ts")] }, "Done." ])
    await collect(withTools(compacting.client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 8192,
      projectorSettings: settings(),
      project,
      registeredTools: ["query_evidence"],
      projectionFacts: (observationIds) => recoverable(observationIds),
      onToolResult: async () => UUID
    }).chat(ask("Read a.ts.")))
    const compactedChars = charsOf(compacting.requests[compacting.requests.length - 1]?.messages ?? [])

    const transcript = second?.messages ?? []
    assert.ok(String(transcript.map((message) => message.content ?? "").join("\n")).includes(BODY_MARK), "the transcript the host keeps still holds the body")
    const resumed = scripted(["Done." ])
    await collect(withTools(resumed.client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 20_000,
      projectorSettings: settings(),
      project,
      registeredTools: ["query_evidence"],
      projectionFacts: (observationIds) => recoverable(observationIds),
      onToolResult: async () => UUID
    }).chat({ model: "m", messages: transcript }))

    const resumedText = String((resumed.requests[0]?.messages ?? []).map((message) => message.content ?? "").join("\n"))
    const compactedText = String(compacting.requests[compacting.requests.length - 1]?.messages?.map((message) => message.content ?? "").join("\n") ?? "")
    assert.ok(!compactedText.includes(BODY_MARK), "the compacted operation's last request no longer carries the body")
    assert.ok(resumedText.includes(BODY_MARK), `the resumed request carries it again in full, so the climb across a resume is restored transcript content (${resumedText.length} characters against ${compactedChars})`)
    assert.strictEqual(resumed.requests.length, 1, "the resumed operation ran no tool: it was handed the transcript")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 5. An armed explicit compaction is a recorded host-managed operation.
 *
 * Arming it produces a recorded compaction decision under the explicit trigger, whatever it reclaims: an explicit
 * `/compact` that reclaims nothing is reported as reclaiming nothing, never as an invisible no-op.
 */
test("production: an explicitly armed compaction is recorded under the explicit trigger", async () => 
{
  const root = workspace({ "a.ts": "x".repeat(20_000) })
  try 
  {
    const diagnostics = new OperationContextDiagnostics("op-regression-5", 0, () => 0)
    let armed = true
    const { client } = scripted([{ calls: [read("1", "a.ts")] }, "Done." ])
    await collect(withTools(client, workspaceTools(root), {
      mode: "native",
      maxResultChars: 200_000,
      contextWindow: () => 20_000,
      projectorSettings: settings(),
      project,
      registeredTools: ["query_evidence"],
      forceCompaction: () => 
      {
        const forced = armed
        armed = false
        return forced
      },
      projectionFacts: (observationIds) => recoverable(observationIds),
      onToolResult: async () => UUID,
      contextDiagnostics: diagnostics
    }).chat(ask("Read a.ts.")))

    const recorded = [...diagnostics.recentCompactions()]
    assert.ok(recorded.length > 0, `the armed compaction is recorded: ${JSON.stringify(recorded)}`)
    const explicit = recorded.filter((record) => record.trigger === "explicit")
    assert.ok(explicit.length > 0, `the recorded trigger is explicit, not proactive: ${JSON.stringify(recorded.map((record) => record.trigger))}`)
    assert.strictEqual(diagnostics.statistics().compactions.explicit, explicit.length, "the cumulative count agrees with the records")
  }
  finally 
  {
    fs.rmSync(root, { recursive: true, force: true })
  }
})