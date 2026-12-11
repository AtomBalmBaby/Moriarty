/**
 * Provider-independent inference progress and health state.
 *
 * A progress sample is only used to confirm work after identity and counter
 * validation. Communication, keepalives and unchanged counters are deliberately
 * separate from confirmed computational progress.
 */
export type InferencePhase =
  | "connecting"
  | "queued"
  | "prefilling"
  | "thinking"
  | "generating-response"
  | "generating-tool-call"
  | "waiting-for-telemetry"
  | "waiting-for-provider-output"
  | "waiting-for-tool-acknowledgement"
  | "automatic-retry"
  | "reconnecting"
  | "timeout"
  | "completed"
  | "cancelled"
  | "failed"

export interface InferenceProgressIdentity {
  requestId?: string
  providerId?: string
  modelId?: string
  slotId?: string
}

export interface InferencePromptProgressSample {
  processed: number
  total: number
  cached?: number
  timeMs?: number
  processingRate?: number
}

export interface InferenceProgressSnapshot extends InferenceProgressIdentity {
  phase: InferencePhase
  startedAtMs?: number
  elapsedMs?: number
  endedAtMs?: number
  processedPromptTokens?: number
  totalPromptTokens?: number
  cachedPromptTokens?: number
  reasoningTokens?: number
  generatedOutputTokens?: number
  toolCallTokens?: number
  toolCallName?: string
  toolCallNames?: readonly string[]
  toolCallPreparations?: readonly { id: string; name: string; arguments: string }[]
  processingRate?: number
  lastConfirmedProgressMs: number
  lastProviderCommunicationMs: number
  telemetryAvailable: boolean
  telemetryFresh: boolean
  completion: "active" | "completed" | "cancelled" | "failed"
  providerError?: string
  /** Reconnection attempt number while recovering a lost connection. */
  reconnectionAttempt?: number
  /** Milliseconds until the next reconnection attempt begins. */
  reconnectionNextAttemptMs?: number
  /** The actual underlying transport failure during reconnection. */
  reconnectionError?: string
}

export const inferenceProgressSignature = (snapshot: InferenceProgressSnapshot): string =>
  [
    snapshot.requestId ?? "",
    snapshot.providerId ?? "",
    snapshot.modelId ?? "",
    snapshot.slotId ?? "",
    snapshot.phase,
    snapshot.processedPromptTokens ?? "",
    snapshot.totalPromptTokens ?? "",
    snapshot.cachedPromptTokens ?? "",
    snapshot.reasoningTokens ?? "",
    snapshot.generatedOutputTokens ?? "",
    snapshot.toolCallTokens ?? "",
    snapshot.toolCallName ?? "",
    snapshot.toolCallNames?.join(",") ?? "",
    snapshot.toolCallPreparations?.map((call) => `${call.id}:${call.name}:${call.arguments}`).join("|") ?? "",
    snapshot.processingRate ?? "",
    snapshot.telemetryAvailable ? "1" : "0",
    snapshot.telemetryFresh ? "1" : "0",
    snapshot.completion,
    snapshot.providerError ?? "",
    snapshot.reconnectionAttempt ?? "",
    snapshot.reconnectionNextAttemptMs ?? "",
    snapshot.reconnectionError ?? ""
  ].join("|")

const monotonicNow = () => 
{
  const perf = globalThis.performance
  return typeof perf?.now === "function" ? perf.now() : Date.now()
}

const validCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined

export class InferenceProgressTracker 
{
  private phase: InferencePhase
  private processedPromptTokens?: number
  private totalPromptTokens?: number
  private cachedPromptTokens?: number
  private reasoningTokens?: number
  private generatedOutputTokens?: number
  private toolCallTokens?: number
  private toolCallName?: string
  private toolCallNames?: readonly string[]
  private toolCallPreparations?: readonly { id: string; name: string; arguments: string }[]
  private processingRate?: number
  private readonly startedMs: number
  private endedMs?: number
  private lastConfirmedProgressMs: number
  private lastProviderCommunicationMs: number
  private telemetryAvailable = false
  private completion: InferenceProgressSnapshot["completion"] = "active"
  private providerFailure?: string
  private reconnectionAttempt?: number
  private reconnectionNextAttemptMs?: number
  private reconnectionError?: string
  private previousPromptTimeMs?: number
  private previousEffectivePromptProcessed?: number
  private previousEffectivePromptTimeMs?: number

  constructor(
    private readonly identity: InferenceProgressIdentity,
    private readonly clock: () => number = monotonicNow
  ) 
{
    this.startedMs = clock()
    this.lastConfirmedProgressMs = this.startedMs
    this.lastProviderCommunicationMs = this.startedMs
    this.phase = "connecting"
  }

  beginRequest(requestIdentity: InferenceProgressIdentity): void 
{
    Object.assign(this.identity, requestIdentity)
    this.phase = "connecting"
    this.processedPromptTokens = undefined
    this.totalPromptTokens = undefined
    this.cachedPromptTokens = undefined
    this.reasoningTokens = undefined
    this.generatedOutputTokens = undefined
    this.toolCallTokens = undefined
    this.toolCallName = undefined
    this.toolCallNames = undefined
    this.toolCallPreparations = undefined
    this.processingRate = undefined
    this.completion = "active"
    this.providerFailure = undefined
    this.reconnectionAttempt = undefined
    this.reconnectionNextAttemptMs = undefined
    this.reconnectionError = undefined
    this.previousPromptTimeMs = undefined
    this.previousEffectivePromptProcessed = undefined
    this.previousEffectivePromptTimeMs = undefined
    this.telemetryAvailable = false
    this.lastConfirmedProgressMs = this.clock()
    this.lastProviderCommunicationMs = this.clock()
  }

  setPhase(phase: InferencePhase): boolean 
{
    if (this.phase === phase) return false
    const previous = this.phase
    this.phase = phase
    if (
      previous !== "completed" &&
      previous !== "cancelled" &&
      previous !== "failed" &&
      phase !== "waiting-for-telemetry"
    ) 
{
      this.lastConfirmedProgressMs = this.clock()
    }
    return true
  }

  communicate(): void 
{
    this.lastProviderCommunicationMs = this.clock()
  }

  applyPromptProgress(sample: InferencePromptProgressSample): boolean 
{
    const now = this.clock()
    this.lastProviderCommunicationMs = now
    this.telemetryAvailable = true

    const processed = validCount(sample.processed)
    const total = validCount(sample.total)
    const cached = validCount(sample.cached)
    if (processed === undefined || total === undefined || total <= 0) return false
    if (processed > total || (cached !== undefined && cached > total)) return false

    const time = validCount(sample.timeMs)
    if (
      time !== undefined &&
      this.previousPromptTimeMs !== undefined &&
      time < this.previousPromptTimeMs
    ) 
{
      const bothCountersReset =
        this.processedPromptTokens !== undefined &&
        this.totalPromptTokens !== undefined &&
        processed < this.processedPromptTokens &&
        total < this.totalPromptTokens
      const countersStillAdvanced =
        this.processedPromptTokens !== undefined &&
        processed >= this.processedPromptTokens &&
        this.totalPromptTokens !== undefined &&
        total >= this.totalPromptTokens
      if (!bothCountersReset && !countersStillAdvanced) return false
    }
    if (time !== undefined) this.previousPromptTimeMs = time

    const processedChanged =
      this.processedPromptTokens === undefined ||
      processed !== this.processedPromptTokens
    const countersEqual =
      processed === this.processedPromptTokens &&
      total === this.totalPromptTokens &&
      (cached ?? undefined) === this.cachedPromptTokens

    this.processedPromptTokens = processed
    this.totalPromptTokens = total
    this.cachedPromptTokens = cached

    const effectiveProcessed =
      cached === undefined ? processed : Math.max(0, processed - cached)
    if (
      typeof sample.processingRate === "number" &&
      Number.isFinite(sample.processingRate) &&
      sample.processingRate >= 0
    ) 
{
      this.processingRate = sample.processingRate
    }
 else if (time !== undefined && time > 0) 
{
      const reset =
        this.previousPromptTimeMs !== undefined &&
        time < this.previousPromptTimeMs
      if (reset) 
{
        this.processingRate = effectiveProcessed / (time / 1000)
      }
 else if (
        this.previousEffectivePromptProcessed !== undefined &&
        this.previousEffectivePromptTimeMs !== undefined &&
        effectiveProcessed > this.previousEffectivePromptProcessed &&
        time > this.previousEffectivePromptTimeMs
      ) 
{
        const processedDelta = effectiveProcessed - this.previousEffectivePromptProcessed
        const timeDeltaMs = time - this.previousEffectivePromptTimeMs
        if (processedDelta > 0 && timeDeltaMs > 0) 
{
          this.processingRate = processedDelta / (timeDeltaMs / 1000)
        }
      }
 else if (
        this.previousEffectivePromptProcessed === undefined &&
        effectiveProcessed > 0
      ) 
{
        this.processingRate = effectiveProcessed / (time / 1000)
      }
    }
    this.previousEffectivePromptProcessed = effectiveProcessed
    this.previousEffectivePromptTimeMs = time

    this.phase = "prefilling"
    if (processedChanged || !countersEqual) 
{
      this.lastConfirmedProgressMs = now
      return true
    }
    return false
  }

  fallbackActivity(activity: "reasoning" | "response" | "tool-call", toolName?: string, toolNames?: readonly string[]): boolean 
{
    const now = this.clock()
    this.lastProviderCommunicationMs = now
    // Prefill throughput belongs only to the prefill phase. It must not be
    // carried into reasoning or generation status.
    this.processingRate = undefined
    if (activity === "reasoning") 
{
      this.phase = "thinking"
    }
 else if (activity === "tool-call") 
{
      this.phase = "generating-tool-call"
      this.toolCallName = toolName
      this.toolCallNames = toolNames?.length ? [...toolNames] : toolName ? [toolName] : undefined
    }
 else 
{
      this.phase = "generating-response"
    }
    this.lastConfirmedProgressMs = now
    return true
  }

  recordUsage(completionTokens?: number, reasoningTokens?: number): boolean 
{
    let changed = false
    const completion = validCount(completionTokens)
    if (completion !== undefined && completion !== this.generatedOutputTokens) 
{
      this.generatedOutputTokens = completion
      changed = true
    }
    const reasoning = validCount(reasoningTokens)
    if (reasoning !== undefined && reasoning !== this.reasoningTokens) 
{
      this.reasoningTokens = reasoning
      changed = true
    }
    if (changed) this.lastConfirmedProgressMs = this.clock()
    return changed
  }

  recordToolCall(
    toolName?: string,
    toolCallTokens?: number,
    toolNames?: readonly string[],
    preparations?: readonly { id: string; name: string; arguments: string }[]
  ): boolean 
{
    let changed = false
    this.phase = "generating-tool-call"
    const names = toolNames?.filter((name) => !!name)
    if (names?.length && JSON.stringify(names) !== JSON.stringify(this.toolCallNames)) 
{
      this.toolCallNames = [...names]
      changed = true
    }
    if (toolName && toolName !== this.toolCallName) 
{
      this.toolCallName = toolName
      changed = true
    }
    if (preparations?.length) 
{
      const next = preparations.filter((call) => !!call.name).map((call) => ({ id: call.id, name: call.name, arguments: call.arguments }))
      if (JSON.stringify(next) !== JSON.stringify(this.toolCallPreparations)) 
{
        this.toolCallPreparations = next
        changed = true
      }
    }
    const tokens = validCount(toolCallTokens)
    if (tokens !== undefined && tokens !== this.toolCallTokens) 
{
      this.toolCallTokens = tokens
      changed = true
    }
    if (changed) this.lastConfirmedProgressMs = this.clock()
    return changed
  }

  providerError(message: string): void 
{
    this.providerFailure = message.slice(0, 500)
    this.completion = "failed"
    this.phase = "failed"
    this.endedMs ??= this.clock()
  }

  /** Records live reconnection status without marking the turn failed. */
  recordReconnection(status: { attempt: number; nextAttemptMs: number; error: string }): void 
{
    const now = this.clock()
    this.phase = "reconnecting"
    this.reconnectionAttempt = status.attempt
    this.reconnectionNextAttemptMs = status.nextAttemptMs
    this.reconnectionError = status.error.slice(0, 500)
    this.lastConfirmedProgressMs = now
    this.lastProviderCommunicationMs = now
  }

  complete(): void 
{
    this.completion = "completed"
    this.phase = "completed"
    this.lastConfirmedProgressMs = this.clock()
    this.endedMs ??= this.lastConfirmedProgressMs
  }

  cancel(): void 
{
    this.completion = "cancelled"
    this.phase = "cancelled"
    this.endedMs ??= this.clock()
  }

  snapshot(): InferenceProgressSnapshot 
{
    const now = this.clock()
    return {
      ...this.identity,
      phase: this.phase,
      startedAtMs: this.startedMs,
      elapsedMs: Math.max(0, (this.endedMs ?? now) - this.startedMs),
      ...(this.endedMs !== undefined ? { endedAtMs: this.endedMs } : {}),
      ...(this.processedPromptTokens !== undefined ? { processedPromptTokens: this.processedPromptTokens } : {}),
      ...(this.totalPromptTokens !== undefined ? { totalPromptTokens: this.totalPromptTokens } : {}),
      ...(this.cachedPromptTokens !== undefined ? { cachedPromptTokens: this.cachedPromptTokens } : {}),
      ...(this.reasoningTokens !== undefined ? { reasoningTokens: this.reasoningTokens } : {}),
      ...(this.generatedOutputTokens !== undefined ? { generatedOutputTokens: this.generatedOutputTokens } : {}),
      ...(this.toolCallTokens !== undefined ? { toolCallTokens: this.toolCallTokens } : {}),
      ...(this.toolCallName !== undefined ? { toolCallName: this.toolCallName } : {}),
      ...(this.toolCallNames?.length ? { toolCallNames: [...this.toolCallNames] } : {}),
      ...(this.toolCallPreparations?.length ? { toolCallPreparations: [...this.toolCallPreparations] } : {}),
      ...(this.processingRate !== undefined ? { processingRate: this.processingRate } : {}),
      lastConfirmedProgressMs: this.lastConfirmedProgressMs,
      lastProviderCommunicationMs: this.lastProviderCommunicationMs,
      telemetryAvailable: this.telemetryAvailable,
      telemetryFresh: this.telemetryAvailable &&
        this.completion === "active" &&
        now - this.lastProviderCommunicationMs < 30_000,
      completion: this.completion,
      ...(this.providerFailure !== undefined ? { providerError: this.providerFailure } : {}),
      ...(this.reconnectionAttempt !== undefined ? { reconnectionAttempt: this.reconnectionAttempt } : {}),
      ...(this.reconnectionNextAttemptMs !== undefined ? { reconnectionNextAttemptMs: this.reconnectionNextAttemptMs } : {}),
      ...(this.reconnectionError !== undefined ? { reconnectionError: this.reconnectionError } : {})
    }
  }
  get lastConfirmedProgress(): number 
{
    return this.lastConfirmedProgressMs
  }

  get elapsedMs(): number 
{
    return Math.max(0, this.clock() - this.startedMs)
  }
}

export interface EffectivePrefillProgress {
  processed: number
  total: number
  cached: number
  percentage: number
}

/** Applies the provider cache semantics without estimating from elapsed time. */
export const effectivePrefillProgress = (
  snapshot: InferenceProgressSnapshot
): EffectivePrefillProgress => 
{
  const processed = validCount(snapshot.processedPromptTokens)
  const total = validCount(snapshot.totalPromptTokens)
  const cached = validCount(snapshot.cachedPromptTokens) ?? 0
  if (processed === undefined || total === undefined || total <= 0) 
{
    return { processed: 0, total: 0, cached, percentage: 0 }
  }
  const effectiveProcessed = Math.max(0, processed - cached)
  const effectiveTotal = Math.max(0, total - cached)
  const percentage =
    effectiveTotal > 0
      ? Math.min(100, Math.max(0, (effectiveProcessed / effectiveTotal) * 100))
      : 0
  return {
    processed: effectiveProcessed,
    total: effectiveTotal,
    cached,
    percentage
  }
}
