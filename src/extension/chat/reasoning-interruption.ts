import type { DocumentReading } from "../todos/project-config"

export interface ReasoningInterruptionConfig {
  uninterruptedSeconds: number
  prompt: string
}

export interface ReasoningInterruptionMetrics {
  reasoningDurationMs: number
  naturalBoundaryWaitMs: number
  promptTokensBefore: number
  promptTokensAfter?: number
  cachedPromptTokensBefore: number
  cachedPromptTokensAfter?: number
  newlyProcessedPromptTokensBefore: number
  newlyProcessedPromptTokensAfter?: number
  additionalPrefillMs?: number
  reasoningResumesCoherently?: boolean
  commentaryProduced: boolean
  dispatched: boolean
  cancelled: boolean
}

export const DEFAULT_REASONING_INTERRUPTION_UNINTERRUPTED_SECONDS = 0
export const DEFAULT_REASONING_INTERRUPTION_PROMPT =
  "Give a brief in-progress status commentary to the user, then continue the same task without changing scope or intent."

export const DEFAULT_REASONING_INTERRUPTION_CONFIG: ReasoningInterruptionConfig = {
  uninterruptedSeconds: DEFAULT_REASONING_INTERRUPTION_UNINTERRUPTED_SECONDS,
  prompt: DEFAULT_REASONING_INTERRUPTION_PROMPT
}

export interface ReasoningInterruptionConfigProblem {
  path: string
  reason: string
}

export interface ReasoningInterruptionConfigReading {
  config: ReasoningInterruptionConfig
  problem?: ReasoningInterruptionConfigProblem
}


/** Parses the project-owned reasoningInterruption section without reading or exposing secrets. */
export const parseReasoningInterruptionConfig = (
  reading: DocumentReading
): ReasoningInterruptionConfigReading => 
{
  if (reading.state === "invalid") 
{
    return {
      config: { ...DEFAULT_REASONING_INTERRUPTION_CONFIG },
      problem: { path: reading.path, reason: reading.reason }
    }
  }
  const given = reading.reading.document.reasoningInterruption
  if (given === undefined) return { config: { ...DEFAULT_REASONING_INTERRUPTION_CONFIG } }
  if (!given || typeof given !== "object" || Array.isArray(given)) 
{
    return {
      config: { ...DEFAULT_REASONING_INTERRUPTION_CONFIG },
      problem: {
        path: reading.reading.path,
        reason: "reasoningInterruption must be a JSON object"
      }
    }
  }
  const value = given as Record<string, unknown>
  let uninterruptedSeconds = DEFAULT_REASONING_INTERRUPTION_UNINTERRUPTED_SECONDS
  let prompt = DEFAULT_REASONING_INTERRUPTION_PROMPT
  let problem: string | undefined
  if (value.uninterruptedSeconds !== undefined) 
{
    if (
      typeof value.uninterruptedSeconds !== "number" ||
      !Number.isSafeInteger(value.uninterruptedSeconds) ||
      value.uninterruptedSeconds < 0
    ) 
{
      uninterruptedSeconds = 0
      problem = "reasoningInterruption.uninterruptedSeconds must be a non-negative whole number of seconds"
    }
 else 
{
      uninterruptedSeconds = value.uninterruptedSeconds
    }
  }
  if (value.prompt !== undefined) 
{
    if (typeof value.prompt !== "string" || value.prompt.trim().length === 0 || value.prompt.length > 4000) 
{
      prompt = DEFAULT_REASONING_INTERRUPTION_PROMPT
      problem = problem
        ? `${problem}; reasoningInterruption.prompt must contain 1 to 4000 characters`
        : "reasoningInterruption.prompt must contain 1 to 4000 characters"
    }
 else 
{
      prompt = value.prompt.trim()
    }
  }
  return {
    config: { uninterruptedSeconds, prompt },
    ...(problem ? { problem: { path: reading.reading.path, reason: problem } } : {})
  }
}

export interface NaturalReasoningBoundary {
  index: number
  kind: "paragraph" | "sentence"
}

/** Finds the next complete paragraph or sentence without treating partial output as a boundary. */
export const findNaturalReasoningBoundary = (text: string): NaturalReasoningBoundary | undefined => 
{
  const paragraph = text.indexOf("\n\n")
  if (paragraph >= 0) 
{
    return { index: paragraph + 2, kind: "paragraph" }
  }
  const match = /[.!?](?:["')\]}]+)?(?:[ \t]+|\r?\n|$)/.exec(text)
  if (!match || match.index < 0) return undefined
  return { index: match.index + match[0].length, kind: "sentence" }
}

export type ReasoningInterruptionDecision =
  | { kind: "none" }
  | { kind: "cancelled" }
  | { kind: "dispatch"; metrics: ReasoningInterruptionMetrics }

/** A cooperative interruption is a host request to end this inference attempt, never a stop/cancel request. */
export class CooperativeReasoningInterrupt extends Error 
{
  constructor() 
{
    super("cooperative reasoning interruption")
    this.name = "CooperativeReasoningInterrupt"
  }
}

export class CooperativeReasoningMonitor 
{
  private config: ReasoningInterruptionConfig
  private reasoningStartedMs?: number
  private thresholdReachedMs?: number
  private thresholdReasoningLength?: number
  private reasoningText = ""
  private dispatched = false
  private cancelled = false
  private promptTokensBefore = 0
  private cachedPromptTokensBefore = 0
  private promptTokensAfter?: number
  private cachedPromptTokensAfter?: number
  private additionalPrefillMs?: number
  private reasoningResumesCoherently?: boolean
  private commentaryProduced = false
  private opportunityActive = true
  private continuationActive = false

  constructor(
    config: ReasoningInterruptionConfig,
    private readonly clock: () => number = Date.now
  ) 
{
    this.config = { ...config }
  }

  public updateConfig(config: ReasoningInterruptionConfig): ReasoningInterruptionDecision 
{
    this.config = { ...config }
    if (this.config.uninterruptedSeconds === 0) 
{
      if (!this.dispatched) 
{
        this.cancelled = true
        this.opportunityActive = false
      }
      return { kind: "cancelled" }
    }
    if (this.dispatched) return { kind: "none" }
    return this.evaluate()
  }

  public beginOpportunity() 
{
    this.reasoningStartedMs = undefined
    this.thresholdReachedMs = undefined
    this.thresholdReasoningLength = undefined
    this.reasoningText = ""
    this.dispatched = false
    this.cancelled = false
    this.promptTokensBefore = 0
    this.cachedPromptTokensBefore = 0
    this.promptTokensAfter = undefined
    this.cachedPromptTokensAfter = undefined
    this.additionalPrefillMs = undefined
    this.reasoningResumesCoherently = undefined
    this.commentaryProduced = false
    this.opportunityActive = true
    this.continuationActive = false
  }

  public beginContinuation() 
{
    this.reasoningStartedMs = undefined
    this.thresholdReachedMs = undefined
    this.thresholdReasoningLength = undefined
    this.reasoningText = ""
    this.cancelled = false
    this.dispatched = false
    this.opportunityActive = true
    this.continuationActive = true
  }

  public inContinuation(): boolean 
{
    return this.continuationActive
  }

  public recordPrefill(_processed: number, total: number, cached: number, timeMs: number) 
{
    if (this.continuationActive || this.dispatched) 
{
      this.promptTokensAfter = Math.max(this.promptTokensAfter ?? 0, total)
      this.cachedPromptTokensAfter = Math.max(this.cachedPromptTokensAfter ?? 0, cached)
      this.additionalPrefillMs = Math.max(this.additionalPrefillMs ?? 0, timeMs)
      return
    }
    this.promptTokensBefore = Math.max(this.promptTokensBefore, total)
    this.cachedPromptTokensBefore = Math.max(this.cachedPromptTokensBefore, cached)
  }

  public recordPromptUsage(promptTokens: number) 
{
    if (this.continuationActive || this.dispatched) this.promptTokensAfter = Math.max(this.promptTokensAfter ?? 0, promptTokens)
    else this.promptTokensBefore = Math.max(this.promptTokensBefore, promptTokens)
  }

  public protectToolOrResponse() 
{
    if (!this.dispatched) 
{
      this.cancelled = true
      this.opportunityActive = false
      this.reasoningStartedMs = undefined
      this.thresholdReachedMs = undefined
    }
  }

  public recordContinuationReasoning(text: string) 
{
    if ((!this.dispatched && !this.continuationActive) || !text.trim()) return
    this.reasoningResumesCoherently = true
  }

  public recordContinuationContent(text: string) 
{
    if ((!this.dispatched && !this.continuationActive) || !text.trim()) return
    this.commentaryProduced = true
    if (this.reasoningResumesCoherently === undefined) 
{
      this.reasoningResumesCoherently = false
    }
  }

  public observeReasoning(text: string): ReasoningInterruptionDecision 
{
    if (!this.opportunityActive || this.dispatched || this.config.uninterruptedSeconds === 0) 
{
      return this.cancelled ? { kind: "cancelled" } : { kind: "none" }
    }
    if (this.reasoningStartedMs === undefined) this.reasoningStartedMs = this.clock()
    this.reasoningText += text
    return this.evaluate()
  }

  private evaluate(): ReasoningInterruptionDecision 
{
    if (this.dispatched || this.config.uninterruptedSeconds === 0 || this.reasoningStartedMs === undefined) 
{
      return { kind: "none" }
    }
    const now = this.clock()
    if (now - this.reasoningStartedMs < this.config.uninterruptedSeconds * 1000) return { kind: "none" }
    if (this.thresholdReachedMs === undefined) this.thresholdReachedMs = now
    if (this.thresholdReasoningLength === undefined) this.thresholdReasoningLength = this.reasoningText.length
    const boundary = findNaturalReasoningBoundary(
      this.reasoningText.slice(this.thresholdReasoningLength)
    )
    if (!boundary) return { kind: "none" }

    this.dispatched = true
    this.opportunityActive = false
    const reasoningDurationMs = now - this.reasoningStartedMs
    const naturalBoundaryWaitMs = now - this.thresholdReachedMs
    const metrics: ReasoningInterruptionMetrics = {
      reasoningDurationMs,
      naturalBoundaryWaitMs,
      promptTokensBefore: this.promptTokensBefore,
      ...(this.promptTokensAfter !== undefined ? { promptTokensAfter: this.promptTokensAfter } : {}),
      cachedPromptTokensBefore: this.cachedPromptTokensBefore,
      ...(this.cachedPromptTokensAfter !== undefined ? { cachedPromptTokensAfter: this.cachedPromptTokensAfter } : {}),
      newlyProcessedPromptTokensBefore: Math.max(0, this.promptTokensBefore - this.cachedPromptTokensBefore),
      ...(this.promptTokensAfter !== undefined
        ? {
            newlyProcessedPromptTokensAfter: Math.max(
              0,
              this.promptTokensAfter - (this.cachedPromptTokensAfter ?? 0)
            )
          }
        : {}),
      ...(this.additionalPrefillMs !== undefined ? { additionalPrefillMs: this.additionalPrefillMs } : {}),
      ...(this.reasoningResumesCoherently !== undefined
        ? { reasoningResumesCoherently: this.reasoningResumesCoherently }
        : {}),
      commentaryProduced: this.commentaryProduced,
      dispatched: true,
      cancelled: false
    }
    return { kind: "dispatch", metrics }
  }

  public metrics(): ReasoningInterruptionMetrics 
{
    return {
      reasoningDurationMs: this.reasoningStartedMs !== undefined
        ? Math.max(0, this.clock() - this.reasoningStartedMs)
        : 0,
      naturalBoundaryWaitMs: this.thresholdReachedMs !== undefined
        ? Math.max(0, this.clock() - this.thresholdReachedMs)
        : 0,
      promptTokensBefore: this.promptTokensBefore,
      ...(this.promptTokensAfter !== undefined ? { promptTokensAfter: this.promptTokensAfter } : {}),
      cachedPromptTokensBefore: this.cachedPromptTokensBefore,
      ...(this.cachedPromptTokensAfter !== undefined ? { cachedPromptTokensAfter: this.cachedPromptTokensAfter } : {}),
      newlyProcessedPromptTokensBefore: Math.max(0, this.promptTokensBefore - this.cachedPromptTokensBefore),
      ...(this.promptTokensAfter !== undefined
        ? {
            newlyProcessedPromptTokensAfter: Math.max(
              0,
              this.promptTokensAfter - (this.cachedPromptTokensAfter ?? 0)
            )
          }
        : {}),
      ...(this.additionalPrefillMs !== undefined ? { additionalPrefillMs: this.additionalPrefillMs } : {}),
      ...(this.reasoningResumesCoherently !== undefined
        ? { reasoningResumesCoherently: this.reasoningResumesCoherently }
        : {}),
      commentaryProduced: this.commentaryProduced,
      dispatched: this.dispatched,
      cancelled: this.cancelled
    }
  }
}
