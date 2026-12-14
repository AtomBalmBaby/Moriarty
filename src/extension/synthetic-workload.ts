import type {
  ServerEventName,
  UiLabReplayEvent,
  UiLabReplayFixture,
  UiLabRecordingPackage,
  UiLabSyntheticConfig,
  UiLabSyntheticScenarioSummary,
  UiLabSyntheticResult
} from "../common/messaging/protocol"
import { UI_LAB_RECORDING_FORMAT, UI_LAB_RECORDING_FORMAT_VERSION } from "./live-observation"
import { uiFrameworkPipeline } from "./ui-framework/pipeline-hub"

const clamp = (value: number, minimum: number, maximum: number, fallback: number): number =>
  Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, Math.floor(value))) : fallback

export const DEFAULT_SYNTHETIC_CONFIG: UiLabSyntheticConfig = {
  seed: 5049,
  eventCount: 120,
  profile: "ordinary",
  payloadBytes: 4096,
  toolCount: 3,
  todoDepth: 4,
  nestedDepth: 5,
  largePayloadCount: 1,
  malformedJsonCount: 1,
  cumulativeUpdates: 8,
  repetitiveUpdates: 8
}

const STRESS_CONFIG: UiLabSyntheticConfig = {
  seed: 10050,
  eventCount: 10_000,
  profile: "adversarial",
  payloadBytes: 2 * 1024 * 1024,
  toolCount: 40,
  todoDepth: 8,
  nestedDepth: 12,
  largePayloadCount: 2,
  malformedJsonCount: 8,
  cumulativeUpdates: 250,
  repetitiveUpdates: 500
}

export const SYNTHETIC_SCENARIOS: UiLabSyntheticScenarioSummary[] = [
  {
    id: "ordinary",
    title: "Ordinary conversation",
    description: "Conversation, reasoning, progress, tool lifecycle and completion.",
    profile: "ordinary",
    defaults: { ...DEFAULT_SYNTHETIC_CONFIG }
  },
  {
    id: "reasoning",
    title: "Long reasoning stream",
    description: "Cumulative reasoning and repetitive completion updates.",
    profile: "reasoning",
    defaults: { ...DEFAULT_SYNTHETIC_CONFIG, profile: "reasoning", eventCount: 1500, cumulativeUpdates: 1500, payloadBytes: 32768 }
  },
  {
    id: "progress",
    title: "High-frequency progress",
    description: "Dense inference progress with exact and cumulative updates.",
    profile: "progress",
    defaults: { ...DEFAULT_SYNTHETIC_CONFIG, profile: "progress", eventCount: 3000, repetitiveUpdates: 2000, cumulativeUpdates: 1000 }
  },
  {
    id: "tools",
    title: "Tool inventory and payloads",
    description: "Large nested tool inventory, malformed JSON and 2 MB responses.",
    profile: "tools",
    defaults: { ...DEFAULT_SYNTHETIC_CONFIG, profile: "tools", eventCount: 800, toolCount: 250, nestedDepth: 12, payloadBytes: 2 * 1024 * 1024, largePayloadCount: 4 }
  },
  {
    id: "adversarial",
    title: "10,000-event adversarial",
    description: "Sustained adversarial overlap, amplification and lifecycle stress.",
    profile: "adversarial",
    defaults: STRESS_CONFIG
  }
]

const mulberry32 = (seed: number): (() => number) => {
  let value = seed >>> 0
  return () => {
    value |= 0
    value = (value + 0x6D2B79F5) | 0
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const nestedPayload = (depth: number, width: number, random: () => number): unknown => {
  if (depth <= 0) return { value: random().toString(36), flag: random() > 0.5 }
  return {
    depth,
    items: Array.from({ length: width }, () => nestedPayload(depth - 1, width, random))
  }
}

const todoHierarchy = (depth: number, random: () => number, prefix = "0"): unknown[] =>
  depth <= 0
    ? []
    : Array.from({ length: 3 }, (_, index) => {
        const id = `${prefix}.${index}`
        return {
          id,
          title: `Synthetic task ${id}`,
          state: ["pending", "running", "paused", "done", "failed"][Math.floor(random() * 5)],
          children: todoHierarchy(depth - 1, random, id)
        }
      })

export class SyntheticWorkloadGenerator {
  private readonly fixtures = new Map<string, UiLabReplayFixture>()
  private readonly packages = new Map<string, UiLabRecordingPackage>()

  public scenarios(): UiLabSyntheticScenarioSummary[] {
    return SYNTHETIC_SCENARIOS.map((scenario) => ({
      ...scenario,
      defaults: { ...scenario.defaults }
    }))
  }

  public generate(config: UiLabSyntheticConfig): UiLabSyntheticResult {
    const normalized: UiLabSyntheticConfig = {
      seed: clamp(config.seed, 0, 0x7FFFFFFF, DEFAULT_SYNTHETIC_CONFIG.seed),
      eventCount: clamp(config.eventCount, 1, 10000, DEFAULT_SYNTHETIC_CONFIG.eventCount),
      profile: config.profile,
      payloadBytes: clamp(config.payloadBytes, 128, 2 * 1024 * 1024, DEFAULT_SYNTHETIC_CONFIG.payloadBytes),
      toolCount: clamp(config.toolCount, 0, 500, DEFAULT_SYNTHETIC_CONFIG.toolCount),
      todoDepth: clamp(config.todoDepth, 1, 8, DEFAULT_SYNTHETIC_CONFIG.todoDepth),
      nestedDepth: clamp(config.nestedDepth, 1, 12, DEFAULT_SYNTHETIC_CONFIG.nestedDepth),
      largePayloadCount: clamp(config.largePayloadCount, 0, 10, 0),
      malformedJsonCount: clamp(config.malformedJsonCount, 0, 100, 0),
      cumulativeUpdates: clamp(config.cumulativeUpdates, 0, 10000, 0),
      repetitiveUpdates: clamp(config.repetitiveUpdates, 0, 10000, 0)
    }
    const started = Date.now()
    const random = mulberry32(normalized.seed)
    const events: UiLabReplayEvent[] = []
    const baseTime = 1700000000000 + (normalized.seed % 100000)
    let payloadBytes = 0
    let sequence = 1

    const add = (
      type: ServerEventName,
      data: unknown,
      lifecycle?: UiLabReplayEvent["lifecycle"],
      recordingKind: UiLabReplayEvent["recordingKind"] = "event",
      streamId?: string,
      replacement = false
    ) => {
      const encoded = JSON.stringify(data) ?? "null"
      payloadBytes += Buffer.byteLength(encoded, "utf8")
      events.push({
        id: `synthetic-${normalized.seed}-${sequence}`,
        sequence,
        recordedAt: baseTime + sequence * 10,
        type,
        data,
        fidelity: "recorded",
        timingFidelity: "recorded",
        recordingKind,
        ...(lifecycle ? { lifecycle } : {}),
        ...(streamId ? { streamId } : {}),
        ...(replacement ? { replacement } : {})
      })
      sequence++
    }

    add("moriarty-add-message", { role: "user", content: `Synthetic workload ${normalized.profile} seed ${normalized.seed}` }, "start")
    for (let index = 0; index < normalized.cumulativeUpdates && events.length < normalized.eventCount; index++) {
      const suffix = ` reasoning-${index}-${normalized.seed.toString(36)}`
      add("moriarty-on-reasoning", { round: "synthetic", text: suffix }, "update", "delta", "synthetic-reasoning")
    }
    for (let index = 0; index < normalized.repetitiveUpdates && events.length < normalized.eventCount; index++) {
      add("moriarty-inference-progress", {
        operationId: `synthetic-operation-${normalized.seed}`,
        processed: index,
        total: normalized.repetitiveUpdates,
        label: "Synthetic inference progress"
      }, "update", "event", "synthetic-progress")
    }

    for (let toolIndex = 0; toolIndex < normalized.toolCount && events.length < normalized.eventCount; toolIndex++) {
      const operationId = `synthetic-tool-${toolIndex}`
      add("moriarty-tool-steps", {
        operationId,
        phase: toolIndex % 4 === 0 ? "approval-paused" : "approval-approved",
        tool: `synthetic_tool_${toolIndex}`,
        args: nestedPayload(normalized.nestedDepth, 2, random)
      }, "start", "event", operationId)
      add("moriarty-tool-steps", {
        operationId,
        phase: "preparing",
        name: `synthetic_tool_${toolIndex}`,
        args: nestedPayload(normalized.nestedDepth, 2, random)
      }, "start", "event", operationId)
      add("moriarty-tool-steps", {
        operationId,
        phase: "executing",
        name: `synthetic_tool_${toolIndex}`,
        output: toolIndex % 3 === 0 ? '{"synthetic":true,"nested":' : nestedPayload(normalized.nestedDepth, 2, random)
      }, "update", "event", operationId)
      add("moriarty-tool-steps", {
        operationId,
        phase: "complete",
        name: `synthetic_tool_${toolIndex}`,
        output: toolIndex % 5 === 0 ? "ABE:4D5A:synthetic-encoded-content" : JSON.stringify({ ok: true, toolIndex })
      }, "end", "event", operationId)
    }

    add("moriarty.todo.changed", {
      operationId: `synthetic-operation-${normalized.seed}`,
      tasks: todoHierarchy(normalized.todoDepth, random)
    }, "boundary")
    add("moriarty-reply-steps", {
      operationId: `synthetic-operation-${normalized.seed}`,
      items: [{ id: "synthetic-context", kind: "synthetic", evidence: ["synthetic://fixture"] }],
      usage: { tokens: 64000, budget: 128000 }
    }, "update")

    for (let index = 0; index < normalized.malformedJsonCount && events.length < normalized.eventCount; index++) {
      add("moriarty-tool-steps", {
        operationId: `synthetic-malformed-${index}`,
        phase: "response",
        output: `{"broken":${index},"unterminated":"${"x".repeat(Math.min(normalized.payloadBytes, 4096))}`
      }, "update", "event", `synthetic-malformed-${index}`)
    }

    for (let index = 0; index < normalized.largePayloadCount && events.length < normalized.eventCount; index++) {
      add("moriarty-tool-steps", {
        operationId: `synthetic-large-${index}`,
        phase: "response",
        output: "L".repeat(normalized.profile === "adversarial" ? 2 * 1024 * 1024 : normalized.payloadBytes)
      }, "update", "event", `synthetic-large-${index}`)
    }

    add("moriarty-on-completion", {
      role: "assistant",
      content: `Synthetic completion for seed ${normalized.seed}.`,
      operationId: `synthetic-operation-${normalized.seed}`
    }, "end", "checkpoint")

    while (events.length < normalized.eventCount) {
      const index = events.length
      add("moriarty-inference-progress", {
        operationId: `synthetic-operation-${normalized.seed}`,
        processed: index,
        total: normalized.eventCount,
        label: index % 10 === 0 ? "Synthetic progress checkpoint" : "Synthetic inference progress"
      }, "update", "event", "synthetic-progress")
    }

    if (events.length > normalized.eventCount) events.splice(normalized.eventCount)
    const now = Date.now()
    const id = `synthetic-${normalized.seed}-${normalized.profile}-${normalized.eventCount}`
    const fixture: UiLabReplayFixture = {
      id,
      title: `Synthetic ${normalized.profile} seed ${normalized.seed}`,
      source: "synthetic",
      createdAt: baseTime,
      timingFidelity: "recorded",
      rawPayloadFidelity: "recorded",
      events,
      syntheticGeneration: {
        seed: normalized.seed,
        profile: normalized.profile,
        config: normalized
      }
    }
    const byType: Record<string, number> = {}
    for (const event of events) byType[event.type] = (byType[event.type] ?? 0) + 1
    const recording: UiLabRecordingPackage = {
      format: UI_LAB_RECORDING_FORMAT,
      formatVersion: UI_LAB_RECORDING_FORMAT_VERSION,
      metadata: {
        id,
        title: fixture.title,
        source: "synthetic",
        createdAt: baseTime,
        exportedAt: now,
        timingFidelity: "recorded",
        rawPayloadFidelity: "recorded",
        syntheticGeneration: fixture.syntheticGeneration
      },
      retention: {
        limit: normalized.eventCount,
        capturedEventCount: events.length,
        retainedEventCount: events.length,
        truncated: false,
        droppedEventCount: 0
      },
      counts: {
        events: events.length,
        deltas: events.filter((event) => event.recordingKind === "delta").length,
        checkpoints: events.filter((event) => event.recordingKind === "checkpoint").length,
        byType
      },
      events
    }
    for (const event of events) {
      uiFrameworkPipeline.publish({
        source: "synthetic",
        workSessionId: id,
        sourceSessionId: `synthetic-session-${normalized.seed}-${normalized.profile}`,
        producerId: event.id,
        category: event.type,
        role: event.lifecycle === "start" || event.lifecycle === "end"
          ? "lifecycle"
          : "fragment",
        lifecycle: event.lifecycle === "start"
          ? "created"
          : event.lifecycle === "update"
            ? "updated"
            : event.lifecycle === "end"
              ? "completed"
              : "boundary",
        operationId: typeof event.data === "object" && event.data
          ? (() => {
              const value = event.data as Record<string, unknown>
              return typeof value.operationId === "string" ? value.operationId : undefined
            })()
          : undefined,
        requestId: event.streamId,
        timestamp: event.recordedAt,
        title: `Synthetic ${event.type}`,
        payload: event.data
      })
    }
    this.fixtures.set(id, fixture)
    this.packages.set(id, recording)
    return {
      fixture,
      package: recording,
      generationMs: Date.now() - started,
      generationBytes: payloadBytes,
      measured: {
        eventCount: events.length,
        payloadBytes,
        seed: normalized.seed
      }
    }
  }

  public fixtureSummaries(): Array<Omit<UiLabReplayFixture, "events">> {
    return [...this.fixtures.values()].map((fixture) => ({
      id: fixture.id,
      title: fixture.title,
      source: fixture.source,
      createdAt: fixture.createdAt,
      timingFidelity: fixture.timingFidelity,
      rawPayloadFidelity: fixture.rawPayloadFidelity
    }))
  }

  public fixtureById(id: string): UiLabReplayFixture | undefined {
    return this.fixtures.get(id)?.events
      ? this.fixtures.get(id)
      : undefined
  }

  public recordingById(id: string): UiLabRecordingPackage | undefined {
    return this.packages.get(id)
  }

  public clear(): number {
    const count = this.fixtures.size
    this.fixtures.clear()
    this.packages.clear()
    return count
  }
}

export const syntheticWorkloadGenerator = new SyntheticWorkloadGenerator()
