/**
 * The operator session and context management service.
 *
 * One interface over the native engine's session capability, using the
 * protocol connection this extension already owns: no second transport exists.
 * The service originates ordinary logical invocations of the session
 * operations (session.get, session.context, session.now, session.handoffs.list,
 * session.rebuild, session.promote, session.optimize, session.handoff.prepare
 * and session.handoff.activate) and assembles the presentation-independent
 * view from the settled results.
 *
 * The three distinct operations stay distinct here and are never conflated:
 * reconstruction rebuilds a working context, handoff preparation and
 * activation replace the inference-layer projection while retaining the
 * durable session, and session creation creates a new session. Information
 * for a session the operator did not select is not invented; errors stay
 * scoped and become the current reported reason.
 */

import type { NativeProtocolClient, InvocationSettlement } from "../../native-protocol"
import {
  type NativeContextSummary,
  type NativeHandoffEntry,
  type NativeNowRequest,
  type NativeOptimizationDecision,
  type NativeSessionContextView,
  isNativeSessionContextView
} from "../../common/native-session-context"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"

const asNumber = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback

const asString = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []

/** Rebuild controls the operator may supply; absent values stay absent. */
export interface NativeSessionRebuildOptions {
  budgetTokens?: number
  capacityTokens?: number
  reserveTokens?: number
  promote?: boolean
}

export interface NativeSessionOperationResult {
  accepted: boolean
  message: string
}

export class NativeSessionContextService {
  private client: NativeProtocolClient | null = null

  private sessionId = ""
  private sessionFound = false
  private sessionTitle = ""
  private recordCount = 0
  private executionCount = 0
  private todoCount = 0
  private active: NativeContextSummary | null = null
  private candidate: NativeContextSummary | null = null
  private candidateStale = false
  private promotionCount = 0
  private rebuildCount = 0
  private lastDecision: NativeOptimizationDecision | null = null
  private lastConstructionFailure = ""
  private handoffs: NativeHandoffEntry[] = []
  private now: NativeNowRequest[] = []
  private lastError = ""

  private readonly listeners = new Set<(view: NativeSessionContextView) => void>()

  /** Attach to the engine connection this extension already owns. */
  public attach(client: NativeProtocolClient): void {
    if (this.client === client) return

    this.detach()
    this.client = client
  }

  /** Release this service's reference. The connection itself belongs to the host. */
  public detach(): void {
    this.client = null
  }

  /** Select the session the operator inspects and refresh its view. */
  public selectSession(sessionId: string): NativeSessionOperationResult {
    const trimmed = sessionId.trim()

    if (trimmed.length === 0)
      return this.refuse("a session identity is required")

    this.sessionId = trimmed
    void this.refresh()

    return { accepted: true, message: "" }
  }

  /** Retrieve the committed session state, contexts, NOW and handoff history. */
  public refresh(): Promise<void> {
    const client = this.client

    if (client === null || !client.isConnected())
    {
      this.lastError = "the engine connection is not established"
      this.publish()
      return Promise.resolve()
    }

    if (this.sessionId.length === 0)
    {
      this.lastError = ""
      this.publish()
      return Promise.resolve()
    }

    return this.refreshSession(client)
  }

  private async refreshSession(client: NativeProtocolClient): Promise<void> {
    const sessionId = this.sessionId

    const [state, context, now, handoffs] = await Promise.all([
      client.invoke("session.get", { sessionId }),
      client.invoke("session.context", { sessionId }),
      client.invoke("session.now", { sessionId }),
      client.invoke("session.handoffs.list", { sessionId })
    ])

    // A response for a session this service did not select is not invented:
    // the selected identity is re-checked before any fact is applied.
    if (this.sessionId !== sessionId) return

    this.applyState(state)
    this.applyContext(context)
    this.applyNow(now)
    this.applyHandoffs(handoffs)

    this.publish()
  }

  private applyState(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result))
    {
      this.lastError = settlement.error?.message ?? "the session state could not be retrieved"
      return
    }

    this.sessionFound = settlement.result.found === true
    this.recordCount = asNumber(settlement.result.recordCount, 0)
    this.executionCount = asNumber(settlement.result.executionCount, 0)
    this.todoCount = asNumber(settlement.result.todoCount, 0)

    const session = settlement.result.session

    this.sessionTitle = isRecord(session) ? asString(session.title, "") : ""

    if (!this.sessionFound)
      this.lastError = `no session named ${this.sessionId} exists`
  }

  private applyContext(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result))
    {
      this.lastError = settlement.error?.message ?? "the context view could not be retrieved"
      return
    }

    this.active = this.summarize(settlement.result.active)
    this.candidate = this.summarize(settlement.result.candidate)
    this.candidateStale = settlement.result.candidateStale === true
    this.promotionCount = asNumber(settlement.result.promotionCount, 0)
    this.rebuildCount = asNumber(settlement.result.rebuildCount, 0)

    this.lastConstructionFailure = asString(settlement.result.lastConstructionFailure, "")

    const decision = settlement.result.lastDecision

    if (isRecord(decision))
    {
      this.lastDecision = {
        promote: decision.promote === true,
        reasoning: asString(decision.reasoning, ""),
        factors: Array.isArray(decision.factors)
          ? decision.factors.filter(isRecord).map((factor) => ({
            name: asString(factor.name, ""),
            value: asString(factor.value, ""),
            measured: factor.measured === true
          }))
          : []
      }
    }
  }

  private summarize(value: unknown): NativeContextSummary | null {
    if (!isRecord(value)) return null

    return {
      sessionId: asString(value.sessionId, ""),
      revision: asNumber(value.revision, 0),
      kind: asString(value.kind, ""),
      consumedEstimatedTokens: asNumber(value.consumedEstimatedTokens, 0),
      tokenEstimated: value.tokenEstimated === true,
      remainingHeadroom: asNumber(value.remainingHeadroom, 0),
      itemCount: asNumber(value.itemCount, 0),
      excludedCount: asNumber(value.excludedCount, 0),
      excludedCategories: asStringArray(value.excludedCategories)
    }
  }

  private applyNow(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result))
    {
      this.lastError = settlement.error?.message ?? "NOW information could not be retrieved"
      return
    }

    this.now = Array.isArray(settlement.result.requests)
      ? settlement.result.requests.filter(isRecord).map((request) => ({
        requestId: asString(request.requestId, ""),
        provider: asString(request.provider, ""),
        model: asString(request.model, ""),
        thinkingChars: asString(request.thinking, "").length,
        contentChars: asString(request.content, "").length,
        toolCalls: Array.isArray(request.toolCalls)
          ? request.toolCalls.filter(isRecord).map((call) => ({
            functionName: asString(call.functionName, ""),
            complete: call.complete === true
          }))
          : [],
        prefillReported: request.prefillReported === true,
        prefillProcessed: asNumber(request.prefillProcessed, 0),
        prefillCache: asNumber(request.prefillCache, 0),
        terminal: request.terminal === true,
        outcome: asString(request.outcome, "")
      }))
      : []
  }

  private applyHandoffs(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result))
    {
      this.lastError = settlement.error?.message ?? "the handoff history could not be retrieved"
      return
    }

    this.handoffs = Array.isArray(settlement.result.handoffs)
      ? settlement.result.handoffs.filter(isRecord).map((handoff) => ({
        id: asString(handoff.id, ""),
        status: asString(handoff.status, ""),
        provider: asString(handoff.provider, ""),
        model: asString(handoff.model, ""),
        reportChars: asNumber(handoff.reportChars, 0),
        createdAt: asString(handoff.createdAt, ""),
        activatedAt: asString(handoff.activatedAt, "")
      }))
      : []
  }

  /** Request reconstruction of the working context under the budget. */
  public rebuild(options: NativeSessionRebuildOptions): NativeSessionOperationResult {
    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    if (this.sessionId.length === 0)
      return this.refuse("a session identity is required")

    const requestArguments: Record<string, unknown> = { sessionId: this.sessionId }

    if (options.budgetTokens !== undefined) requestArguments.budgetTokens = options.budgetTokens
    if (options.capacityTokens !== undefined) requestArguments.capacityTokens = options.capacityTokens
    if (options.reserveTokens !== undefined) requestArguments.reserveTokens = options.reserveTokens
    if (options.promote !== undefined) requestArguments.promote = options.promote

    void client.invoke("session.rebuild", requestArguments).then((settlement) =>
    {
      this.lastError = settlement.succeeded ? "" : (settlement.error?.message ?? "reconstruction failed")
      void this.refresh()
    })

    return { accepted: true, message: "" }
  }

  /** Promote the candidate context at a safe inference request boundary. */
  public promote(): NativeSessionOperationResult {
    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    if (this.sessionId.length === 0)
      return this.refuse("a session identity is required")

    void client.invoke("session.promote", { sessionId: this.sessionId }).then((settlement) =>
    {
      if (settlement.succeeded && isRecord(settlement.result))
        this.lastError = settlement.result.promoted === true ? "" : asString(settlement.result.message, "")
      else
        this.lastError = settlement.error?.message ?? "promotion failed"

      void this.refresh()
    })

    return { accepted: true, message: "" }
  }

  /** Evaluate whether replacing the active context is economically advantageous. */
  public optimize(): NativeSessionOperationResult {
    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    if (this.sessionId.length === 0)
      return this.refuse("a session identity is required")

    void client.invoke("session.optimize", { sessionId: this.sessionId }).then((settlement) =>
    {
      this.lastError = settlement.succeeded ? "" : (settlement.error?.message ?? "evaluation failed")
      void this.refresh()
    })

    return { accepted: true, message: "" }
  }

  /** Prepare a session-preserving handoff from a supplied report or a requested one. */
  public prepareHandoff(report: string, requestReport: boolean, provider: string, model: string): NativeSessionOperationResult {
    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    if (this.sessionId.length === 0)
      return this.refuse("a session identity is required")

    if (!requestReport && report.trim().length === 0)
      return this.refuse("a report is required unless it is requested through inference")

    const requestArguments: Record<string, unknown> = {
      sessionId: this.sessionId,
      report: report.trim(),
      requestReport,
      provider: provider.trim(),
      model: model.trim()
    }

        void client.invoke("session.handoff.prepare", requestArguments).then((settlement) =>
    {
      this.lastError = settlement.succeeded ? "" : (settlement.error?.message ?? "handoff preparation failed")
      void this.refresh()
    })

    return { accepted: true, message: "" }
  }

  /** Activate a prepared handoff: the projection is replaced, the session is retained. */
  public activateHandoff(handoffId: string, options: NativeSessionRebuildOptions): NativeSessionOperationResult {
    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    if (this.sessionId.length === 0)
      return this.refuse("a session identity is required")

    const trimmed = handoffId.trim()

    if (trimmed.length === 0)
      return this.refuse("a handoff identity is required")

    const requestArguments: Record<string, unknown> = { sessionId: this.sessionId, handoffId: trimmed }

    if (options.budgetTokens !== undefined) requestArguments.budgetTokens = options.budgetTokens
    if (options.capacityTokens !== undefined) requestArguments.capacityTokens = options.capacityTokens
    if (options.reserveTokens !== undefined) requestArguments.reserveTokens = options.reserveTokens

    void client.invoke("session.handoff.activate", requestArguments).then((settlement) =>
    {
      this.lastError = settlement.succeeded ? "" : (settlement.error?.message ?? "handoff activation failed")
      void this.refresh()
    })

    return { accepted: true, message: "" }
  }

  private refuse(message: string): NativeSessionOperationResult {
    this.lastError = message
    this.publish()
    return { accepted: false, message }
  }

  public view(): NativeSessionContextView {
    return {
      connected: this.client?.isConnected() ?? false,
      sessionId: this.sessionId,
      sessionFound: this.sessionFound,
      sessionTitle: this.sessionTitle,
      recordCount: this.recordCount,
      executionCount: this.executionCount,
      todoCount: this.todoCount,
      active: this.active,
      candidate: this.candidate,
      candidateStale: this.candidateStale,
      promotionCount: this.promotionCount,
      rebuildCount: this.rebuildCount,
      lastDecision: this.lastDecision,
      lastConstructionFailure: this.lastConstructionFailure,
      handoffs: this.handoffs,
      now: this.now,
      lastError: this.lastError
    }
  }

  public subscribe(listener: (view: NativeSessionContextView) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(): void {
    const view = this.view()

    // The view is validated before it reaches any consumer: a malformed view
    // is reported, never rendered.
    if (!isNativeSessionContextView(view))
      return

    for (const listener of this.listeners) listener(view)
  }

  public dispose(): void {
    this.detach()
    this.listeners.clear()
    this.lastError = ""
  }
}