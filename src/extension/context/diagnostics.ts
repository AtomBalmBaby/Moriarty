/**
 * Typed context-management diagnostics.
 *
 * The output channel renders these records; it is never their authoritative source. A future UI can consume the
 * same records directly without parsing log strings. Everything here is counts, durations and identities - never
 * prompt content - so diagnostics can never consume model context, and disabling diagnostic logging changes no
 * compaction behaviour: the accumulator records unconditionally, only rendering is gated.
 *
 * Cumulative statistics live for one operation and survive its continuations. Per-record history is bounded:
 * the most recent records are kept for rendering, while the cumulative counters are plain scalars that never
 * re-serialize the history.
 */

/** Why a compaction happened: proactive at the trigger, explicitly requested (`/compact`), or forced by the context itself. */
export type CompactionTrigger = "proactive" | "explicit" | "provider-exhaustion" | "tool-result-truncation"

/** One compaction as it actually happened, as the shared machinery measured it. */
export interface CompactionDecisionRecord {
  sequence: number
  operationId: string
  /** Epoch milliseconds; supplied by the caller so tests stay deterministic. */
  at: number
  /** The strategy that decided when/what/how much, as the settings wrote it. */
  strategy: string
  trigger: CompactionTrigger
  promptTokensBefore: number
  promptTokensAfter: number
  /** The target the strategy asked for, in tokens of the planning budget. */
  requestedTargetTokens: number
  tokensReclaimed: number
  /** Bodies the projection replaced with bounded references (evidence stays retrievable in the store). */
  referencesCreated: number
  /** Results the hard-capacity path trimmed out of the conversation (older results, cuts, omissions). */
  bodiesRemoved: number
  staleRemoved: number
  validRemoved: number
  favouritesCompacted: number
  /** Segments Rule 0 protected from every tier. */
  protectedRetained: number
  /** Host-side wall time of the compaction, measured. */
  durationMs: number
  targetAchieved: boolean
  shortfallReason?: string
  /** What the projection could not carry, when it reported problems. */
  problems?: string[]
}

/**
 * One inference request's measured performance. Provider figures are present only when the provider reported
 * them; a provider that stays silent leaves them undefined - never estimated as fact. Host figures are labelled
 * as host-measured; `generationMs` is a host measurement derived as total duration minus provider-reported
 * prefill, and is an estimate of generation time, not a provider figure.
 */
export interface InferencePerformanceRecord {
  requestId: string
  step: number
  promptTokens?: number
  promptTokensSource: "provider" | "host-estimate"
  cachedPromptTokens?: number
  /** Newly processed prefill tokens, as the provider reported them. */
  processedPromptTokens?: number
  /** Provider-reported prefill duration; absent when the provider does not report progress. */
  prefillMs?: number
  reasoningTokens?: number
  outputTokens?: number
  /** Host-measured total request duration. */
  totalMs?: number
  /** Host-measured generation time: total minus provider-reported prefill. */
  generationMs?: number
  /** The host estimate against the authoritative context capacity, so utilization denominators stay explicit. */
  capacityUtilizationPercent?: number
  /** The context capacity the utilization was measured against. */
  capacityTokens?: number
}

/** The terminal state an operation's cumulative statistics are reported with. */
export type OperationStatus = "running" | "completed" | "failed" | "cancelled" | "paused"

export interface CompactionCounts {
  proactive: number
  explicit: number
  providerExhaustion: number
  toolResultTruncation: number
  total: number
}

/** Cumulative statistics for one operation, across all its continuations. */
export interface OperationStatistics {
  operationId: string
  startedAt: number
  elapsedMs: number
  status: OperationStatus
  requests: number
  compactions: CompactionCounts
  tokensReclaimed: number
  /** Peak and average prompt utilization against the context capacity; both are host estimates. */
  peakPromptUtilizationPercent: number
  averagePromptUtilizationPercent: number
  totalPrefillMs: number
  totalGenerationMs: number
  totalToolMs: number
  totalCompactionMs: number
  /** Weighted over all requests: total processed prefill tokens over total prefill time. */
  averagePrefillTokensPerSecond: number
  /** Weighted over all requests: total output tokens over total generation time. */
  averageGenerationTokensPerSecond: number
  evidenceRetrievals: number
  forcedRecoveryAttempts: number
  exhaustionEvents: number
}

/** What the tool loop hands to the host's accumulator. Never content-bearing. */
export interface ContextDiagnosticsSink {
  recordCompaction(record: Omit<CompactionDecisionRecord, "sequence" | "operationId" | "at">): void
  recordRequestPerformance(record: InferencePerformanceRecord): void
  recordToolExecution(durationMs: number, evidenceRetrieval: boolean): void
  recordContextRecovery(kind: "exhaustion" | "forced-recovery"): void
}

/** The most recent per-record history kept for rendering; cumulative counters are independent of it. */
export const MAX_RECORDED_COMPACTIONS = 50
export const MAX_RECORDED_PERFORMANCE = 50

export class OperationContextDiagnostics implements ContextDiagnosticsSink 
{
  private readonly compactions: CompactionDecisionRecord[] = []
  private readonly performance: InferencePerformanceRecord[] = []

  private sequence = 0
  private requests = 0
  private compactionCounts: CompactionCounts = { proactive: 0, explicit: 0, providerExhaustion: 0, toolResultTruncation: 0, total: 0 }
  private tokensReclaimed = 0
  private utilizationSum = 0
  private utilizationSamples = 0
  private peakUtilization = 0
  private totalPrefillMs = 0
  private totalProcessedPrefillTokens = 0
  private totalGenerationMs = 0
  private totalOutputTokens = 0
  private totalToolMs = 0
  private totalCompactionMs = 0
  private evidenceRetrievals = 0
  private forcedRecoveryAttempts = 0
  private exhaustionEvents = 0
  private status: OperationStatus = "running"

  constructor(readonly operationId: string, private readonly startedAt: number = Date.now(), private readonly now: () => number = Date.now) 
  {}

  public recordCompaction(record: Omit<CompactionDecisionRecord, "sequence" | "operationId" | "at">): void 
  {
    this.sequence += 1
    const full: CompactionDecisionRecord = { ...record, sequence: this.sequence, operationId: this.operationId, at: this.now() }
    this.compactions.push(full)
    if (this.compactions.length > MAX_RECORDED_COMPACTIONS) this.compactions.splice(0, this.compactions.length - MAX_RECORDED_COMPACTIONS)
    this.compactionCounts.total += 1
    if (record.trigger === "proactive") this.compactionCounts.proactive += 1
    else if (record.trigger === "explicit") this.compactionCounts.explicit += 1
    else if (record.trigger === "provider-exhaustion") this.compactionCounts.providerExhaustion += 1
    else this.compactionCounts.toolResultTruncation += 1
    this.tokensReclaimed += Math.max(0, record.tokensReclaimed)
    this.totalCompactionMs += Math.max(0, record.durationMs)
  }

  public recordRequestPerformance(record: InferencePerformanceRecord): void 
  {
    this.requests += 1
    this.performance.push(record)
    if (this.performance.length > MAX_RECORDED_PERFORMANCE) this.performance.splice(0, this.performance.length - MAX_RECORDED_PERFORMANCE)
    if (record.cachedPromptTokens !== undefined || record.processedPromptTokens !== undefined) 
    {
      this.totalProcessedPrefillTokens += record.processedPromptTokens ?? 0
      this.totalPrefillMs += record.prefillMs ?? 0
    }
    if (record.outputTokens !== undefined) this.totalOutputTokens += record.outputTokens
    if (record.generationMs !== undefined) this.totalGenerationMs += record.generationMs
    if (record.capacityUtilizationPercent !== undefined)
    {
      this.utilizationSum += record.capacityUtilizationPercent
      this.utilizationSamples += 1
      if (record.capacityUtilizationPercent > this.peakUtilization) this.peakUtilization = record.capacityUtilizationPercent
    }
  }

  public recordToolExecution(durationMs: number, evidenceRetrieval: boolean): void 
  {
    this.totalToolMs += Math.max(0, durationMs)
    if (evidenceRetrieval) this.evidenceRetrievals += 1
  }

  public recordContextRecovery(kind: "exhaustion" | "forced-recovery"): void 
  {
    if (kind === "exhaustion") this.exhaustionEvents += 1
    else this.forcedRecoveryAttempts += 1
  }

  /** Marks the terminal state; elapsed is read when the statistics are taken. */
  public finish(status: OperationStatus): void 
  {
    this.status = status
  }

  public recentCompactions(): readonly CompactionDecisionRecord[] 
  {
    return this.compactions
  }

  public recentPerformance(): readonly InferencePerformanceRecord[] 
  {
    return this.performance
  }

  /**
   * The cumulative statistics. Throughputs are weighted over totals, never averaged from individual request
   * rates; a total of zero time yields zero throughput rather than a fabricated rate.
   */
  public statistics(): OperationStatistics 
  {
    const elapsedMs = Math.max(0, this.now() - this.startedAt)
    return {
      operationId: this.operationId,
      startedAt: this.startedAt,
      elapsedMs,
      status: this.status,
      requests: this.requests,
      compactions: { ...this.compactionCounts },
      tokensReclaimed: this.tokensReclaimed,
      peakPromptUtilizationPercent: Math.round(this.peakUtilization * 10) / 10,
      averagePromptUtilizationPercent: this.utilizationSamples > 0 ? Math.round((this.utilizationSum / this.utilizationSamples) * 10) / 10 : 0,
      totalPrefillMs: this.totalPrefillMs,
      totalGenerationMs: this.totalGenerationMs,
      totalToolMs: this.totalToolMs,
      totalCompactionMs: this.totalCompactionMs,
      averagePrefillTokensPerSecond: this.totalPrefillMs > 0 ? Math.round((this.totalProcessedPrefillTokens / (this.totalPrefillMs / 1000)) * 10) / 10 : 0,
      averageGenerationTokensPerSecond: this.totalGenerationMs > 0 ? Math.round((this.totalOutputTokens / (this.totalGenerationMs / 1000)) * 100) / 100 : 0,
      evidenceRetrievals: this.evidenceRetrievals,
      forcedRecoveryAttempts: this.forcedRecoveryAttempts,
      exhaustionEvents: this.exhaustionEvents
    }
  }
}