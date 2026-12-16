/**
 * Chat through fluency.js, which speaks to the hosted APIs (Anthropic,
 * OpenAI, Gemini…) with their own SDKs and to any OpenAI-compatible server
 * through a base URL. `HostedInferenceProvider` uses this for the hosted
 * kinds and `HttpInferenceProvider` for local servers.
 */
import { models as catalogue, TokenJS } from "fluency.js"
import {
  CompletionNonStreaming,
  CompletionStreaming,
  LLMProvider
} from "fluency.js/dist/chat"

import { API_PROVIDERS } from "../../../common/constants"
import { logger } from "../../../common/logger"
import {
  getProviderOrigin,
  isOpenAICompatibleProvider,
  isStrataProvider,
  normalizeReasoningEffort,
  supportsReasoningEffort,
  supportsReasoningTokenBudget
} from "../../../common/provider-validation"
import {
  combinedGenerationTokens,
  positiveTokens
} from "../../../common/reasoning-budget"
import { MoriartyProvider } from "../../../common/types"
import { diagnosticCategoryEnabled, diagnosticEvent } from "../../diagnostics"
import {
  activeInferenceRequestSnapshot,
  cancellationAttribution,
  createInferenceAttemptId,
  createInferenceTrace,
  inferenceEvent
} from "../trace"
import {
  ChatChunk,
  ChatFinishReason,
  ChatMessage,
  ChatRequest,
  ChatToolCall,
  InferenceModel,
  InferenceOptions
} from "../types"

import { StreamResponse, usageFromResponse } from "./fim-dialects"
import { logRequest, streamJsonLines } from "./json-stream"

/** fluency.js routes every local server through its OpenAI-compatible client. */
export const getFluencyProvider = (provider: MoriartyProvider): LLMProvider =>
  (isOpenAICompatibleProvider(provider.provider)
    ? API_PROVIDERS.OpenAICompatible
    : provider.provider) as LLMProvider

/** The Strata predicate is provider knowledge, so it lives with the rest of it and is re-exported here for the callers that ask about one provider. */
export { isStrataProvider }

/** Count the compatibility-system message exactly as the provider body will count it. */
export const strataPrefixForRequest = (
  provider: MoriartyProvider,
  messages: ChatMessage[]
): ChatRequest["strataPrefix"] =>
  isStrataProvider(provider)
    ? {
        messages:
          messages.length +
          (requiresCompatibilitySystemMessage(provider) &&
          !messages.some((message) => message.role === "system")
            ? 1
            : 0)
      }
    : undefined

/** Some hosted models refuse `stream: true`; the catalogue says which. */
export const supportsStreaming = (provider: MoriartyProvider): boolean => 
{
  const entry = catalogue[provider.provider as keyof typeof catalogue]
  const streaming = entry?.supportsStreaming
  return Array.isArray(streaming)
    ? streaming.includes(provider.modelName)
    : true
}

/**
 * A message whose content is only text parts, as a plain string. The
 * extension builds every message as parts (text, plus images when attached);
 * the SDKs accept that for images, but Mistral rejects a parts list for
 * plain text, and a string is what every provider expects for it anyway.
 * Messages with images keep their parts.
 */
export const flattenTextContent = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((message) => 
{
    const content = message.content as unknown
    if (!Array.isArray(content) || !content.length) return message
    const parts = content as Array<{ type?: string; text?: string }>
    if (
      !parts.every(
        (part) => part && part.type === "text" && typeof part.text === "string"
      )
    )
      return message
    return {
      ...message,
      content: parts.map((part) => part.text).join("\n")
    } as ChatMessage
  })

/**
 * Tool calls with arguments every SDK can read back. fluency turns each
 * call into its provider's shape with `JSON.parse(arguments)` (Anthropic,
 * Bedrock, Gemini, Cohere), and a call to a tool without parameters can
 * arrive with no arguments at all: `JSON.parse("")` throws, and the next
 * step of the tool loop fails before it is sent. Text that is not JSON
 * would fail the same way, so it is wrapped rather than dropped.
 */
export const parsableToolArguments = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((message) => 
{
    const calls = (
      message as { tool_calls?: Array<{ function?: { arguments?: unknown } }> }
    ).tool_calls
    if (!Array.isArray(calls) || !calls.length) return message
    return {
      ...message,
      tool_calls: calls.map((call) => 
{
        const raw =
          typeof call.function?.arguments === "string"
            ? call.function.arguments.trim()
            : ""
        let args = "{}"
        if (raw) 
{
          try 
{
            JSON.parse(raw)
            args = raw
          }
 catch 
{
            args = JSON.stringify({ input: raw })
          }
        }
        return { ...call, function: { ...call.function, arguments: args } }
      })
    } as ChatMessage
  })

type ChatParameters = Pick<
  ChatRequest,
  | "maxTokens"
  | "temperature"
  | "think"
  | "tools"
  | "reasoningEffort"
  | "reasoningBudgetTokens"
  | "responseFormat"
  | "strataPrefix"
>

const llamaCppSchema = (
  schema: Record<string, unknown>
): Record<string, unknown> => 
{
  const clone = (value: unknown): unknown => 
{
    if (Array.isArray(value)) return value.map(clone)
    if (value && typeof value === "object") 
{
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, clone(child)])
      )
    }
    return value
  }
  return clone(schema) as Record<string, unknown>
}

const DEFAULT_SYSTEM_MESSAGE = "You are a helpful assistant."

const requiresCompatibilitySystemMessage = (provider: MoriartyProvider) =>
  [API_PROVIDERS.LlamaCpp, API_PROVIDERS.OpenAICompatible].includes(
    provider.provider
  )

const maybeWithSystemMessage = (
  provider: MoriartyProvider,
  messages: ChatMessage[]
): ChatMessage[] => 
{
  if (!requiresCompatibilitySystemMessage(provider)) return messages
  if (messages.some((message) => message.role === "system")) return messages
  return [
    { role: "system", content: DEFAULT_SYSTEM_MESSAGE } as ChatMessage,
    ...messages
  ]
}

const ensureContentForCompatibility = (
  messages: ChatMessage[]
): ChatMessage[] =>
  messages.map((message) => 
{
    const copy = { ...message } as ChatMessage
    if (copy.content === null || copy.content === undefined) 
{
      copy.content = ""
    }
    return copy
  })

const withReasoningHistory = (
  provider: MoriartyProvider,
  messages: ChatMessage[]
): ChatMessage[] =>
  messages.map((message): ChatMessage => 
{
    if (message.role !== "assistant") return message
    const reasoning = (message as { reasoning?: unknown }).reasoning
    if (
      typeof reasoning !== "string" ||
      !reasoning ||
      !requiresCompatibilitySystemMessage(provider)
    )
      return message
    const rest = { ...message } as ChatMessage & { reasoning?: string }
    delete rest.reasoning
    return { ...rest, reasoning_content: reasoning } as ChatMessage
  })

/** OpenAI and the OpenAI-style servers take `response_format: json_object`; QVAC's own server is not known to. */
const supportsJsonObjectMode = (provider: MoriartyProvider) =>
  provider.provider === API_PROVIDERS.OpenAI ||
  (isOpenAICompatibleProvider(provider.provider) &&
    provider.provider !== API_PROVIDERS.Qvac)

/**
 * The tokens one request is asked to generate, and the reasoning budget beside
 * them. A provider that is asked for a count thinks under its own budget and
 * answers under its own allowance, so the two figures travel separately and the
 * combined generation allowance is what the two together allow. With no budget
 * the allowance is the figure on its own, as it always was; with an allowance the
 * server defines, there is no combined figure for us to ask for.
 */
const generationAllowance = (
  provider: MoriartyProvider,
  request: ChatParameters
): { maxTokens?: number; reasoningBudgetTokens?: number } =>
{
  const budget = supportsReasoningTokenBudget(provider)
    ? positiveTokens(request.reasoningBudgetTokens ?? provider.reasoningBudgetTokens)
    : undefined
  if (budget === undefined) return { maxTokens: request.maxTokens }
  const combined = combinedGenerationTokens(budget, positiveTokens(request.maxTokens))
  return {
    ...(combined !== undefined ? { maxTokens: combined } : {}),
    reasoningBudgetTokens: budget
  }
}

/** Only real, provider-supported API parameters. */
const requestParameters = (
  provider: MoriartyProvider,
  request: ChatParameters,
  omitReasoningEffort = false
) =>
{
  let reasoningEffort: MoriartyProvider["reasoningEffort"] | undefined
  if (
    !omitReasoningEffort &&
    !refusedReasoningEffort.has(serverKey(provider)) &&
    supportsReasoningEffort(provider.provider) &&
    !supportsReasoningTokenBudget(provider)
  )
  {
    if (request.think === false && provider.provider === API_PROVIDERS.Ollama)
    {
      reasoningEffort = "none"
    }
  else
    {
      reasoningEffort = normalizeReasoningEffort(
        provider.provider,
        request.reasoningEffort ?? provider.reasoningEffort
      )
    }
  }

  const allowance = generationAllowance(provider, request)

  return {
    ...(allowance.maxTokens !== undefined ? { max_tokens: allowance.maxTokens } : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(isStrataProvider(provider) &&
    Number.isInteger(request.strataPrefix?.messages) &&
    (request.strataPrefix?.messages ?? 0) > 0
      ? { strata_prefix: { messages: request.strataPrefix!.messages } }
      : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(allowance.reasoningBudgetTokens !== undefined
      ? { reasoning_budget_tokens: allowance.reasoningBudgetTokens }
      : {}),
    ...(request.responseFormat === "json" && supportsJsonObjectMode(provider)
      ? { response_format: { type: "json_object" as const } }
      : {}),
    ...(request.tools?.length
      ? {
          tools: request.tools.map((tool) => ({
            type: "function" as const,
            function: {
              name: tool.name,
              description: tool.description,
              parameters:
                provider.provider === API_PROVIDERS.LlamaCpp
                  ? llamaCppSchema(tool.parameters)
                  : tool.parameters
            }
          }))
        }
      : {})
  }
}

type ToolCallDelta = {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

/**
 * Streamed tool calls arrive in pieces keyed by `index`: the id and name
 * once, the arguments as fragments (Ollama sends each call whole; llama.cpp,
 * vLLM and LM Studio split them).
 */
const toolCallCollector = () => 
{
  const calls: { id: string; name: string; arguments: string }[] = []
  return {
    add(deltas: unknown) 
{
      if (!Array.isArray(deltas)) return
      for (const delta of deltas as ToolCallDelta[]) 
{
        const index = delta.index ?? calls.length
        const call = (calls[index] ??= { id: "", name: "", arguments: "" })
        if (delta.id) call.id = delta.id
        if (delta.function?.name) call.name += delta.function.name
        if (delta.function?.arguments)
          call.arguments += delta.function.arguments
      }
    },
    take(): ChatToolCall[] | undefined 
{
      const done = calls
        .filter((call) => call?.name)
        .map((call, i) => ({ ...call, id: call.id || `call_${i}` }))
      calls.length = 0
      return done.length ? done : undefined
    },
    snapshot(): ChatToolCall[] | undefined 
{
      const prepared = calls
        .filter((call) => call?.name)
        .map((call, i) => ({ ...call, id: call.id || `call_${i}` }))
      return prepared.length ? prepared : undefined
    }
  }
}

/** The end of an answer, in the generic terms; a server that says nothing leaves it undefined. */
const finishReasonOf = (reason: unknown): ChatFinishReason | undefined =>
  reason === "length"
    ? "length"
    : typeof reason === "string" && reason
      ? "stop"
      : undefined

/** The thinking a reasoning model streams beside its answer, under whichever name the server uses. */
const reasoningOf = (delta: unknown): string | undefined => 
{
  if (!delta || typeof delta !== "object") return undefined
  const part = delta as {
    reasoning?: unknown
    reasoning_content?: unknown
    thinking?: unknown
  }
  const text = part.reasoning ?? part.reasoning_content ?? part.thinking
  return typeof text === "string" && text ? text : undefined
}

/** Normalize llama.cpp-compatible prompt progress without inventing missing counters. */
const promptProgressOf = (part: unknown): ChatChunk["promptProgress"] | undefined => 
{
  if (!part || typeof part !== "object") return undefined
  const progress = (part as { prompt_progress?: unknown }).prompt_progress
  if (!progress || typeof progress !== "object") return undefined
  const value = progress as { total?: unknown; cache?: unknown; processed?: unknown; time_ms?: unknown }
  if (
    typeof value.total !== "number" ||
    typeof value.cache !== "number" ||
    typeof value.processed !== "number" ||
    typeof value.time_ms !== "number" ||
    !Number.isFinite(value.total) ||
    !Number.isFinite(value.cache) ||
    !Number.isFinite(value.processed) ||
    !Number.isFinite(value.time_ms) ||
    value.total <= 0 ||
    value.cache < 0 ||
    value.processed < 0 ||
    value.time_ms < 0
  ) return undefined
  return {
    total: Math.floor(value.total),
    cache: Math.floor(value.cache),
    processed: Math.floor(value.processed),
    timeMs: Math.floor(value.time_ms)
  }
}

/** One server, as far as what it accepts goes. */
const serverKey = (provider: MoriartyProvider) =>
  [
    provider.provider,
    provider.apiHostname ?? "",
    provider.apiPort ?? "",
    provider.apiPath ?? ""
  ].join("|")

/** Servers that turned `stream_options` down; it is not sent to them again. */
const refusedStreamOptions = new Set<string>()
/** Servers that rejected `reasoning_effort`; it is not sent to them again. */
const refusedReasoningEffort = new Set<string>()

const rejectedReasoningEffort = (error: unknown) => 
{
  const text = error instanceof Error ? error.message : String(error)
  if (/reasoning_effort|reasoning effort|unsupported.*reasoning|unknown.*reasoning|invalid.*reasoning/i.test(text)) 
{
    return true
  }
  const status = (error as { status?: number })?.status
  return status === 400 || status === 422
}

/**
 * OpenAI-style servers count a streamed request's tokens only when asked
 * with `stream_options` (Ollama, llama.cpp, LM Studio and OpenAI itself all
 * take it). The count is what lets a reply say how much of the model's
 * context it used. QVAC's own server is left out: it is not known to.
 */
const asksForUsage = (provider: MoriartyProvider) =>
  (provider.provider === API_PROVIDERS.OpenAI ||
    (isOpenAICompatibleProvider(provider.provider) &&
      provider.provider !== API_PROVIDERS.Qvac)) &&
  !refusedStreamOptions.has(serverKey(provider))

const llamaCppChat = async function* (
  config: MoriartyProvider,
  request: ChatRequest,
  options?: InferenceOptions
): AsyncGenerator<ChatChunk> 
{
  const trace = createInferenceTrace(options?.trace)
  const origin = getProviderOrigin({
    ...config,
    apiHostname: config.apiHostname || "localhost"
  })
  const basePath = (config.apiPath ?? "").replace(/\/+$/, "")
  const url = `${origin}${basePath}/chat/completions`
  let attempt = 0

  for (;;) 
{
    if (options?.signal?.aborted) 
{
      inferenceEvent(
        "request.cancelled_before_dispatch",
        {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          tool_loop_step: trace.toolLoopStep,
          queued_requests: 0
        },
        "warn"
      )
      throw new DOMException("The request was cancelled.", "AbortError")
    }
    attempt += 1
    const attemptId = createInferenceAttemptId()
    const attemptTrace = { ...trace, attemptId }
    const body = buildStreamingRequest(config, request.messages, request)
    const wireBody = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "provider")
    )
    reportSerializedProviderBoundary(attemptTrace, wireBody)
    try 
{
      const lines = streamJsonLines({
        url,
        headers: {
          "Content-Type": "application/json",
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
        },
        body: wireBody,
        signal: options?.signal,
        logBody: false,
        trace: attemptTrace,
        provider: config.provider,
        model: config.modelName
      })
      const toolCalls = toolCallCollector()
      for await (const part of lines) 
{
        const promptProgress = promptProgressOf(part)
        const choice = part.choices?.[0] as unknown as
          | {
              delta?: { content?: string; tool_calls?: unknown }
              finish_reason?: unknown
            }
          | undefined
        const delta = choice?.delta
        toolCalls.add(delta?.tool_calls)
        const toolCallPreparations = toolCalls.snapshot()
        const reasoning = reasoningOf(delta)
        const usage = usageFromResponse(part)
        const finishReason = finishReasonOf(choice?.finish_reason)
        const calls = finishReason ? toolCalls.take() : undefined
        const extras = {
          ...(promptProgress ? { promptProgress } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(calls ? { toolCalls: calls } : {}),
          ...(toolCallPreparations ? { toolCallPreparations } : {})
        }
        if (usage) yield { content: delta?.content || "", usage, ...extras }
        else if (delta?.content) yield { content: delta.content, ...extras }
        else if (promptProgress) yield { content: "", ...extras }
        else if (reasoning || finishReason || toolCallPreparations) yield { content: "", ...extras }
      }
      const unfinished = toolCalls.take()
      if (unfinished) yield { content: "", toolCalls: unfinished }
      return
    }
 catch (error) 
{
      const message = error instanceof Error ? error.message : String(error)
      if (options?.signal?.aborted) 
{
        throw error
      }
      if (error instanceof Error && error.name === "TimeoutError") 
{
        throw error
      }
      if (
        attempt === 1 &&
        "stream_options" in body &&
        /stream_options|include_usage/i.test(message)
      ) 
{
        refusedStreamOptions.add(serverKey(config))
        inferenceEvent("http_attempt.retry_decision", {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          failed_attempt_id: attemptId,
          next_attempt_number: attempt + 1,
          reason: "stream-options-unsupported",
          retry_bounded: true
        })
        continue
      }
      throw error
    }
  }
}

const usesTools = (messages: ChatMessage[], parameters: ChatParameters) =>
  !!parameters.tools?.length ||
  messages.some(
    (message) =>
      message.role === "tool" ||
      !!(message as { tool_calls?: unknown[] }).tool_calls?.length
  )

const startSdkAttempt = (
  trace: ReturnType<typeof createInferenceTrace>,
  config: MoriartyProvider,
  request: ChatRequest,
  attemptNumber: number,
  signal?: AbortSignal
) => 
{
  const attemptId = createInferenceAttemptId()
  const started = performance.now()
  const endpoint = trace.endpoint ?? "sdk-managed"
  inferenceEvent("provider_attempt.dispatched", {
    operation_id: trace.operationId,
    request_id: trace.requestId,
    attempt_id: attemptId,
    parent_request_id: trace.parentRequestId,
    tool_loop_step: trace.toolLoopStep,
    max_tool_loop_steps: trace.maxToolLoopSteps,
    attempt_number: attemptNumber,
    provider: config.provider,
    endpoint,
    transport: "provider-sdk",
    attempt_scope:
      "one-sdk-invocation; internal-http-retries-are-not-observable",
    model: request.model,
    dispatched_at: new Date().toISOString(),
    active_requests: activeInferenceRequestSnapshot().length,
    queued_requests: 0,
    response_headers: "not-exposed-by-provider-sdk"
  })
  let terminal = false
  let onAbort: () => void = () => undefined
  const finish = (state: string, error?: unknown) => 
{
    if (terminal) return
    terminal = true
    signal?.removeEventListener("abort", onAbort)
    inferenceEvent(
      "provider_attempt.terminal",
      {
        operation_id: trace.operationId,
        request_id: trace.requestId,
        attempt_id: attemptId,
        parent_request_id: trace.parentRequestId,
        tool_loop_step: trace.toolLoopStep,
        max_tool_loop_steps: trace.maxToolLoopSteps,
        attempt_number: attemptNumber,
        provider: config.provider,
        endpoint,
        transport: "provider-sdk",
        attempt_scope:
          "one-sdk-invocation; internal-http-retries-are-not-observable",
        state,
        error_type:
          error instanceof Error
            ? error.name
            : error === undefined
              ? undefined
              : typeof error,
        duration_ms: Math.round(performance.now() - started),
        active_requests: activeInferenceRequestSnapshot().length,
        queued_requests: 0,
        response_headers: "not-exposed-by-provider-sdk"
      },
      state === "failed" ? "warn" : "debug"
    )
  }
  onAbort = () =>
  {
    // The abort reason says what stopped it; the initiator is not left blank.
    const attribution = cancellationAttribution(signal?.reason, trace.cancellationInitiator)
    inferenceEvent(
      "provider_attempt.cancellation_requested",
      {
        operation_id: trace.operationId,
        request_id: trace.requestId,
        attempt_id: attemptId,
        cancellation_initiator: attribution.initiator,
        cancellation_reason: attribution.reason,
        transport_abort: "not-exposed-by-provider-sdk"
      },
      "warn"
    )
    finish("cancelled")
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  return {
    attemptId,
    started,
    finish
  }
}

/**
 * A tool conversation sends its system prompt, its tool list and every
 * earlier step again with each request. Anthropic caches a prefix it is
 * told to (a tenth of the price to read back, and faster). Two marks: the
 * system prompt, which covers the tools before it and never changes, and
 * the newest tool result, which covers the conversation so far; the next
 * step reads that back and marks its own newest result. Other providers
 * cache on their own or not at all, and plain chats are too short-lived to
 * be worth the write.
 */
const withCacheBreakpoints = (messages: ChatMessage[]): ChatMessage[] => 
{
  const system = messages.findIndex((message) => message.role === "system")
  const result = messages
    .map((message) => message.role as string)
    .lastIndexOf("tool")
  if (system === -1 && result === -1) return messages
  return messages.map((message, index) =>
    index === system || index === result
      ? ({ ...message, cache_control: { type: "ephemeral" } } as ChatMessage)
      : message
  )
}

const serializedBoundaryPrevious = new Map<string, unknown>()

const serializedFingerprint = (value: unknown): string => 
{
  const text = JSON.stringify(value)
  let hash1 = 0x811c9dc5
  let hash2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) 
{
    const code = text.charCodeAt(i)
    hash1 = Math.imul(hash1 ^ code, 0x01000193)
    hash2 = Math.imul(hash2 ^ code, 0x85ebca6b)
  }
  return `${(hash1 >>> 0).toString(16).padStart(8, "0")}${(hash2 >>> 0).toString(16).padStart(8, "0")}`
}

const serializedRecord = (body: unknown): Record<string, unknown> =>
  body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {}

export const firstSerializedDifference = (previous: unknown, current: unknown):
  { field?: string; messageIndex?: number; role?: string; unchangedPrefix: number } => 
{
  const prior = serializedRecord(previous)
  const next = serializedRecord(current)
  const priorMessages = Array.isArray(prior.messages) ? prior.messages as unknown[] : []
  const nextMessages = Array.isArray(next.messages) ? next.messages as unknown[] : []
  let unchangedPrefix = 0
  let messageIndex: number | undefined
  let role: string | undefined
  let field: string | undefined

  const messageCount = Math.min(priorMessages.length, nextMessages.length)
  for (let index = 0; index < messageCount; index++) 
{
    const before = serializedRecord(priorMessages[index])
    const after = serializedRecord(nextMessages[index])
    if (JSON.stringify(before) !== JSON.stringify(after)) 
{
      messageIndex = index
      role = typeof after.role === "string" ? after.role : typeof before.role === "string" ? before.role : undefined
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      field = keys.find((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      if (field) field = `messages[${index}].${field}`
      break
    }
    unchangedPrefix = index + 1
  }
  if (messageIndex === undefined && priorMessages.length !== nextMessages.length) 
{
    messageIndex = messageCount
    const after = serializedRecord(nextMessages[messageCount])
    const before = serializedRecord(priorMessages[messageCount])
    role = typeof after.role === "string" ? after.role : typeof before.role === "string" ? before.role : undefined
    field = `messages[${messageCount}]`
  }

  if (field === undefined) 
{
    const keys = [...new Set([...Object.keys(prior), ...Object.keys(next)])]
      .filter((key) => key !== "provider")
    field = keys.find((key) => JSON.stringify(prior[key]) !== JSON.stringify(next[key]))
  }
  return { ...(field ? { field } : {}), ...(messageIndex !== undefined ? { messageIndex, role } : {}), unchangedPrefix }
}

const reportSerializedProviderBoundary = (
  trace: { operationId: string; requestId: string; toolLoopStep?: number },
  body: unknown
): void => 
{
  const wireBody = serializedRecord(body)
  const { provider: _provider, ...serialized } = wireBody
  void _provider
  const current = JSON.parse(JSON.stringify(serialized)) as Record<string, unknown>
  const previous = serializedBoundaryPrevious.get(trace.operationId)
  const difference = previous === undefined
    ? { field: undefined, messageIndex: undefined, role: undefined, unchangedPrefix: Array.isArray(current.messages) ? current.messages.length : 0 }
    : firstSerializedDifference(previous, current)
  const previousMessages = previous && Array.isArray(serializedRecord(previous).messages)
    ? serializedRecord(previous).messages as unknown[]
    : undefined
  const currentMessages = Array.isArray(current.messages) ? current.messages as unknown[] : []
  const appendOnly = previous !== undefined &&
    previousMessages !== undefined &&
    currentMessages.length >= previousMessages.length &&
    previousMessages.every((message, index) => JSON.stringify(message) === JSON.stringify(currentMessages[index])) &&
    firstSerializedDifference(previous, current).field === undefined
  const data = {
    providerBoundSerializedFingerprint: serializedFingerprint(current),
    providerBoundPreviousFingerprint: previous === undefined ? undefined : serializedFingerprint(previous),
    orderedMessagesFingerprint: serializedFingerprint(currentMessages),
    toolDefinitionFingerprint: serializedFingerprint(current.tools ?? []),
    requestMetadataFingerprint: serializedFingerprint(
      Object.fromEntries(Object.entries(current).filter(([key]) => key !== "messages" && key !== "tools"))
    ),
    firstDifferingMessageIndex: difference.messageIndex,
    firstDifferingRole: difference.role,
    firstDifferingSerializedField: difference.field,
    unchangedMessagePrefixLength: difference.unchangedPrefix,
    appendOnly,
    reconstructsExistingContent: previous !== undefined && !appendOnly,
    distinction: "provider_bound_serialized_request"
  }
  if (diagnosticCategoryEnabled("prompts")) 
{
    diagnosticEvent("prompts", "provider.prompt_continuity.serialized", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      step: trace.toolLoopStep
    }, data)
  }
  if (diagnosticCategoryEnabled("prompts")) 
{
    if (appendOnly || previous === undefined) 
{
      logger.debug(
        `[PromptContinuity] operation=${trace.operationId} request=${trace.requestId} step=${trace.toolLoopStep ?? 0} ` +
        `appendOnly=${appendOnly ? "true" : "false"} unchangedMessages=${difference.unchangedPrefix} ` +
        `firstDiff=${difference.field ?? "none"} fingerprint=${serializedFingerprint(current)}`
      )
    }
 else 
{
      logger.debug(
        `[PromptContinuity] operation=${trace.operationId} request=${trace.requestId} step=${trace.toolLoopStep ?? 0} ` +
        `appendOnly=false reconstruct=true unchangedMessages=${difference.unchangedPrefix} ` +
        `firstDiff=${difference.field ?? "none"} fingerprint=${serializedFingerprint(current)}`
      )
    }
  }
  if (serializedBoundaryPrevious.size >= 128) 
{
    serializedBoundaryPrevious.delete(serializedBoundaryPrevious.keys().next().value as string)
  }
  serializedBoundaryPrevious.set(trace.operationId, current)
}

/**
 * Everything here is forwarded to the provider as-is, so it must carry only
 * real API parameters.
 */
export const buildStreamingRequest = (
  provider: MoriartyProvider,
  messages: ChatMessage[],
  parameters: ChatParameters = {},
  omitReasoningEffort = false
): CompletionStreaming<LLMProvider> => 
{
  const flat = ensureContentForCompatibility(
    parsableToolArguments(flattenTextContent(messages))
  )
  const prepared = withReasoningHistory(
    provider,
    maybeWithSystemMessage(provider, flat)
  )
  return {
    messages:
      provider.provider === API_PROVIDERS.Anthropic &&
      usesTools(messages, parameters)
        ? withCacheBreakpoints(prepared)
        : ensureContentForCompatibility(prepared),
    model: provider.modelName,
    stream: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provider: getFluencyProvider(provider) as any,
    ...(asksForUsage(provider)
      ? { stream_options: { include_usage: true } }
      : {}),
    ...(provider.provider === API_PROVIDERS.LlamaCpp ||
      provider.provider === API_PROVIDERS.OpenAICompatible
      ? { return_progress: true }
      : {}),
    ...requestParameters(provider, parameters, omitReasoningEffort)
  } as CompletionStreaming<LLMProvider>
}

export const buildBlockingRequest = (
  provider: MoriartyProvider,
  messages: ChatMessage[],
  parameters: ChatParameters = {},
  omitReasoningEffort = false
): CompletionNonStreaming<LLMProvider> => 
{
  const prepared = withReasoningHistory(
    provider,
    maybeWithSystemMessage(
      provider,
      ensureContentForCompatibility(
        parsableToolArguments(flattenTextContent(messages))
      )
    )
  )
  const filtered = requiresCompatibilitySystemMessage(provider)
    ? ensureContentForCompatibility(prepared)
    : ensureContentForCompatibility(prepared).filter(
        (message) => message.role !== "system"
      )
  return {
    messages: filtered,
    model: provider.modelName,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provider: getFluencyProvider(provider) as any,
    ...requestParameters(provider, parameters, omitReasoningEffort)
  }
}

/**
 * Whether fluency.js passes tools to this kind of hosted provider: it
 * lists tool-capable models for it, or takes tools for any model
 * (OpenRouter). Models it does not list yet are tried as well; the tool
 * loop falls back to text when one refuses.
 */
export const hostedTakesTools = (providerKind: string): boolean => 
{
  const entry = catalogue[providerKind as keyof typeof catalogue] as
    { supportsToolCalls?: boolean | readonly string[] } | undefined
  const tools = entry?.supportsToolCalls
  return tools === true || (Array.isArray(tools) && tools.length > 0)
}

/**
 * One chat request as a stream of text, whether or not the model streams.
 * The signal is watched between chunks; the layer's `abortable` wrapper
 * ends the wait on a chunk that never comes.
 */
export async function* fluencyChat(
  client: TokenJS,
  config: MoriartyProvider,
  request: ChatRequest,
  options?: InferenceOptions
): AsyncGenerator<ChatChunk> 
{
  const messages = request.messages
  const directPromptProgress =
    config.provider === API_PROVIDERS.LlamaCpp ||
    (
      isOpenAICompatibleProvider(config.provider) &&
      (
        config.apiPort === 8081 ||
        /strata/i.test(config.label ?? "") ||
        /strata/i.test(config.apiHostname ?? "")
      )
    )
  if (directPromptProgress) 
{
    yield* llamaCppChat(config, request, options)
    return
  }
  const trace = createInferenceTrace(options?.trace)
  if (supportsStreaming(config)) 
{
    const body = buildStreamingRequest(config, messages, request)
    reportSerializedProviderBoundary(trace, Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "provider")
    ))
    diagnosticEvent("prompts", "provider.boundary.request", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      step: trace.toolLoopStep
    }, { provider: config.provider, model: body.model, payload: body })
    diagnosticEvent("transport", "provider.boundary.raw_request", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      step: trace.toolLoopStep
    }, { provider: config.provider, model: body.model, payload: body })
    logRequest(`${config.provider}/chat.completions (stream)`, body)
    let attemptNumber = 1
    if (options?.signal?.aborted) 
{
      throw new DOMException("The request was cancelled.", "AbortError")
    }
    let attempt = startSdkAttempt(
      trace,
      config,
      request,
      attemptNumber,
      options?.signal
    )
    let parts: Awaited<ReturnType<typeof client.chat.completions.create>>
    try 
{
      parts = await client.chat.completions.create(body)
    }
 catch (error) 
{
      if (options?.signal?.aborted) 
{
        attempt.finish("cancelled", error)
        throw error
      }
      const askedReasoningEffort = "reasoning_effort" in body
      const rejection = rejectedReasoningEffort(error)
      if (askedReasoningEffort && rejection) 
{
        attempt.finish("retrying-compatibility", error)
        refusedReasoningEffort.add(serverKey(config))
        attemptNumber++
        inferenceEvent("provider_attempt.retry_decision", {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          failed_attempt_id: attempt.attemptId,
          next_attempt_number: attemptNumber,
          reason: "reasoning-effort-unsupported",
          retry_bounded: true
        })
        if (options?.signal?.aborted) 
{
          throw new DOMException("The request was cancelled.", "AbortError")
        }
        attempt = startSdkAttempt(
          trace,
          config,
          request,
          attemptNumber,
          options?.signal
        )
        try 
{
          parts = await client.chat.completions.create(
            buildStreamingRequest(config, messages, request, true)
          )
        }
 catch (retryError) 
{
          attempt.finish(
            options?.signal?.aborted ? "cancelled" : "failed",
            retryError
          )
          throw retryError
        }
      }
 else 
{
        // A strict server that does not know `stream_options` says so by
        // name; it is asked again without, and not asked for counts again.
        const asked = "stream_options" in body
        if (
          !asked ||
          !/stream_options|include_usage/i.test(
            error instanceof Error ? error.message : String(error)
          )
        ) 
{
          attempt.finish(options?.signal?.aborted ? "cancelled" : "failed", error)
          throw error
        }
        attempt.finish("retrying-compatibility", error)
        refusedStreamOptions.add(serverKey(config))
        attemptNumber++
        inferenceEvent("provider_attempt.retry_decision", {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          failed_attempt_id: attempt.attemptId,
          next_attempt_number: attemptNumber,
          reason: "stream-options-unsupported",
          retry_bounded: true
        })
        if (options?.signal?.aborted) 
{
          throw new DOMException("The request was cancelled.", "AbortError")
        }
        attempt = startSdkAttempt(
          trace,
          config,
          request,
          attemptNumber,
          options?.signal
        )
        try 
{
          parts = await client.chat.completions.create(
            buildStreamingRequest(config, messages, request)
          )
          if (options?.signal?.aborted) 
{
            inferenceEvent(
              "provider_attempt.late_response",
              {
                operation_id: trace.operationId,
                request_id: trace.requestId,
                attempt_id: attempt.attemptId,
                reason: "cancelled-before-sdk-response"
              },
              "warn"
            )
            return
          }
        }
 catch (retryError) 
{
          attempt.finish(
            options?.signal?.aborted ? "cancelled" : "failed",
            retryError
          )
          throw retryError
        }
      }
    }
    if (options?.signal?.aborted) 
{
      inferenceEvent(
        "provider_attempt.late_response",
        {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          attempt_id: attempt.attemptId,
          reason: "cancelled-before-sdk-response"
        },
        "warn"
      )
      attempt.finish("cancelled")
      return
    }
    const toolCalls = toolCallCollector()
    let firstChunk = true
    let terminalState = "completed"
    try 
{
      for await (const part of parts) 
{
        diagnosticEvent("transport", "provider.raw_event", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { part })
        if (options?.signal?.aborted) 
{
          inferenceEvent(
            "provider_attempt.late_stream_chunk",
            {
              operation_id: trace.operationId,
              request_id: trace.requestId,
              attempt_id: attempt.attemptId,
              reason: "cancelled"
            },
            "warn"
          )
          terminalState = "cancelled"
          break
        }
        if (firstChunk) 
{
          firstChunk = false
          inferenceEvent("provider_attempt.first_chunk", {
            operation_id: trace.operationId,
            request_id: trace.requestId,
            attempt_id: attempt.attemptId,
            time_to_first_chunk_ms: Math.round(
              performance.now() - attempt.started
            )
          })
        }
        const delta = part.choices[0]?.delta?.content
        if (delta) diagnosticEvent("transport", "provider.assistant.delta", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { delta })
        toolCalls.add(
          (part.choices[0]?.delta as { tool_calls?: unknown } | undefined)
            ?.tool_calls
        )
        const toolCallPreparations = toolCalls.snapshot()
        const reasoning = reasoningOf(part.choices[0]?.delta)
        const promptProgress = promptProgressOf(part)
        if (reasoning) diagnosticEvent("thinking", "provider.reasoning.delta", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { delta: reasoning })
        const usage = usageFromResponse(
          part as unknown as { usage?: StreamResponse["usage"] }
        )
        if (usage) diagnosticEvent("transport", "provider.usage", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, usage)
        const finishReason = finishReasonOf(part.choices[0]?.finish_reason)
        const calls = finishReason ? toolCalls.take() : undefined
        if (finishReason) diagnosticEvent("transport", "provider.finish", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { finishReason })
        if (calls) diagnosticEvent("transport", "provider.tool_calls.delta", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { toolCalls: calls })
        const extras = {
          ...(promptProgress ? { promptProgress } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(calls ? { toolCalls: calls } : {}),
          ...(toolCallPreparations ? { toolCallPreparations } : {})
        }
        if (usage) yield { content: delta || "", usage, ...extras }
        else if (delta) yield { content: delta, ...extras }
        else if (promptProgress) yield { content: "", ...extras }
        else if (reasoning || finishReason || toolCallPreparations) yield { content: "", ...extras }
      }
      // A server that ends the stream without a finish reason still made its calls.
      const unfinished = toolCalls.take()
      if (unfinished) yield { content: "", toolCalls: unfinished }
    }
 catch (error) 
{
      terminalState = options?.signal?.aborted ? "cancelled" : "failed"
      attempt.finish(terminalState, error)
      throw error
    }
 finally 
{
      attempt.finish(terminalState)
    }
    return
  }
  const body = buildBlockingRequest(config, messages, request)
  logRequest(`${config.provider}/chat.completions`, body)
  if (options?.signal?.aborted) 
{
    throw new DOMException("The request was cancelled.", "AbortError")
  }
  let attemptNumber = 1
  let attempt = startSdkAttempt(trace, config, request, attemptNumber, options?.signal)
  let result: Awaited<ReturnType<typeof client.chat.completions.create>>
  try 
{
    result = await client.chat.completions.create(body)
    if (options?.signal?.aborted) 
{
      inferenceEvent(
        "provider_attempt.late_response",
        {
          operation_id: trace.operationId,
          request_id: trace.requestId,
          attempt_id: attempt.attemptId,
          reason: "cancelled-before-sdk-response"
        },
        "warn"
      )
      attempt.finish("cancelled")
      throw new DOMException("The request was cancelled.", "AbortError")
    }
    attempt.finish("completed")
  }
 catch (error) 
{
    const rejection = rejectedReasoningEffort(error)
    if (
      options?.signal?.aborted ||
      !("reasoning_effort" in body) ||
      !rejection
    ) 
{
      attempt.finish(options?.signal?.aborted ? "cancelled" : "failed", error)
      throw error
    }
    attempt.finish("retrying-compatibility", error)
    refusedReasoningEffort.add(serverKey(config))
    attemptNumber++
    inferenceEvent("provider_attempt.retry_decision", {
      operation_id: trace.operationId,
      request_id: trace.requestId,
      failed_attempt_id: attempt.attemptId,
      next_attempt_number: attemptNumber,
      reason: "reasoning-effort-unsupported",
      retry_bounded: true
    })
    if (options?.signal?.aborted) 
{
      throw new DOMException("The request was cancelled.", "AbortError")
    }
    attempt = startSdkAttempt(trace, config, request, attemptNumber, options?.signal)
    try 
{
      result = await client.chat.completions.create(
        buildBlockingRequest(config, messages, request, true)
      )
      if (options?.signal?.aborted) 
{
        attempt.finish("cancelled")
        throw new DOMException("The request was cancelled.", "AbortError")
      }
      attempt.finish("completed")
    }
 catch (retryError) 
{
      attempt.finish(options?.signal?.aborted ? "cancelled" : "failed", retryError)
      throw retryError
    }
  }
  const message = result.choices[0]?.message
  const content = message?.content
  const reasoning = reasoningOf(message)
  const usage = usageFromResponse(
    result as unknown as { usage?: StreamResponse["usage"] }
  )
  const finishReason = finishReasonOf(result.choices[0]?.finish_reason)
  const toolCalls = toolCallCollector()
  toolCalls.add(
    (
      (
        result.choices[0]?.message as
          { tool_calls?: ToolCallDelta[] } | undefined
      )?.tool_calls ?? []
    ).map((call, index) => ({ ...call, index }))
  )
  const calls = toolCalls.take()
  const extras = {
    ...(reasoning ? { reasoning } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(calls ? { toolCalls: calls } : {})
  }
  if (usage) yield { content: content || "", usage, ...extras }
  else if (content || reasoning || finishReason || calls)
    yield { content: content || "", ...extras }
}

/** What fluency.js knows a hosted API serves, for the model dropdown. */
export const hostedModels = (providerId: string): InferenceModel[] => 
{
  // The catalogue types `models` as a tuple per provider, or `true` for the
  // open-ended ones (OpenRouter); only the tuples are listable.
  const entry = (catalogue as unknown as Record<string, { models?: unknown }>)[
    providerId
  ]
  const names = Array.isArray(entry?.models)
    ? entry.models.filter((m): m is string => typeof m === "string")
    : []
  return names.map((name) => ({ id: name, name, capabilities: ["chat"] }))
}
