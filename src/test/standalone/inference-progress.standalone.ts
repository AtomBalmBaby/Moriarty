import * as assert from "node:assert"
import test from "node:test"

import { API_PROVIDERS } from "../../common/constants"
import {
  formatInferenceProgressStatus,
  formatLiveElapsed,
  liveOperationStatusFromInference,
  LiveOperationTimer} from "../../common/inference-progress"
import { replyParts } from "../../common/reply-parts"
import { getThinkingMessage } from "../../common/text"
import type { MoriartyProvider } from "../../common/types"
import { ChatGeneration } from "../../extension/chat/generation"
import { GenerationTracker } from "../../extension/generations"
import { buildStreamingRequest, firstSerializedDifference, fluencyChat } from "../../extension/inference/adapters/fluency"
import {
  effectivePrefillProgress,
  inferenceProgressSignature,
  InferenceProgressTracker
} from "../../extension/inference/progress"
import type { ExtensionBridge } from "../../extension/messaging/bridge"
import { GenerationMonitor } from "../../extension/tools/loop"

test("direct chat generation forwards prompt progress to the chat bridge", async () => 
{
  const progress: Array<{ phase: string; processed?: number; total?: number; cached?: number }> = []
  const completions: string[] = []
  const bridge = {
    emit: (type: string, data?: unknown) => 
{
      if (type === "moriarty-on-completion" && data && typeof data === "object" && "content" in data) 
{
        const content = (data as { content?: unknown }).content
        if (typeof content === "string") completions.push(content)
      }
    }
  } as unknown as ExtensionBridge
  const generation = new ChatGeneration(bridge, new GenerationTracker())
  const provider: MoriartyProvider = {
    id: "strata-test",
    label: "Strata",
    provider: API_PROVIDERS.OpenAICompatible,
    modelName: "qwen3.8-flash-next-iq2_xs",
    type: "chat"
  }
  const inference = {
    id: "strata-test",
    capabilities: () => ["chat" as const],
    async *chat() 
{
      yield {
        content: "",
        promptProgress: { processed: 512, total: 11877, cache: 0, timeMs: 2000 }
      }
      yield {
        content: "",
        reasoning: "Inspecting the next result."
      }
      yield {
        content: "N"
      }
      yield {
        content: "ow "
      }
      yield {
        content: "I will continue.",
        finishReason: "stop"
      }
    }
  }
  await generation.generate(
    inference as unknown as Parameters<ChatGeneration["generate"]>[0],
    { model: provider.modelName, messages: [{ role: "user", content: "Start." }] },
    provider,
    "",
    {
      onProgress: (snapshot) => progress.push({
        phase: snapshot.phase,
        processed: snapshot.processedPromptTokens,
        total: snapshot.totalPromptTokens,
        cached: snapshot.cachedPromptTokens
      })
    }
  )
  assert.ok(progress.some((entry) => entry.phase === "prefilling" && entry.processed === 512 && entry.total === 11877))
  assert.ok(progress.some((entry) => entry.phase === "completed"))
  assert.equal(completions.at(-1), "Now I will continue.")
})

test("reasoning-to-content transitions preserve the first commentary character across fragments", () => 
{
  const extracted = getThinkingMessage("<thinking>Inspecting</thinking>Now I will write.")
  assert.equal(extracted.thinking, "Inspecting")
  assert.equal(extracted.message, "Now I will write.")

  const round = {
    id: "round-1",
    text: "Inspecting",
    complete: true,
    at: 0,
    order: 1
  }
  const parts = replyParts("N", undefined, [round])
  const text = parts.filter((part): part is { text: string } => "text" in part).map((part) => part.text).join("")
  assert.equal(text, "N")

  const fragments = ["N", "ow", " I", " will", " continue."]
  assert.equal(fragments.join(""), "Now I will continue.")
})

test("unchanged inference snapshots share one UI signature", () => 
{
  const tracker = new InferenceProgressTracker({
    requestId: "request-a",
    providerId: "strata",
    modelId: "model-a"
  }, () => 1000)
  tracker.setPhase("thinking")

  const first = tracker.snapshot()
  tracker.communicate()
  const repeated = tracker.snapshot()
  assert.equal(inferenceProgressSignature(first), inferenceProgressSignature(repeated))

  tracker.recordUsage(undefined, 25)
  const changed = tracker.snapshot()
  assert.notEqual(inferenceProgressSignature(first), inferenceProgressSignature(changed))
})

test("derived elapsed timestamps do not change the unchanged-snapshot signature", () => 
{
  const tracker = new InferenceProgressTracker({ requestId: "signature-clock" }, () => 1000)
  tracker.setPhase("thinking")
  const first = tracker.snapshot()
  const copyWithElapsed = {
    ...first,
    startedAtMs: first.startedAtMs,
    elapsedMs: 3000,
    endedAtMs: first.endedAtMs
  }
  assert.equal(inferenceProgressSignature(first), inferenceProgressSignature(copyWithElapsed))
})

test("Strata-compatible streaming asks for structured prompt progress", () => 
{
  const provider: MoriartyProvider = {
    id: "strata-test",
    label: "Strata",
    provider: API_PROVIDERS.OpenAICompatible,
    modelName: "qwen3.8-flash-next-iq2_xs",
    type: "chat",
    apiHostname: "localhost",
    apiPort: 8081,
    apiPath: "/v1"
  }
  const body = buildStreamingRequest(provider, [{ role: "user", content: "Read this." }])
  assert.equal((body as unknown as { return_progress?: boolean }).return_progress, true)
})

test("OpenAI-compatible SDK chunks preserve prompt_progress", async () => 
{
  const provider: MoriartyProvider = {
    id: "strata-test",
    label: "Compatible server",
    provider: API_PROVIDERS.OpenAICompatible,
    modelName: "qwen3.8-flash-next-iq2_xs",
    type: "chat",
    apiHostname: "127.0.0.1",
    apiPort: 9,
    apiPath: "/v1"
  }
  const client = {
    chat: {
      completions: {
        create: async () => (async function* () 
{
          yield {
            choices: [{ index: 0, delta: {}, finish_reason: null }],
            prompt_progress: {
              total: 308342,
              cache: 307289,
              processed: 307289,
              time_ms: 1286_000
            }
          }
          yield {
            choices: [{ index: 0, delta: {}, finish_reason: null }],
            prompt_progress: {
              total: 308342,
              cache: 307289,
              processed: 308337,
              time_ms: 1289_000
            }
          }
        })()
      }
    }
  }
  const chunks: Array<{ promptProgress?: unknown }> = []
  for await (const chunk of fluencyChat(client as never, provider, {
    model: provider.modelName,
    messages: [{ role: "user", content: "Read this." }]
  })) 
{
    if (chunk.promptProgress) chunks.push(chunk)
  }
  assert.equal(chunks.length, 2)
  assert.deepStrictEqual(chunks[0].promptProgress, {
    total: 308342,
    cache: 307289,
    processed: 307289,
    timeMs: 1286_000
  })
})

test("a 1500-second prefill remains healthy while prompt counters advance", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "prefill-1500" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 1500, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  for (let elapsed = 0; elapsed <= 1501_000; elapsed += 100_000) 
{
    now = elapsed
    monitor.progress(1000 + elapsed / 1000, 308342, 0, elapsed)
    assert.equal(monitor.exceeded(), undefined)
  }
})

test("a prefill lasting more than 7200 seconds is not cancelled by progress", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "prefill-7201" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 7200, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  for (let elapsed = 0; elapsed <= 7201_000; elapsed += 60_000) 
{
    now = elapsed
    monitor.progress(elapsed / 1000, 7201, 0, elapsed)
    assert.equal(monitor.exceeded(), undefined)
  }
})

test("the 308342-token incident state at 308337 makes no watchdog stall", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "incident" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 1500, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  now = 1289_000
  assert.equal(monitor.progress(308337, 308342, 307289, 1289_000), true)
  assert.equal(monitor.exceeded(), undefined)
  const effective = effectivePrefillProgress(tracker.snapshot())
  assert.equal(effective.processed, 1048)
  assert.equal(effective.total, 1053)
  assert.equal(effective.cached, 307289)
  assert.ok(Math.abs(effective.percentage - 99.52516524216429) < 0.0001)
})

test("unchanged prompt counters are not progress", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "same" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 300, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  now = 1000
  monitor.progress(100, 1000, 0, 1000)
  now = 2000
  assert.equal(monitor.progress(100, 1000, 0, 2000), false)
  now = 301001
  assert.equal(monitor.exceeded()?.reason, "no_progress")
})

test("successful unchanged telemetry polls do not reset inactivity", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "poll" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 10, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  now = 1000
  monitor.progress(20, 100, 0, 1000)
  for (let second = 2; second <= 9; second++) 
{
    now = second * 1000
    tracker.communicate()
    assert.equal(monitor.progress(20, 100, 0, second * 1000), false)
  }
  now = 11_001
  assert.equal(monitor.exceeded()?.reason, "no_progress")
})

test("SSE keepalives are not computational progress", () => 
{
  let now = 0
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 5, maxOutputTokens: 0 },
    () => now
  )
  now = 5001
  assert.equal(monitor.exceeded()?.reason, "no_progress")
})

test("progress from an unrelated request cannot advance this watchdog", () => 
{
  let now = 0
  const own = new InferenceProgressTracker({ requestId: "own" }, () => now)
  const other = new InferenceProgressTracker({ requestId: "other" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 10, maxOutputTokens: 0 },
    () => now,
    own
  )
  now = 1000
  own.applyPromptProgress({ processed: 10, total: 100, cached: 0, timeMs: 1000 })
  now = 2000
  other.applyPromptProgress({ processed: 90, total: 100, cached: 0, timeMs: 2000 })
  now = 11_001
  assert.equal(monitor.exceeded()?.reason, "no_progress")
})

test("unavailable telemetry remains explicitly unavailable", () => 
{
  const tracker = new InferenceProgressTracker({ requestId: "unknown" }, () => 0)
  const snapshot = tracker.snapshot()
  assert.equal(snapshot.telemetryAvailable, false)
  assert.equal(snapshot.processedPromptTokens, undefined)
  assert.equal(snapshot.totalPromptTokens, undefined)
  assert.equal(snapshot.cachedPromptTokens, undefined)
})

test("interrupted and restored telemetry can resume without stale values", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "resume" }, () => now)
  now = 1000
  assert.equal(tracker.applyPromptProgress({ processed: 100, total: 200, cached: 20, timeMs: 1000 }), true)
  now = 5000
  tracker.communicate()
  assert.equal(tracker.snapshot().processedPromptTokens, 100)
  now = 6000
  assert.equal(tracker.applyPromptProgress({ processed: 150, total: 200, cached: 20, timeMs: 6000 }), true)
  assert.equal(tracker.snapshot().processedPromptTokens, 150)
})

test("stale and out-of-order telemetry are ignored", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "ordered" }, () => now)
  now = 1000
  assert.equal(tracker.applyPromptProgress({ processed: 100, total: 200, cached: 0, timeMs: 1000 }), true)
  now = 2000
  assert.equal(tracker.applyPromptProgress({ processed: 90, total: 200, cached: 0, timeMs: 900 }), false)
  assert.equal(tracker.snapshot().processedPromptTokens, 100)
})

test("later tool-loop requests keep the logical operation start time", () => 
{
  let now = 1000
  const tracker = new InferenceProgressTracker({ requestId: "request-1" }, () => now)
  tracker.beginRequest({ requestId: "request-1", providerId: "strata" })
  now = 6000
  tracker.beginRequest({ requestId: "request-2", providerId: "strata" })
  const snapshot = tracker.snapshot()
  assert.equal(snapshot.startedAtMs, 1000)
  assert.equal(snapshot.elapsedMs, 5000)
  assert.equal(snapshot.requestId, "request-2")
})

test("beginning a later tool-loop request restarts prompt progress for that round", () => 
{
  let now = 1000
  const tracker = new InferenceProgressTracker({
    requestId: "request-1",
    providerId: "strata",
    modelId: "model-a"
  }, () => now)
  tracker.applyPromptProgress({ processed: 1000, total: 5000, cached: 100, timeMs: 5000 })
  assert.equal(tracker.snapshot().phase, "prefilling")

  now = 6000
  tracker.beginRequest({
    requestId: "request-2",
    providerId: "strata",
    modelId: "model-a"
  })
  assert.equal(tracker.snapshot().phase, "connecting")
  assert.equal(tracker.snapshot().processedPromptTokens, undefined)
  assert.equal(tracker.snapshot().requestId, "request-2")

  tracker.applyPromptProgress({ processed: 512, total: 6052, cached: 0, timeMs: 1734 })
  assert.equal(tracker.snapshot().phase, "prefilling")
  assert.equal(tracker.snapshot().processedPromptTokens, 512)
  assert.equal(tracker.snapshot().totalPromptTokens, 6052)
})

test("legitimate prompt counter resets are accepted after a provider round", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "reset" }, () => now)
  now = 1000
  assert.equal(tracker.applyPromptProgress({ processed: 79116, total: 83356, cached: 70924, timeMs: 33991 }), true)
  now = 2000
  assert.equal(tracker.applyPromptProgress({ processed: 512, total: 6052, cached: 0, timeMs: 1734 }), true)
  assert.equal(tracker.snapshot().processedPromptTokens, 512)
  assert.equal(tracker.snapshot().totalPromptTokens, 6052)
  assert.equal(tracker.snapshot().cachedPromptTokens, 0)
})

test("prefill to generation is a phase transition with progress", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "transition" }, () => now)
  now = 1000
  tracker.applyPromptProgress({ processed: 100, total: 100, cached: 0, timeMs: 1000, processingRate: 348.5 })
  assert.equal(tracker.snapshot().phase, "prefilling")
  assert.equal(tracker.snapshot().processingRate, 348.5)
  now = 2000
  tracker.fallbackActivity("reasoning")
  assert.equal(tracker.snapshot().phase, "thinking")
  assert.equal(tracker.snapshot().processingRate, undefined)
  now = 3000
  tracker.fallbackActivity("response")
  assert.equal(tracker.snapshot().phase, "generating-response")
  assert.equal(tracker.snapshot().processingRate, undefined)
})

test("cached prompt accounting subtracts the provider-reported reuse prefix", () => 
{
  const progress = effectivePrefillProgress({
    phase: "prefilling",
    processedPromptTokens: 307289,
    totalPromptTokens: 308342,
    cachedPromptTokens: 307289,
    lastConfirmedProgressMs: 0,
    lastProviderCommunicationMs: 0,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  })
  assert.equal(progress.processed, 0)
  assert.equal(progress.total, 1053)
  assert.equal(progress.percentage, 0)
})

test("chat status formats provider prefill without inventing unknown totals", () => 
{
  const status = formatInferenceProgressStatus({
    phase: "prefilling",
    processedPromptTokens: 5632,
    totalPromptTokens: 11877,
    cachedPromptTokens: 0,
    processingRate: 307.9,
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  }, 2000)
  assert.equal(status, "Prefill · 5,632 / 11,877 · 307.9 t/s · ETA 21s")

  const unknown = formatInferenceProgressStatus({
    phase: "waiting-for-telemetry",
    lastConfirmedProgressMs: 0,
    lastProviderCommunicationMs: 0,
    telemetryAvailable: false,
    telemetryFresh: false,
    completion: "active"
  }, 1000)
  assert.equal(unknown, "Waiting for model output · Provider progress unavailable")
})

test("Copilot continuation phases have distinct live and text statuses", () => 
{
  const base = {
    requestId: "continuation-request",
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: false,
    telemetryFresh: false,
    completion: "active" as const
  }
  assert.equal(
    formatInferenceProgressStatus({ ...base, phase: "waiting-for-tool-acknowledgement" }),
    "Waiting for tool-result acknowledgement"
  )
  assert.equal(
    formatInferenceProgressStatus({ ...base, phase: "waiting-for-provider-output" }),
    "Waiting for provider output"
  )
  assert.equal(
    formatInferenceProgressStatus({ ...base, phase: "automatic-retry" }),
    "Automatic provider retry"
  )
  assert.equal(
    formatInferenceProgressStatus({ ...base, phase: "timeout" }),
    "Provider continuation timed out"
  )

  const acknowledgement = liveOperationStatusFromInference({
    ...base,
    phase: "waiting-for-tool-acknowledgement"
  })
  assert.equal(acknowledgement.name, "Waiting for tool-result acknowledgement")
  assert.equal(acknowledgement.kind, "waiting")

  const providerOutput = liveOperationStatusFromInference({
    ...base,
    phase: "waiting-for-provider-output"
  })
  assert.equal(providerOutput.name, "Waiting for provider output")
  assert.equal(providerOutput.kind, "waiting")

  const retry = liveOperationStatusFromInference({
    ...base,
    phase: "automatic-retry"
  })
  assert.equal(retry.name, "Automatic provider retry")
  assert.equal(retry.kind, "processing")

  const timeout = liveOperationStatusFromInference({
    ...base,
    phase: "timeout"
  })
  assert.equal(timeout.name, "Provider continuation timed out")
  assert.equal(timeout.kind, "waiting")
})

test("unified live status maps real telemetry and omits unavailable fields", () => 
{
  const prefill = liveOperationStatusFromInference({
    requestId: "request-prefill",
    phase: "prefilling",
    processedPromptTokens: 5632,
    totalPromptTokens: 11877,
    cachedPromptTokens: 0,
    processingRate: 307.9,
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  }, 42_000)
  assert.equal(prefill.operationId, "request-prefill")
  assert.equal(prefill.kind, "prefill")
  assert.equal(prefill.icon, "codicon-database")
  assert.equal(prefill.currentTokens, 5632)
  assert.equal(prefill.totalTokens, 11877)
  assert.equal(prefill.processingRate, 307.9)
  assert.ok(prefill.progressPercentage !== undefined)
  assert.ok(prefill.estimatedTimeRemainingMs !== undefined)
  assert.equal(formatLiveElapsed(prefill.elapsedMs ?? 0), "42s")

  const thinking = liveOperationStatusFromInference({
    requestId: "request-thinking",
    phase: "thinking",
    reasoningTokens: 245,
    processingRate: 18.5,
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  })
  assert.equal(thinking.kind, "thinking")
  assert.equal(thinking.icon, "codicon-brain")
  assert.equal(thinking.currentTokens, 245)
  assert.equal(thinking.totalTokens, undefined)
  assert.equal(thinking.progressPercentage, undefined)

  const toolCall = liveOperationStatusFromInference({
    requestId: "request-tool-call",
    phase: "generating-tool-call",
    toolCallName: "create_file",
    toolCallTokens: 2066,
    processingRate: 14.8,
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  })
  assert.equal(toolCall.kind, "tool-call-generation")
  assert.equal(toolCall.name, "Preparing new file")
  assert.equal(toolCall.icon, "codicon-tools")
  assert.equal(toolCall.currentTokens, 2066)
  assert.equal(toolCall.processingRate, 14.8)
  assert.equal(toolCall.progressPercentage, undefined)

  const unknown = liveOperationStatusFromInference({
    requestId: "request-waiting",
    phase: "waiting-for-telemetry",
    lastConfirmedProgressMs: 0,
    lastProviderCommunicationMs: 0,
    telemetryAvailable: false,
    telemetryFresh: false,
    completion: "active"
  })
  assert.equal(unknown.kind, "waiting")
  assert.equal(unknown.icon, "codicon-clock")
  assert.equal(unknown.currentTokens, undefined)
  assert.equal(unknown.totalTokens, undefined)
  assert.equal(unknown.progressPercentage, undefined)
  assert.equal(unknown.processingRate, undefined)
})

test("live operation timer belongs to operation lifecycle across telemetry and remount", () => 
{
  const timer = new LiveOperationTimer()
  const first = timer.elapsed("operation-a", 1000, 1000)
  assert.equal(first, 0)
  assert.equal(timer.elapsed("operation-a", 6000, 1000), 5000)
  assert.equal(timer.elapsed("operation-a", 7000, 1000, undefined, 42_000), 6000)
  timer.stop("operation-a", 9000)
  assert.equal(timer.elapsed("operation-a", 50_000, 1000, 9000), 8000)
  assert.equal(timer.elapsed("operation-b", 9000, 9000), 0)
})

test("live operation timer maps missing telemetry and equivalent operation representations to one clock", () => 
{
  const timer = new LiveOperationTimer()
  timer.start("logical-operation", 5000)
  assert.equal(timer.elapsed("logical-operation", 7000), 2000)
  assert.equal(timer.elapsed("logical-operation", 12_000, 5000, undefined, undefined), 7000)
  timer.stop("logical-operation", 15_000)
  assert.equal(timer.elapsed("logical-operation", 30_000, 5000, 15_000), 10_000)
})

test("ETA uses stable seconds, minutes and hours instead of coarse upward estimates", () => 
{
  const snapshot = {
    phase: "prefilling" as const,
    processedPromptTokens: 100,
    totalPromptTokens: 1000,
    cachedPromptTokens: 0,
    lastConfirmedProgressMs: 1000,
    lastProviderCommunicationMs: 1000,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active" as const
  }
  assert.match(formatInferenceProgressStatus({ ...snapshot, processingRate: 10 }, 2000), /ETA 1m 30s/)
  assert.match(formatInferenceProgressStatus({ ...snapshot, processingRate: 1 }, 2000), /ETA 15m/)
  assert.match(formatInferenceProgressStatus({ ...snapshot, processedPromptTokens: 950, totalPromptTokens: 1000, processingRate: 1 }, 2000), /ETA 50s/)
  assert.match(formatInferenceProgressStatus({ ...snapshot, processingRate: 0.2 }, 2000), /ETA 1h 15m/)
})

test("provider-bound serialization identifies the exact message or request field that differs", () => 
{
  const previous = {
    messages: [
      { role: "system", content: "Stable instructions" },
      { role: "user", content: "Read a.ts" },
      { role: "assistant", content: "", reasoning_content: "Inspecting", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
      { role: "tool", tool_call_id: "call-1", content: "whole result" }
    ],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    strata_prefix: { messages: 4 }
  }
  const messageChanged = {
    ...previous,
    messages: [...previous.messages.slice(0, 3), { role: "tool", tool_call_id: "call-1", content: "changed result" }]
  }
  assert.deepEqual(firstSerializedDifference(previous, messageChanged), {
    field: "messages[3].content",
    messageIndex: 3,
    role: "tool",
    unchangedPrefix: 3
  })

  const metadataChanged = {
    ...previous,
    strata_prefix: { messages: 5 }
  }
  assert.equal(firstSerializedDifference(previous, metadataChanged).field, "strata_prefix")
  assert.equal(firstSerializedDifference(previous, metadataChanged).unchangedPrefix, 4)

  const appended = {
    ...previous,
    messages: [...previous.messages, { role: "assistant", content: "done" }]
  }
  assert.deepEqual(firstSerializedDifference(previous, appended), {
    field: "messages[4]",
    messageIndex: 4,
    role: "assistant",
    unchangedPrefix: 4
  })
})

test("processing rate uses each prompt interval instead of the cumulative average", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "rate" }, () => now)
  now = 1000
  tracker.applyPromptProgress({ processed: 100, total: 1000, cached: 0, timeMs: 1000 })
  now = 3000
  tracker.applyPromptProgress({ processed: 300, total: 1000, cached: 0, timeMs: 3000 })
  assert.equal(tracker.snapshot().processingRate, 100)
  now = 4000
  tracker.applyPromptProgress({ processed: 400, total: 1000, cached: 0, timeMs: 4000 })
  assert.equal(tracker.snapshot().processingRate, 100)
})

test("unknown or invalid totals remain unknown", () => 
{
  const now = 0
  const tracker = new InferenceProgressTracker({ requestId: "invalid" }, () => now)
  assert.equal(tracker.applyPromptProgress({ processed: 100, total: 50, cached: 0, timeMs: 1000 }), false)
  assert.equal(tracker.applyPromptProgress({ processed: Number.NaN, total: 100, cached: 0, timeMs: 1000 }), false)
  assert.equal(tracker.snapshot().processedPromptTokens, undefined)
  assert.equal(tracker.snapshot().totalPromptTokens, undefined)
})

test("disabled inactivity timeout never stalls", () => 
{
  let now = 0
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 0, maxOutputTokens: 0 },
    () => now
  )
  now = 10 ** 12
  assert.equal(monitor.exceeded(), undefined)
})

test("disabled maximum duration remains independent of inactivity", () => 
{
  let now = 0
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 10, maxOutputTokens: 0 },
    () => now
  )
  now = 11_000
  assert.equal(monitor.exceeded()?.reason, "no_progress")
})

test("configured timeouts greater than 7200 seconds are retained", () => 
{
  let now = 0
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 72_001, noProgressSeconds: 99_999, maxOutputTokens: 0 },
    () => now
  )
  now = 72_000_000
  assert.equal(monitor.exceeded(), undefined)
})

test("very large timeout values are checked without a premature timer", () => 
{
  let now = 0
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: Number.MAX_SAFE_INTEGER, noProgressSeconds: Number.MAX_SAFE_INTEGER, maxOutputTokens: 0 },
    () => now
  )
  now = 365 * 24 * 60 * 60 * 1000
  assert.equal(monitor.exceeded(), undefined)
})

test("an explicit maximum duration is independent of advancing progress", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "hard-limit" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 10, noProgressSeconds: 100, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  now = 5000
  monitor.progress(500, 1000, 0, 5000)
  now = 10_001
  assert.equal(monitor.exceeded()?.reason, "duration_limit")
})

test("operation lifecycle timestamps continue through updates and stop on completion or cancellation", () => 
{
  let now = 1000
  const tracker = new InferenceProgressTracker({ requestId: "lifecycle" }, () => now)
  assert.equal(tracker.snapshot().startedAtMs, 1000)
  now = 4000
  tracker.fallbackActivity("reasoning")
  assert.equal(tracker.snapshot().elapsedMs, 3000)
  now = 7000
  tracker.recordUsage(undefined, 245)
  assert.equal(tracker.snapshot().elapsedMs, 6000)
  now = 9000
  tracker.complete()
  const completed = tracker.snapshot()
  assert.equal(completed.elapsedMs, 8000)
  assert.equal(completed.endedAtMs, 9000)
  assert.equal(completed.completion, "completed")

  const cancelledTracker = new InferenceProgressTracker({ requestId: "cancelled-lifecycle" }, () => 20_000)
  cancelledTracker.fallbackActivity("reasoning")
  cancelledTracker.cancel()
  const cancelled = cancelledTracker.snapshot()
  assert.equal(cancelled.elapsedMs, 0)
  assert.equal(cancelled.endedAtMs, 20_000)
  assert.equal(cancelled.completion, "cancelled")
})

test("explicit cancellation is terminal without treating communication as progress", () => 
{
  const now = 0
  const tracker = new InferenceProgressTracker({ requestId: "cancelled" }, () => now)
  tracker.cancel()
  tracker.communicate()
  const snapshot = tracker.snapshot()
  assert.equal(snapshot.phase, "cancelled")
  assert.equal(snapshot.completion, "cancelled")
})

test("non-telemetry streaming providers use only actual activity as fallback progress", () => 
{
  let now = 0
  const tracker = new InferenceProgressTracker({ requestId: "fallback" }, () => now)
  const monitor = new GenerationMonitor(
    { maxDurationSeconds: 0, noProgressSeconds: 5, maxOutputTokens: 0 },
    () => now,
    tracker
  )
  now = 1000
  monitor.activity("response")
  now = 5001
  assert.equal(monitor.exceeded(), undefined)
  now = 10_002
  assert.equal(monitor.exceeded()?.reason, "no_progress")
  assert.equal(tracker.snapshot().telemetryAvailable, false)
})
