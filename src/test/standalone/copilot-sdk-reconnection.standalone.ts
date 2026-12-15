/**
 * Recovering the Copilot SDK runtime connection mid-operation.
 *
 * When the SDK's transport resets, the operation, conversation and retained
 * evidence stay intact: Moriarty reconnects with exponential backoff, shows
 * the live status on the operation widget, and resumes the same turn — never
 * substituting another provider or model, never re-running a completed tool.
 * Stop cancels the recovery at once; pause interrupts it and continuing starts
 * fresh from the authoritative conversation.
 */
import * as assert from "node:assert"
import { test } from "node:test"

import { formatInferenceProgressStatus, liveOperationStatusFromInference } from "../../common/inference-progress"
import { MoriartyProvider } from "../../common/types"
import {
  CopilotSdkInferenceProvider,
  copilotSdkToolConfig
} from "../../extension/inference/adapters/copilot-sdk"
import {
  isRecoverableSdkTransportFailure,
  SdkReconnectionController,
  sdkReconnectionDelayMs,
  sdkTransportErrorText
} from "../../extension/inference/adapters/copilot-sdk-reconnect"
import { InferenceError } from "../../extension/inference/errors"
import { InferenceProgressTracker } from "../../extension/inference/progress"
import { ChatChunk, ChatRequest } from "../../extension/inference/types"
import {
  CopilotSdkClient,
  CopilotSdkSession,
  LoadedCopilotSdk
} from "../../extension/optional/component-installer"
import { describeProviderError } from "../../extension/providers/errors"

const TRANSPORT =
  "WebSocket receive failed: WebSocket protocol error: Connection reset without closing handshake [ECONNRESET]"

const provider = (kind: string, extra: Partial<MoriartyProvider> = {}): MoriartyProvider =>
  ({ id: kind, label: kind, provider: kind, type: "chat", modelName: "m", ...extra }) as MoriartyProvider

const tool = { name: "create_file", description: "write", parameters: { type: "object" } }

const fakeSession = (
  sessionId: string,
  plan: (emit: (type: string, data: unknown) => void) => void | Promise<void>,
  initialPending: Array<{ requestId: string; toolCallId: string; toolName: string }> = []
): CopilotSdkSession =>
{
  const handlers = new Map<string, Set<(event: { id: string; type: string; data: unknown }) => void>>()
  const pending = [...initialPending]
  let sequence = 0
  const emit = (type: string, data: unknown) => 
{
    const event = { id: `${type}-${++sequence}`, type, data }
    for (const handler of handlers.get(type) || []) handler(event)
  }
  return {
    sessionId,
    on: (type: string, handler: (event: { id: string; type: string; data: unknown }) => void) => 
    {
      const set = handlers.get(type) || new Set()
      set.add(handler)
      handlers.set(type, set)
      return () => set.delete(handler)
    },
    send: async ({ prompt }: { prompt: string }) => 
    {
      void prompt
      await plan(emit)
    },
    abort: async () => emit("session.idle", { mode: "default" }),
    disconnect: async () => undefined,
    rpc: {
      tools: {
        listPendingRequests: async () => ({ items: [...pending] }),
        handlePendingToolCall: async (params: { requestId: string; result?: unknown }) => 
        {
          void params
          return { success: true }
        }
      },
      usage: { getMetrics: async () => ({ tokenDetails: {} }) },
      quota: { get: async () => ({}) },
      metadata: { contextInfo: async () => ({ contextInfo: undefined }) }
    }
  } as unknown as CopilotSdkSession
}

const fakeClient = (sessions: CopilotSdkSession[]): CopilotSdkClient => 
{
  let index = 0
  return {
    getAuthStatus: async () => ({ isAuthenticated: true }),
    start: async () => undefined,
    stop: async () => [],
    createSession: async () => 
    {
      const session = sessions[index++]
      if (!session) throw new Error("Mock SDK has no more sessions.")
      return session
    },
    deleteSession: async () => undefined,
    listModels: async () => [],
    rpc: {
      models: { list: async () => ({ models: [] }), listTokenPriceUnits: async () => ({ units: [] }) },
      account: { getQuota: async () => ({}) }
    }
  } as unknown as CopilotSdkClient
}

const providerOf = (
  sessions: CopilotSdkSession[],
  delays: readonly number[] = [1]
): CopilotSdkInferenceProvider => 
{
  const client = fakeClient(sessions)
  return new CopilotSdkInferenceProvider(provider("copilot"), {
    client: () => ({ client, startPromise: Promise.resolve() }),
    loadSdk: () => ({
      CopilotClient: class 
{},
      RuntimeConnection: {},
      defineTool: (name: string, config: unknown) => ({ name, config }),
      approveAll: {}
    }) as unknown as LoadedCopilotSdk,
    reconnectionDelaysMs: delays,
    acknowledgementTimeoutMs: 30,
    reconciliationTimeoutMs: 20,
    resumptionTimeoutMs: 40
  })
}

const request = (messages: ChatRequest["messages"], tools?: ChatRequest["tools"]): ChatRequest =>
  ({ model: "mai-code-2-flash", messages, ...(tools ? { tools } : {}) })

test("reconnection backoff is exponential and capped at thirty seconds", () => 
{
  assert.deepStrictEqual(
    [1, 2, 3, 4, 5, 6, 7, 12].map((attempt) => sdkReconnectionDelayMs(attempt)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]
  )
})

test("only connection failures are recoverable, never cancellation or auth", () => 
{
  assert.strictEqual(isRecoverableSdkTransportFailure(new Error(TRANSPORT)), true)
  assert.strictEqual(isRecoverableSdkTransportFailure(new Error("Connection reset without closing handshake")), true)
  assert.strictEqual(isRecoverableSdkTransportFailure(new Error("socket hang up")), true)
  assert.strictEqual(isRecoverableSdkTransportFailure(new InferenceError("cancelled", "stopped by user")), false)
  const abort = new Error("aborted")
  abort.name = "AbortError"
  assert.strictEqual(isRecoverableSdkTransportFailure(abort), false)
  assert.strictEqual(
    isRecoverableSdkTransportFailure(new Error("GitHub authentication required or rejected (HTTP 401)")),
    false
  )
  assert.strictEqual(isRecoverableSdkTransportFailure(undefined), false)
  assert.match(sdkTransportErrorText(new Error(TRANSPORT)), /WebSocket receive failed/)
})

test("a second concurrent reconnection for the same operation never starts", () => 
{
  const controller = new SdkReconnectionController()
  assert.strictEqual(controller.begin(), true)
  assert.strictEqual(controller.begin(), false, "the in-flight reconnection is not doubled")
  assert.strictEqual(controller.reconnecting, true)
  assert.strictEqual(controller.nextAttempt(), 1)
  assert.strictEqual(controller.nextDelayMs(), 1000)
  controller.finish()
  assert.strictEqual(controller.begin(), true)
  controller.reset()
  assert.strictEqual(controller.attemptCount, 0)
  assert.strictEqual(controller.reconnecting, false)
})

test("a reset SDK connection reconnects and continues the same operation", async () => 
{
  const failing = fakeSession("session-fail", async () => 
  {
    throw new Error(TRANSPORT)
  })
  const healthy = fakeSession("session-ok", (emit) => 
  {
    emit("assistant.message_delta", { messageId: "m1", deltaContent: "Resumed." })
    emit("assistant.message", { messageId: "m1", content: "Resumed." })
    emit("session.idle", { mode: "default" })
  })
  const p = providerOf([failing, healthy], [5])
  const chunks: ChatChunk[] = []
  for await (const chunk of p.chat(request([{ role: "user", content: "Go" }]), {
    trace: { operationId: "op-reconnect", requestId: "req-1" }
  })) chunks.push(chunk)

  const reconnect = chunks.find((chunk) => chunk.phase === "reconnecting")
  assert.ok(reconnect, "the operation widget showed a reconnection status")
  assert.strictEqual(reconnect?.reconnection?.attempt, 1)
  assert.strictEqual(reconnect?.reconnection?.nextAttemptMs, 5)
  assert.match(reconnect?.reconnection?.error ?? "", /WebSocket receive failed/, "the real failure is reported")
  assert.ok(
    chunks.some((chunk) => chunk.content === "Resumed."),
    "the operation resumed and completed on the same provider and model"
  )
})

test("reconnection yields a tool call once and completes", async () => 
{
  // The resident model ends a turn at each tool request, so the connection
  // failure happens before the tool is yielded; the reconstructed session must
  // still yield the call exactly once and finish the operation.
  const failing = fakeSession("session-fail", async () => 
  {
    throw new Error(TRANSPORT)
  })
  const toolSession = fakeSession(
    "session-tool",
    (emit) => 
    {
      emit("assistant.message", {
        messageId: "mt",
        toolRequests: [{ toolCallId: "call-1", name: "create_file", arguments: { path: "a.ts" } }]
      })
    },
    [{ requestId: "request-1", toolCallId: "call-1", toolName: "create_file" }]
  )
  const p = providerOf([failing, toolSession], [5])
  const chunks: ChatChunk[] = []
  for await (const chunk of p.chat(request([{ role: "user", content: "Create a.ts" }], [tool]), {
    trace: { operationId: "op-tools", requestId: "req-1" }
  })) chunks.push(chunk)

  const toolCalls = chunks.flatMap((chunk) => chunk.toolCalls?.map((call) => call.id) ?? [])
  assert.deepStrictEqual(toolCalls, ["call-1"], "the tool call is yielded exactly once")
  assert.ok(chunks.some((chunk) => chunk.phase === "reconnecting"), "the turn reconnected first")
})

test("stopping cancels reconnection at once", async () => 
{
  const failing = fakeSession("session-fail", async () => 
  {
    throw new Error(TRANSPORT)
  })
  // A long backoff so the abort is what ends the wait, not the delay elapsing.
  const p = providerOf([failing], [5000])
  const controller = new AbortController()
  const chunks: ChatChunk[] = []
  let caught: unknown
  const startedAt = Date.now()
  try 
  {
    for await (const chunk of p.chat(request([{ role: "user", content: "Go" }]), {
      trace: { operationId: "op-stop", requestId: "req-1" },
      signal: controller.signal
    })) 
    {
      chunks.push(chunk)
      if (chunk.phase === "reconnecting") controller.abort()
    }
  } 
  catch (error) 
  {
    caught = error
  }
  assert.ok(chunks.some((chunk) => chunk.phase === "reconnecting"), "reconnection began")
  assert.ok(caught, "the operation was cancelled")
  assert.strictEqual((caught as InferenceError).kind, "cancelled")
  assert.ok(Date.now() - startedAt < 2000, "cancellation did not wait out the backoff")
})

test("backoff resets after a successful recovery", async () => 
{
  const fail = () => fakeSession("fail", async () => 
  {
    throw new Error(TRANSPORT)
  })
  const ok = (content: string) => fakeSession("ok", (emit) => 
  {
    emit("assistant.message", { messageId: `m-${content}`, content })
    emit("session.idle", { mode: "default" })
  })
  const p = providerOf([fail(), ok("First."), fail(), ok("Second.")], [5])
  for await (const chunk of p.chat(request([{ role: "user", content: "First" }]), {
    trace: { operationId: "op-reset", requestId: "req-1" }
  })) void chunk
  const chunks: ChatChunk[] = []
  for await (const chunk of p.chat(request([{ role: "user", content: "Second" }]), {
    trace: { operationId: "op-reset", requestId: "req-2" }
  })) chunks.push(chunk)
  const reconnect = chunks.find((chunk) => chunk.phase === "reconnecting")
  assert.strictEqual(reconnect?.reconnection?.attempt, 1, "the sequence restarted after recovery")
  assert.ok(chunks.some((chunk) => chunk.content === "Second."), "the second operation completed")
})

test("the operation widget shows reconnection status, attempt count and next time", () => 
{
  const tracker = new InferenceProgressTracker({ requestId: "req-1", providerId: "copilot", modelId: "mai-code-2-flash" })
  tracker.recordReconnection({ attempt: 2, nextAttemptMs: 4000, error: TRANSPORT })
  const snapshot = tracker.snapshot()
  assert.strictEqual(snapshot.phase, "reconnecting")
  assert.strictEqual(snapshot.reconnectionAttempt, 2)
  assert.strictEqual(snapshot.reconnectionNextAttemptMs, 4000)
  assert.match(snapshot.reconnectionError ?? "", /WebSocket receive failed/)

  const status = formatInferenceProgressStatus(snapshot)
  assert.match(status, /Reconnecting/)
  assert.match(status, /attempt 2/)
  assert.match(status, /next in 4s/)

  const live = liveOperationStatusFromInference(snapshot)
  assert.strictEqual(live.kind, "waiting")
  assert.strictEqual(live.name, "Reconnecting to provider")
  assert.match(live.description ?? "", /WebSocket receive failed/, "the real error is shown, not an install hint")
  assert.ok(
    (live.additionalStatus || []).some((entry) => /attempt 2/.test(entry)),
    "the attempt count is shown"
  )
  assert.ok(
    (live.additionalStatus || []).some((entry) => /next attempt in 4s/.test(entry)),
    "the time to the next attempt is shown"
  )
  assert.strictEqual(live.icon, "codicon-refresh")
})

test("Copilot SDK external Bash definition explicitly overrides the built-in Bash tool", () => 
{
  const bash = copilotSdkToolConfig({
    name: "bash",
    description: "Managed Bash",
    parameters: { type: "object", properties: { expression: { type: "string" } } }
  })
  assert.strictEqual(bash.overridesBuiltInTool, true)
  assert.strictEqual(bash.defer, "never")
  assert.strictEqual(bash.exposure, "automatic")

  const git = copilotSdkToolConfig({
    name: "git",
    description: "Git",
    parameters: { type: "object", properties: {} }
  })
  assert.strictEqual(git.overridesBuiltInTool, undefined)
})

test("a Copilot transport failure is reported as a connection interruption, not a missing SDK", () => 
{
  const summary = describeProviderError(new Error(TRANSPORT), {
    label: "GitHub Copilot",
    modelName: "mai-code-2-flash",
    provider: "copilot"
  })
  assert.match(summary, /connection interrupted/, "the real failure is named")
  assert.match(summary, /reconnects automatically/, "recovery is stated")
  assert.doesNotMatch(summary, /Verify SDK installation\/authentication/, "the misleading hint is gone")
  assert.doesNotMatch(summary, /hostname, port/, "no server-address advice for an SDK transport failure")
})