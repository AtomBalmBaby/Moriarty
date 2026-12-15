import { randomUUID } from "node:crypto"

import { ASSISTANT, EVENT_NAME } from "../../common/constants"
import { formatCount, logger } from "../../common/logger"
import { ChatCompletionMessage, ReplyChangesView, ReplyMeta, MoriartyProvider } from "../../common/types"
import { diagnosticEvent } from "../diagnostics"
import { GenerationRun, GenerationTracker, StopInitiator } from "../generations"
import {
  ChatRequest,
  InferenceClient,
  inferenceProgressSignature,
  InferenceProgressSnapshot,
  InferenceProgressTracker,
  isCancelled
} from "../inference"
import { strataPrefixForRequest } from "../inference/adapters/fluency"
import { InferenceError } from "../inference/errors"
import {
  cancelInferenceOperation,
  createInferenceTrace,
  finishInferenceOperation,
  inferenceEvent,
  InferenceTraceContext
} from "../inference/trace"
import { ExtensionBridge } from "../messaging/bridge"
import { describeProviderError, describeProviderErrorPlain, isAbortError } from "../providers/errors"
import { redactEvidence } from "../todos/evidence"
import { uiFrameworkPipeline } from "../ui-framework/pipeline-hub"

import {
  CooperativeReasoningInterrupt,
  CooperativeReasoningMonitor,
  DEFAULT_REASONING_INTERRUPTION_CONFIG,
  ReasoningInterruptionConfig,
  ReasoningInterruptionMetrics
} from "./reasoning-interruption"

/** Characters of new reply content between explicit recovery checkpoints. */
const RECOVERY_CHECKPOINT_CHARS = 8 * 1024
/** Message content is a string, or text parts alongside images. */
const contentText = (content: ChatCompletionMessage["content"]): string => 
{
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) =>
      part.type === "text" ? part.text : `[${part.type}]`
    )
    .join("\n")
}

const contentLength = (content: ChatCompletionMessage["content"]) =>
  contentText(content).length

/** Build only the synthetic continuation created by experimental reasoning interruption. */
export const buildReasoningInterruptionContinuationRequest = (
  request: ChatRequest,
  provider: MoriartyProvider,
  reasoning: string,
  prompt: string
): ChatRequest => 
{
  const strataPrefix = request.strataPrefix ?? strataPrefixForRequest(provider, request.messages)
  return {
    ...request,
    ...(strataPrefix ? { strataPrefix } : {}),
    messages: [
      ...request.messages,
      {
        role: ASSISTANT,
        content: "",
        reasoning,
        reasoning_content: reasoning
      },
      { role: "user", content: prompt }
    ]
  }
}

/** What a feature adds to a reply as it ends. */
export interface ReplyExtras {
  /** What the reply's tools were asked and returned, kept with it for the next turn; never shown. */
  toolNotes?(): string | undefined
  /** The messages the reply's tool steps exchanged, kept with it so a Continue sends them back; never shown. */
toolTranscript?(): ChatCompletionMessage[] | undefined
  /** More about how the reply came about, read once it has ended. */
  meta?(): Partial<ReplyMeta>
  /** True when the reply is worth keeping with no text: its tools ran, and their steps are its record. */
  keepEmpty?(): boolean
  /**
   * Asked as the reply starts. When true, the reply's answer text is not shown until `releaseHeld`, so the host can
   * check it against its evidence first. The reasoning still streams.
   */
  hold?(): boolean
  /** Waited for once the reply has ended, before it is kept: work that reads the workspace as the reply left it. */
  settle?(): Promise<void>
  /** The files the reply changed, kept with it (read after `settle`). */
  changes?(): ReplyChangesView | undefined
  /** Told when the reply ended in a failure, not a stop; what arrived is still kept. */
  onFailure?(error: unknown): void
  /** Live cooperative reasoning interruption settings. */
  reasoningInterruption?(): ReasoningInterruptionConfig
  /** The tool loop already owns interruption dispatch, so a direct stream must not dispatch twice. */
  reasoningInterruptionHandled?(): boolean
  /** Experiment metrics from an interruption dispatch or continuation settlement. */
  onReasoningInterruption?(metrics: ReasoningInterruptionMetrics): void
  /** Live provider-independent inference progress for the chat status UI. */
  onProgress?(progress: InferenceProgressSnapshot): void
}

/**
 * One chat request from start to finish: a run on the generation tracker
 * (which owns the spinner and the stop keybinding), streaming partial text to
 * the webview, and turning a failure into a message the user can act on.
 *
 * `prefix` is text shown (and saved) ahead of the model's reply, e.g. a part
 * heading in a multi-part review.
 */
export class ChatGeneration 
{
  private _run?: GenerationRun
  /** The reply text streamed so far in the request now running; cleared when it ends. */
  private _streaming = ""
  private _cancelled = false
  private _cancellationReason?: StopInitiator
  private _trace?: InferenceTraceContext
  /** Runs stopped because the user left their conversation: what they wrote is not kept. */
  private readonly _discarded = new WeakSet<GenerationRun>()
  /** The last reply, held back by `ReplyExtras.hold`, until it is released. */
  private _held?: { content: string; meta: ReplyMeta; toolNotes?: string; toolTranscript?: ChatCompletionMessage[]; changes?: ReplyChangesView }
  private readonly _stopSubscription: { dispose(): void }

  constructor(
    private readonly _bridge: ExtensionBridge,
    private readonly _generations: GenerationTracker
  ) 
{
    // The stop command reaches every chat, the panel's as well as the
    // sidebar's, and between the parts of a review as well as during one.
    this._stopSubscription = _generations.onDidStop((initiator) => this.abort(initiator))
  }

  public dispose() 
{
    this._stopSubscription.dispose()
  }

  /** True once the user has stopped generation, until the next operation starts. */
  public get cancelled() 
{
    return this._cancelled
  }

  /** Who stopped the operation, if anyone did. */
  public get cancellationReason(): StopInitiator | undefined 
{
    return this._cancellationReason
  }

  public reset() 
{
    this._cancelled = false
    this._cancellationReason = undefined
  }

  /**
   * Stop the request in flight. The operation that owns the requests reports
   * its own terminal state to the webview, so this does not end it.
   */
  public abort(initiator: StopInitiator = "user") 
{
    this._cancelled = true
    this._cancellationReason ??= initiator
    if (this._trace) 
{
      cancelInferenceOperation(this._trace, initiator, "generation-stopped")
    }
    this._run?.abort(new DOMException(
      `Moriarty ${initiator === "user" ? "user stop" : "host cancellation"}`,
      "AbortError"
    ))
  }

  /** Whether a reply is being written now. */
  public get running(): boolean 
{
    return !!this._run
  }

  /** The reply text streamed so far in the request now running; empty when none is running. */
  public get streaming(): string
  {
    return this._streaming
  }

  /**
   * Stop the reply being written and keep none of it: the user started
   * another conversation or opened an old one, and the reply belongs to
   * neither.
   */
  public discard() 
{
    if (this._run) this._discarded.add(this._run)
    this.abort()
  }

  /**
   * Run one request against a resolved provider and show the reply as it
   * streams. Whether the provider streams or answers whole is its business.
   */
  public async generate(
    inference: InferenceClient,
    request: ChatRequest,
    provider: MoriartyProvider,
    prefix = "",
    extras: ReplyExtras = {},
    existingMonitor?: CooperativeReasoningMonitor
  ): Promise<string> 
{
    if (this._cancelled) return ""
    const run = this._generations.start("chat")
    this._run = run
    const endpoint = provider.apiHostname
      ? `${provider.apiProtocol ?? "http"}://${provider.apiHostname}${provider.apiPort ? `:${provider.apiPort}` : ""}${provider.apiPath ?? ""}`
      : "sdk-managed"
    const trace = createInferenceTrace({ operationKind: "chat", provider: provider.provider, endpoint })
    this._trace = trace
    const progressTracker = new InferenceProgressTracker({
      requestId: trace.requestId,
      providerId: provider.provider,
      modelId: provider.modelName
    }, Date.now)
    let lastProgressSignature: string | undefined
    const emitProgress = () => 
{
      const snapshot = progressTracker.snapshot()
      const signature = inferenceProgressSignature(snapshot)
      if (signature === lastProgressSignature) return
      lastProgressSignature = signature
      extras.onProgress?.(snapshot)
      uiFrameworkPipeline.publish({
        source: "live",
        category: "inference.progress",
        role: "fragment",
        lifecycle: "updated",
        operationId: trace.operationId,
        requestId: trace.requestId,
        title: "Inference progress",
        payload: snapshot
      })
    }
    progressTracker.setPhase("connecting")
    emitProgress()
    let operationState: "completed" | "cancelled" | "failed" = "completed"
    let terminalReason: string | undefined
    inferenceEvent("operation.started", {
      operation_id: trace.operationId,
      provider: provider.provider,
      endpoint,
      model: provider.modelName,
      kind: "chat"
    })
    uiFrameworkPipeline.publish({
      source: "live",
      category: "inference.request",
      role: "lifecycle",
      lifecycle: "created",
      operationId: trace.operationId,
      requestId: trace.requestId,
      title: "Inference request",
      description: `${provider.provider}/${provider.modelName}`,
      payload: {
        provider: provider.provider,
        model: provider.modelName,
        endpoint,
        messageCount: request.messages.length,
        toolCount: request.tools?.length ?? 0
      }
    })
    diagnosticEvent("agent", "agent.provider.request.started", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      provider: provider.provider,
      model: provider.modelName
    }, { messageCount: request.messages.length, toolCount: request.tools?.length ?? 0 })
    let text = prefix
    // Round ids are unique per request, so a continuation never reuses an earlier round.
    const reasoningRun = randomUUID()
    let streamChunks = 0
    let streamedContentChars = 0
    let reasoningChars = 0
    let reasoningPending = ""
    let reasoningPendingRound = ""
    let lastReasoningEmitAt = 0
    let lastCompletionEmitAt = 0
    let finishReason: string | undefined
    const elapsed = this.logRequest(request.messages, provider)
    const started = Date.now()
    const holding = extras.hold?.() ?? false
    const meta: ReplyMeta = { model: provider.modelName, provider: provider.label }
    const interruptionEnabled = !extras.reasoningInterruptionHandled?.()
    const interruptionMonitor = interruptionEnabled
      ? existingMonitor ?? new CooperativeReasoningMonitor(
          extras.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG,
          Date.now
        )
      : undefined
    let interrupted = false
    let interruptedReasoning = ""
    const finish = (): ReplyMeta => ({
      ...meta,
      ...extras.meta?.(),
      durationMs: Date.now() - started,
      // Stopped by the user; a failure ends the run too, but is not a stop.
      ...(this._cancelled ? { stopped: true } : {}),
      ...(operationState === "completed"
        ? {}
        : { ended: { outcome: operationState, ...(terminalReason ? { reason: terminalReason.slice(0, 300) } : {}) } })
    })
    const emitReasoning = (force = false) => 
{
      if (!reasoningPending) return
      const now = Date.now()
      if (!force && now - lastReasoningEmitAt < 50) return
      lastReasoningEmitAt = now
      this._bridge.emit(EVENT_NAME.moriartyOnReasoning, {
        round: reasoningPendingRound || `${reasoningRun}:0`,
        text: reasoningPending,
        operationId: trace.operationId,
        streamSemantics: "delta"
      })
      uiFrameworkPipeline.publish({
        source: "live",
        category: "inference.reasoning",
        role: "fragment",
        lifecycle: "updated",
        operationId: trace.operationId,
        requestId: trace.requestId,
        title: "Reasoning",
        description: reasoningPendingRound || `${reasoningRun}:0`,
        payload: { round: reasoningPendingRound || `${reasoningRun}:0`, text: reasoningPending, streamSemantics: "delta" }
      })
      reasoningPending = ""
    }
    // Characters of `text` already carried by the last completion event. Each
    // event states what its content is, so nothing downstream infers it.
    let completionEmittedChars = 0
    let lastCheckpointChars = 0
    const emitCompletion = (force = false) => 
{
      if (holding) return
      const now = Date.now()
      if (!force && now - lastCompletionEmitAt < 50) return
      const delta = text.slice(completionEmittedChars)
      // Nothing new and nothing forced: there is nothing to state.
      if (!force && !delta) return
      lastCompletionEmitAt = now
      completionEmittedChars = text.length
      // Recovery checkpoints: an explicit, bounded anchor every 8 KiB of new
      // content, so a stream cut short by a crash can still be rebuilt from
      // the journal. The closing event anchors it exactly. Between them only
      // deltas are stated — never a whole accumulated reply per fragment.
      const checkpoint = force || text.length - lastCheckpointChars >= RECOVERY_CHECKPOINT_CHARS
      if (checkpoint) lastCheckpointChars = text.length
      const content = checkpoint ? text : delta
      const semantics = checkpoint ? "snapshot" : "delta"
      this._bridge.emit(EVENT_NAME.moriartyOnCompletion, {
        content: content || " ",
        role: ASSISTANT,
        operationId: trace.operationId,
        streamSemantics: semantics
      })
      uiFrameworkPipeline.publish({
        source: "live",
        category: "inference.response",
        role: "fragment",
        lifecycle: "updated",
        operationId: trace.operationId,
        requestId: trace.requestId,
        title: "Response",
        payload: { content: content || " ", role: ASSISTANT, streamSemantics: semantics }
      })
    }

    try 
{
      const chunks = inference.chat(request, {
        signal: run.signal,
        trace,
        onBackend: (name) => 
{
          meta.provider = name
        },
        onShield: (report) => 
{
          meta.withheld = report
        }
      })
      try 
{
        for await (const chunk of chunks) 
{
          streamChunks++
          streamedContentChars += chunk.content.length
          reasoningChars += chunk.reasoning?.length ?? 0
          interruptionMonitor?.updateConfig(
            extras.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG
          )
          if (chunk.promptProgress) 
{
            progressTracker.applyPromptProgress(chunk.promptProgress)
            interruptionMonitor?.recordPrefill(
              chunk.promptProgress.processed,
              chunk.promptProgress.total,
              chunk.promptProgress.cache,
              chunk.promptProgress.timeMs
            )
            emitProgress()
          }
          if (chunk.usage?.promptTokens) 
{
            interruptionMonitor?.recordPromptUsage(chunk.usage.promptTokens)
            progressTracker.recordUsage(chunk.usage.completionTokens)
          }
          if (chunk.toolCallPreparations?.length) 
{
            interruptionMonitor?.protectToolOrResponse()
            progressTracker.recordToolCall(
              chunk.toolCallPreparations[0]?.name,
              undefined,
              chunk.toolCallPreparations.map((call) => call.name).filter((name): name is string => !!name),
              chunk.toolCallPreparations
            )
          }
          if (chunk.toolCalls?.length) 
{
            interruptionMonitor?.protectToolOrResponse()
            progressTracker.recordToolCall(
              chunk.toolCalls[0]?.name,
              undefined,
              chunk.toolCalls.map((call) => call.name).filter((name): name is string => !!name)
            )
          }
 else if (chunk.content) 
{
            interruptionMonitor?.recordContinuationContent(chunk.content)
            interruptionMonitor?.protectToolOrResponse()
            progressTracker.fallbackActivity("response")
          }
          if (chunk.reasoning) 
{
            interruptionMonitor?.recordContinuationReasoning(chunk.reasoning)
            if (!chunk.toolCalls?.length) progressTracker.fallbackActivity("reasoning")
            reasoningPending += redactEvidence(chunk.reasoning)
            reasoningPendingRound = `${reasoningRun}:${chunk.reasoningStep ?? 0}`
            emitReasoning()
            const interruption = interruptionMonitor?.observeReasoning(chunk.reasoning)
            if (interruption?.kind === "dispatch") 
{
              interrupted = true
              interruptedReasoning = interruptedReasoning + chunk.reasoning
              extras.onReasoningInterruption?.(interruption.metrics)
              run.abort(new CooperativeReasoningInterrupt())
              break
            }
            interruptedReasoning += chunk.reasoning
          }
          emitProgress()
          if (chunk.finishReason) finishReason = chunk.finishReason
          if (chunk.usage?.completionTokens) 
{
            meta.completionTokens = chunk.usage.completionTokens
          }
          if (chunk.usage?.promptTokens) 
{
            meta.promptTokens = chunk.usage.promptTokens
          }
          text += chunk.content
          this._streaming = text
          emitCompletion()
        }
      }
 catch (error) 
{
        // Stopping is not a failure: what arrived is the reply.
        progressTracker.cancel()
        emitProgress()
        if (!isCancelled(error)) throw error
      }
      emitReasoning(true)
      emitCompletion(true)

      if (interrupted && interruptionMonitor) 
{
        const config = extras.reasoningInterruption?.() ?? DEFAULT_REASONING_INTERRUPTION_CONFIG
        if (config.uninterruptedSeconds > 0 && interruptedReasoning.trim()) 
{
          interruptionMonitor.beginContinuation()
          const continuationRequest = buildReasoningInterruptionContinuationRequest(
            request,
            provider,
            interruptedReasoning.trim(),
            config.prompt
          )
          return await this.generate(inference, continuationRequest, provider, prefix, extras, interruptionMonitor)
        }
      }

      const reply = text.trim()
      diagnosticEvent("agent", "agent.provider.completed", {
        operationId: trace.operationId,
        requestId: trace.requestId,
        provider: provider.provider,
        model: provider.modelName
      }, {
        finishReason,
        streamChunks,
        visibleTextLength: reply.length,
        reasoningChars,
        stopped: run.signal.aborted
      })
      logger.debug(
        `Chat ← ${elapsed()} · ${formatCount(reply.length)} chars` +
          (run.signal.aborted ? " · stopped by the user" : "")
      )
      logger.block("Chat reply", reply)
      if (!run.signal.aborted && !text.slice(prefix.length).trim() && !extras.keepEmpty?.()) 
{
        const streamState = streamChunks === 0
          ? "the provider emitted no response chunks"
          : streamedContentChars === 0
            ? "the stream contained no visible text"
            : "Moriarty received content but no usable text or completed tool call remained after response parsing"
        const reasoning = reasoningChars ? `; ${reasoningChars} reasoning characters were received without visible content` : ""
        throw new InferenceError("inference-failure", `The provider completed without usable chat content or a completed tool call (${streamState}; finish reason: ${finishReason ?? "not provided"}${reasoning}). Check the model/server response and tool-call support, then retry.`, { reason: "malformed-response", source: "inference-engine" })
      }
      await extras.settle?.()
      // A discarded reply is nobody's: not shown, and not part of the conversation.
      if (this._discarded.has(run)) return ""
      if (reply || extras.keepEmpty?.()) this.present(holding, reply, finish(), extras.toolNotes?.(), extras.changes?.(), extras.toolTranscript?.())
      progressTracker.complete()
      emitProgress()
      diagnosticEvent("agent", "agent.final_answer.persisted", {
        operationId: trace.operationId,
        requestId: trace.requestId,
        provider: provider.provider,
        model: provider.modelName
      }, {
        hasVisibleText: !!reply,
        held: holding,
        finishReason,
        terminalReason: operationState
      })
      return reply
    }
 catch (error) 
{
      operationState = run.signal.aborted ? "cancelled" : "failed"
      terminalReason = error instanceof Error ? error.message : String(error)
      run.finish()
      // Keep whatever streamed before the failure; it is still useful.
      // A bare heading is not.
      const partial = text.trim() === prefix.trim() ? "" : text.trim()
      if (this._discarded.has(run)) return ""
      await extras.settle?.().catch(() => undefined)
      if (partial || extras.keepEmpty?.()) this.present(holding, partial, finish(), extras.toolNotes?.(), extras.changes?.(), extras.toolTranscript?.())
      if (!run.signal.aborted) extras.onFailure?.(error)
      if (run.signal.aborted) progressTracker.cancel()
      else progressTracker.providerError(describeProviderErrorPlain(error, provider))
      emitProgress()
      this.report(error, provider, finish())
      return partial
    }
 finally 
{
      run.finish()
      uiFrameworkPipeline.publish({
        source: "live",
        category: "inference.request",
        role: "lifecycle",
        lifecycle: run.signal.aborted
          ? "cancelled"
          : operationState === "failed"
            ? "failed"
            : "completed",
        operationId: trace.operationId,
        requestId: trace.requestId,
        title: "Inference request",
        description: run.signal.aborted
          ? "Inference cancelled"
          : operationState === "failed"
            ? "Inference failed"
            : "Inference completed",
        payload: {
          finishReason,
          durationMs: Date.now() - started,
          visibleTextLength: text.length,
          reasoningChars
        }
      })
      diagnosticEvent("agent", "agent.execution.terminal", {
        operationId: trace.operationId,
        requestId: trace.requestId,
        provider: provider.provider,
        model: provider.modelName
      }, {
        terminalReason: run.signal.aborted ? "cancelled" : operationState,
        visibleFinalAnswerProduced: !!text.trim(),
        responseClassification: text.trim()
          ? "visible-text"
          : reasoningChars > 0
            ? "reasoning-only"
            : "empty",
        finishReason,
        durationMs: Date.now() - started
      })
      finishInferenceOperation(trace, operationState, {
        duration_ms: Date.now() - started,
        provider: provider.provider,
        model: provider.modelName
      })
      if (this._trace === trace) this._trace = undefined
      if (this._run === run) this._run = undefined
      this._streaming = ""
    }
  }

  /** Shows the reply now, or keeps it back until the host releases it. */
  private present(holding: boolean, content: string, meta: ReplyMeta, toolNotes?: string, changes?: ReplyChangesView, toolTranscript?: ChatCompletionMessage[]) 
{
    if (!holding) 
{
      this.addMessage(content, meta, toolNotes, changes, toolTranscript)
      return
    }
    this._held = { content, meta, toolNotes, toolTranscript, changes }
  }

  /**
   * Shows the reply the last generation held back. When it was not verified, it is shown marked as such, so the
   * reader sees what the model said without mistaking it for a checked answer.
   */
  public releaseHeld(unverified?: NonNullable<ReplyMeta["unverified"]>) 
{
    const held = this._held
    this._held = undefined
    if (!held) return
    const meta = unverified ? { ...held.meta, unverified: { ...unverified, detail: unverified.detail?.slice(0, 300) } } : held.meta
    this.addMessage(held.content, meta, held.toolNotes, held.changes, held.toolTranscript)
  }

  /** Drops the held answer when a correction replaces it; its reasoning has already been shown. */
  public discardHeld() 
{
    this._held = undefined
  }

  private addMessage(content: string, meta?: ReplyMeta, toolNotes?: string, changes?: ReplyChangesView, toolTranscript?: ChatCompletionMessage[]) 
{
    diagnosticEvent("agent", "agent.final_answer.delivered", {
      operationId: this._trace?.operationId,
      requestId: this._trace?.requestId
    }, {
      hasVisibleText: !!content,
      contentLength: content.length,
      deliveryChannel: "webview",
      heldReleased: !!this._held
    })
    this._bridge.emit(EVENT_NAME.moriartyAddMessage, {
      content,
      role: ASSISTANT,
      ...(meta ? { meta } : {}),
      ...(toolNotes ? { toolNotes } : {}),
      ...(toolTranscript?.length ? { toolTranscript } : {}),
      ...(changes ? { changes } : {})
    })
  }

  /**
   * One line saying what is being sent and to whom; the messages
   * themselves at debug level. Returns the stopwatch for the reply line.
   */
  private logRequest(
    messages: ChatCompletionMessage[],
    provider: MoriartyProvider
  ) 
{
    const chars = messages.reduce((sum, m) => sum + contentLength(m.content), 0)
    diagnosticEvent("prompts", "provider.request.initial", {
      operationId: this._trace?.operationId,
      requestId: this._trace?.requestId,
      provider: provider.provider,
      model: provider.modelName
    }, {
      messages,
      model: provider.modelName,
      provider: provider.provider,
      effectiveParameters: {
        model: provider.modelName,
        contextSize: undefined,
        maxOutputTokens: undefined,
        temperature: undefined,
        reasoningEffort: undefined
      }
    })
    logger.debug(
      `Chat → ${provider.modelName} (${provider.label}) · ` +
        `${messages.length} message${messages.length === 1 ? "" : "s"}, ` +
        `${formatCount(chars)} chars`
    )
    logger.block(
      "Chat messages",
      messages
        .map((m) => `[${m.role}]\n${contentText(m.content)}`)
        .join("\n\n")
    )
    return logger.timer()
  }

  /** A stopped request is not an error; anything else gets explained. */
  /**
   * One line saying what went wrong, with the record of how the generation ended: an engine that
   * stopped on its own is a failure even when part of the answer was written before it stopped.
   */
  private report(error: unknown, provider: MoriartyProvider, meta?: ReplyMeta) 
{
    if (isAbortError(error) || this._cancelled) return
    logger.error(`Chat failed: ${describeProviderErrorPlain(error, provider)}`)
    this.addMessage(describeProviderError(error, provider), meta)
  }
}
