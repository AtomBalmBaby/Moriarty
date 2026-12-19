/**
 * View contract for the operator inference test interface.
 *
 * The operator submits one test inference request through the native engine's
 * inference capability over the protocol connection the extension already
 * owns. This module holds the presentation-independent shape both sides share:
 * the live request view with its accumulated incremental information, and the
 * bounded history of terminal outcomes.
 *
 * Provider-reported statistics are distinguished from local estimates: usage
 * and prefill counters are reported only when the provider actually supplied
 * them, elapsed time is a local observation, and throughput is an estimate
 * derived only from reported counters. Absence is reported as absence; zero is
 * never substituted for an unavailable field. Request identity and errors stay
 * scoped to their own request; recovered errors become history rather than
 * current status.
 */

export type NativeInferencePhase =
  | "submitted"
  | "streaming"
  | "settled"
  | "failed"
  | "cancelled"

/** One tool call the model generated, translated into its canonical capability form. */
export interface NativeInferenceToolCall {
  index: number
  callId: string
  functionName: string
  /** The canonical capability operation the model call was translated into. */
  operation: string
  operationResolved: boolean
  receiver: string
  arguments: string
  argumentsParsed: boolean
  /** Whether the call settled into a coherent object. Incomplete calls are reported as such. */
  complete: boolean
  /** Why the call is not dispatchable, when it is not. Reported, never inferred. */
  problem: string
}

/** Token usage, when the provider supplied it. Reported distinguishes real information from its absence. */
export interface NativeInferenceUsage {
  reported: boolean
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** Provider-reported prefill progress, when the provider supplied it. */
export interface NativeInferencePrefill {
  reported: boolean
  total: number
  cache: number
  processed: number
  timeMs: number
  /** The known context limit when something established one; null when nothing did. */
  contextLimitTokens: number | null
}

/** The live view of one tracked inference request. */
export interface NativeInferenceRequestView {
  /** The stable request identity derived from the correlation identity; never recovered from presentation text. */
  requestId: string
  prompt: string
  /** The requested provider entry id; empty means the intent role is resolved. */
  requestedProvider: string
  /** The requested model override; empty means the entry's configured model. */
  requestedModel: string
  /** The provider the engine resolved; empty until the stream reports it. */
  provider: string
  providerIdentity: string
  driver: string
  /** The model the engine resolved; empty until the stream reports it. */
  model: string
  phase: NativeInferencePhase
  submittedAtMs: number
  /** Local elapsed observation. */
  elapsedMs: number
  /** When the request reached its terminal outcome; 0 while it is still running. */
  finishedAtMs: number
  /** Accumulated thinking, kept distinct from response content. */
  thinking: string
  /** Accumulated assistant response content. */
  response: string
  /** Tool calls the model generated; never executed by this interface. */
  toolCalls: NativeInferenceToolCall[]
  usage: NativeInferenceUsage
  prefill: NativeInferencePrefill
  /** Throughput estimated locally from reported counters; null when unavailable. */
  estimatedTokensPerSecond: number | null
  finishReason: string
  /** Provider chunks that could not be interpreted; counted, never coerced into content. */
  malformedChunkCount: number
  succeeded: boolean
  errorMessage: string
  /** Whether any work executed. Model-generated tool calls are never executed here. */
  executed: boolean
}

/** One terminal outcome of an earlier request, retained as history. */
export interface NativeInferenceHistoryEntry {
  requestId: string
  succeeded: boolean
  cancelled: boolean
  errorMessage: string
  elapsedMs: number
  finishedAtMs: number
}

export interface NativeInferenceProviderOption
{
  id: string
  label: string
  model: string
  type: string
}
/** The whole operator inference view. */
export interface NativeInferenceView {
  connected: boolean
  /** The most recently submitted request, running or terminal, or null when none is tracked. */
  active: NativeInferenceRequestView | null
  /** Terminal outcomes of earlier requests, newest first, bounded, excluding the active request. */
  history: NativeInferenceHistoryEntry[]
  providers: NativeInferenceProviderOption[]
  /** The current submission refusal reason; empty when none is current. */
  lastSubmissionError: string
}

const PHASES: readonly NativeInferencePhase[] = ["submitted", "streaming", "settled", "failed", "cancelled"]

const isString = (value: unknown): value is string => typeof value === "string"

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const isToolCall = (value: unknown): value is NativeInferenceToolCall =>
{
  if (!value || typeof value !== "object") return false
  const call = value as Partial<NativeInferenceToolCall>
  return isFiniteNumber(call.index) && isString(call.callId) && isString(call.functionName)
    && isString(call.operation) && typeof call.operationResolved === "boolean" && isString(call.receiver)
    && isString(call.arguments) && typeof call.argumentsParsed === "boolean"
    && typeof call.complete === "boolean" && isString(call.problem)
}

/** Validation of a live request view: every field must be an observed fact shape. */
export const isNativeInferenceRequestView = (value: unknown): value is NativeInferenceRequestView =>
{
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeInferenceRequestView>

  if (!isString(view.requestId) || !isString(view.prompt)) return false
  if (!isString(view.requestedProvider) || !isString(view.requestedModel)) return false
  if (!isString(view.provider) || !isString(view.providerIdentity) || !isString(view.driver) || !isString(view.model)) return false
  if (!isString(view.phase) || !PHASES.includes(view.phase as NativeInferencePhase)) return false
  if (!isFiniteNumber(view.submittedAtMs) || !isFiniteNumber(view.elapsedMs) || !isFiniteNumber(view.finishedAtMs)) return false
  if (!isString(view.thinking) || !isString(view.response)) return false
  if (!Array.isArray(view.toolCalls) || !view.toolCalls.every(isToolCall)) return false

  const usage = view.usage as Partial<NativeInferenceUsage> | undefined
  if (!usage || typeof usage.reported !== "boolean"
    || !isFiniteNumber(usage.promptTokens) || !isFiniteNumber(usage.completionTokens) || !isFiniteNumber(usage.totalTokens))
    return false

  const prefill = view.prefill as Partial<NativeInferencePrefill> | undefined
  if (!prefill || typeof prefill.reported !== "boolean"
    || !isFiniteNumber(prefill.total) || !isFiniteNumber(prefill.cache)
    || !isFiniteNumber(prefill.processed) || !isFiniteNumber(prefill.timeMs))
    return false
  if (prefill.contextLimitTokens !== null && !isFiniteNumber(prefill.contextLimitTokens)) return false

  if (view.estimatedTokensPerSecond !== null && !isFiniteNumber(view.estimatedTokensPerSecond)) return false
  if (!isString(view.finishReason) || !isFiniteNumber(view.malformedChunkCount)) return false
  if (typeof view.succeeded !== "boolean" || !isString(view.errorMessage) || typeof view.executed !== "boolean") return false

  return true
}

/** Validation of the whole operator inference view before it reaches React rendering. */
export const isNativeInferenceView = (value: unknown): value is NativeInferenceView =>
{
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeInferenceView>

  if (typeof view.connected !== "boolean") return false
  if (view.active !== null && !isNativeInferenceRequestView(view.active)) return false
  if (!Array.isArray(view.history)) return false
  if (!Array.isArray(view.providers)) return false
  for (const provider of view.providers)
  {
    if (!provider || typeof provider !== "object") return false
    const entry = provider as Partial<NativeInferenceProviderOption>
    if (!isString(entry.id) || !isString(entry.label) || !isString(entry.model) || !isString(entry.type)) return false
  }
  for (const entry of view.history)
  {
    if (!entry || typeof entry !== "object") return false
    const historyEntry = entry as Partial<NativeInferenceHistoryEntry>
    if (!isString(historyEntry.requestId) || typeof historyEntry.succeeded !== "boolean"
      || typeof historyEntry.cancelled !== "boolean" || !isString(historyEntry.errorMessage)
      || !isFiniteNumber(historyEntry.elapsedMs) || !isFiniteNumber(historyEntry.finishedAtMs))
      return false
  }
  return isString(view.lastSubmissionError)
}