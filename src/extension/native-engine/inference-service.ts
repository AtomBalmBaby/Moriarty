/**
 * The operator inference test service.
 *
 * One test interface over the native engine's inference capability, using the
 * protocol connection this extension already owns: no second transport exists.
 * The service originates ordinary logical invocations of `inference.chat`,
 * consumes the engine's incremental stream information through the established
 * stream contract, and settles each request into a coherent view. Cancellation
 * is requested through the ordinary cancellation message; it does not assert
 * that cancellation succeeded.
 *
 * Request identity and errors stay scoped: every view field belongs to its own
 * request, a recovered error becomes history rather than current status, and
 * information for a request this service did not originate is not invented.
 * Tracked requests and history are bounded.
 */

import type { NativeProtocolClient, ProtocolFailure, StreamEvent } from "../../native-protocol"
import {
  type NativeInferenceHistoryEntry,
  type NativeInferenceRequestView,
  type NativeInferenceToolCall,
  type NativeInferenceView
} from "../../common/native-engine-inference"

export interface NativeInferenceSubmitOptions {
  prompt: string
  /** A configured provider entry id. Empty resolves the intent role. */
  provider?: string
  /** A model override. Empty uses the entry's configured model. */
  model?: string
  system?: string
  temperature?: number
  maxTokens?: number
  includeTools?: boolean
  /** The known context limit, for reported utilization. */
  contextTokens?: number
}

export interface NativeInferenceSubmission {
  accepted: boolean
  requestId: string
  message: string
}

/** Bounded history of terminal outcomes, newest first. */
const HISTORY_LIMIT = 16

/** Bounded number of tracked requests held for presentation. */
const TRACKED_LIMIT = 8

interface TrackedRequest {
  requestId: string
  submittedAtMs: number
  finishedAtMs: number
  terminal: boolean
  view: NativeInferenceRequestView
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object"

const asNumber = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback

const asString = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback

const emptyToolCall = (index: number): NativeInferenceToolCall => ({
  index,
  callId: "",
  functionName: "",
  operation: "",
  operationResolved: false,
  receiver: "",
  arguments: "",
  argumentsParsed: false,
  complete: false,
  problem: ""
})

export class NativeInferenceService {
  private client: NativeProtocolClient | null = null
  private streamHandler: ((event: StreamEvent) => void) | null = null

  private readonly active = new Map<string, TrackedRequest>()
  private readonly history: NativeInferenceHistoryEntry[] = []

  private lastSubmissionError = ""
  private readonly listeners = new Set<(view: NativeInferenceView) => void>()

  /**
   * Attach to the engine connection this extension already owns. No second
   * transport is created; the service consumes the ordinary stream events of
   * the established connection.
   */
  public attach(client: NativeProtocolClient): void {
    if (this.client === client) return

    this.detach()

    this.client = client
    this.streamHandler = (event: StreamEvent) => this.consume(event)
    client.on("stream", this.streamHandler)
  }

  /** Release this service's subscription. The connection itself belongs to the host. */
  public detach(): void {
    if (this.client !== null && this.streamHandler !== null)
      this.client.off("stream", this.streamHandler)

    this.streamHandler = null
    this.client = null
  }

  /**
   * Submit one test request through the ordinary invocation mechanism. The
   * correlation identity is exposed so streamed information and cancellation
   * correlate with the request that produced it.
   */
  public submit(options: NativeInferenceSubmitOptions): NativeInferenceSubmission {
    const prompt = typeof options.prompt === "string" ? options.prompt.trim() : ""

    if (prompt.length === 0)
      return this.refuse("a prompt is required")

    const client = this.client

    if (client === null || !client.isConnected())
      return this.refuse("the engine connection is not established")

    const requestArguments: Record<string, unknown> = { prompt }

    if (typeof options.provider === "string" && options.provider.length > 0) requestArguments.provider = options.provider
    if (typeof options.model === "string" && options.model.length > 0) requestArguments.model = options.model
    if (typeof options.system === "string" && options.system.length > 0) requestArguments.system = options.system
    if (typeof options.temperature === "number") requestArguments.temperature = options.temperature
    if (typeof options.maxTokens === "number") requestArguments.maxTokens = options.maxTokens
    if (typeof options.includeTools === "boolean") requestArguments.includeTools = options.includeTools
    if (typeof options.contextTokens === "number") requestArguments.contextTokens = options.contextTokens

    const { id, outcome } = client.invokeTracked("inference.chat", requestArguments)

    const submittedAtMs = Date.now()

    const tracked: TrackedRequest = {
      requestId: id,
      submittedAtMs,
      finishedAtMs: 0,
      terminal: false,
      view: {
        requestId: id,
        prompt,
        requestedProvider: typeof options.provider === "string" ? options.provider : "",
        requestedModel: typeof options.model === "string" ? options.model : "",
        provider: "",
        providerIdentity: "",
        driver: "",
        model: "",
        phase: "submitted",
        submittedAtMs,
        elapsedMs: 0,
        finishedAtMs: 0,
        thinking: "",
        response: "",
        toolCalls: [],
        usage: { reported: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        prefill: { reported: false, total: 0, cache: 0, processed: 0, timeMs: 0, contextLimitTokens: null },
        estimatedTokensPerSecond: null,
        finishReason: "",
        malformedChunkCount: 0,
        succeeded: false,
        errorMessage: "",
        executed: false
      }
    }

    this.releaseSettled()
    this.active.set(id, tracked)

    // A new submission supersedes a previous refusal: it is no longer current.
    this.lastSubmissionError = ""

    void outcome.then((settlement) => this.settleFromResponse(id, settlement))

    this.publish()

    return { accepted: true, requestId: id, message: "" }
  }

  /**
   * Request cancellation of one tracked request. It requests cancellation; it
   * does not assert that cancellation succeeded. The engine reports what
   * actually happened.
   */
  public cancel(requestId: string): boolean {
    const tracked = this.active.get(requestId)
    const client = this.client

    if (tracked === undefined || tracked.terminal || client === null)
      return false

    const failure = client.cancel(requestId)

    if (failure !== null)
    {
      this.lastSubmissionError = failure.message
      this.publish()
      return false
    }

    return true
  }

  private refuse(message: string): NativeInferenceSubmission {
    this.lastSubmissionError = message
    this.publish()
    return { accepted: false, requestId: "", message }
  }

  /** Bounded tracking: settled requests are released once capacity is reached; their outcomes remain in history. */
  private releaseSettled(): void {
    for (const id of [...this.active.keys()])
    {
      if (this.active.size < TRACKED_LIMIT) return
      if (this.active.get(id)?.terminal === true) this.active.delete(id)
    }
  }

  private consume(event: StreamEvent): void {
    if (event.topic !== "inference") return

    const content = event.content
    if (!isRecord(content)) return
    if (content.type !== "inference") return

    const requestId = asString(content.requestId, "")
    if (requestId.length === 0) return

    const tracked = this.active.get(requestId)

    // Information for a request this service did not originate is not invented.
    if (tracked === undefined || tracked.terminal) return

    if (event.phase === "begin")
    {
      tracked.view.provider = asString(content.provider, "")
      tracked.view.providerIdentity = asString(content.providerIdentity, "")
      tracked.view.driver = asString(content.driver, "")
      tracked.view.model = asString(content.model, "")

      if (typeof content.contextLimitTokens === "number")
        tracked.view.prefill.contextLimitTokens = content.contextLimitTokens

      tracked.view.phase = "streaming"
      this.publish()
      return
    }

    if (event.phase === "chunk")
    {
      this.consumeChunk(tracked, content)
      return
    }

    // A terminal stream phase carries the outcome the correlated response
    // carries; the response path owns the final settlement. Nothing is
    // asserted here that the correlated response has not confirmed.
  }

  private consumeChunk(tracked: TrackedRequest, record: Record<string, unknown>): void {
    const kind = asString(record.kind, "")

    switch (kind)
    {
      case "thinking": {
        if (typeof record.text === "string") tracked.view.thinking += record.text
        break
      }

      case "content": {
        if (typeof record.text === "string") tracked.view.response += record.text
        break
      }

      case "tool-start": {
        const index = asNumber(record.callIndex, 0)
        const call = this.toolCallAt(tracked, index)
        call.callId = asString(record.callId, call.callId)
        call.functionName = asString(record.functionName, call.functionName)
        break
      }

      case "tool-complete": {
        if (!isRecord(record.call)) break

        const value = record.call
        const index = asNumber(value.index, 0)
        const call = this.toolCallAt(tracked, index)

        call.callId = asString(value.callId, call.callId)
        call.functionName = asString(value.functionName, call.functionName)
        call.operation = asString(value.operation, call.operation)
        call.operationResolved = value.operationResolved === true
        call.receiver = asString(value.receiver, call.receiver)
        call.arguments = asString(value.arguments, call.arguments)
        call.argumentsParsed = value.argumentsParsed === true
        call.complete = value.complete === true
        call.problem = asString(value.problem, "")
        break
      }

      case "usage": {
        tracked.view.usage = {
          reported: record.reported === true,
          promptTokens: asNumber(record.promptTokens, 0),
          completionTokens: asNumber(record.completionTokens, 0),
          totalTokens: asNumber(record.totalTokens, 0)
        }
        break
      }

      case "prefill": {
        const contextLimit = typeof record.contextLimitTokens === "number"
          ? record.contextLimitTokens
          : tracked.view.prefill.contextLimitTokens

        tracked.view.prefill = {
          reported: record.reported === true,
          total: asNumber(record.total, 0),
          cache: asNumber(record.cache, 0),
          processed: asNumber(record.processed, 0),
          timeMs: asNumber(record.timeMs, 0),
          contextLimitTokens: contextLimit
        }
        break
      }

      case "finish": {
        tracked.view.finishReason = asString(record.reason, "")
        break
      }

      default: {
        // "submitted" and any unknown kind carry no presentation state here.
        break
      }
    }

    this.publish()
  }

  private toolCallAt(tracked: TrackedRequest, index: number): NativeInferenceToolCall {
    const existing = tracked.view.toolCalls.find((call) => call.index === index)
    if (existing !== undefined) return existing

    const call = emptyToolCall(index)
    tracked.view.toolCalls.push(call)
    return call
  }

  private settleFromResponse(requestId: string, settlement: { succeeded: boolean; result: unknown; error?: ProtocolFailure }): void {
    const tracked = this.active.get(requestId)
    if (tracked === undefined || tracked.terminal) return

    if (settlement.succeeded)
    {
      this.finalize(tracked, true, settlement.result, null, false)
      return
    }

    const cancelled = settlement.error?.code === "CANCELLED"
    this.finalize(tracked, false, null, settlement.error ?? null, cancelled)
  }

  private finalize(tracked: TrackedRequest, succeeded: boolean, result: unknown, error: ProtocolFailure | null, cancelled: boolean): void {
    if (tracked.terminal) return

    tracked.terminal = true
    tracked.finishedAtMs = Date.now()

    const view = tracked.view

    // The coherent completed result replaces the streamed approximation: the
    // accumulated response, thinking, tool calls and counters are the ones the
    // provider actually completed.
    if (succeeded && isRecord(result))
    {
      if (typeof result.text === "string") view.response = result.text
      if (typeof result.thinking === "string") view.thinking = result.thinking
      if (typeof result.finishReason === "string") view.finishReason = result.finishReason
      if (typeof result.malformedChunkCount === "number") view.malformedChunkCount = result.malformedChunkCount

      if (Array.isArray(result.toolCalls))
      {
        view.toolCalls = result.toolCalls.filter(isRecord).map((entry) => ({
          index: asNumber(entry.index, 0),
          callId: asString(entry.callId, ""),
          functionName: asString(entry.functionName, ""),
          operation: asString(entry.operation, ""),
          operationResolved: entry.operationResolved === true,
          receiver: asString(entry.receiver, ""),
          arguments: asString(entry.arguments, ""),
          argumentsParsed: entry.argumentsParsed === true,
          complete: entry.complete === true,
          problem: asString(entry.problem, "")
        }))
      }

      if (isRecord(result.usage))
      {
        view.usage = {
          reported: result.usage.reported === true,
          promptTokens: asNumber(result.usage.promptTokens, 0),
          completionTokens: asNumber(result.usage.completionTokens, 0),
          totalTokens: asNumber(result.usage.totalTokens, 0)
        }
      }

      if (isRecord(result.progress))
      {
        view.prefill = {
          reported: result.progress.reported === true,
          total: asNumber(result.progress.total, 0),
          cache: asNumber(result.progress.cache, 0),
          processed: asNumber(result.progress.processed, 0),
          timeMs: asNumber(result.progress.timeMs, 0),
          contextLimitTokens: view.prefill.contextLimitTokens
        }
      }
    }

    view.succeeded = succeeded
    view.elapsedMs = tracked.finishedAtMs - tracked.submittedAtMs
    // Model-generated tool calls are never executed by this interface.
    view.executed = false

    if (cancelled)
    {
      view.phase = "cancelled"
      view.errorMessage = asString(error?.message, "the request was cancelled")
    }
    else if (succeeded)
    {
      view.phase = "settled"
      view.errorMessage = ""
    }
    else
    {
      view.phase = "failed"
      view.errorMessage = asString(error?.message, "the request failed")
    }

    // Throughput is an estimate derived only from reported counters; absence
    // stays absent rather than becoming zero.
    if (view.usage.reported && view.usage.completionTokens > 0 && view.elapsedMs > 0)
      view.estimatedTokensPerSecond = (view.usage.completionTokens * 1000) / view.elapsedMs

    this.history.unshift({
      requestId: tracked.requestId,
      succeeded,
      cancelled,
      errorMessage: view.errorMessage,
      elapsedMs: view.elapsedMs,
      finishedAtMs: tracked.finishedAtMs
    })

    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT

    this.publish()
  }

  public view(): NativeInferenceView {
    const tracked = [...this.active.values()]
    const latest = tracked.length > 0 ? tracked[tracked.length - 1] : null

    const active = latest === null ? null : {
      ...latest.view,
      elapsedMs: latest.terminal
        ? latest.view.elapsedMs
        : Date.now() - latest.submittedAtMs
    }

    return {
      connected: this.client?.isConnected() ?? false,
      active,
      // The active request is current status; its terminal outcome is not duplicated in history.
      history: this.history.filter((entry) => entry.requestId !== (latest?.requestId ?? "")),
      providers: [],
      lastSubmissionError: this.lastSubmissionError
    }
  }

  public subscribe(listener: (view: NativeInferenceView) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(): void {
    const view = this.view()
    for (const listener of this.listeners) listener(view)
  }

  public dispose(): void {
    this.detach()
    this.active.clear()
    this.history.length = 0
    this.lastSubmissionError = ""
    this.listeners.clear()
  }
}