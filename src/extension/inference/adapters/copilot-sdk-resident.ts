export type CopilotSdkToolDeliveryState =
  | "pending"
  | "delivering"
  | "acknowledged"
  | "failed"
  | "uncertain"

export interface CopilotSdkToolDeliveryRecord {
  toolCallId: string
  requestId?: string
  toolName?: string
  arguments?: unknown
  moriartyResult?: string
  state: CopilotSdkToolDeliveryState
  deliveryAttempts: number
  failedReason?: string
  uncertainReason?: string
  acknowledgedAt?: number
  acknowledgedReason?: string
  lastReconciledAt?: number
  deliveryPromise?: Promise<CopilotSdkToolAcknowledgement>
}

export interface CopilotSdkToolAcknowledgement {
  success: boolean
  error?: unknown
  timedOut?: boolean
  cancelled?: boolean
}

export interface CopilotSdkPendingToolRequest {
  requestId: string
  toolCallId: string
  toolName?: string
  arguments?: unknown
}

export interface CopilotSdkResidentDeliveryOptions {
  acknowledgementTimeoutMs?: number
  reconciliationTimeoutMs?: number
  onDiagnostic?: (event: string, detail: Record<string, unknown>) => void
  onAcknowledged?: (record: CopilotSdkToolDeliveryRecord) => void
  signal?: AbortSignal
  now?: () => number
}

const bounded = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ kind: "value"; value: T } | { kind: "timeout" } | { kind: "cancelled" } | { kind: "rejected"; error: unknown }> => {
  if (signal?.aborted) return { kind: "cancelled" }
  let timeout: ReturnType<typeof setTimeout> | undefined
  let abortHandler: (() => void) | undefined
  try {
    return await new Promise((resolve) => {
      timeout = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs)
      abortHandler = () => resolve({ kind: "cancelled" })
      signal?.addEventListener("abort", abortHandler, { once: true })
      void promise.then(
        (value) => resolve({ kind: "value", value }),
        (error) => resolve({ kind: "rejected", error })
      )
    })
  } finally {
    if (timeout) clearTimeout(timeout)
    if (abortHandler) signal?.removeEventListener("abort", abortHandler)
  }
}

export class CopilotSdkResidentToolTracker {
  private readonly records = new Map<string, CopilotSdkToolDeliveryRecord>()
  private onAcknowledged: ((record: CopilotSdkToolDeliveryRecord) => void) | undefined
  private readonly options: Required<Pick<CopilotSdkResidentDeliveryOptions,
    "acknowledgementTimeoutMs" | "reconciliationTimeoutMs">> &
    CopilotSdkResidentDeliveryOptions

  constructor(options: CopilotSdkResidentDeliveryOptions = {}) {
    this.options = {
      acknowledgementTimeoutMs: options.acknowledgementTimeoutMs ?? 15000,
      reconciliationTimeoutMs: options.reconciliationTimeoutMs ?? 5000,
      ...options
    }
    this.onAcknowledged = options.onAcknowledged
  }

  public setOnAcknowledged(callback: (record: CopilotSdkToolDeliveryRecord) => void): void {
    this.onAcknowledged = callback
  }

  public observeSnapshot(toolCallId: string, toolName?: string, argumentsValue?: unknown): CopilotSdkToolDeliveryRecord {
    const existing = this.records.get(toolCallId)
    if (existing) {
      if (!existing.toolName && toolName) existing.toolName = toolName
      if (existing.arguments === undefined && argumentsValue !== undefined) existing.arguments = argumentsValue
      return existing
    }
    const record: CopilotSdkToolDeliveryRecord = {
      toolCallId,
      toolName,
      arguments: argumentsValue,
      state: "pending",
      deliveryAttempts: 0
    }
    this.records.set(toolCallId, record)
    this.diagnostic("copilot.sdk.tool_delivery.pending", {
      toolCallId,
      toolName,
      source: "assistant.snapshot"
    })
    return record
  }

  public observeExternal(requestId: string, toolCallId: string, toolName?: string, argumentsValue?: unknown): CopilotSdkToolDeliveryRecord {
    const existing = this.records.get(toolCallId)
    if (existing) {
      existing.requestId = existing.requestId || requestId
      if (!existing.toolName && toolName) existing.toolName = toolName
      if (existing.arguments === undefined && argumentsValue !== undefined) existing.arguments = argumentsValue
      return existing
    }
    const record: CopilotSdkToolDeliveryRecord = {
      toolCallId,
      requestId,
      toolName,
      arguments: argumentsValue,
      state: "pending",
      deliveryAttempts: 0
    }
    this.records.set(toolCallId, record)
    this.diagnostic("copilot.sdk.tool_delivery.pending", {
      toolCallId,
      requestId,
      toolName,
      source: "external.request"
    })
    return record
  }

  public recordMoriartyResult(toolCallId: string, result: string): CopilotSdkToolDeliveryRecord {
    const record = this.records.get(toolCallId) || {
      toolCallId,
      state: "pending",
      deliveryAttempts: 0
    } as CopilotSdkToolDeliveryRecord
    record.moriartyResult = result
    if (!this.records.has(toolCallId)) this.records.set(toolCallId, record)
    return record
  }

  public get(toolCallId: string): CopilotSdkToolDeliveryRecord | undefined {
    return this.records.get(toolCallId)
  }

  public values(): CopilotSdkToolDeliveryRecord[] {
    return [...this.records.values()]
  }

  public async reconcile(session: any): Promise<CopilotSdkPendingToolRequest[]> {
    if (typeof session?.rpc?.tools?.listPendingRequests !== "function") {
      for (const record of this.records.values()) {
        if ((record.state as CopilotSdkToolDeliveryState) !== "acknowledged") {
          record.state = "uncertain"
          record.uncertainReason = "SDK pending-request reconciliation is unavailable."
        }
      }
      this.diagnostic("copilot.sdk.tool_delivery.reconcile_unavailable", {})
      return []
    }
    const outcome = await bounded(
      Promise.resolve(session.rpc.tools.listPendingRequests()),
      this.options.reconciliationTimeoutMs,
      this.options.signal
    )
    if (outcome.kind !== "value") {
      for (const record of this.records.values()) {
        if (record.state === "acknowledged") continue
        record.state = "uncertain"
        record.uncertainReason =
          outcome.kind === "cancelled"
            ? "SDK pending-request reconciliation was cancelled."
            : outcome.kind === "rejected"
              ? "SDK pending-request reconciliation RPC failed."
            : "SDK pending-request reconciliation timed out."
      }
      this.diagnostic("copilot.sdk.tool_delivery.reconcile_uncertain", {
        outcome: outcome.kind
      })
      return []
    }
    const items = Array.isArray(outcome.value?.items)
      ? outcome.value.items as CopilotSdkPendingToolRequest[]
      : []
    for (const record of this.records.values()) {
      if (record.state === "acknowledged") continue
      const match = items.find((item) =>
        item.toolCallId === record.toolCallId ||
        (record.requestId !== undefined && item.requestId === record.requestId)
      )
      if (match) {
        record.requestId = record.requestId || match.requestId
        record.toolName = record.toolName || match.toolName
        record.arguments = record.arguments === undefined ? match.arguments : record.arguments
        record.lastReconciledAt = this.now()
        if (record.state === "uncertain") record.state = "pending"
      } else if (record.moriartyResult !== undefined) {
        record.state = "acknowledged"
        record.acknowledgedAt = this.now()
        record.acknowledgedReason =
          "SDK pending reconciliation reported no pending request; no second Moriarty tool execution is required."
        record.uncertainReason = undefined
        record.failedReason = undefined
        this.diagnostic("copilot.sdk.tool_delivery.no_pending_reconciliation", {
          toolCallId: record.toolCallId,
          requestId: record.requestId,
          acknowledgedReason: record.acknowledgedReason
        })
      }
      record.lastReconciledAt = this.now()
    }
    this.diagnostic("copilot.sdk.tool_delivery.reconciled", {
      pendingCount: items.length,
      trackedCount: this.records.size
    })
    return items
  }

  public async deliver(
    session: any,
    toolCallId: string,
    moriartyResult: string
  ): Promise<CopilotSdkToolAcknowledgement & { state: CopilotSdkToolDeliveryState }> {
    const record = this.recordMoriartyResult(toolCallId, moriartyResult)
    if ((record.state as CopilotSdkToolDeliveryState) === "acknowledged") {
      return { success: true, state: "acknowledged" }
    }
    if (record.uncertainReason &&
      (record.uncertainReason.includes("reconciliation timed out") ||
        record.uncertainReason.includes("reconciliation was cancelled") ||
        record.uncertainReason.includes("reconciliation RPC failed") ||
        record.uncertainReason.includes("reconciliation is unavailable"))) {
      return { success: false, timedOut: record.uncertainReason.includes("timed out"), state: "uncertain" }
    }
    if (record.deliveryPromise && record.state === "delivering") {
      const existing = await record.deliveryPromise
      return { ...existing, state: record.state }
    }

    await this.reconcile(session)
    record.lastReconciledAt = this.now()
    if ((record.state as CopilotSdkToolDeliveryState) === "acknowledged") {
      return { success: true, state: "acknowledged" }
    }
    if (!record.requestId) {
      record.state = "uncertain"
      record.uncertainReason = "SDK pending request ID could not be reconciled."
      this.diagnostic("copilot.sdk.tool_delivery.request_id_uncertain", {
        toolCallId,
        moriartyResultRetained: true
      })
      return { success: false, timedOut: false, state: "uncertain" }
    }
    if (record.state === "uncertain" && record.uncertainReason &&
      record.uncertainReason.includes("no pending request")) {
      return { success: false, timedOut: false, state: "uncertain" }
    }

    record.state = "delivering"
    record.deliveryAttempts++
    this.diagnostic("copilot.sdk.tool_delivery.delivering", {
      toolCallId,
      requestId: record.requestId,
      deliveryAttempt: record.deliveryAttempts
    })

    const ackPromise = (async () => {
      try {
        const response = await session.rpc.tools.handlePendingToolCall({
          requestId: record.requestId,
          result: moriartyResult
        })
        if (response?.success === true) {
          this.markAcknowledged(record)
          return { success: true }
        }
        const message = "SDK returned success:false for tool-result acknowledgement."
        record.state = "failed"
        record.failedReason = message
        this.diagnostic("copilot.sdk.tool_delivery.failed", {
          toolCallId,
          requestId: record.requestId,
          reason: "success_false"
        })
        return { success: false, error: message }
      } catch (error) {
        if (this.options.signal?.aborted) {
          record.state = "uncertain"
          record.uncertainReason = "Moriarty cancelled while delivering the tool result."
          return { success: false, cancelled: true }
        }
        record.state = "failed"
        record.failedReason = error instanceof Error ? error.message : String(error)
        this.diagnostic("copilot.sdk.tool_delivery.failed", {
          toolCallId,
          requestId: record.requestId,
          reason: record.failedReason
        })
        return { success: false, error }
      }
    })()
    record.deliveryPromise = ackPromise

    const outcome = await bounded(
      ackPromise,
      this.options.acknowledgementTimeoutMs,
      this.options.signal
    )
    if (outcome.kind === "value") {
      if (outcome.value.success) return { ...outcome.value, state: "acknowledged" }
      await this.reconcile(session)
      return { ...outcome.value, state: record.state }
    }
    if (outcome.kind === "cancelled") {
      record.state = "uncertain"
      record.uncertainReason = "Moriarty cancelled while waiting for tool-result acknowledgement."
      this.diagnostic("copilot.sdk.tool_delivery.cancelled", {
        toolCallId,
        requestId: record.requestId
      })
      return { success: false, cancelled: true, state: "uncertain" }
    }

    if ((record.state as CopilotSdkToolDeliveryState) === "acknowledged") {
      return { success: true, state: "acknowledged" }
    }
    record.state = "uncertain"
    record.uncertainReason = "Tool-result acknowledgement timed out; SDK pending state must be reconciled."
    this.diagnostic("copilot.sdk.tool_delivery.acknowledgement_timeout", {
      toolCallId,
      requestId: record.requestId,
      acknowledgementTimeoutMs: this.options.acknowledgementTimeoutMs
    })
    await this.reconcile(session)
    if ((record.state as CopilotSdkToolDeliveryState) !== "acknowledged") {
      record.state = "uncertain"
      record.uncertainReason = "Tool-result acknowledgement timed out; SDK pending state must be reconciled."
    }
    return { success: false, timedOut: true, state: record.state }
  }

  public markSessionReplaced(reason: string): void {
    for (const record of this.records.values()) {
    if ((record.state as CopilotSdkToolDeliveryState) !== "acknowledged") {
        record.state = "uncertain"
        record.uncertainReason = `Resident session replaced: ${reason}`
      }
    }
  }

  private markAcknowledged(record: CopilotSdkToolDeliveryRecord): void {
    record.state = "acknowledged"
    record.acknowledgedAt = this.now()
    record.uncertainReason = undefined
    record.failedReason = undefined
    this.diagnostic("copilot.sdk.tool_delivery.acknowledged", {
      toolCallId: record.toolCallId,
      requestId: record.requestId,
      deliveryAttempts: record.deliveryAttempts
    })
    this.onAcknowledged?.(record)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private diagnostic(event: string, detail: Record<string, unknown>): void {
    this.options.onDiagnostic?.(event, detail)
  }
}
