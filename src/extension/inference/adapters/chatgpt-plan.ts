import { logger } from "../../../common/logger"
import { MoriartyProvider } from "../../../common/types"
import { diagnosticEvent } from "../../diagnostics"
import { InferenceError } from "../errors"
import { createInferenceTrace, inferenceEvent, startInferenceAttempt } from "../trace"
import {
  ChatChunk,
  ChatFinishReason,
  ChatRequest,
  ChatToolCall,
  FimChunk,
  FimRequest,
  InferenceCapability,
  InferenceModel,
  InferenceOptions,
  InferenceProvider,
  InferenceUsage
} from "../types"

import { responseError } from "./json-stream"
import { toResponsesInput } from "./responses-input"
import { responseEvents } from "./responses-stream"

const MODELS_URL = "https://api.openai.com/v1/models"
const RESPONSES_URL = "https://api.openai.com/v1/responses"

const COMPLETION_INSTRUCTIONS = [
  "You are an inline code completion engine.",
  "Return only code that belongs at the cursor.",
  "Do not explain the answer and do not use Markdown fences.",
  "Do not repeat existing prefix or suffix.",
  "Prefer the smallest useful continuation.",
  "Respect the language, surrounding style, types, imports and repository context."
].join("\n")

export interface ChatGPTPlanAccess {
  getAccessToken(): Promise<string>
}

let accessFactory: (() => ChatGPTPlanAccess) | undefined

/** Installed by the extension host; the headless gateway never owns OAuth state. */
export const setChatGPTPlanAccessFactory = (
  factory: (() => ChatGPTPlanAccess) | undefined
) => 
{
  accessFactory = factory
}

export interface ChatGPTPlanEndpoints {
  models?: string
  responses?: string
}

const SENSITIVE_MODEL_METADATA_KEY =
  /^(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|account|account[-_]?id|account[-_]?identifier|organization|organization[-_]?id|organization[-_]?identifier|user|user[-_]?id|user[-_]?identifier|subject|email|email[-_]?address)$/i

export const redactChatGPTPlanModelMetadata = (value: unknown): unknown => 
{
  if (Array.isArray(value)) return value.map((entry) => redactChatGPTPlanModelMetadata(entry))
  if (value && typeof value === "object") 
{
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        SENSITIVE_MODEL_METADATA_KEY.test(key)
          ? "[REDACTED]"
          : redactChatGPTPlanModelMetadata(entry)
      ])
    )
  }
  return value
}

const defaultAccess = (): ChatGPTPlanAccess => 
{
  if (!accessFactory) 
{
    throw new InferenceError(
      "authentication",
      "Moriarty has no ChatGPT Plan authentication session."
    )
  }
  return accessFactory()
}

const authError = (error: unknown) => 
{
  if (error instanceof InferenceError) return error
  return new InferenceError(
    "authentication",
    error instanceof Error ? error.message : String(error),
    { cause: error }
  )
}

const completionInput = (request: FimRequest): string => 
{
  const context = request.context
  if (!context) 
{
    return [
      "PREFIX",
      "--------",
      request.prefix || request.prompt,
      "--------",
      "",
      "SUFFIX",
      "--------",
      request.suffix || "",
      "--------"
    ].join("\n")
  }

  const sections: string[] = []
  if (context.language) sections.push(`Language: ${context.language}`)
  if (context.fileName) sections.push(`File: ${context.fileName}`)
  if (context.repoName) sections.push(`Repository: ${context.repoName}`)
  if (context.files?.length) 
{
    sections.push(
      "RELATED CONTEXT",
      ...context.files.map(
        (file) => `--- ${file.name} ---\n${file.text.trimEnd()}`
      )
    )
  }
  sections.push(
    "PREFIX",
    "--------",
    context.prefix,
    "--------",
    "",
    "SUFFIX",
    "--------",
    context.suffix,
    "--------"
  )
  return sections.join("\n\n")
}

const failure = (event: {
  code?: string | null
  response?: { error?: { code?: string; message?: string } | null }
  error?: { code?: string; message?: string }
  message?: string
}) => 
{
  const problem = event.response?.error || event.error
  const code = problem?.code || event.code || undefined
  const message = problem?.message || event.message || "The response failed."
  const error = new Error(code ? `${code}: ${message}` : message) as Error & {
    code?: string
  }
  error.code = code
  return error
}

export class ChatGPTPlanInferenceProvider implements InferenceProvider 
{
  public readonly id: string

  constructor(
    private readonly _config: MoriartyProvider,
    private readonly _access?: ChatGPTPlanAccess,
    private readonly _endpoints: ChatGPTPlanEndpoints = {}
  ) 
{
    this.id = _config.provider
  }

  public capabilities(): InferenceCapability[] 
{
    return ["fim", "chat"]
  }

  public async models(options?: InferenceOptions): Promise<InferenceModel[]> 
{
    let token: string
    try 
{
      token = await (this._access || defaultAccess()).getAccessToken()
    }
 catch (error) 
{
      throw authError(error)
    }
    const response = await fetch(this._endpoints.models || MODELS_URL, {
      headers: { Authorization: `Bearer ${token}` },
      signal: options?.signal
    })
    if (!response.ok) throw await responseError(response)
    const raw = await response.text()
    let payload: {
      models?: Array<{
        slug?: string
        display_name?: string
        visibility?: string
        [key: string]: unknown
      }>
    }
    try 
{
      payload = JSON.parse(raw) as typeof payload
    }
 catch (error) 
{
      logger.trace(
        `[Inference] ${JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "chatgpt_plan.models.response",
          status: response.status,
          payloadType: "invalid-json",
          payload: "[REDACTED]"
        })}`
      )
      throw error
    }
    const safePayload = redactChatGPTPlanModelMetadata(payload)
    inferenceEvent("chatgpt_plan.models.response", {
      provider: this._config.provider,
      status: response.status,
      payload: safePayload
    })
    diagnosticEvent("transport", "chatgpt_plan.models.response", {
      provider: this._config.provider,
      model: this._config.modelName
    }, {
      status: response.status,
      payload: safePayload
    })
    return (payload.models || [])
      .filter((model) => model.visibility === "list" && !!model.slug)
      .map((model) => ({
        id: model.slug as string,
        name: model.display_name || (model.slug as string),
        capabilities: ["fim", "chat"] as InferenceCapability[]
      }))
  }

  /**
   * Chat through the same plan-sharing Responses route as FIM. Request
   * policy remains deliberately narrower than the API-key adapter: the
   * subscription route has rejected otherwise valid API fields in practice.
   */
  public async *chat(
    request: ChatRequest,
    options?: InferenceOptions
  ): AsyncGenerator<ChatChunk> 
{
    let token: string
    try 
{
      token = await (this._access || defaultAccess()).getAccessToken()
    }
 catch (error) 
{
      throw authError(error)
    }

    const { instructions, input } = toResponsesInput(request.messages)
    const body = {
      model: request.model || this._config.modelName,
      input,
      ...(instructions ? { instructions } : {}),
      store: false,
      stream: true,
      ...(request.tools?.length
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              strict: false
            }))
          }
        : {}),
      ...(this._config.reasoningEffort
        ? { reasoning: { effort: this._config.reasoningEffort } }
        : {})
    }
    const url = this._endpoints.responses || RESPONSES_URL
    const trace = createInferenceTrace(options?.trace)
    const attempt = startInferenceAttempt(trace, {
      provider: this._config.provider,
      endpoint: url,
      model: body.model
    })
    diagnosticEvent("prompts", "provider.boundary.request", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      step: trace.toolLoopStep
    }, { provider: this._config.provider, model: body.model, url, payload: body })
    diagnosticEvent("transport", "provider.boundary.raw_request", {
      operationId: trace.operationId,
      requestId: trace.requestId,
      step: trace.toolLoopStep
    }, { provider: this._config.provider, model: body.model, url, payload: body })
    let state = "consumer-stopped"
    let failureReason: unknown
    try 
{
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: options?.signal
      })
      attempt.response(response)
      if (!response.ok) throw await responseError(response)
      if (!response.body)
        throw new Error("OpenAI answered without a response stream.")

      // Plan-sharing may report a terminal account or usage failure after
      // sending deltas. Hold everything until response.completed so a failed
      // response cannot become part of the saved conversation.
      const text: string[] = []
      const reasoning: string[] = []
      const calls: ChatToolCall[] = []
      const preparing = new Map<string, ChatToolCall>()
      for await (const event of responseEvents(response.body)) 
{
        attempt.firstResponse(event.type)
        diagnosticEvent("transport", "provider.raw_event", {
          operationId: trace.operationId,
          requestId: trace.requestId,
          step: trace.toolLoopStep
        }, { event })
        if (options?.signal?.aborted) 
{
          state = "cancelled"
          return
        }
        switch (event.type) 
{
          case "response.output_text.delta":
          case "response.refusal.delta":
            if (event.delta) text.push(event.delta)
            break
          case "response.reasoning_summary_text.delta":
            if (event.delta) reasoning.push(event.delta)
            break
          case "response.output_item.added": {
            if (event.item?.type === "function_call") 
{
              const item = event.item as typeof event.item & { id?: string }
              const id = item.call_id || item.id || `call_${preparing.size}`
              const existing = preparing.get(id) ?? { id, name: "", arguments: "" }
              if (event.item.name) existing.name = event.item.name
              preparing.set(id, existing)
              if (item.id) preparing.set(item.id, existing)
              if (item.call_id) preparing.set(item.call_id, existing)
              if (existing.name) yield {
                content: "",
                toolCallPreparations: [{ ...existing, arguments: existing.arguments }]
              }
            }
            break
          }
          case "response.function_call_arguments.delta": {
            const argumentEvent = event as typeof event & { item_id?: string }
            if (typeof argumentEvent.item_id === "string" && typeof argumentEvent.delta === "string") 
{
              const id = argumentEvent.item_id
              const existing = preparing.get(id) ?? { id, name: "", arguments: "" }
              existing.arguments += argumentEvent.delta
              preparing.set(id, existing)
              if (existing.name) yield {
                content: "",
                toolCallPreparations: [{ ...existing, arguments: existing.arguments }]
              }
            }
            break
          }
          case "response.output_item.done": {
            if (event.item?.type === "function_call" && event.item.name) 
{
              const item = event.item as typeof event.item & { id?: string }
              const id = item.call_id || item.id || `call_${calls.length}`
              const rawArguments = event.item.arguments ?? ""
              const call = {
                id,
                name: event.item.name,
                arguments: rawArguments
              }
              preparing.set(id, call)
              calls.push(call)
              diagnosticEvent("transport", "provider.tool_call.delta", {
                operationId: trace.operationId,
                requestId: trace.requestId,
                step: trace.toolLoopStep
              }, {
                callId: id,
                name: call.name,
                rawArguments
              })
            }
            break
          }
          case "response.completed": {
            state = "completed"
            const usage: InferenceUsage | undefined = event.response?.usage
              ? {
                  promptTokens: event.response.usage.input_tokens,
                  completionTokens: event.response.usage.output_tokens
                }
              : undefined
            if (text.length) yield { content: text.join("") }
            if (reasoning.length) 
{
              yield { content: "", reasoning: reasoning.join("") }
            }
            const finishReason: ChatFinishReason = "stop"
            diagnosticEvent("transport", "provider.response.completed", {
              operationId: trace.operationId,
              requestId: trace.requestId,
              step: trace.toolLoopStep
            }, {
              finishReason,
              usage,
              assistantTextLength: text.join("").length,
              reasoningLength: reasoning.join("").length,
              toolCallCount: calls.length
            })
            yield {
              content: "",
              finishReason,
              ...(usage ? { usage } : {}),
              ...(calls.length ? { toolCalls: [...calls] } : {})
            }
            return
          }
          case "response.failed":
          case "error":
            throw failure(event)
          case "response.incomplete":
            throw new Error(
              `ChatGPT Plan response was incomplete${event.response?.incomplete_details?.reason ? `: ${event.response.incomplete_details.reason}` : ""}.`
            )
        }
      }
      throw new Error("ChatGPT Plan response ended without response.completed.")
    }
 catch (error) 
{
      state = options?.signal?.aborted ? "cancelled" : "failed"
      failureReason = error
      throw error
    }
 finally 
{
      if (options?.signal?.aborted && state === "consumer-stopped")
        state = "cancelled"
      attempt.finish(state, failureReason)
    }
  }

  public async *fim(
    request: FimRequest,
    options?: InferenceOptions
  ): AsyncGenerator<FimChunk> 
{
    let token: string
    try 
{
      token = await (this._access || defaultAccess()).getAccessToken()
    }
 catch (error) 
{
      throw authError(error)
    }

    const body = {
      model: request.model || this._config.modelName,
      instructions: COMPLETION_INSTRUCTIONS,
      input: [
        {
          role: "user",
          content: completionInput(request)
        }
      ],
      store: false,
      stream: true,
      ...(this._config.reasoningEffort
        ? { reasoning: { effort: this._config.reasoningEffort } }
        : {})
    }

    const url = this._endpoints.responses || RESPONSES_URL
    const trace = createInferenceTrace(options?.trace)
    const attempt = startInferenceAttempt(trace, {
      provider: this._config.provider,
      endpoint: url,
      model: body.model
    })
    let state = "consumer-stopped"
    let failureReason: unknown
    const started = Date.now()
    let firstDeltaAt: number | undefined
    try 
{
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: options?.signal
      })
      attempt.response(response)
      if (!response.ok) throw await responseError(response)
      if (!response.body)
        throw new Error("OpenAI answered without a response stream.")

      const deltas: string[] = []
      for await (const event of responseEvents(response.body)) 
{
        attempt.firstResponse(event.type)
        if (options?.signal?.aborted) 
{
          state = "cancelled"
          return
        }
        switch (event.type) 
{
          case "response.output_text.delta":
            if (event.delta) 
{
              if (firstDeltaAt === undefined) 
{
                firstDeltaAt = Date.now()
                attempt.firstResponse("response.output_text.delta")
                logger.trace(
                  `ChatGPT Plan FIM first text in ${firstDeltaAt - started}ms`
                )
              }
              // Plan-sharing streams may emit text before a terminal usage
              // failure. Keep it private until response.completed proves the
              // request succeeded so early consumers cannot accept stale text.
              deltas.push(event.delta)
            }
            break
          case "response.completed": {
            state = "completed"
            const usage = event.response?.usage
            const text = deltas.join("")
            if (text) yield { text }
            yield {
              text: "",
              ...(usage
                ? {
                    usage: {
                      promptTokens: usage.input_tokens,
                      completionTokens: usage.output_tokens
                    }
                  }
                : {})
            }
            logger.trace(
              `ChatGPT Plan FIM completed in ${Date.now() - started}ms`
            )
            return
          }
          case "response.failed":
          case "error":
            throw failure(event)
          case "response.incomplete":
            throw new Error(
              `ChatGPT Plan response was incomplete${event.response?.incomplete_details?.reason ? `: ${event.response.incomplete_details.reason}` : ""}.`
            )
        }
      }
      throw new Error("ChatGPT Plan response ended without response.completed.")
    }
 catch (error) 
{
      state = options?.signal?.aborted ? "cancelled" : "failed"
      failureReason = error
      throw error
    }
 finally 
{
      if (options?.signal?.aborted && state === "consumer-stopped")
        state = "cancelled"
      attempt.finish(state, failureReason)
    }
  }
}
