export type UiFrameworkSource = "live" | "history" | "replay" | "synthetic"

export type UiFrameworkRole =
  | "notification"
  | "fragment"
  | "request"
  | "response"
  | "lifecycle"
  | "correction"

export type UiFrameworkLifecycle =
  | "created"
  | "updated"
  | "completed"
  | "cancelled"
  | "failed"
  | "corrected"
  | "boundary"

export interface UiFrameworkEnvelope {
  envelopeVersion: 1
  id: string
  producerId?: string
  workSessionId: string
  sourceSessionId: string
  source: UiFrameworkSource
  sequence: number
  timestamp: number
  category: string
  role: UiFrameworkRole
  lifecycle?: UiFrameworkLifecycle
  operationId?: string
  requestId?: string
  invocationId?: string
  executionId?: string
  correlationId?: string
  title?: string
  description?: string
  payload: unknown
}

export interface UiFrameworkPublishInput {
  producerId?: string
  workSessionId?: string
  sourceSessionId?: string
  source: UiFrameworkSource
  category: string
  role: UiFrameworkRole
  lifecycle?: UiFrameworkLifecycle
  operationId?: string
  requestId?: string
  invocationId?: string
  executionId?: string
  correlationId?: string
  title?: string
  description?: string
  payload?: unknown
  timestamp?: number
}

export interface UiFrameworkRequestInput extends UiFrameworkPublishInput {
  role: "request"
  timeoutMs?: number
}

export interface UiFrameworkResponseInput {
  source: UiFrameworkSource
  workSessionId?: string
  sourceSessionId?: string
  correlationId: string
  category: string
  operationId?: string
  requestId?: string
  invocationId?: string
  executionId?: string
  payload?: unknown
  error?: string
}

export interface UiFrameworkPipelineMetrics {
  subscriberCount: number
  retainedEnvelopeCount: number
  queueDepth: number
  maxQueueDepth: number
  publishedCount: number
  deliveredCount: number
  droppedCount: number
  slowSubscriberCount: number
  undeliveredEnvelopeCount: number
  unrecordedEnvelopeCount: number
  serializedPayloadBytes: number
  estimatedPublisherCopyBytes: number
  pendingRequestCount: number
  unavailable: string[]
}

export interface UiFrameworkBenchmarkResult {
  measured: {
    eventCount: number
    elapsedMs: number
    producerThroughputPerSecond: number
    peakQueueDepth: number
    currentQueueDepth: number
    serializedPayloadBytes: number
    estimatedPublisherCopyBytes: number
    subscriberLagCount: number
  }
  estimates: {
    copyBytes: number
  }
  unavailable: string[]
}

const CREDENTIAL_KEY =
  /^(?:api[_-]?key|apikey|authorization|auth[_-]?token|access[_-]?token|bearer|client[_-]?secret|credential(?:s)?|password|passwd|private[_-]?key|secret|token)$/i

export const sanitizeUiFrameworkPayload = (value: unknown): unknown => {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map((entry) => sanitizeUiFrameworkPayload(entry))
  if (!value || typeof value !== "object") return value
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = CREDENTIAL_KEY.test(key)
      ? "[REDACTED]"
      : sanitizeUiFrameworkPayload(entry)
  }
  return output
}
