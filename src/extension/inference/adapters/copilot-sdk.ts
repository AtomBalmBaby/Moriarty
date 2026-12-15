import { MoriartyProvider } from "../../../common/types"
import { diagnosticEvent } from "../../diagnostics"
import {
  COPILOT_SDK_VERSION,
  CopilotSdkClient,
  CopilotSdkEvent,
  CopilotSdkModel,
  CopilotSdkSession,
  LoadedCopilotSdk,
  OptionalComponentInstaller,
  sharedCopilotSdkClient
} from "../../optional/component-installer"
import { InferenceError } from "../errors"
import {
  ChatChunk,
  ChatRequest,
  ChatToolDefinition,
  CopilotModelBilling,
  FimChunk,
  InferenceCapability,
  InferenceModel,
  InferenceOptions,
  InferenceProvider,
  InferenceUsage} from "../types"

import {
  isRecoverableSdkTransportFailure,
  SdkReconnectionController,
  sdkReconnectionDelay,
  sdkReconnectionDelayMs,
  sdkTransportErrorText
} from "./copilot-sdk-reconnect"
import { CopilotSdkResidentToolTracker } from "./copilot-sdk-resident"
import { CopilotSdkEventDeduper, CopilotSdkTextAggregator } from "./copilot-sdk-stream"

export const copilotSdkToolConfig = (tool: ChatToolDefinition): Record<string, unknown> =>
  ({
    description: tool.description,
    parameters: tool.parameters,
    defer: "never",
    exposure: "automatic",
    ...(tool.name === "bash" ? { overridesBuiltInTool: true } : {})
  })

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const perMillion = (
  price: number | undefined,
  batchSize: number | undefined,
  unit: "ai_credits" | "nano_aiu" | undefined
): number | undefined => 
{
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
): CopilotModelBilling | undefined => 
{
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

const systemPrompt = (messages: ChatRequest["messages"]): string => 
{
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

export const promptForRequest = (messages: ChatRequest["messages"]): string =>
  messages
    .filter((message) => message.role !== "system")
    .flatMap((message) => 
{
      const content = typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content)
      if (message.role === "tool") 
{
        return content
          ? [`Execution result:\n${content}`]
          : []
      }
      if (message.role === "assistant") 
{
        return content ? [`ASSISTANT: ${content}`] : []
      }
      return content
        ? [`${String(message.role || "user").toUpperCase()}: ${content}`]
        : []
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
): string => 
{
  if (!previous.length) return promptForRequest(messages)
  if (!prefixStable(previous, messages)) return promptForRequest(messages)
  if (previous.length === messages.length) return ""
  return promptForRequest(messages.slice(previous.length))
}

const unknownString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined

const unknownNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const unknownRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined

const sdkError = (error: unknown): InferenceError => 
{
  if (error instanceof InferenceError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/auth|login|sign in|token|unauthorized/i.test(message)) 
{
    return new InferenceError("authentication", message, { cause: error })
  }
  if (/model|available/i.test(message)) 
{
    return new InferenceError("model-unavailable", message, { cause: error })
  }
  if (/abort|cancel/i.test(message)) 
{
    return new InferenceError("cancelled", message, { cause: error })
  }
  return new InferenceError("provider-unavailable", message, { cause: error })
}

interface CopilotSdkSessionSlot {
  session: CopilotSdkSession
  client: CopilotSdkClient
  lastUsedAt: number
  previousMessages: ChatRequest["messages"]
  previousSystemPrompt: string
  model: string
  contextTier: "default" | "long_context"
  toolResults: CopilotSdkResidentToolTracker
}

const sessionSlots = new Map<string, CopilotSdkSessionSlot>()

/** State that survives a reconnection: what the consumer already saw and the retained tool tracker. */
export interface SdkTurnCarry {
  /** Tool-call ids already yielded to the consumer; never yielded again. */
  emittedToolCallIds: Set<string>
  /** Assistant text already yielded to the consumer; resent for continuity. */
  emittedAssistantText: string
  /** Retained tool-result tracker across session reconstruction. */
  retainedTracker?: CopilotSdkResidentToolTracker
  /** True when this turn runs after a reconnection reconstructed the session. */
  reconnected: boolean
}

const operationKey = (options?: InferenceOptions): string =>
  options?.trace?.operationId || "standalone"

const sessionKey = (
  config: MoriartyProvider,
  request: ChatRequest,
  options?: InferenceOptions
): string =>
  [
    operationKey(options),
    config.provider,
    request.model,
    config.copilotContextTier === "long_context" ? "long_context" : "default"
  ].join("|")

declare const __MORIARTY_BUILD_REVISION__: string | undefined
declare const __MORIARTY_PACKAGE_VERSION__: string | undefined

export const copilotSdkBundleFingerprint = (): string =>
  `${typeof __MORIARTY_PACKAGE_VERSION__ === "string" ? __MORIARTY_PACKAGE_VERSION__ : "unknown"}@` +
  `${typeof __MORIARTY_BUILD_REVISION__ === "string" ? __MORIARTY_BUILD_REVISION__.slice(0, 16) : "unknown"}`

const pruneSessionSlots = () => 
{
  const now = Date.now()
  for (const [key, slot] of sessionSlots) 
{
    if (now - slot.lastUsedAt > 10 * 60 * 1000) 
{
      void slot.session.disconnect?.().catch(() => undefined)
      sessionSlots.delete(key)
    }
  }
  while (sessionSlots.size > 8) 
{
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
  client?: () => { client: CopilotSdkClient; startPromise: Promise<void> }
  acknowledgementTimeoutMs?: number
  reconciliationTimeoutMs?: number
  resumptionTimeoutMs?: number
  maxDeliveryAttempts?: number
  /** Test-only override of the reconnection backoff sequence. */
  reconnectionDelaysMs?: readonly number[]
}

export class CopilotSdkInferenceProvider implements InferenceProvider 
{
  public readonly id: string
  private readonly _installer = new OptionalComponentInstaller()
  private readonly _dependencies: CopilotSdkProviderDependencies
  private _startupLogged = false
  private readonly _reconnections = new Map<string, SdkReconnectionController>()

  constructor(
    private readonly _config: MoriartyProvider,
    dependencies: CopilotSdkProviderDependencies = {}
  ) 
{
    this.id = _config.provider
    this._dependencies = dependencies
  }

  private reconnectionController(options?: InferenceOptions): SdkReconnectionController
  {
    const key = operationKey(options)
    let controller = this._reconnections.get(key)
    if (!controller)
    {
      controller = new SdkReconnectionController()
      this._reconnections.set(key, controller)
    }
    return controller
  }

  private reconnectionDelayMs(attempt: number): number
  {
    const overrides = this._dependencies.reconnectionDelaysMs
    const override = overrides?.[Math.min(attempt - 1, overrides.length - 1)]
    return override ?? sdkReconnectionDelayMs(attempt)
  }

  public capabilities(): InferenceCapability[] 
{
    return ["chat"]
  }

  public async authenticated(): Promise<boolean> 
{
    this.logStartup()
    const shared = this.client()
    const client = shared.client
    try 
{
      await shared.startPromise
      return (await client.getAuthStatus()).isAuthenticated
    }
 catch 
{
      return false
    }
  }

  private client(): { client: CopilotSdkClient; startPromise: Promise<void> } 
{
    return this._dependencies.client?.() ?? sharedCopilotSdkClient(this._installer)
  }

  private loadSdk(): LoadedCopilotSdk 
{
    return this._dependencies.loadSdk?.() ?? this._installer.loadSdk()
  }

  private logStartup(): void 
{
    if (this._startupLogged) return
    this._startupLogged = true
    const installed = this._installer.verifyInstalled()
    diagnosticEvent("transport", "copilot.sdk.provider.startup", {
      provider: this._config.provider
    }, {
      bundle: copilotSdkBundleFingerprint(),
      packageVersion: typeof __MORIARTY_PACKAGE_VERSION__ === "string" ? __MORIARTY_PACKAGE_VERSION__ : "unknown",
      buildRevision: typeof __MORIARTY_BUILD_REVISION__ === "string" ? __MORIARTY_BUILD_REVISION__ : "unknown",
      sdkPinnedVersion: COPILOT_SDK_VERSION,
      sdkInstalledVersion: installed?.version,
      sdkInstalled: !!installed
    })
  }

  public async models(options?: InferenceOptions): Promise<InferenceModel[]> 
{
    this.logStartup()
    const shared = this.client()
    const client = shared.client
    try 
{
      await shared.startPromise
      const auth = await client.getAuthStatus()
      if (!auth.isAuthenticated) 
{
        throw new InferenceError(
          "authentication",
          "GitHub Copilot SDK authentication is not available. Sign in with the Copilot CLI or configure a supported GitHub token."
        )
      }
      if (options?.signal?.aborted) 
{
        throw new InferenceError("cancelled", "Copilot SDK model discovery was cancelled.")
      }
      const listed = await client.rpc.models.list({})
      const priceUnits = await client.rpc.models.listTokenPriceUnits({}).catch(() => ({
        units: []
      }))
      const quota = auth.isAuthenticated
        ? await client.rpc.account.getQuota().catch(() => undefined)
        : undefined
      if (quota !== undefined) 
{
        diagnosticEvent("transport", "copilot.sdk.account_quota", {
          provider: this._config.provider
        }, quota)
      }
      const unitByModel = new Map(
        (priceUnits.units ?? []).map((entry) => [entry.modelId, entry.unit])
      )
      const models = listed.models ?? []
      const refreshedAt = Date.now()
      diagnosticEvent("transport", "copilot.sdk.models", {
        provider: this._config.provider
      }, {
        count: models.length,
        billingCount: models.filter((model) => !!model.billing).length
      })
      return models.map((model: CopilotSdkModel) => 
{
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
    }
 catch (error) 
{
      throw sdkError(error)
    }
 finally 
{
      // The shared client remains resident for the VS Code process.
    }
  }

  public async *chat(
    request: ChatRequest,
    options?: InferenceOptions
  ): AsyncGenerator<ChatChunk>
  {
    // A lost SDK connection is recoverable: the operation, conversation and
    // retained evidence stay intact, so Moriarty reconnects and resumes the
    // same turn instead of ending the work or substituting another provider.
    const controller = this.reconnectionController(options)
    const carry: SdkTurnCarry = {
      emittedToolCallIds: new Set(),
      emittedAssistantText: "",
      reconnected: false
    }
    for (;;)
    {
      try
      {
        yield* this.runSdkTurn(request, options, carry)
        // A successful turn resets the backoff sequence for the next failure.
        controller.reset()
        return
      }
      catch (error)
      {
        if (options?.signal?.aborted)
        {
          throw new InferenceError("cancelled", "Copilot SDK request was cancelled.", { cause: error })
        }
        if (!isRecoverableSdkTransportFailure(error)) throw sdkError(error)
        if (!controller.begin())
        {
          // A reconnection for this operation is already in flight; never start a second one.
          throw sdkError(error)
        }
        const attempt = controller.nextAttempt()
        const nextAttemptMs = this.reconnectionDelayMs(attempt)
        const message = sdkTransportErrorText(error)
        yield {
          content: "",
          phase: "reconnecting",
          reconnection: { attempt, nextAttemptMs, error: message }
        }
        diagnosticEvent("transport", "copilot.sdk.reconnecting", {
          provider: this._config.provider,
          model: request.model
        }, {
          attempt,
          nextAttemptMs,
          error: message,
          operationId: options?.trace?.operationId
        })
        try
        {
          await sdkReconnectionDelay(nextAttemptMs, options?.signal)
        }
        finally
        {
          controller.finish()
        }
        carry.reconnected = true
      }
    }
  }

  private async *runSdkTurn(
    request: ChatRequest,
    options: InferenceOptions | undefined,
    carry: SdkTurnCarry
  ): AsyncGenerator<ChatChunk>
  {
    this.logStartup()
    const startedAt = Date.now()
    let clientReadyAt: number | undefined
    let sessionCreatedAt: number | undefined
    let submittedAt: number | undefined
    let firstEventAt: number | undefined
    let completedAt: number | undefined
    let rawTextDeltaCount = 0
    let rawReasoningDeltaCount = 0
    let completedSnapshotCount = 0
    let receivedToolCall = false
    let receivedToolResult = false
    let resumptionState: "not_started" | "waiting" | "resumed" | "failed" | "uncertain" = "not_started"
    let resumptionTimer: ReturnType<typeof setTimeout> | undefined
    let reconciliationPollTimer: ReturnType<typeof setInterval> | undefined
    let reconciliationPollInFlight = false
    const textEventDeduper = new CopilotSdkEventDeduper()
    const reasoningEventDeduper = new CopilotSdkEventDeduper()
    const shared = this.client()
    const client = shared.client
    let session: CopilotSdkSession | undefined
    let stopRequested = false
    let failure: unknown
    let abort: (() => void) | undefined

    try 
{
      await shared.startPromise
      clientReadyAt = Date.now()
      const auth = await client.getAuthStatus()
      if (!auth.isAuthenticated) 
{
        throw new InferenceError(
          "authentication",
          "GitHub Copilot SDK authentication is not available. Sign in with the Copilot CLI or configure a supported GitHub token."
        )
      }

      const sdk = this.loadSdk()
      const tools = (request.tools || []).map((tool) =>
        sdk.defineTool(tool.name, copilotSdkToolConfig(tool))
      )

      pruneSessionSlots()
      const key = sessionKey(this._config, request, options)
      const operationPrefix = `${operationKey(options)}|`
      for (const [existingKey, existingSlot] of sessionSlots) 
{
        if (existingKey.startsWith(operationPrefix) && existingKey !== key) 
{
          await existingSlot.toolResults.reconcile(existingSlot.session).catch(() => undefined)
          await existingSlot.session.disconnect?.().catch(() => undefined)
          sessionSlots.delete(existingKey)
          diagnosticEvent("transport", "copilot.sdk.provider_handoff", {
            provider: this._config.provider,
            model: request.model
          }, {
            previousKey: existingKey,
            currentKey: key
          })
        }
      }
      let residentContextReplaced = false
      let slot = sessionSlots.get(key)
      const residentSlotBeforeCreate = slot
      const currentSystemPrompt = systemPrompt(request.messages)
      if (slot && (
        (slot.previousMessages.length &&
          !prefixStable(slot.previousMessages, request.messages)) ||
        slot.previousSystemPrompt !== currentSystemPrompt ||
        slot.model !== request.model ||
        slot.contextTier !== (this._config.copilotContextTier === "long_context" ? "long_context" : "default")
      )) 
{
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
      if (!slot) 
{
        if (!client.createSession) 
{
          throw new InferenceError("provider-unavailable", "The Copilot SDK client cannot create sessions.")
        }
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
        const retainedTracker = carry.retainedTracker
        carry.retainedTracker = undefined
        slot = {
          session,
          client,
          lastUsedAt: Date.now(),
          previousMessages: [],
          previousSystemPrompt: currentSystemPrompt,
          model: request.model,
          contextTier: this._config.copilotContextTier === "long_context"
            ? "long_context"
            : "default",
          // Across a reconnection the retained tool results survive; a fresh
          // tracker would lose pending results needing delivery reconciliation.
          toolResults: retainedTracker ?? new CopilotSdkResidentToolTracker({
            acknowledgementTimeoutMs: this._dependencies.acknowledgementTimeoutMs,
            reconciliationTimeoutMs: this._dependencies.reconciliationTimeoutMs,
            maxDeliveryAttempts: this._dependencies.maxDeliveryAttempts,
            signal: options?.signal,
            onDiagnostic: (event, detail) => diagnosticEvent("transport", event, {
              provider: this._config.provider,
              model: request.model
            }, { bundle: copilotSdkBundleFingerprint(), ...detail })
          })
        }
        sessionSlots.set(key, slot)
        sessionCreatedAt = Date.now()
      }
 else 
{
        session = slot.session
      }

      type QueueItem =
        | { kind: "text"; text: string }
        | { kind: "reasoning"; text: string }
        | { kind: "tool"; call: { id: string; name: string; arguments: string } }
        | { kind: "usage"; usage: InferenceUsage }
        | { kind: "phase"; phase: "waiting-for-provider-output" | "waiting-for-tool-acknowledgement" | "timeout" }
        | { kind: "terminal"; error?: string }

      const queue: QueueItem[] = []
      const waiters: Array<(item: QueueItem) => void> = []
      let terminal = false
      let finalUsage: InferenceUsage | undefined
      let finalAssistantText = ""
      let snapshotToolRequests: Array<{
        toolCallId: string
        name: string
        arguments?: unknown
      }> = []
      let snapshotTerminalInProgress = false
      const textAggregator = new CopilotSdkTextAggregator()
      const completedEventDeduper = new CopilotSdkEventDeduper()
      const toolCallFragments = new Map<string, { name?: string; argumentsText: string }>()

      const beginResumptionWait = (state: "waiting" | "uncertain"): void => 
{
        if (resumptionState === "resumed") return
        resumptionState = state
        if (resumptionTimer) clearTimeout(resumptionTimer)
        if (reconciliationPollTimer) clearInterval(reconciliationPollTimer)
        reconciliationPollTimer = setInterval(() => 
{
          if (!slot || !session || terminal || resumptionState === "resumed") return
          if (reconciliationPollInFlight) return
          reconciliationPollInFlight = true
          void slot.toolResults.pollDeliveries(session).then((items) => 
{
            if (terminal || resumptionState === "resumed") return
            diagnosticEvent("transport", "copilot.sdk.resumption.pending_poll", {
              provider: this._config.provider,
              model: request.model
            }, {
              pendingCount: items.length,
              resumptionWaitState: resumptionState
            })
          }).catch(() => undefined).finally(() => 
{
            reconciliationPollInFlight = false
          })
        }, 500)
        resumptionTimer = setTimeout(() => 
{
          if (terminal || resumptionState === "resumed") return
          if (reconciliationPollTimer) 
{
            clearInterval(reconciliationPollTimer)
            reconciliationPollTimer = undefined
          }
          reconciliationPollInFlight = false
          resumptionState = "uncertain"
          terminal = true
          const reason = state === "uncertain"
            ? "The SDK tool-result delivery remains uncertain; no Moriarty tool was re-executed."
            : "The SDK did not emit resumed inference after acknowledged tool-result delivery."
          push({ kind: "phase", phase: "timeout" })
          push({ kind: "terminal", error: reason })
          diagnosticEvent("transport", "copilot.sdk.resumption.timeout", {
            provider: this._config.provider,
            model: request.model
          }, {
            bundle: copilotSdkBundleFingerprint(),
            resumptionWaitState: state,
            resumptionTimeoutMs: this._dependencies.resumptionTimeoutMs ?? 120_000
          })
        }, this._dependencies.resumptionTimeoutMs ?? 120_000)
      }

      const markResumed = (): void => 
{
        if (resumptionState === "not_started") return
        resumptionState = "resumed"
        if (resumptionTimer) 
{
          clearTimeout(resumptionTimer)
          resumptionTimer = undefined
        }
        if (reconciliationPollTimer) 
{
          clearInterval(reconciliationPollTimer)
          reconciliationPollTimer = undefined
        }
        diagnosticEvent("transport", "copilot.sdk.resumption.observed", {
          provider: this._config.provider,
          model: request.model
        }, { bundle: copilotSdkBundleFingerprint() })
      }

      slot?.toolResults.setOnAcknowledged(() => 
{
        receivedToolResult = true
        beginResumptionWait("waiting")
        push({ kind: "phase", phase: "waiting-for-provider-output" })
      })

      const push = (item: QueueItem) => 
{
        const resolve = waiters.shift()
        if (resolve) resolve(item)
        else queue.push(item)
      }
      const next = (): Promise<QueueItem> =>
        queue.length
          ? Promise.resolve(queue.shift() as QueueItem)
          : new Promise((resolve) => waiters.push(resolve))

      const unsubscribeDelta = session.on("assistant.message_delta", (event: CopilotSdkEvent) => 
{
        rawTextDeltaCount++
        if (!textEventDeduper.first(event.id)) return
        const messageId = unknownString(event.data.messageId) ?? "default"
        const deltaContent = unknownString(event.data.deltaContent)
        if (deltaContent === undefined) return
        const text = textAggregator.delta(messageId, deltaContent)
        if (text) 
{
          if (firstEventAt === undefined) firstEventAt = Date.now()
          finalAssistantText += text
          carry.emittedAssistantText += text
          markResumed()
          push({ kind: "text", text })
        }
      })
      const unsubscribeCompletedMessage = session.on("assistant.message", (event: CopilotSdkEvent) => 
{
        completedSnapshotCount++
        if (!completedEventDeduper.first(event.id)) return
        const requests = Array.isArray(event.data.toolRequests)
          ? event.data.toolRequests as Array<{
              toolCallId: string
              name: string
              arguments?: unknown
            }>
          : []
        const messageId = unknownString(event.data.messageId) ?? "default"
        const completeContent = unknownString(event.data.content) ?? ""
        if (completeContent && !textAggregator.has(messageId)) 
{
          finalAssistantText += completeContent
          carry.emittedAssistantText += completeContent
          if (firstEventAt === undefined) firstEventAt = Date.now()
          markResumed()
          push({ kind: "text", text: completeContent })
        }
        if (requests.length) 
{
          receivedToolCall = true
          markResumed()
          for (const requestItem of requests) 
{
            snapshotToolRequests.push(requestItem)
            slot?.toolResults.observeSnapshot(
              requestItem.toolCallId,
              requestItem.name,
              requestItem.arguments
            )
          }
          if (snapshotTerminalInProgress) return
          snapshotTerminalInProgress = true
          if (!session) return
          void Promise.resolve(slot?.toolResults.reconcile(session)).then(() => 
{
            const unique = new Map<string, {
              toolCallId: string
              name: string
              arguments?: unknown
            }>()
            for (const requestItem of snapshotToolRequests) 
{
              if (!unique.has(requestItem.toolCallId)) unique.set(requestItem.toolCallId, requestItem)
            }
            snapshotToolRequests = []
            for (const requestItem of unique.values()) 
{
              // A call already yielded in this operation is never yielded again:
              // reconnection must not make the loop run a completed tool twice.
              if (carry.emittedToolCallIds.has(requestItem.toolCallId)) continue
              carry.emittedToolCallIds.add(requestItem.toolCallId)
              const fragment = toolCallFragments.get(requestItem.toolCallId)
              const args =
                typeof requestItem.arguments === "string"
                  ? requestItem.arguments
                  : requestItem.arguments !== undefined
                    ? JSON.stringify(requestItem.arguments)
                    : fragment?.argumentsText
                      ? fragment.argumentsText
                      : "{}"
              const name = requestItem.name || fragment?.name
              if (!name) continue
              push({
                kind: "tool",
                call: {
                  id: requestItem.toolCallId,
                  name,
                  arguments: args
                }
              })
            }
            terminal = true
            push({ kind: "terminal" })
            snapshotTerminalInProgress = false
          }).catch(() => 
{
            snapshotTerminalInProgress = false
            terminal = true
            push({
              kind: "terminal",
              error: "Copilot SDK tool-request reconciliation failed."
            })
          })
        }
      })
      const unsubscribeReasoning = session.on("assistant.reasoning_delta", (event: CopilotSdkEvent) => 
{
        rawReasoningDeltaCount++
        if (!reasoningEventDeduper.first(event.id)) return
        const reasoningId = unknownString(event.data.reasoningId) ?? "default"
        const deltaContent = unknownString(event.data.deltaContent)
        if (deltaContent === undefined) return
        const text = textAggregator.delta(
          `reasoning:${reasoningId}`,
          deltaContent
        )
        if (text) 
{
          if (firstEventAt === undefined) firstEventAt = Date.now()
          markResumed()
          push({ kind: "reasoning", text })
        }
      })
      const unsubscribeToolCallDelta = session.on("assistant.tool_call_delta", (event: CopilotSdkEvent) => 
{
        const toolCallId = unknownString(event.data.toolCallId) ?? ""
        if (!toolCallId) return
        const fragment = toolCallFragments.get(toolCallId) ?? {
          name: typeof event.data.toolName === "string" ? event.data.toolName : undefined,
          argumentsText: ""
        }
        if (!fragment.name && typeof event.data.toolName === "string") 
{
          fragment.name = event.data.toolName
        }
        if (typeof event.data.inputDelta === "string") 
{
          fragment.argumentsText += event.data.inputDelta
        }
        toolCallFragments.set(toolCallId, fragment)
      })
      const unsubscribeTool = session.on("external_tool.requested", (event: CopilotSdkEvent) => 
{
        receivedToolCall = true
        // Keep the external request only as pending-RPC metadata. The
        // authoritative tool-call list comes from assistant.message.toolRequests
        // so one SDK response can expose multiple Moriarty-native calls.
        if (slot) 
{
          slot.toolResults.observeExternal(
            unknownString(event.data.requestId) ?? "",
            unknownString(event.data.toolCallId) ?? "",
            unknownString(event.data.toolName),
            event.data.arguments
          )
        }
      })
      const unsubscribeExternalCompleted = session.on("external_tool.completed", (event: CopilotSdkEvent) => 
{
        const requestId = unknownString(event.data.requestId) ?? ""
        if (!requestId || !slot) return
        const record = slot.toolResults.observeAcknowledgement(requestId)
        if (record) 
{
          receivedToolResult = true
          push({ kind: "phase", phase: "waiting-for-provider-output" })
        }
      })
      const unsubscribeUsage = session.on("assistant.usage", (event: CopilotSdkEvent) => 
{
        const copilotUsage = unknownRecord(event.data.copilotUsage)
        const aiCreditsStatus = unknownString(event.data.aiCreditsStatus)
        const inputTokens = unknownNumber(event.data.inputTokens)
        const outputTokens = unknownNumber(event.data.outputTokens)
        const cost = unknownNumber(event.data.cost)
        const nanoAiu = unknownNumber(copilotUsage?.totalNanoAiu)
        const usage: InferenceUsage = {
          ...(inputTokens !== undefined
            ? { promptTokens: inputTokens }
            : {}),
          ...(outputTokens !== undefined
            ? { completionTokens: outputTokens }
            : {}),
          ...(cost !== undefined
            ? { premiumRequestCost: cost }
            : {}),
          ...(copilotUsage || aiCreditsStatus !== undefined
            ? {
                aiCredits: {
                  ...(aiCreditsStatus !== undefined
                    ? { status: aiCreditsStatus }
                    : {}),
                  ...(nanoAiu !== undefined
                    ? {
                        nanoAiu,
                        totalNanoAiu: nanoAiu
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
        ) 
{
          finalUsage = usage
          push({ kind: "usage", usage })
        }
      })
      const unsubscribeUsageInfo = session.on("session.usage_info", (event: CopilotSdkEvent) => 
{
        const currentTokens = unknownNumber(event.data.currentTokens)
        const tokenLimit = unknownNumber(event.data.tokenLimit)
        const systemTokens = unknownNumber(event.data.systemTokens)
        const conversationTokens = unknownNumber(event.data.conversationTokens)
        const toolDefinitionsTokens = unknownNumber(event.data.toolDefinitionsTokens)
        const usage: InferenceUsage = {
          ...(currentTokens !== undefined ? { promptTokens: currentTokens } : {}),
          ...(currentTokens !== undefined ? { currentTokens } : {}),
          ...(tokenLimit !== undefined ? { tokenLimit } : {}),
          ...(systemTokens !== undefined ? { systemTokens } : {}),
          ...(conversationTokens !== undefined ? { conversationTokens } : {}),
          ...(toolDefinitionsTokens !== undefined ? { toolDefinitionsTokens } : {})
        }
        finalUsage = {
          ...finalUsage,
          ...usage
        }
        push({ kind: "usage", usage })
      })
      const unsubscribeIdle = session.on("session.idle", () => 
{
        if (!session) return
        completedAt = Date.now()
        if (receivedToolCall && !receivedToolResult) 
{
          // The idle event may belong to the tool-requesting turn. It is not
          // Moriarty's answer terminal until the external result is resolved.
          return
        }
        markResumed()
        terminal = true
        push({ kind: "terminal" })
        void session.rpc.usage.getMetrics().then((metrics) => 
{
          const itemized = Object.entries(metrics.tokenDetails ?? {}).flatMap(
            ([tokenType, detail]) =>
              detail?.tokenCount !== undefined
                ? [{
                    tokenType,
                    tokenCount: detail.tokenCount as number
                  }]
                : []
          )
          if (itemized.length) 
{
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
        void session.rpc.quota.get().then((quota) => 
{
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
        }).then((result) => 
{
          const info = result.contextInfo
          if (info) 
{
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
      const unsubscribeFailure = session.on("model.call_failure", (event: CopilotSdkEvent) => 
{
        terminal = true
        push({
          kind: "terminal",
          error: unknownString(event.data.errorMessage) || "Copilot SDK model call failed."
        })
      })

      abort = () => 
{
        stopRequested = true
        if (resumptionTimer) 
{
          clearTimeout(resumptionTimer)
          resumptionTimer = undefined
        }
        if (reconciliationPollTimer) 
{
          clearInterval(reconciliationPollTimer)
          reconciliationPollTimer = undefined
        }
        reconciliationPollInFlight = false
        void session?.abort()
      }
      options?.signal?.addEventListener("abort", abort, { once: true })
      if (options?.signal?.aborted) abort()

      const resolvedSlot = residentSlotBeforeCreate
      let resolvedToolResult = false
      let deliveryFailureError: string | undefined
      if (resolvedSlot && !residentContextReplaced) 
{
        const deliveredToolIds: string[] = []
        for (const message of request.messages) 
{
          if (message.role !== "tool") continue
          const toolCallId = (message as { tool_call_id?: string }).tool_call_id
          if (!toolCallId) continue
          const content = typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content)
          const outcome = await resolvedSlot.toolResults.deliver(session, toolCallId, content)
          deliveredToolIds.push(toolCallId)
          if (outcome.state === "acknowledged") 
{
            receivedToolResult = true
          }
 else if (outcome.state === "failed") 
{
            const record = resolvedSlot.toolResults.get(toolCallId)
            deliveryFailureError =
              `Copilot SDK rejected Moriarty's external tool-result delivery for ${toolCallId}` +
              `${record?.failedReason ? `: ${record.failedReason}` : "."}`
          }
 else if (outcome.state === "uncertain") 
{
            const record = resolvedSlot.toolResults.get(toolCallId)
            push({ kind: "phase", phase: "waiting-for-tool-acknowledgement" })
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
        if (deliveredToolIds.length) 
{
          resolvedToolResult = true
          const records = deliveredToolIds.map((id) => resolvedSlot.toolResults.get(id))
          const allAcknowledged = records.every((record) => record?.state === "acknowledged")
          if (allAcknowledged) 
{
            push({ kind: "phase", phase: "waiting-for-provider-output" })
            beginResumptionWait("waiting")
          }
 else if (!deliveryFailureError) 
{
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

      const poolSlot = residentSlotBeforeCreate
      // After a reconnection the SDK session is reconstructed: the authoritative
      // conversation is resent in full, including assistant text already shown,
      // so the operation continues instead of restarting or duplicating.
      const continuity = carry.reconnected && carry.emittedAssistantText
        ? [...request.messages, { role: "assistant" as const, content: carry.emittedAssistantText }]
        : request.messages
      const prompt = residentContextReplaced
        ? promptForRequest(continuity)
        : resolvedToolResult
        ? ""
        : poolSlot
          ? promptDeltaForRequest(continuity, poolSlot.previousMessages)
          : promptForRequest(continuity)
      if (deliveryFailureError)
      {
        terminal = true
        resumptionState = "failed"
        push({ kind: "terminal", error: deliveryFailureError })
      }
      else if (prompt) await session.send({ prompt })
      else if (resolvedToolResult)
      {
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
      if (slot) 
{
        slot.previousMessages = request.messages.map((message) =>
          JSON.parse(JSON.stringify(message))
        )
        slot.previousSystemPrompt = currentSystemPrompt
        slot.model = request.model
        slot.contextTier = this._config.copilotContextTier === "long_context"
          ? "long_context"
          : "default"
        slot.lastUsedAt = Date.now()
      }
      submittedAt = Date.now()

      for (;;) 
{
        const item = await next()
        if (item.kind === "text") 
{
          yield { content: item.text, ...(finalUsage ? { usage: finalUsage } : {}) }
          continue
        }
        if (item.kind === "reasoning") 
{
          yield { content: "", reasoning: item.text }
          continue
        }
        if (item.kind === "tool") 
{
          yield {
            content: "",
            toolCalls: [item.call],
            toolCallPreparations: [item.call]
          }
          continue
        }
        if (item.kind === "usage") 
{
          yield { content: "", usage: item.usage }
          continue
        }
        if (item.kind === "phase") 
{
          yield { content: "", phase: item.phase }
          continue
        }
        if (item.kind === "terminal") 
{
          if (stopRequested) 
{
            throw new InferenceError("cancelled", "Copilot SDK request was cancelled.")
          }
          if (item.error) throw sdkError(new Error(item.error))
          break
        }
      }

      if (!receivedToolCall && !receivedToolResult) 
{
        yield {
          content: "",
          finishReason: "stop",
          ...(finalUsage ? { usage: finalUsage } : {})
        }
      }

      unsubscribeDelta()
      unsubscribeCompletedMessage()
      unsubscribeReasoning()
      unsubscribeToolCallDelta()
      unsubscribeTool()
      unsubscribeExternalCompleted()
      unsubscribeUsage()
      unsubscribeUsageInfo()
      unsubscribeIdle()
      unsubscribeFailure()
      void finalAssistantText
    }
    catch (error) 
{
      failure = error
      if (options?.signal?.aborted || stopRequested) 
{
        throw new InferenceError("cancelled", "Copilot SDK request was cancelled.", { cause: error })
      }
      throw sdkError(error)
    }
 finally 
{
      const cleanupStartedAt = Date.now()
      if (reconciliationPollTimer) 
{
        clearInterval(reconciliationPollTimer)
        reconciliationPollTimer = undefined
      }
      if (resumptionTimer) 
{
        clearTimeout(resumptionTimer)
        resumptionTimer = undefined
      }
      if (abort) options?.signal?.removeEventListener("abort", abort)
      const recovering =
        failure !== undefined && !stopRequested && isRecoverableSdkTransportFailure(failure)
      if (session)
      {
        const sessionId = session.sessionId
        if (recovering)
        {
          // The SDK connection is dead, but retained tool results must survive
          // for safe delivery reconciliation across reconnection. Discard the
          // dead session; the next attempt reconstructs from authoritative state.
          const slot = sessionSlots.get(sessionKey(this._config, request, options))
          if (slot)
          {
            carry.retainedTracker = slot.toolResults
            carry.retainedTracker.markSessionReplaced(
              "SDK transport connection lost; the session is reconstructed on reconnect"
            )
            sessionSlots.delete(sessionKey(this._config, request, options))
          }
          await session.disconnect().catch(() => undefined)
          await client.deleteSession?.(sessionId).catch(() => undefined)
        }
        else
        {
          const resumedSession = resumptionState as string
          const retainSession = !stopRequested && resumedSession !== "uncertain" &&
            resumedSession !== "failed" && (receivedToolCall || resumedSession === "resumed")
          if (!retainSession)
          {
            sessionSlots.delete(sessionKey(this._config, request, options))
            await session.disconnect().catch(() => undefined)
            await client.deleteSession?.(sessionId).catch(() => undefined)
          }
          else
          {
            const slot = sessionSlots.get(sessionKey(this._config, request, options))
            if (slot) slot.lastUsedAt = Date.now()
          }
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

  public fim(): AsyncGenerator<FimChunk> 
{
    throw new InferenceError(
      "unsupported-capability",
      "GitHub Copilot SDK transport does not expose fill-in-the-middle."
    )
  }
}
