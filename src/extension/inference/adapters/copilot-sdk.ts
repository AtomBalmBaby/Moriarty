import * as os from "os"
import * as path from "path"

import { TwinnyProvider } from "../../../common/types"
import { diagnosticEvent } from "../../diagnostics"
import {
  COPILOT_SDK_VERSION,
  LoadedCopilotSdk,
  OptionalComponentInstaller,
  sharedCopilotSdkClient
} from "../../optional/component-installer"
import { CopilotSdkResidentToolTracker } from "./copilot-sdk-resident"
import { CopilotSdkEventDeduper, CopilotSdkTextAggregator } from "./copilot-sdk-stream"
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
  unit?: "ai_credits" | "nano_aiu",
  refreshedAt: number = Date.now()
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
    refreshedAt,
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

const prefixStable = (
  previous: ChatRequest["messages"],
  current: ChatRequest["messages"]
): boolean =>
  previous.length <= current.length &&
  previous.every((message, index) =>
    JSON.stringify(message) === JSON.stringify(current[index])
  )

export const promptDeltaForRequest = (
  messages: ChatRequest["messages"],
  previous: ChatRequest["messages"]
): string => {
  if (!previous.length) return promptForRequest(messages)
  if (!prefixStable(previous, messages)) return promptForRequest(messages)
  if (previous.length === messages.length) return ""
  return promptForRequest(messages.slice(previous.length))
}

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

interface CopilotSdkSessionSlot {
  session: any
  client: any
  lastUsedAt: number
  previousMessages: ChatRequest["messages"]
  toolResults: CopilotSdkResidentToolTracker
}

const sessionSlots = new Map<string, CopilotSdkSessionSlot>()

const operationKey = (options?: InferenceOptions): string =>
  options?.trace?.operationId || "standalone"

declare const __TWINNY_BUILD_REVISION__: string | undefined
declare const __TWINNY_PACKAGE_VERSION__: string | undefined

export const copilotSdkBundleFingerprint = (): string =>
  `${typeof __TWINNY_PACKAGE_VERSION__ === "string" ? __TWINNY_PACKAGE_VERSION__ : "unknown"}@` +
  `${typeof __TWINNY_BUILD_REVISION__ === "string" ? __TWINNY_BUILD_REVISION__.slice(0, 16) : "unknown"}`

const pruneSessionSlots = () => {
  const now = Date.now()
  for (const [key, slot] of sessionSlots) {
    if (now - slot.lastUsedAt > 10 * 60 * 1000) {
      void slot.session.disconnect?.().catch(() => undefined)
      sessionSlots.delete(key)
    }
  }
  while (sessionSlots.size > 8) {
    const oldest = [...sessionSlots.entries()].sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt
    )[0]
    if (!oldest) break
    void oldest[1].session.disconnect?.().catch(() => undefined)
    sessionSlots.delete(oldest[0])
  }
}

export interface CopilotSdkProviderDependencies {
  loadSdk?: () => LoadedCopilotSdk
  client?: () => { client: any; startPromise: Promise<void> }
  acknowledgementTimeoutMs?: number
  reconciliationTimeoutMs?: number
  resumptionTimeoutMs?: number
}

export class CopilotSdkInferenceProvider implements InferenceProvider {
  public readonly id: string
  private readonly _installer = new OptionalComponentInstaller()
  private readonly _dependencies: CopilotSdkProviderDependencies
  private _startupLogged = false

  constructor(
    private readonly _config: TwinnyProvider,
    dependencies: CopilotSdkProviderDependencies = {}
  ) {
    this.id = _config.provider
    this._dependencies = dependencies
  }

  public capabilities(): InferenceCapability[] {
    return ["chat"]
  }

  public async authenticated(): Promise<boolean> {
    this.logStartup()
    const shared = this.client()
    const client = shared.client
    try {
      await shared.startPromise
      return (await client.getAuthStatus()).isAuthenticated
    } catch {
      return false
    }
  }

  private client(): { client: any; startPromise: Promise<void> } {
    return this._dependencies.client?.() ?? sharedCopilotSdkClient(this._installer)
  }

  private loadSdk(): LoadedCopilotSdk {
    return this._dependencies.loadSdk?.() ?? this._installer.loadSdk()
  }

  private logStartup(): void {
    if (this._startupLogged) return
    this._startupLogged = true
    const installed = this._installer.verifyInstalled()
    diagnosticEvent("transport", "copilot.sdk.provider.startup", {
      provider: this._config.provider
    }, {
      bundle: copilotSdkBundleFingerprint(),
      packageVersion: typeof __TWINNY_PACKAGE_VERSION__ === "string" ? __TWINNY_PACKAGE_VERSION__ : "unknown",
      buildRevision: typeof __TWINNY_BUILD_REVISION__ === "string" ? __TWINNY_BUILD_REVISION__ : "unknown",
      sdkPinnedVersion: COPILOT_SDK_VERSION,
      sdkInstalledVersion: installed?.version,
      sdkInstalled: !!installed
    })
  }

  public async models(options?: InferenceOptions): Promise<InferenceModel[]> {
    this.logStartup()
    const shared = this.client()
    const client = shared.client
    try {
      await shared.startPromise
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
      const refreshedAt = Date.now()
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
            unitByModel.get(model.id) as "ai_credits" | "nano_aiu" | undefined,
            refreshedAt
          )
        }
      })
    } catch (error) {
      throw sdkError(error)
    } finally {
      // The shared client remains resident for the VS Code process.
    }
  }

  public async *chat(
    request: ChatRequest,
    options?: InferenceOptions
  ): AsyncGenerator<ChatChunk> {
    this.logStartup()
    const startedAt = Date.now()
    let shouldDisconnectSession = false
    let clientReadyAt: number | undefined
    let sessionCreatedAt: number | undefined
    let submittedAt: number | undefined
    let firstEventAt: number | undefined
    let completedAt: number | undefined
    let rawTextDeltaCount = 0
    let rawReasoningDeltaCount = 0
    let completedSnapshotCount = 0
    const textEventDeduper = new CopilotSdkEventDeduper()
    const reasoningEventDeduper = new CopilotSdkEventDeduper()
    const shared = this.client()
    const client = shared.client
    let session: any | undefined
    let stopRequested = false
    let abort: (() => void) | undefined

    try {
      await shared.startPromise
      clientReadyAt = Date.now()
      const auth = await client.getAuthStatus()
      if (!auth.isAuthenticated) {
        throw new InferenceError(
          "authentication",
          "GitHub Copilot SDK authentication is not available. Sign in with the Copilot CLI or configure a supported GitHub token."
        )
      }

      const sdk = this.loadSdk()
      const tools = (request.tools || []).map((tool) =>
        sdk.defineTool(tool.name, {
          description: tool.description,
          parameters: tool.parameters,
          defer: "never",
          exposure: "automatic"
        })
      )

      pruneSessionSlots()
      // Resident SDK sessions have proven unable to deterministically resume
      // externally handled Moriarty tools. Use a fresh transport session for
      // every Moriarty request and send Moriarty's authoritative transcript.
      const key = "standalone"
      let residentContextReplaced = false
      let slot = key !== "standalone" ? sessionSlots.get(key) : undefined
      if (slot && slot.previousMessages.length &&
        !prefixStable(slot.previousMessages, request.messages)) {
        await slot.toolResults.reconcile(slot.session).catch(() => undefined)
        slot.toolResults.markSessionReplaced("Moriarty context no longer has a stable prefix")
        diagnosticEvent("transport", "copilot.sdk.resident_context.replaced", {
          provider: this._config.provider,
          model: request.model
        }, {
          bundle: copilotSdkBundleFingerprint(),
          previousMessageCount: slot.previousMessages.length,
          currentMessageCount: request.messages.length
        })
        residentContextReplaced = true
        await slot.session.disconnect?.().catch(() => undefined)
        sessionSlots.delete(key)
        slot = undefined
      }
      if (!slot) {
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
        slot = {
          session,
          client,
          lastUsedAt: Date.now(),
          previousMessages: [],
          toolResults: new CopilotSdkResidentToolTracker({
            acknowledgementTimeoutMs: this._dependencies.acknowledgementTimeoutMs,
            reconciliationTimeoutMs: this._dependencies.reconciliationTimeoutMs,
            signal: options?.signal,
            onDiagnostic: (event, detail) => diagnosticEvent("transport", event, {
              provider: this._config.provider,
              model: request.model
            }, { bundle: copilotSdkBundleFingerprint(), ...detail })
          })
        }
        if (key !== "standalone") sessionSlots.set(key, slot)
        shouldDisconnectSession = true
        sessionCreatedAt = Date.now()
      } else {
        session = slot.session
      }

      type QueueItem =
        | { kind: "text"; text: string }
        | { kind: "reasoning"; text: string }
        | { kind: "tool"; call: { id: string; name: string; arguments: string } }
        | { kind: "usage"; usage: InferenceUsage }
        | { kind: "terminal"; error?: string }

      const queue: QueueItem[] = []
      const waiters: Array<(item: QueueItem) => void> = []
      let terminal = false
      let receivedToolCall = false
      let receivedToolResult = false
      let finalUsage: InferenceUsage | undefined
      let finalAssistantText = ""
      const emittedToolCallIds = new Set<string>()
      let snapshotToolRequests: Array<{
        toolCallId: string
        name: string
        arguments?: unknown
      }> = []
      let snapshotTerminalInProgress = false
      let resumptionState: "not_started" | "waiting" | "resumed" | "failed" | "uncertain" = "not_started"
      let resumptionTimer: ReturnType<typeof setTimeout> | undefined
      const textAggregator = new CopilotSdkTextAggregator()

      const beginResumptionWait = (state: "waiting" | "uncertain"): void => {
        if (resumptionState === "resumed") return
        resumptionState = state
        if (resumptionTimer) clearTimeout(resumptionTimer)
        resumptionTimer = setTimeout(() => {
          if (terminal || resumptionState === "resumed") return
          resumptionState = "uncertain"
          terminal = true
          const reason = state === "uncertain"
            ? "The SDK tool-result delivery remains uncertain; no Moriarty tool was re-executed."
            : "The SDK did not emit resumed inference after acknowledged tool-result delivery."
          push({ kind: "terminal", error: reason })
          diagnosticEvent("transport", "copilot.sdk.resumption.timeout", {
            provider: this._config.provider,
            model: request.model
          }, {
            bundle: copilotSdkBundleFingerprint(),
            resumptionWaitState: state,
            resumptionTimeoutMs: this._dependencies.resumptionTimeoutMs ?? 120000
          })
        }, this._dependencies.resumptionTimeoutMs ?? 120000)
      }

      const markResumed = (): void => {
        if (resumptionState === "not_started") return
        resumptionState = "resumed"
        if (resumptionTimer) {
          clearTimeout(resumptionTimer)
          resumptionTimer = undefined
        }
        diagnosticEvent("transport", "copilot.sdk.resumption.observed", {
          provider: this._config.provider,
          model: request.model
        }, { bundle: copilotSdkBundleFingerprint() })
      }

      slot?.toolResults.setOnAcknowledged(() => {
        receivedToolResult = true
        beginResumptionWait("waiting")
      })

      const push = (item: QueueItem) => {
        const resolve = waiters.shift()
        if (resolve) resolve(item)
        else queue.push(item)
      }
      const next = (): Promise<QueueItem> =>
        queue.length
          ? Promise.resolve(queue.shift() as QueueItem)
          : new Promise((resolve) => waiters.push(resolve))

      const unsubscribeDelta = session.on("assistant.message_delta", (event: any) => {
        rawTextDeltaCount++
        if (!textEventDeduper.first(event.id)) return
        const text = textAggregator.delta(event.data.messageId || "default", event.data.deltaContent)
        if (text) {
          if (firstEventAt === undefined) firstEventAt = Date.now()
          finalAssistantText += text
          markResumed()
          push({ kind: "text", text })
        }
      })
      const unsubscribeCompletedMessage = session.on("assistant.message", (event: any) => {
        completedSnapshotCount++
        const requests = Array.isArray(event.data.toolRequests)
          ? event.data.toolRequests as Array<{
              toolCallId: string
              name: string
              arguments?: unknown
            }>
          : []
        if (requests.length) {
          receivedToolCall = true
          markResumed()
          for (const requestItem of requests) {
            snapshotToolRequests.push(requestItem)
            slot?.toolResults.observeSnapshot(
              requestItem.toolCallId,
              requestItem.name,
              requestItem.arguments
            )
          }
          if (snapshotTerminalInProgress) return
          snapshotTerminalInProgress = true
          void Promise.resolve(slot?.toolResults.reconcile(session)).then(() => {
            const unique = new Map<string, {
              toolCallId: string
              name: string
              arguments?: unknown
            }>()
            for (const requestItem of snapshotToolRequests) {
              if (!unique.has(requestItem.toolCallId)) unique.set(requestItem.toolCallId, requestItem)
            }
            snapshotToolRequests = []
            for (const requestItem of unique.values()) {
              if (emittedToolCallIds.has(requestItem.toolCallId)) continue
              emittedToolCallIds.add(requestItem.toolCallId)
              const args =
                typeof requestItem.arguments === "string"
                  ? requestItem.arguments
                  : JSON.stringify(requestItem.arguments || {})
              push({
                kind: "tool",
                call: {
                  id: requestItem.toolCallId,
                  name: requestItem.name,
                  arguments: args
                }
              })
            }
            terminal = true
            push({ kind: "terminal" })
            snapshotTerminalInProgress = false
          }).catch(() => {
            snapshotTerminalInProgress = false
            terminal = true
            push({
              kind: "terminal",
              error: "Copilot SDK tool-request reconciliation failed."
            })
          })
        }
      })
      const unsubscribeReasoning = session.on("assistant.reasoning_delta", (event: any) => {
        rawReasoningDeltaCount++
        if (!reasoningEventDeduper.first(event.id)) return
        const text = textAggregator.delta(
          `reasoning:${event.data.reasoningId || "default"}`,
          event.data.deltaContent
        )
        if (text) {
          if (firstEventAt === undefined) firstEventAt = Date.now()
          markResumed()
          push({ kind: "reasoning", text })
        }
      })
      const unsubscribeTool = session.on("external_tool.requested", (event: any) => {
        // Keep the external request only as pending-RPC metadata. The
        // authoritative tool-call list comes from assistant.message.toolRequests
        // so one SDK response can expose multiple Moriarty-native calls.
        if (slot) {
          slot.toolResults.observeExternal(
            event.data.requestId,
            event.data.toolCallId,
            event.data.toolName,
            event.data.arguments
          )
        }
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
        completedAt = Date.now()
        if (receivedToolCall && !receivedToolResult) {
          // The idle event may belong to the tool-requesting turn. It is not
          // Moriarty's answer terminal until the external result is resolved.
          return
        }
        markResumed()
        terminal = true
        push({ kind: "terminal" })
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
        }).catch(() => undefined)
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
        if (resumptionTimer) {
          clearTimeout(resumptionTimer)
          resumptionTimer = undefined
        }
        void session?.abort()
      }
      options?.signal?.addEventListener("abort", abort, { once: true })
      if (options?.signal?.aborted) abort()

      const resolvedSlot = sessionSlots.get(operationKey(options))
      let resolvedToolResult = false
      let deliveryFailureError: string | undefined
      if (resolvedSlot && !residentContextReplaced) {
        const deliveredToolIds: string[] = []
        for (const message of request.messages) {
          if (message.role !== "tool") continue
          const toolCallId = (message as { tool_call_id?: string }).tool_call_id
          if (!toolCallId) continue
          const content = typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content)
          const outcome = await resolvedSlot.toolResults.deliver(
            session,
            toolCallId,
            content
          )
          deliveredToolIds.push(toolCallId)
          if (outcome.state === "acknowledged") {
            receivedToolResult = true
          } else if (outcome.state === "failed") {
            const record = resolvedSlot.toolResults.get(toolCallId)
            deliveryFailureError =
              `Copilot SDK rejected Moriarty's external tool-result delivery for ${toolCallId}` +
              `${record?.failedReason ? `: ${record.failedReason}` : "."}`
          } else if (outcome.state === "uncertain") {
            const record = resolvedSlot.toolResults.get(toolCallId)
            diagnosticEvent("transport", "copilot.sdk.tool_delivery.uncertain", {
              provider: this._config.provider,
              model: request.model
            }, {
              bundle: copilotSdkBundleFingerprint(),
              toolCallId,
              reason: record?.uncertainReason,
              moriartyResultRetained: record?.moriartyResult !== undefined
            })
          }
        }
        if (deliveredToolIds.length) {
          resolvedToolResult = true
          const records = deliveredToolIds.map((id) => resolvedSlot.toolResults.get(id))
          const allAcknowledged = records.every((record) => record?.state === "acknowledged")
          if (allAcknowledged) {
            beginResumptionWait("waiting")
          } else if (!deliveryFailureError) {
            beginResumptionWait("uncertain")
          }
          diagnosticEvent("transport", "copilot.sdk.tool_result.delivery_batch", {
            provider: this._config.provider,
            model: request.model
          }, {
            bundle: copilotSdkBundleFingerprint(),
            toolResultCount: deliveredToolIds.length,
            states: records.map((record) => record?.state)
          })
        }
      }

      const slotKey = operationKey(options)
      const poolSlot = sessionSlots.get(slotKey)
      const prompt = residentContextReplaced
        ? promptForRequest(request.messages)
        : resolvedToolResult
        ? ""
        : poolSlot
          ? promptDeltaForRequest(request.messages, poolSlot.previousMessages)
          : promptForRequest(request.messages)
      if (deliveryFailureError) {
        terminal = true
        resumptionState = "failed"
        push({ kind: "terminal", error: deliveryFailureError })
      } else if (prompt) await session.send({ prompt })
      else if (resolvedToolResult) {
        // handlePendingToolCall is the continuation message itself.
        // Do not call session.send() again; that can start a second turn
        // before the SDK finishes this resident tool round.
        diagnosticEvent("transport", "copilot.sdk.tool_result.resolved", {
          provider: this._config.provider,
          model: request.model
        }, {
          toolResultCount: resolvedSlot?.toolResults.values().length ?? 0,
          bundle: copilotSdkBundleFingerprint()
        })
      }
      if (slot) {
        slot.previousMessages = request.messages.map((message) =>
          JSON.parse(JSON.stringify(message))
        )
        slot.lastUsedAt = Date.now()
      }
      submittedAt = Date.now()

      while (true) {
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
          break
        }
      }

      if (!receivedToolCall && !receivedToolResult) {
        yield {
          content: "",
          finishReason: "stop",
          ...(finalUsage ? { usage: finalUsage } : {})
        }
      }

      unsubscribeDelta()
      unsubscribeCompletedMessage()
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
      const cleanupStartedAt = Date.now()
      if (abort) options?.signal?.removeEventListener("abort", abort)
      if (session) {
        const sessionId = session.sessionId
        if (operationKey(options) === "standalone" || shouldDisconnectSession) {
          sessionSlots.delete("standalone")
          await session.disconnect().catch(() => undefined)
          await client.deleteSession(sessionId).catch(() => undefined)
        } else {
          const slot = sessionSlots.get(operationKey(options))
          if (slot) slot.lastUsedAt = Date.now()
        }
      }
      const cleanupFinishedAt = Date.now()
      diagnosticEvent("transport", "copilot.sdk.request.timing", {
        provider: this._config.provider,
        model: request.model
      }, {
        clientReadyMs: clientReadyAt === undefined ? undefined : clientReadyAt - startedAt,
        sessionCreatedMs: sessionCreatedAt === undefined ? undefined : sessionCreatedAt - startedAt,
        submittedMs: submittedAt === undefined ? undefined : submittedAt - startedAt,
        firstEventMs: firstEventAt === undefined ? undefined : firstEventAt - startedAt,
        completedMs: completedAt === undefined ? undefined : completedAt - startedAt,
        cleanupMs: cleanupFinishedAt - cleanupStartedAt,
        totalMs: cleanupFinishedAt - startedAt,
        rawTextDeltaCount,
        rawReasoningDeltaCount,
        completedSnapshotCount
      })
    }
  }

  public fim(): AsyncGenerator<FimChunk> {
    throw new InferenceError(
      "unsupported-capability",
      "GitHub Copilot SDK transport does not expose fill-in-the-middle."
    )
  }
}
