import type {
  UiFrameworkEnvelope,
  UiFrameworkPipelineMetrics,
  UiFrameworkPublishInput,
  UiFrameworkRequestInput,
  UiFrameworkResponseInput,
  UiFrameworkSource
} from "../../common/ui-framework/pipeline"
import { sanitizeUiFrameworkPayload } from "../../common/ui-framework/pipeline"

export type UiFrameworkPipelineSubscriber = (envelope: UiFrameworkEnvelope) => void

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const MAX_RETAINED_ENVELOPES = 10_000
const MAX_PENDING_QUEUE = 4096

export class UiFrameworkPipeline {
  private readonly subscribers = new Set<UiFrameworkPipelineSubscriber>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly retained: UiFrameworkEnvelope[] = []
  private readonly seenProducerIds = new Set<string>()
  private readonly sessionIds = new Map<string, string>()
  private readonly queue: UiFrameworkEnvelope[] = []
  private sequence = 0
  private publishedCount = 0
  private deliveredCount = 0
  private droppedCount = 0
  private slowSubscriberCount = 0
  private serializedPayloadBytes = 0
  private estimatedPublisherCopyBytes = 0
  private deliveryScheduled = false
  private peakQueueDepth = 0

  public constructor(private readonly defaultWorkSessionId = "moriarty-default-session") {}

  public publish(input: UiFrameworkPublishInput): UiFrameworkEnvelope {
    const timestamp = input.timestamp ?? Date.now()
    const workSessionId = input.workSessionId ?? this.defaultWorkSessionId
    const sourceSessionId =
      input.sourceSessionId ??
      this.sourceSessionId(input.source, workSessionId)
    const producerId = input.producerId
    const producerKey = producerId
      ? `${input.source}:${sourceSessionId}:${producerId}`
      : undefined
    if (producerKey && this.seenProducerIds.has(producerKey)) {
      return this.retained.find((entry) =>
        entry.producerId === producerId &&
        entry.source === input.source &&
        entry.sourceSessionId === sourceSessionId
      ) ?? this.envelope(input, workSessionId, sourceSessionId, timestamp)
    }
    if (producerKey) {
      if (this.seenProducerIds.size >= MAX_RETAINED_ENVELOPES) this.seenProducerIds.clear()
      this.seenProducerIds.add(producerKey)
    }

    const sanitizedInput: UiFrameworkPublishInput = {
      ...input,
      payload: sanitizeUiFrameworkPayload(input.payload)
    }
    const envelope = this.envelope(sanitizedInput, workSessionId, sourceSessionId, timestamp)
    this.publishedCount++
    let serializedBytes = 0
    try {
      serializedBytes = Buffer.byteLength(JSON.stringify(envelope.payload) ?? "null", "utf8")
    } catch {
      serializedBytes = 0
    }
    this.serializedPayloadBytes += serializedBytes
    this.estimatedPublisherCopyBytes += serializedBytes

    this.retained.push(envelope)
    if (this.retained.length > MAX_RETAINED_ENVELOPES) this.retained.shift()
    if (this.queue.length >= MAX_PENDING_QUEUE) {
      this.queue.shift()
      this.droppedCount++
    }
    this.queue.push(envelope)
    this.peakQueueDepth = Math.max(this.peakQueueDepth, this.queue.length)
    this.scheduleDelivery()
    return envelope
  }

  public subscribe(source: UiFrameworkSource | "any", subscriber: UiFrameworkPipelineSubscriber): () => void {
    const filtered = (envelope: UiFrameworkEnvelope) => {
      if (source !== "any" && envelope.source !== source) return
      subscriber(envelope)
    }
    this.subscribers.add(filtered)
    return () => this.subscribers.delete(filtered)
  }

  public snapshot(source?: UiFrameworkSource): UiFrameworkEnvelope[] {
    return this.retained
      .filter((envelope) => source === undefined || envelope.source === source)
      .map((envelope) => ({ ...envelope }))
  }

  public async request<T = unknown>(input: UiFrameworkRequestInput): Promise<T> {
    const correlationId = input.correlationId ?? `pipeline-request-${Date.now().toString(36)}-${++this.sequence}`
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = input.timeoutMs ?? 30_000
      const timer = setTimeout(() => {
        this.pendingRequests.delete(correlationId)
        reject(new Error(`Timed out waiting for pipeline response "${correlationId}".`))
      }, timeoutMs)
      this.pendingRequests.set(correlationId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      this.publish({
        ...input,
        role: "request",
        correlationId
      })
    })
  }

  public respond(input: UiFrameworkResponseInput): UiFrameworkEnvelope {
    const envelope = this.publish({
      producerId: `response:${input.correlationId}`,
      workSessionId: input.workSessionId,
      sourceSessionId: input.sourceSessionId,
      source: input.source,
      category: input.category,
      role: "response",
      correlationId: input.correlationId,
      operationId: input.operationId,
      requestId: input.requestId,
      invocationId: input.invocationId,
      executionId: input.executionId,
      payload: input.error ? { error: input.error } : input.payload
    })
    const pending = this.pendingRequests.get(input.correlationId)
    if (pending) {
      clearTimeout(pending.timer)
      this.pendingRequests.delete(input.correlationId)
      if (input.error) pending.reject(new Error(input.error))
      else pending.resolve(input.payload)
    }
    return envelope
  }

  public metrics(): UiFrameworkPipelineMetrics {
    return {
      subscriberCount: this.subscribers.size,
      retainedEnvelopeCount: this.retained.length,
      queueDepth: this.queue.length,
      maxQueueDepth: MAX_PENDING_QUEUE,
      publishedCount: this.publishedCount,
      deliveredCount: this.deliveredCount,
      droppedCount: this.droppedCount,
      slowSubscriberCount: this.slowSubscriberCount,
      undeliveredEnvelopeCount: this.queue.length + this.droppedCount,
      unrecordedEnvelopeCount: this.droppedCount,
      serializedPayloadBytes: this.serializedPayloadBytes,
      estimatedPublisherCopyBytes: this.estimatedPublisherCopyBytes,
      pendingRequestCount: this.pendingRequests.size,
      unavailable: []
    }
  }

  public clearSource(source: UiFrameworkSource): number {
    let removed = 0
    for (let index = this.retained.length - 1; index >= 0; index--) {
      if (this.retained[index].source !== source) continue
      this.retained.splice(index, 1)
      removed++
    }
    for (let index = this.queue.length - 1; index >= 0; index--) {
      if (this.queue[index].source === source) this.queue.splice(index, 1)
    }
    for (const key of [...this.seenProducerIds]) {
      if (key.startsWith(`${source}:`)) this.seenProducerIds.delete(key)
    }
    return removed
  }

  public benchmark(eventCount: number, payloadBytes = 128): import("../../common/ui-framework/pipeline").UiFrameworkBenchmarkResult {
    const count = Math.max(1, Math.floor(eventCount))
    const payload = "x".repeat(Math.max(1, Math.floor(payloadBytes)))
    const started = performance.now()
    for (let index = 0; index < count; index++) {
      this.publish({
        source: "live",
        category: "benchmark.event",
        role: "fragment",
        lifecycle: "updated",
        producerId: `benchmark:${index}`,
        payload: { index, payload }
      })
    }
    const elapsedMs = performance.now() - started
    const metrics = this.metrics()
    return {
      measured: {
        eventCount: count,
        elapsedMs,
        producerThroughputPerSecond: count / (elapsedMs / 1000),
        peakQueueDepth: this.peakQueueDepth,
        currentQueueDepth: metrics.queueDepth,
        serializedPayloadBytes: metrics.serializedPayloadBytes,
        estimatedPublisherCopyBytes: metrics.estimatedPublisherCopyBytes,
        subscriberLagCount: metrics.slowSubscriberCount
      },
      estimates: {
        copyBytes: metrics.estimatedPublisherCopyBytes
      },
      unavailable: [
        "DOM node count",
        "browser heap",
        "layout/long-task cost",
        "subscriber wall-clock delivery latency",
        "renderer frame latency"
      ]
    }
  }

  private envelope(
    input: UiFrameworkPublishInput,
    workSessionId: string,
    sourceSessionId: string,
    timestamp: number
  ): UiFrameworkEnvelope {
    const sequence = ++this.sequence
    return {
      envelopeVersion: 1,
      id: `ui-framework-${timestamp.toString(36)}-${sequence.toString(36)}`,
      ...(input.producerId ? { producerId: input.producerId } : {}),
      workSessionId,
      sourceSessionId,
      source: input.source,
      sequence,
      timestamp,
      category: input.category,
      role: input.role,
      ...(input.lifecycle ? { lifecycle: input.lifecycle } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.invocationId ? { invocationId: input.invocationId } : {}),
      ...(input.executionId ? { executionId: input.executionId } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
      payload: input.payload
    }
  }

  private sourceSessionId(source: UiFrameworkSource, workSessionId: string): string {
    const key = `${source}:${workSessionId}`
    const existing = this.sessionIds.get(key)
    if (existing) return existing
    const next = `${source}-session-${this.sequence + 1}-${Date.now().toString(36)}`
    this.sessionIds.set(key, next)
    return next
  }

  private scheduleDelivery(): void {
    if (this.deliveryScheduled) return
    this.deliveryScheduled = true
    setTimeout(() => {
      this.deliveryScheduled = false
      const batch = this.queue.splice(0)
      for (const envelope of batch) {
        for (const subscriber of [...this.subscribers]) {
          setTimeout(() => {
            const started = Date.now()
            try {
              subscriber(envelope)
              this.deliveredCount++
              if (Date.now() - started >= 25) this.slowSubscriberCount++
            } catch {
              this.slowSubscriberCount++
            }
          }, 0)
        }
      }
    }, 0)
  }
}
