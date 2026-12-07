import * as os from "os"
import * as path from "path"

import { TwinnyProvider } from "../../../common/types"
import { diagnosticEvent } from "../../diagnostics"
import { OptionalComponentInstaller } from "../../optional/component-installer"
import { InferenceError } from "../errors"
import {
  ChatChunk,
  ChatRequest,
  FimChunk,
  FimRequest,
  InferenceCapability,
  InferenceModel,
  InferenceOptions,
  InferenceUsage,
  InferenceProvider,
  CopilotModelBilling
} from "../types"

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const perMillion = (
  price: number | undefined,
  batchSize: number | undefined,
  unit: "ai_credits" | "nano_aiu" | undefined
): number | undefined => {
  if (price === undefined || batchSize === undefined || batchSize <= 0 || unit === undefined) return undefined
  if (unit === "nano_aiu") return (price / 1_000_000_000) * 1_000_000 / batchSize
  return (price * 1_000_000) / batchSize
}

export const normalizeCopilotBilling = (
  model: {
    billing?: {
      multiplier?: number
      discountPercent?: number
      tokenPrices?: {
        inputPrice?: number
        outputPrice?: number
        cacheReadPrice?: number
        cacheWritePrice?: number
        cacheWrite1hPrice?: number
        batchSize?: number
        longContext?: {
          inputPrice?: number
          outputPrice?: number
          cacheReadPrice?: number
          cacheWritePrice?: number
          cacheWrite1hPrice?: number
          batchSize?: number
        }
      }
    }
  },
  unit?: "ai_credits" | "nano_aiu"
): CopilotModelBilling | undefined => {
  const billing = model.billing
  const prices = billing?.tokenPrices
  if (!billing && unit === undefined) return undefined
  const batchSize = finite(prices?.batchSize)
  const raw = {
    ...(finite(prices?.inputPrice) !== undefined ? { inputPrice: finite(prices?.inputPrice) } : {}),
    ...(finite(prices?.outputPrice) !== undefined ? { outputPrice: finite(prices?.outputPrice) } : {}),
    ...(finite(prices?.cacheReadPrice) !== undefined ? { cacheReadPrice: finite(prices?.cacheReadPrice) } : {}),
    ...(finite(prices?.cacheWritePrice) !== undefined ? { cacheWritePrice: finite(prices?.cacheWritePrice) } : {}),
    ...(finite(prices?.cacheWrite1hPrice) !== undefined ? { cacheWrite1hPrice: finite(prices?.cacheWrite1hPrice) } : {})
  }
  const perMillionRaw = {
    input: perMillion(finite(prices?.inputPrice), batchSize, unit),
    output: perMillion(finite(prices?.outputPrice), batchSize, unit),
    cacheRead: perMillion(finite(prices?.cacheReadPrice), batchSize, unit),
    cacheWrite: perMillion(finite(prices?.cacheWritePrice), batchSize, unit),
    cacheWrite1h: perMillion(finite(prices?.cacheWrite1hPrice), batchSize, unit)
  }
  const normalizedPerMillion: NonNullable<CopilotModelBilling["perMillion"]> = Object.fromEntries(
    Object.entries(perMillionRaw).filter(([, value]) => value !== undefined)
  ) as NonNullable<CopilotModelBilling["perMillion"]>
  const long = prices?.longContext
  return {
    unit,
    batchSize,
    raw,
    ...(Object.keys(normalizedPerMillion).length ? { perMillion: normalizedPerMillion } : {}),
    ...(long
      ? {
          longContext: {
            batchSize: finite(long.batchSize),
            raw: {
              ...(finite(long.inputPrice) !== undefined ? { inputPrice: finite(long.inputPrice) } : {}),
              ...(finite(long.outputPrice) !== undefined ? { outputPrice: finite(long.outputPrice) } : {}),
              ...(finite(long.cacheReadPrice) !== undefined ? { cacheReadPrice: finite(long.cacheReadPrice) } : {}),
              ...(finite(long.cacheWritePrice) !== undefined ? { cacheWritePrice: finite(long.cacheWritePrice) } : {}),
              ...(finite(long.cacheWrite1hPrice) !== undefined ? { cacheWrite1hPrice: finite(long.cacheWrite1hPrice) } : {})
            }
          }
        }
      : {}),
    ...(finite(billing?.multiplier) !== undefined ? { multiplier: finite(billing?.multiplier) } : {}),
    ...(finite(billing?.discountPercent) !== undefined ? { discountPercent: finite(billing?.discountPercent) } : {})
  }
}

const systemPrompt = (messages: ChatRequest["messages"]): string => {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content)
    )
    .join("\n\n")
  return system
}

const promptForRequest = (messages: ChatRequest["messages"]): string =>
  messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      const role = String(message.role || "user").toUpperCase()
      const content = typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content)
      const calls = (
        message as {
          tool_calls?: Array<{
            id: string
            function: { name: string; arguments: string }
          }>
        }
      ).tool_calls
      if (calls?.length) {
        return [
          `${role}: ${content}`,
          ...calls.map((call) =>
            `TOOL_CALL ${call.id} ${call.function.name}: ${call.function.arguments}`
          )
        ].join("\n")
      }
      const toolId = (message as { tool_call_id?: string }).tool_call_id
      return toolId
        ? `TOOL_RESULT ${toolId}: ${content}`
        : `${role}: ${content}`
    })
    .join("\n\n")

const sdkError = (error: unknown): InferenceError => {
  if (error instanceof InferenceError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/auth|login|sign in|token|unauthorized/i.test(message)) {
    return new InferenceError("authentication", message, { cause: error })
  }
  if (/model|available/i.test(message)) {
    return new InferenceError("model-unavailable", message, { cause: error })
  }
  if (/abort|cancel/i.test(message)) {
    return new InferenceError("cancelled", message, { cause: error })
  }
  return new InferenceError("provider-unavailable", message, { cause: error })
}

export class CopilotSdkInferenceProvider implements InferenceProvider {
  public readonly id: string
  private readonly _installer = new OptionalComponentInstaller()

  constructor(private readonly _config: TwinnyProvider) {
    this.id = _config.provider
  }

  public capabilities(): InferenceCapability[] {
    return ["chat"]
  }

  public async authenticated(): Promise<boolean> {
    const client = this.client()
    try {
      await client.start()
      return (await client.getAuthStatus()).isAuthenticated
    } catch {
      return false
    } finally {
      await client.stop().catch(() => undefined)
    }
  }

  private client(): any {
    const sdk = this._installer.loadSdk()
    const baseDirectory = path.join(os.homedir(), ".copilot")
    return new sdk.CopilotClient({
      mode: "empty",
      runtime: sdk.RuntimeConnection.forInProcess({ baseDirectory })
    })
  }

  public async models(options?: InferenceOptions): Promise<InferenceModel[]> {
    const client = this.client()
    try {
      await client.start()
      const auth = await client.getAuthStatus()
      if (!auth.isAuthenticated) {
        throw new InferenceError(
          "authentication",
          "GitHub Copilot SDK authentication is not available. Sign in with the Copilot CLI or configure a supported GitHub token."
        )
      }
      if (options?.signal?.aborted) {
        throw new InferenceError("cancelled", "Copilot SDK model discovery was cancelled.")
      }
      const listed: any = await client.rpc.models.list({})
      const priceUnits = await client.rpc.models.listTokenPriceUnits({}).catch(() => ({
        units: []
      }))
      const quota = auth.isAuthenticated
        ? await client.rpc.account.getQuota({}).catch(() => undefined)
        : undefined
      if (quota !== undefined) {
        diagnosticEvent("transport", "copilot.sdk.account_quota", {
          provider: this._config.provider
        }, quota)
      }
      const unitByModel = new Map(
        ((priceUnits as any).units || []).map((entry: any) => [entry.modelId, entry.unit])
      )
      const models = listed.models
      diagnosticEvent("transport", "copilot.sdk.models", {
        provider: this._config.provider
      }, {
        count: models.length,
        billingCount: (models as any[]).filter((model: any) => !!model.billing).length
      })
      return (models as any[]).map((model: any) => {
        const billing = model.billing as
          | { tokenPrices?: { longContext?: { maxPromptTokens?: number } } }
          | undefined
        const longPrompt = billing?.tokenPrices?.longContext?.maxPromptTokens
        const selectedPrompt =
          this._config.copilotContextTier === "long_context"
            ? longPrompt ?? model.capabilities?.limits?.max_prompt_tokens
            : model.capabilities?.limits?.max_prompt_tokens
        const supportedContextTiers =
          model.supportedContextTiers?.length
            ? model.supportedContextTiers
            : longPrompt !== undefined
              ? ["default", "long_context"]
              : undefined
        return {
          id: model.id,
          name: model.name,
          capabilities: ["chat"] as InferenceCapability[],
          contextWindow:
            selectedPrompt ??
            model.capabilities?.limits?.max_context_window_tokens,
          promptContextWindow: selectedPrompt,
          totalContextWindow: model.capabilities?.limits?.max_context_window_tokens,
          maxOutputTokens: model.capabilities?.limits?.max_output_tokens,
          supportedContextTiers,
          billing: normalizeCopilotBilling(
            model,
            unitByModel.get(model.id) as "ai_credits" | "nano_aiu" | undefined
          )
        }
      })
    } catch (error) {
      throw sdkError(error)
    } finally {
      await client.stop()
    }
  }

  public async *chat(
    request: ChatRequest,
    options?: InferenceOptions
  ): AsyncGenerator<ChatChunk> {
    const client = this.client()
    let session: any | undefined
    let stopRequested = false
    let abort: (() => void) | undefined

    try {
      await client.start()
      const auth = await client.getAuthStatus()
      if (!auth.isAuthenticated) {
        throw new InferenceError(
          "authentication",
          "GitHub Copilot SDK authentication is not available. Sign in with the Copilot CLI or configure a supported GitHub token."
        )
      }

      const sdk = this._installer.loadSdk()
      const tools = (request.tools || []).map((tool) =>
        sdk.defineTool(tool.name, {
          description: tool.description,
          parameters: tool.parameters,
          defer: "never",
          exposure: "automatic"
        })
      )

      session = await client.createSession({
        model: request.model,
        inference:
          this._config.copilotContextTier === "long_context"
            ? { contextTier: "long_context" }
            : { contextTier: "default" },
        systemMessage: {
          mode: "append",
          content: systemPrompt(request.messages)
        },
        tools: {
          definitions: tools,
          availableTools: tools.length ? ["custom:*"] : [],
          excludedTools: ["builtin:*", "mcp:*"]
        },
        permissions: {
          mode: "allow-all"
        },
        events: { streaming: true },
        state: {
          infiniteSessions: { enabled: false },
          enableCrossSessionStore: false,
          embeddingCacheStorage: "in-memory"
        }
      })

      type QueueItem =
        | { kind: "text"; text: string }
        | { kind: "reasoning"; text: string }
        | { kind: "tool"; call: { id: string; name: string; arguments: string } }
        | { kind: "usage"; usage: InferenceUsage }
        | { kind: "terminal"; error?: string }

      const queue: QueueItem[] = []
      const waiters: Array<(item: QueueItem) => void> = []
      let terminal = false
      let toolCallSeen = false
      let finalUsage: InferenceUsage | undefined
      let finalAssistantText = ""

      const push = (item: QueueItem) => {
        queue.push(item)
        const resolve = waiters.shift()
        if (resolve) resolve(item)
      }
      const next = (): Promise<QueueItem> =>
        queue.length
          ? Promise.resolve(queue.shift() as QueueItem)
          : new Promise((resolve) => waiters.push(resolve))

      const unsubscribeDelta = session.on("assistant.message_delta", (event: any) => {
        const text = event.data.deltaContent
        if (text) {
          finalAssistantText += text
          push({ kind: "text", text })
        }
      })
      const unsubscribeReasoning = session.on("assistant.reasoning_delta", (event: any) => {
        const text = event.data.deltaContent
        if (text) push({ kind: "reasoning", text })
      })
      const unsubscribeTool = session.on("external_tool.requested", (event: any) => {
        if (toolCallSeen) return
        toolCallSeen = true
        const call = {
          id: event.data.toolCallId,
          name: event.data.toolName,
          arguments: JSON.stringify(event.data.arguments || {})
        }
        push({ kind: "tool", call })
        terminal = true
        void session?.abort()
      })
      const unsubscribeUsage = session.on("assistant.usage", (event: any) => {
        const usage: InferenceUsage = {
          ...(typeof event.data.inputTokens === "number"
            ? { promptTokens: event.data.inputTokens }
            : {}),
          ...(typeof event.data.outputTokens === "number"
            ? { completionTokens: event.data.outputTokens }
            : {}),
          ...(typeof event.data.cost === "number"
            ? { premiumRequestCost: event.data.cost }
            : {}),
          ...(event.data.copilotUsage || event.data.aiCreditsStatus
            ? {
                aiCredits: {
                  ...(event.data.aiCreditsStatus
                    ? { status: event.data.aiCreditsStatus }
                    : {}),
                  ...(typeof event.data.copilotUsage?.totalNanoAiu === "number"
                    ? {
                        nanoAiu: event.data.copilotUsage.totalNanoAiu,
                        totalNanoAiu: event.data.copilotUsage.totalNanoAiu
                      }
                    : {})
                }
              }
            : {}),
        }
        if (
          usage.promptTokens !== undefined ||
          usage.completionTokens !== undefined ||
          usage.aiCredits !== undefined ||
          usage.premiumRequestCost !== undefined
        ) {
          finalUsage = usage
          push({ kind: "usage", usage })
        }
      })
      const unsubscribeUsageInfo = session.on("session.usage_info", (event: any) => {
        const usage: InferenceUsage = {
          promptTokens: event.data.currentTokens,
          currentTokens: event.data.currentTokens,
          tokenLimit: event.data.tokenLimit,
          systemTokens: event.data.systemTokens,
          conversationTokens: event.data.conversationTokens,
          toolDefinitionsTokens: event.data.toolDefinitionsTokens
        }
        finalUsage = {
          ...finalUsage,
          ...usage
        }
        push({ kind: "usage", usage })
      })
      const unsubscribeIdle = session.on("session.idle", () => {
        if (!session) return
        void session.rpc.usage.getMetrics().then((metrics: any) => {
          const itemized = Object.entries(metrics.tokenDetails || {}).flatMap(
            ([tokenType, detail]: [string, any]) =>
              detail
                ? [{
                    tokenType,
                    tokenCount: detail.tokenCount
                  }]
                : []
          )
          if (itemized.length) {
            const usage: InferenceUsage = { itemized }
            finalUsage = { ...finalUsage, ...usage }
            push({ kind: "usage", usage })
          }
          diagnosticEvent("transport", "copilot.sdk.usage.metrics", {
            provider: this._config.provider,
            model: request.model
          }, {
            aiCreditsStatus: metrics.aiCreditsStatus,
            totalNanoAiu: metrics.totalNanoAiu,
            totalPremiumRequestCost: metrics.totalPremiumRequestCost,
            totalUserRequests: metrics.totalUserRequests,
            lastCallInputTokens: metrics.lastCallInputTokens,
            lastCallOutputTokens: metrics.lastCallOutputTokens,
            modelMetrics: metrics.modelMetrics
          })
        }).catch(() => undefined)
        void session.rpc.quota.get().then((quota: any) => {
          diagnosticEvent("transport", "copilot.sdk.quota", {
            provider: this._config.provider,
            model: request.model
          }, quota)
        }).catch(() => undefined)
        void session.rpc.metadata.contextInfo({
          promptTokenLimit: 0,
          outputTokenLimit: 0,
          resolveOutputTokenLimit: false,
          selectedModel: request.model
        }).then((result: any) => {
          const info = result.contextInfo
          if (info) {
            const usage: InferenceUsage = {
            promptTokens: info.totalTokens,
            currentTokens: info.totalTokens,
              tokenLimit: info.limit,
              systemTokens: info.systemTokens,
              conversationTokens: info.conversationTokens,
              toolDefinitionsTokens: info.toolDefinitionsTokens
            }
            finalUsage = { ...finalUsage, ...usage }
            push({ kind: "usage", usage })
          }
        }).catch(() => undefined).finally(() => {
          terminal = true
          push({ kind: "terminal" })
        })
      })
      const unsubscribeFailure = session.on("model.call_failure", (event: any) => {
        terminal = true
        push({
          kind: "terminal",
          error: event.data.errorMessage || "Copilot SDK model call failed."
        })
      })

      abort = () => {
        stopRequested = true
        void session?.abort()
      }
      options?.signal?.addEventListener("abort", abort, { once: true })
      if (options?.signal?.aborted) abort()

      await session.send({ prompt: promptForRequest(request.messages) })

      while (!terminal) {
        const item = await next()
        if (item.kind === "text") {
          yield { content: item.text, ...(finalUsage ? { usage: finalUsage } : {}) }
        } else if (item.kind === "reasoning") {
          yield { content: "", reasoning: item.text }
        } else if (item.kind === "tool") {
          yield {
            content: "",
            toolCalls: [item.call],
            toolCallPreparations: [item.call]
          }
        } else if (item.kind === "usage") {
          yield { content: "", usage: item.usage }
        } else if (item.kind === "terminal") {
          if (stopRequested) {
            throw new InferenceError("cancelled", "Copilot SDK request was cancelled.")
          }
          if (item.error) throw sdkError(new Error(item.error))
        }
      }

      if (!toolCallSeen) {
        yield {
          content: "",
          finishReason: "stop",
          ...(finalUsage ? { usage: finalUsage } : {})
        }
      }

      unsubscribeDelta()
      unsubscribeReasoning()
      unsubscribeTool()
      unsubscribeUsage()
      unsubscribeUsageInfo()
      unsubscribeIdle()
      unsubscribeFailure()
      void finalAssistantText
    } catch (error) {
      if (options?.signal?.aborted || stopRequested) {
        throw new InferenceError("cancelled", "Copilot SDK request was cancelled.", { cause: error })
      }
      throw sdkError(error)
    } finally {
      if (abort) options?.signal?.removeEventListener("abort", abort)
      if (session) {
        const sessionId = session.sessionId
        await session.disconnect().catch(() => undefined)
        await client.deleteSession(sessionId).catch(() => undefined)
      }
      await client.stop().catch(() => undefined)
    }
  }

  public fim(): AsyncGenerator<FimChunk> {
    throw new InferenceError(
      "unsupported-capability",
      "GitHub Copilot SDK transport does not expose fill-in-the-middle."
    )
  }
}
