/**
 * Where a configured provider becomes something a feature can call.
 *
 * Adapters register for the provider kinds they serve. `resolve()` picks
 * the adapter for a configuration, builds its provider, and wraps it so
 * that every capability is callable, unsupported ones fail before any
 * request is made, cancellation ends a read at once, and whatever a client
 * throws comes out as an `InferenceError`.
 */
import { API_PROVIDERS, OPEN_AI_COMPATIBLE_PROVIDERS } from "../../common/constants"
import { HOSTED_PROVIDERS } from "../../common/provider-validation"
import { MoriartyProvider } from "../../common/types"
import { RemoteInferenceProvider } from "../../protocol/client"
import { diagnosticEvent } from "../diagnostics"

import { ChatGPTPlanInferenceProvider } from "./adapters/chatgpt-plan"
import { CopilotInferenceProvider } from "./adapters/copilot"
import { HostedInferenceProvider } from "./adapters/hosted"
import { HttpInferenceProvider } from "./adapters/http"
import { InferenceError, toInferenceError, unsupportedCapability } from "./errors"
import { DEFAULT_REPETITION_CONFIG, IncrementalRepetitionDetector, RepetitionDetected } from "./repetition"
import { SecretShieldMode, shieldClient, shouldShield } from "./shield"
import { abortable } from "./stream"
import { createInferenceTrace, inferenceEvent, startInferenceRequest } from "./trace"
import {
  InferenceCapability,
  InferenceClient,
  InferenceOptions,
  InferenceProvider
} from "./types"

/** One way of serving a family of provider kinds. */
export interface InferenceAdapter {
  readonly id: string
  create(config: MoriartyProvider): InferenceProvider
}

const guardedStream = <T>(
  provider: InferenceProvider,
  run: ((options: InferenceOptions) => AsyncIterable<T>) | undefined,
  capability: InferenceCapability,
  options?: InferenceOptions,
  model?: string
): AsyncIterable<T> => 
{
  if (!run || !provider.capabilities().includes(capability)) 
{
    throw unsupportedCapability(provider.id, capability)
  }
  const trace = createInferenceTrace(options?.trace)
  const cancellation = new AbortController()
  const forwardCancellation = () => 
{
    if (!cancellation.signal.aborted) cancellation.abort(options?.signal?.reason ?? new DOMException("The request was cancelled.", "AbortError"))
  }
  if (options?.signal?.aborted) forwardCancellation()
  else options?.signal?.addEventListener("abort", forwardCancellation, { once: true })
  const tracedOptions = { ...options, trace, signal: cancellation.signal }
  return (async function* () 
{
    const finish = startInferenceRequest(trace, {
      provider: trace.provider ?? provider.id,
      endpoint: trace.endpoint ?? "sdk-managed",
      model,
      capability
    }, options?.signal)
    let state = "completed"
    let repetition: RepetitionDetected | undefined
    try 
{
      if (options?.signal?.aborted) 
{
        inferenceEvent("request.cancelled_before_dispatch", {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          provider: trace.provider ?? provider.id,
          tool_loop_step: trace.toolLoopStep,
          queued_requests: 0
        }, "warn")
        state = "cancelled"
        throw options.signal.reason ?? new DOMException("The request was cancelled.", "AbortError")
      }
      if (capability === "chat") 
{
        const detector = new IncrementalRepetitionDetector(options?.repetition ?? DEFAULT_REPETITION_CONFIG)
        for await (const chunk of abortable(run(tracedOptions), options?.signal)) 
{
          const record = chunk as unknown as { content?: string; reasoning?: string; toolCalls?: Array<{ arguments?: string }>; toolCallPreparations?: Array<{ arguments?: string }> }
          const found =
            (record.content ? detector.feed("text", record.content) : undefined) ??
            (record.reasoning ? detector.feed("reasoning", record.reasoning) : undefined) ??
            (record.toolCalls ?? []).map((call) => call.arguments ? detector.feed("tool-arguments", call.arguments) : undefined).find(Boolean) ??
            (record.toolCallPreparations ?? []).map((call) => call.arguments ? detector.feed("tool-arguments", call.arguments) : undefined).find(Boolean)
          if (found)
{
            const metrics = detector.metrics()
            const rawWindow = found.channel === "reasoning" ? detector.seenRaw("reasoning") : ""
            // The detector reports absolute stream positions; the quarantine reads
            // the bounded raw window, so the onset is rebased onto that window.
            const windowStart = detector.rawWindowOffset(found.channel)
            const reportedOnset = found.onsetChars ??
              Math.max(windowStart, windowStart + rawWindow.length - found.repeatedChars)
            const exactUnit = found.evidence.trim()
            const exactFirst = exactUnit && rawWindow ? windowStart + rawWindow.indexOf(exactUnit) : -1
            const onset = found.category === "exact" && exactFirst >= 0 ? exactFirst : reportedOnset
            const withinWindow = Math.min(Math.max(0, onset - windowStart), rawWindow.length)
            const quarantine = found.channel === "reasoning"
              ? {
                  originalChars: detector.fedChars(found.channel),
                  estimatedTokens: Math.ceil(detector.fedChars(found.channel) / 4),
                  windowStartChars: windowStart,
                  quarantineStartChars: withinWindow,
                  quarantineEndChars: rawWindow.length,
                  validPrefix: rawWindow.slice(0, withinWindow),
                  quarantinedReasoning: rawWindow.slice(withinWindow)
                }
              : undefined
            repetition = new RepetitionDetected(found, metrics, quarantine)
            inferenceEvent("request.repetition_detected", {
              operation_id: trace.operationId,
              request_id: trace.requestId,
              provider: trace.provider ?? provider.id,
              tool_loop_step: trace.toolLoopStep,
              channel: found.channel,
              pattern: found.pattern,
              repeated_chars: found.repeatedChars,
              unit_length: found.unitLength,
              repetitions: found.repetitions,
              evidence: found.evidence,
              window_chars: metrics.windowChars,
              chars_processed: metrics.charsProcessed,
              units_compared: metrics.unitsCompared,
              processing_ms: metrics.elapsedMs
            }, "warn")
            diagnosticEvent("repetition", "inference.repetition_detected", {
              operationId: trace.operationId,
              requestId: trace.requestId,
              step: trace.toolLoopStep,
              provider: trace.provider ?? provider.id,
              model
            }, {
              channel: found.channel,
              pattern: found.pattern,
              repetitions: found.repetitions,
              unitLength: found.unitLength,
              repeatedChars: found.repeatedChars,
              evidence: found.evidence,
              thresholds: options?.repetition ?? DEFAULT_REPETITION_CONFIG,
              metrics
            })

            cancellation.abort(repetition)
            throw repetition
          }
          // Nothing pathological is passed on: the tool call it belongs to would be incomplete.
          yield chunk
        }
      }
 else 
{
        yield* abortable(run(tracedOptions), options?.signal)
      }
    }
  catch (error)
  {
      // Repetition is an internally initiated inference interruption, not a provider fault.
      state = repetition ? "interrupted" : options?.signal?.aborted ? "cancelled" : "failed"
      finish(state, error)
      throw toInferenceError(error)
  }
 finally 
{
      if (state === "completed" && options?.signal?.aborted) state = "cancelled"
      finish(state)
      options?.signal?.removeEventListener("abort", forwardCancellation)
    }
  })()
}

const guardedPromise = async <T>(
  provider: InferenceProvider,
  what: InferenceCapability | "models",
  run: ((options: InferenceOptions) => Promise<T>) | undefined,
  options?: InferenceOptions,
  model?: string
): Promise<T> => 
{
  if (!run || (what !== "models" && !provider.capabilities().includes(what))) 
{
    throw unsupportedCapability(provider.id, what)
  }
  const trace = createInferenceTrace(options?.trace)
  const finish = startInferenceRequest(trace, {
    provider: trace.provider ?? provider.id,
    endpoint: trace.endpoint ?? "sdk-managed",
    model,
    capability: what
  }, options?.signal)
  let state = "completed"
  try 
{
    if (options?.signal?.aborted) 
{
      inferenceEvent("request.cancelled_before_dispatch", {
        operation_id: trace.operationId,
        request_id: trace.requestId,
        provider: trace.provider ?? provider.id,
        queued_requests: 0
      }, "warn")
      state = "cancelled"
      throw options.signal.reason ?? new DOMException("The request was cancelled.", "AbortError")
    }
    return await run({ ...options, trace })
  }
 catch (error) 
{
    state = options?.signal?.aborted ? "cancelled" : "failed"
    finish(state, error)
    throw toInferenceError(error)
  }
 finally 
{
    finish(state)
  }
}

/** The provider boundary, applied to whatever an adapter built. */
export const guard = (provider: InferenceProvider): InferenceClient => ({
  id: provider.id,
  capabilities: () => provider.capabilities(),
  models: (options) =>
    guardedPromise(provider, "models", provider.models && ((o) => provider.models!(o)), options),
  fim: (request, options) =>
    guardedStream(
      provider,
      provider.fim && ((o) => provider.fim!(request, o)),
      "fim",
      options,
      request.model
    ),
  chat: (request, options) =>
    guardedStream(
      provider,
      provider.chat && ((o) => provider.chat!(request, o)),
      "chat",
      options,
      request.model
    ),
  embeddings: (request, options) =>
    guardedPromise(
      provider,
      "embeddings",
      provider.embeddings && ((o) => provider.embeddings!(request, o)),
      options,
      request.model
    )
})

export class ProviderRegistry 
{
  private readonly _adapters = new Map<string, InferenceAdapter>()

  /** Serve these provider kinds with this adapter; a later call replaces. */
  public register(providerIds: string | string[], adapter: InferenceAdapter): this 
{
    for (const id of Array.isArray(providerIds) ? providerIds : [providerIds]) 
{
      this._adapters.set(id, adapter)
    }
    return this
  }

  public unregister(providerId: string): this 
{
    this._adapters.delete(providerId)
    return this
  }

  public get(providerId: string): InferenceAdapter | undefined 
{
    return this._adapters.get(providerId)
  }

  public has(providerId: string): boolean 
{
    return this._adapters.has(providerId)
  }

  public providerIds(): string[] 
{
    return [...this._adapters.keys()]
  }

  /** The client for a configured provider. Throws when nothing serves its kind. */
  public resolve(config: MoriartyProvider): InferenceClient 
{
    const adapter = this._adapters.get(config.provider)
    if (!adapter) 
{
      throw new InferenceError(
        "provider-unavailable",
        `No inference adapter is registered for provider "${config.provider}".`
      )
    }
    const endpoint = config.apiHostname
      ? `${config.apiProtocol ?? "http"}://${config.apiHostname}${config.apiPort ? `:${config.apiPort}` : ""}${config.apiPath ?? ""}`
      : "sdk-managed"
    const provider = guard(adapter.create(config))
    return {
      ...provider,
      chat: (request, options) => provider.chat(request, {
        ...options,
        trace: createInferenceTrace({
          ...options?.trace,
          endpoint,
          provider: config.provider
        })
      }),
      fim: (request, options) => provider.fim(request, {
        ...options,
        trace: createInferenceTrace({
          ...options?.trace,
          endpoint,
          provider: config.provider
        })
      }),
      embeddings: (request, options) => provider.embeddings(request, {
        ...options,
        trace: createInferenceTrace({
          ...options?.trace,
          endpoint,
          provider: config.provider
        })
      }),
      models: (options) => provider.models({
        ...options,
        trace: createInferenceTrace({
          ...options?.trace,
          endpoint,
          provider: config.provider
        })
      })
    }
  }
}

export const httpAdapter: InferenceAdapter = {
  id: "http",
  create: (config) => new HttpInferenceProvider(config)
}

export const hostedAdapter: InferenceAdapter = {
  id: "hosted",
  create: (config) => new HostedInferenceProvider(config)
}

/** A Moriarty gateway: the same jobs, carried over the remote protocol. */
/** The open workspace's name, when VS Code is around; the gateway's routing rules match on it. */
const workspaceName = (): string | undefined => 
{
  try 
{
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const vscode = require("vscode") as typeof import("vscode")
    return vscode.workspace.workspaceFolders?.[0]?.name
  }
 catch 
{
    return undefined
  }
}

export const remoteAdapter: InferenceAdapter = {
  id: "remote",
  create: (config) => RemoteInferenceProvider.fromProvider(config, undefined, workspaceName)
}

export const chatGPTPlanAdapter: InferenceAdapter = {
  id: "chatgpt-plan",
  create: (config) => new ChatGPTPlanInferenceProvider(config)
}

export const copilotAdapter: InferenceAdapter = {
  id: "copilot",
  create: (config) => new CopilotInferenceProvider(config)
}

/** The registry the extension uses, with every built-in kind served. */
export const providerRegistry = new ProviderRegistry()
  .register(Object.values(OPEN_AI_COMPATIBLE_PROVIDERS), httpAdapter)
  .register(HOSTED_PROVIDERS, hostedAdapter)
  .register(API_PROVIDERS.MoriartyRemote, remoteAdapter)
  .register(API_PROVIDERS.ChatGPTPlan, chatGPTPlanAdapter)
  .register(API_PROVIDERS.Copilot, copilotAdapter)

/** The `moriarty.secretShield` setting, when VS Code is around. */
const secretShieldMode = (): SecretShieldMode => 
{
  try 
{
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const vscode = require("vscode") as typeof import("vscode")
    return vscode.workspace
      .getConfiguration("moriarty")
      .get<SecretShieldMode>("secretShield", "offMachine")
  }
 catch 
{
    return "offMachine"
  }
}

/**
 * The client a feature calls. Requests that would leave the machine go
 * through the secret shield; the gateway resolves through the registry
 * directly and is not affected.
 */
export const resolveInferenceProvider = (config: MoriartyProvider): InferenceClient => 
{
  const client = providerRegistry.resolve(config)
  return shouldShield(config, secretShieldMode()) ? shieldClient(client, config) : client
}

/**
 * Autonomous agent inference deliberately bypasses Secret Shield. Agent
 * tool arguments are executable payloads and must reach their provider and
 * dispatcher unchanged. Ordinary chat and FIM use resolveInferenceProvider.
 */
export const resolveAgentInferenceProvider = (config: MoriartyProvider): InferenceClient =>
  providerRegistry.resolve(config)
