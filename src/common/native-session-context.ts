/**
 * View contract for the native session and context management dashboard.
 *
 * The operator inspects session identity, committed record counts, active and
 * candidate context projections, budget headroom, optimization decisions,
 * handoff history and NOW information through the native engine's session
 * capability over the protocol connection the extension already owns. This
 * module holds the presentation-independent shape both sides share.
 *
 * Estimated consumption is distinguished from measured information: token
 * counting in the engine is an estimate, so `tokenEstimated` states that
 * truthfully. Absence is reported as absence; zero is never substituted for
 * an unavailable field. Operator controls request reconstruction, candidate
 * promotion and session-preserving handoff; they are distinct operations and
 * are never conflated.
 */

/** One context projection summary: revision, estimated consumption and provenance categories. */
export interface NativeContextSummary {
  sessionId: string
  revision: number
  kind: string
  consumedEstimatedTokens: number
  /** Whether consumption is an estimate rather than a measurement. */
  tokenEstimated: boolean
  remainingHeadroom: number
  itemCount: number
  excludedCount: number
  excludedCategories: string[]
}

/** One optimization decision with its factors; measured distinguishes reported from estimated. */
export interface NativeOptimizationDecision {
  promote: boolean
  reasoning: string
  factors: { name: string; value: string; measured: boolean }[]
}

/** One handoff history entry with its lifecycle status. */
export interface NativeHandoffEntry {
  id: string
  status: string
  provider: string
  model: string
  reportChars: number
  createdAt: string
  activatedAt: string
}

/** One NOW request: information currently being assembled, observed independently. */
export interface NativeNowRequest {
  requestId: string
  provider: string
  model: string
  thinkingChars: number
  contentChars: number
  toolCalls: { functionName: string; complete: boolean }[]
  prefillReported: boolean
  prefillProcessed: number
  prefillCache: number
  terminal: boolean
  outcome: string
}

/** The whole operator session and context view. */
export interface NativeSessionContextView {
  connected: boolean
  /** The session the operator is inspecting; empty until one is selected. */
  sessionId: string
  sessionFound: boolean
  sessionTitle: string
  recordCount: number
  executionCount: number
  todoCount: number
  /** The active context projection, or null when none exists. */
  active: NativeContextSummary | null
  /** The independently constructed candidate projection, or null when none exists. */
  candidate: NativeContextSummary | null
  /** Whether the candidate incorporates information committed since its construction. */
  candidateStale: boolean
  promotionCount: number
  rebuildCount: number
  /** The last optimization decision, or null when none was evaluated. */
  lastDecision: NativeOptimizationDecision | null
  /** The most recent explicit construction failure, reported truthfully. */
  lastConstructionFailure: string
  handoffs: NativeHandoffEntry[]
  /** NOW information currently being assembled; empty when nothing is running. */
  now: NativeNowRequest[]
  /** The current operation refusal or error reason; empty when none is current. */
  lastError: string
}

const isString = (value: unknown): value is string => typeof value === "string"

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const isContextSummary = (value: unknown): value is NativeContextSummary =>
{
  if (!value || typeof value !== "object") return false
  const summary = value as Partial<NativeContextSummary>
  return isString(summary.sessionId) && isFiniteNumber(summary.revision) && isString(summary.kind)
    && isFiniteNumber(summary.consumedEstimatedTokens) && typeof summary.tokenEstimated === "boolean"
    && isFiniteNumber(summary.remainingHeadroom) && isFiniteNumber(summary.itemCount)
    && isFiniteNumber(summary.excludedCount) && Array.isArray(summary.excludedCategories)
    && summary.excludedCategories.every(isString)
}

const isOptimizationDecision = (value: unknown): value is NativeOptimizationDecision =>
{
  if (!value || typeof value !== "object") return false
  const decision = value as Partial<NativeOptimizationDecision>
  return typeof decision.promote === "boolean" && isString(decision.reasoning)
    && Array.isArray(decision.factors)
    && decision.factors.every((factor) =>
      !!factor && typeof factor === "object" && isString((factor as { name?: unknown }).name)
      && isString((factor as { value?: unknown }).value)
      && typeof (factor as { measured?: unknown }).measured === "boolean")
}

const isHandoffEntry = (value: unknown): value is NativeHandoffEntry =>
{
  if (!value || typeof value !== "object") return false
  const entry = value as Partial<NativeHandoffEntry>
  return isString(entry.id) && isString(entry.status) && isString(entry.provider)
    && isString(entry.model) && isFiniteNumber(entry.reportChars)
    && isString(entry.createdAt) && isString(entry.activatedAt)
}

const isNowRequest = (value: unknown): value is NativeNowRequest =>
{
  if (!value || typeof value !== "object") return false
  const request = value as Partial<NativeNowRequest>
  return isString(request.requestId) && isString(request.provider) && isString(request.model)
    && isFiniteNumber(request.thinkingChars) && isFiniteNumber(request.contentChars)
    && Array.isArray(request.toolCalls)
    && request.toolCalls.every((call) =>
      !!call && typeof call === "object" && isString((call as { functionName?: unknown }).functionName)
      && typeof (call as { complete?: unknown }).complete === "boolean")
    && typeof request.prefillReported === "boolean" && isFiniteNumber(request.prefillProcessed)
    && isFiniteNumber(request.prefillCache) && typeof request.terminal === "boolean"
    && isString(request.outcome)
}

/** Validation of the whole operator session view before it reaches React rendering. */
export const isNativeSessionContextView = (value: unknown): value is NativeSessionContextView =>
{
  if (!value || typeof value !== "object") return false
  const view = value as Partial<NativeSessionContextView>

  if (typeof view.connected !== "boolean") return false
  if (!isString(view.sessionId)) return false
  if (typeof view.sessionFound !== "boolean") return false
  if (!isString(view.sessionTitle)) return false
  if (!isFiniteNumber(view.recordCount) || !isFiniteNumber(view.executionCount)
    || !isFiniteNumber(view.todoCount)) return false
  if (view.active !== null && !isContextSummary(view.active)) return false
  if (view.candidate !== null && !isContextSummary(view.candidate)) return false
  if (typeof view.candidateStale !== "boolean") return false
  if (!isFiniteNumber(view.promotionCount) || !isFiniteNumber(view.rebuildCount)) return false
  if (view.lastDecision !== null && !isOptimizationDecision(view.lastDecision)) return false
  if (!isString(view.lastConstructionFailure)) return false
  if (!Array.isArray(view.handoffs) || !view.handoffs.every(isHandoffEntry)) return false
  if (!Array.isArray(view.now) || !view.now.every(isNowRequest)) return false

  return isString(view.lastError)
}